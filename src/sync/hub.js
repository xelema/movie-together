import { WebSocketServer, WebSocket } from 'ws';
import { randomBytes, randomUUID } from 'node:crypto';
import { Room, validThresholds, cleanText } from './room.js';
import { createFreezeMeter } from './freezes.js';
import { createSettings } from '../settings.js';

const fail = (status, message) => Object.assign(new Error(message), { status });
// Bornes du protocole voix décidées dans #39 : trames PCM s16 mono 16 kHz de
// 30 ms (960 octets), 20 s d'écoute, 10 s de traitement et 2 000 caractères par
// texte produit. Les durées restent injectables pour les tests. Le débit des
// trames est borné par socket à trois fois le rythme nominal (~33/s).
const VOICE_FRAME = 960, VOICE_TEXT_MAX = 2000, VOICE_FRAME_RATE = 100;
// A film paused this recently is still an evening under way: a deployment waits for it.
const PAUSE_COUNTS_MS = 30 * 60_000;
// A command older than this on arrival is no longer what anybody wants.
const COMMAND_MAX_MS = 5000;
// How long a page has to answer the goodbye of a server that stops.
const CLOSE_MS = 500;
const GATE_WINDOW = 8, GATE_MIN_SPEECH = 2;
const HANGUL = /\p{Script=Hangul}/u;
const HANGUL_ALL = /\p{Script=Hangul}/gu;
const LATIN_ALL = /\p{Script=Latin}/gu;
const countMatches = (text, re) => (text.match(re) ?? []).length;

const parseIceServers = raw => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const valid = parsed.filter(entry => entry && typeof entry === 'object' &&
      (typeof entry.urls === 'string' || (Array.isArray(entry.urls) && entry.urls.length && entry.urls.every(u => typeof u === 'string'))));
    if (!valid.length) return null;
    return Object.freeze(valid.map(entry => Object.freeze({
      urls: Array.isArray(entry.urls) ? Object.freeze([...entry.urls]) : entry.urls,
      ...(typeof entry.username === 'string' ? { username: entry.username } : {}),
      ...(typeof entry.credential === 'string' ? { credential: entry.credential } : {}),
    })));
  } catch {
    return null;
  }
};

const wrongScript = (pair, source, target, translation, heard) => {
  if (pair.includes('ko')) {
    const tHangul = countMatches(translation, HANGUL_ALL);
    const tLatin = countMatches(translation, LATIN_ALL);
    if (target === 'ko' ? (tHangul === 0 && tLatin >= 4) : tHangul > 0) return true;
    if (heard) {
      const hHangul = countMatches(heard, HANGUL_ALL);
      const hLatin = countMatches(heard, LATIN_ALL);
      if (source === 'ko' ? (hHangul === 0 && hLatin >= 4) : (hLatin === 0 && hHangul >= 4)) return true;
    }
    return false;
  }
  if (pair.includes('vi')) {
    return HANGUL.test(translation) || Boolean(heard && HANGUL.test(heard));
  }
  return false;
};
const VOICE_MESSAGES = {
  'no-speech': 'Aucune parole détectée.',
  'inconsistent': 'Traduction incohérente, réessayez.',
  'provider': 'Service de traduction indisponible.',
  'invalid-response': 'Réponse de traduction invalide.',
  'timeout': 'La traduction a expiré.',
};

// The séance protocol: room registry, websocket dispatch, broadcast, ticker and
// liveness sweep. app.js keeps HTTP and auth; it reaches séances only through
// this interface. Sessions and media stay outside: sessionFor/sessionActive,
// canAccess, movieFor and moviePlayable are injected at the seam.
export function createRoomHub({ origin, settings = createSettings(), sessionFor, sessionActive, canAccess, movieFor, moviePlayable, voiceService = null, voiceTiming = {}, journal = null, env = process.env, onChange = () => {} } = {}) {
  // Thresholds live here for new rooms and tune(), other settings are read per operation.
  const thresholds = { minBuffer: settings.get('minBuffer'), lowBuffer: settings.get('lowBuffer') };
  const cadence = { tickMs: settings.get('tickMs'), sweepMs: settings.get('sweepMs') };
  const timing = { listenMs: 20_000, processMs: 10_000, idleMs: 2_000, ...voiceTiming };
  const iceServers = parseIceServers(env?.WEBRTC_ICE_SERVERS);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 8192 });
  const rooms = new Map();
  // One run of this server: a page that finds another one knows its clock started over.
  const bootId = randomUUID();
  // Somebody cut off still holds a place: nobody else can have it.
  const countSessions = room => new Set([...[...room.clients].map(client => client.session),
    ...[...room.people.values()].map(person => person.session)]).size;
  const fmt1 = value => +Number(value).toFixed(1);

  // Server-side séance journal: one line per transition, through the injected
  // journal under <code>-server.ndjson. Never speech content, never throws.
  const record = (room, entry) =>
    journal?.write(`${room.code}-server`, [{ at: Date.now(), room: room.code, ...entry }]);

  const memberName = (room, id) => {
    const person = room.people.get(id);
    if (person) return person.name;
    return (room.languages ?? room.voice?.pair)?.includes('vi') ? 'Invité / Khách' : 'Invité / 게스트';
  };

  const memberDetails = room => [...room.engine.members.keys()].map(id => ({
    id,
    name: memberName(room, id),
    ...(room.people.get(id)?.ws ? {} : { absent: true }),
    ...room.engine.memberStatus(id),
  }));

  // Waiting diagnostics are for the host, guests only need the shared bit, and what they can act on.
  const statePayload = (room, snapshot, members, movie, { details = true } = {}) => ({
    type: 'state', roomId: room.id, code: room.code,
    probe: !!room.probe, languages: room.languages ?? room.voice?.pair ?? ['fr', 'ko'],
    ...(room.voice ? { voice: room.voice } : {}), ...(room.webcam ? { webcam: room.webcam } : {}),
    state: snapshot, movie,
    sync: { minBuffer: room.engine.minBuffer, lowBuffer: room.engine.lowBuffer },
    members: details ? members : members.map(({ id, name, waiting, absent, catching, failed, gathering, outlook }) => ({ id, name, waiting, absent, catching, failed, gathering, outlook })),
  });

  const state = (room, { details = true } = {}) =>
    statePayload(room, room.engine.snapshot(), memberDetails(room),
      room.movieId ? movieFor(room.movieId) : null, { details });

  // Phase moves and per-member waiting signatures are logged on change only:
  // a stuck séance leaves one line naming the gate that blocks it.
  const logChanges = (room, snapshot, members) => {
    // A stop that gets another cause on the way (someone moves the film, a second member
    // gets stuck) is worth a line too: it may end a freeze.
    if (snapshot.phase !== room.loggedPhase || (snapshot.phase === 'buffering' && snapshot.epoch !== room.loggedEpoch)) {
      const cause = snapshot.cause ?? 'unknown';
      // A freeze wipes the reports, so who is waiting now says nothing of who stopped the film.
      const blocking = room.loggedPhase === 'playing' && snapshot.phase !== 'playing' ? room.engine.stuck : members.filter(member => member.waiting);
      const culprit = blocking.find(member => member.reason === cause) ?? blocking[0];
      console.log(`[room ${room.tag}] phase ${room.loggedPhase ?? 'new'} -> ${snapshot.phase} cause=${cause}` +
        (culprit ? ` member=${culprit.id}${Number.isFinite(culprit.buffered) ? ` buffered ${fmt1(culprit.buffered)}/${fmt1(culprit.needed)}` : ''}` : ''));
      const move = { type: 'phase', at: Date.now(), from: room.loggedPhase ?? null, to: snapshot.phase, cause,
        pos: snapshot.position, epoch: snapshot.epoch,
        ...(snapshot.phase === 'playing' ? { lead: Math.max(0, Math.round(snapshot.startsAt - performance.now())) } : {}),
        ...(blocking.length ? { members: blocking.map(({ id, reason, blockers, failure, buffered, needed }) =>
          ({ id, reason, blockers, failure, buffered, needed })) } : {}) };
      room.freezes.phase(move);
      record(room, move);
      if (snapshot.phase !== room.loggedPhase) room.phaseAt = Date.now();
      if (snapshot.phase === 'playing') room.played = true;
      room.loggedPhase = snapshot.phase; room.loggedEpoch = snapshot.epoch;
    }
    // A seek in a room that stands still is a move too.
    if (room.savedEpoch !== snapshot.epoch || room.savedPhase !== snapshot.phase) { room.savedEpoch = snapshot.epoch; room.savedPhase = snapshot.phase; onChange(); }
    for (const member of members) {
      const signature = member.waiting
        ? `waiting ${member.reason}${member.blockers?.length ? ` (${member.blockers.join(', ')})` : ''}${member.failure ? ` [${member.failure}]` : ''}`
        : member.catching ? 'catching up' : 'ready';
      if (room.logged.get(member.id) !== signature) {
        room.logged.set(member.id, signature);
        console.log(`[room ${room.tag}] ${member.id}: ${signature}` +
          (member.waiting ? ` buffered ${fmt1(member.buffered)}/${fmt1(member.needed)}` : ''));
        record(room, { type: 'member', member: member.id, waiting: member.waiting, catching: member.catching,
          reason: member.reason, blockers: member.blockers, failure: member.failure,
          buffered: member.buffered, needed: member.needed });
      }
    }
  };

  // What the evening was like, in one line, when the séance ends for whatever reason.
  const summarize = (room, reason) => record(room, { type: 'summary', reason, ...room.freezes.summary(Date.now()) });

  const broadcast = room => {
    const snapshot = room.engine.snapshot();
    const members = memberDetails(room);
    logChanges(room, snapshot, members);
    const admins = [], guests = [];
    for (const client of room.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if (client.bufferedAmount > 65536) {
        client.killed = 'backpressure';
        record(room, { type: 'limit', member: client.memberId, reason: 'backpressure' });
        client.terminate(); continue;
      }
      if (client.session?.admin) admins.push(client);
      else guests.push(client);
    }
    if (!admins.length && !guests.length) return;
    const movie = room.movieId ? movieFor(room.movieId) : null;
    if (admins.length) {
      const full = JSON.stringify(statePayload(room, snapshot, members, movie, { details: true }));
      for (const client of admins) client.send(full);
    }
    if (guests.length) {
      const guest = JSON.stringify(statePayload(room, snapshot, members, movie, { details: false }));
      for (const client of guests) client.send(guest);
    }
  };

  // Prise de parole : une seule par séance, identifiée et ordonnée par le
  // serveur. La traduction part en direct vers une session Live Translate dès
  // que le garde-fou local atteste la parole ; les surtitres partiels sont
  // diffusés à tous sous séquence et révision, la transcription source reste
  // locale à l'orateur. Toute libération ferme la session amont, efface
  // l'audio et arme le délai de reprise décidé dans #39.
  const voiceSend = (ws, payload) => {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'voice', ...payload }));
  };
  const broadcastVoice = (room, payload) => {
    const message = JSON.stringify({ type: 'voice', ...payload });
    for (const client of room.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(message);
    }
  };
  const refuse = (room, ws, error, message, extra = {}) => {
    console.log(`[room ${room.tag}] voix refused:${error} ${ws.memberId}`);
    record(room, { type: 'voice', kind: 'refused', member: ws.memberId, speaker: ws.displayName,
      error, ...(extra.retryAfter !== undefined ? { retryAfter: extra.retryAfter } : {}) });
    voiceSend(ws, { state: 'failed', error, message, ...extra });
  };
  // Toute sortie ferme la session amont et détruit l'audio en mémoire : rien
  // n'est persisté ni journalisé. Un surtitre partiel déjà diffusé est retiré.
  const releaseUtterance = (room, utterance, category) => {
    clearTimeout(utterance.timer);
    clearInterval(utterance.idlePoll);
    utterance.live?.close();
    utterance.live = null;
    if (utterance.chunks) for (const chunk of utterance.chunks) chunk.fill(0);
    utterance.chunks = null;
    if (utterance.partialSent && !utterance.resultSent) {
      broadcastVoice(room, { state: 'withdrawn', utterance: utterance.id, seq: utterance.seq });
    }
    if (room.utterance === utterance) room.utterance = null;
    room.voiceReleased?.set(utterance.session, Date.now());
    console.log(`[room ${room.tag}] voix ${category} ${utterance.id} seq=${utterance.seq} bytes=${utterance.bytes}`);
    record(room, { type: 'voice', kind: category.split(/[ :]/)[0], utterance: utterance.id,
      seq: utterance.seq, speaker: utterance.speaker, bytes: utterance.bytes,
      ms: Math.round(utterance.bytes / 32),
      ...(category.startsWith('failed:') ? { error: category.slice('failed:'.length) } : {}) });
  };
  const failUtterance = (room, utterance, error, message) => {
    if (room.utterance !== utterance) return;
    releaseUtterance(room, utterance, `failed:${error}`);
    voiceSend(utterance.ws, { state: 'failed', utterance: utterance.id, seq: utterance.seq,
      error, message: message ?? VOICE_MESSAGES[error] ?? VOICE_MESSAGES.provider });
  };
  const voiceStart = (room, ws, message) => {
    if (!room.voice?.enabled || typeof voiceService?.openSession !== 'function') {
      return refuse(room, ws, 'unavailable', 'Traduction vocale indisponible.');
    }
    // La langue d'interface de l'orateur fixe le sens de la prise (#44) : elle
    // est lue une fois au départ et figée, jamais détectée ni redemandée.
    const source = message.lang;
    if (!room.voice.pair.includes(source)) return refuse(room, ws, 'invalid', 'Sens de traduction invalide.');
    if (room.utterance) return refuse(room, ws, 'busy', 'Un participant parle déjà.');
    const limits = room.voiceLimits;
    const cooled = (room.voiceReleased.get(ws.session) ?? 0) + limits.cooldownMs - Date.now();
    if (cooled > 0) return refuse(room, ws, 'cooldown', 'Attendre avant de reprendre la parole.', { retryAfter: Math.ceil(cooled / 100) / 10 });
    const calls = (room.voiceCalls.get(ws.session) ?? []).filter(at => Date.now() - at < limits.windowMs);
    room.voiceCalls.set(ws.session, calls);
    if (calls.length >= limits.quota) {
      const retryAfter = Math.max(1, Math.ceil((calls[0] + limits.windowMs - Date.now()) / 1000));
      return refuse(room, ws, 'quota', 'Quota de traductions atteint.', { retryAfter });
    }
    const utterance = { id: randomUUID(), seq: ++room.voiceSeq, ws, session: ws.session,
      speaker: ws.displayName, source, target: room.voice.pair.find(code => code !== source),
      chunks: [], bytes: 0, gate: { window: [], speech: 0, detected: false },
      live: null, translation: '', heard: '', rev: 0, lastOutput: 0, stoppedAt: 0,
      partialSent: false, resultSent: false, state: 'listening', timer: null, idlePoll: null };
    utterance.timer = setTimeout(() => finishUtterance(room, utterance), timing.listenMs);
    room.utterance = utterance;
    console.log(`[room ${room.tag}] voix started ${utterance.id} seq=${utterance.seq}`);
    record(room, { type: 'voice', kind: 'started', member: ws.memberId, utterance: utterance.id,
      seq: utterance.seq, speaker: utterance.speaker });
    voiceSend(ws, { state: 'started', utterance: utterance.id, seq: utterance.seq });
  };
  const voiceFrame = (room, ws, data) => {
    const utterance = room.utterance;
    if (!utterance || utterance.ws !== ws || utterance.state !== 'listening') return;
    // Le transport est une suite de trames de 30 ms. Toute autre taille est rejetée.
    if (!data.length || data.length % VOICE_FRAME ||
      utterance.bytes + data.length > Math.ceil(timing.listenMs / 30 + 10) * VOICE_FRAME) {
      return failUtterance(room, utterance, 'invalid', 'Trame vocale invalide.');
    }
    // Reset the listening deadline once on the first audio frame so time spent
    // answering the browser mic permission prompt does not cut speaking time short.
    if (utterance.bytes === 0) {
      clearTimeout(utterance.timer);
      utterance.timer = setTimeout(() => finishUtterance(room, utterance), timing.listenMs);
    }
    utterance.bytes += data.length;
    // Session déjà ouverte : la trame part au fournisseur puis est effacée.
    if (utterance.live) { utterance.live.send(data); data.fill(0); return; }
    // Sinon elle s'accumule pour le garde-fou et pour l'envoi groupé à
    // l'ouverture : aucun fournisseur n'est sollicité avant la parole attestée.
    utterance.chunks.push(data);
    gatePush(utterance.gate, data);
    if (gateHasSpeech(utterance.gate)) openLive(room, utterance);
  };
  // La session fournisseur ne s'ouvre qu'une fois la parole attestée (#45) :
  // c'est l'ouverture réelle qui consomme le quota, pas la demande de prise.
  const openLive = (room, utterance) => {
    const calls = room.voiceCalls.get(utterance.session) ?? [];
    calls.push(Date.now());
    room.voiceCalls.set(utterance.session, calls);
    let live;
    try { live = utterance.live = voiceService.openSession({ source: utterance.source, target: utterance.target }); }
    catch { return failUtterance(room, utterance, 'provider'); }
    live.onText = chunk => {
      if (room.utterance !== utterance || typeof chunk !== 'string' || !chunk) return;
      utterance.translation = (utterance.translation + chunk).slice(0, VOICE_TEXT_MAX + 1);
      utterance.lastOutput = Date.now();
      utterance.partialSent = true;
      broadcastVoice(room, { state: 'partial', utterance: utterance.id, seq: utterance.seq,
        rev: ++utterance.rev, speaker: utterance.speaker, text: utterance.translation });
    };
    live.onSource = chunk => {
      if (room.utterance !== utterance || typeof chunk !== 'string' || !chunk) return;
      utterance.heard = (utterance.heard + chunk).slice(0, VOICE_TEXT_MAX + 1);
      voiceSend(utterance.ws, { state: 'heard', utterance: utterance.id, seq: utterance.seq, text: utterance.heard });
    };
    live.onEnd = error => {
      if (room.utterance !== utterance) return;
      if (error || utterance.state === 'listening') return failUtterance(room, utterance, 'provider');
      settleUtterance(room, utterance);
    };
    // L'audio accumulé avant l'ouverture part d'un coup puis est effacé.
    for (const chunk of utterance.chunks) { live.send(chunk); chunk.fill(0); }
    utterance.chunks = null;
    console.log(`[room ${room.tag}] voix session ${utterance.id} seq=${utterance.seq}`);
    record(room, { type: 'voice', kind: 'session', utterance: utterance.id, seq: utterance.seq,
      speaker: utterance.speaker, calls: (room.voiceCalls.get(utterance.session) ?? []).length });
  };
  const voiceStop = (room, ws) => {
    const utterance = room.utterance;
    if (utterance && utterance.ws === ws && utterance.state === 'listening') finishUtterance(room, utterance);
  };
  const voiceCancel = (room, ws) => {
    const utterance = room.utterance;
    if (utterance && utterance.ws === ws) releaseUtterance(room, utterance, 'cancelled');
  };
  const voiceControl = (room, ws, message) => {
    if (message.action === 'start') return voiceStart(room, ws, message);
    if (message.action === 'stop') return voiceStop(room, ws);
    if (message.action === 'cancel') return voiceCancel(room, ws);
    throw new Error('Message inconnu.');
  };
  // Visio face-à-face : le hub ne fait que relayer la signalisation WebRTC
  // entre les participants d'une séance équipée. Le flux vidéo ne transite
  // jamais par le serveur ; l'identité de l'émetteur est posée ici et jamais
  // reprise du message entrant.
  const webcamControl = (room, ws, message) => {
    if (!room.webcam?.enabled) return;
    const others = [...room.clients].filter(client =>
      client !== ws && client.session !== ws.session && !client.superseded && client.readyState === WebSocket.OPEN);
    if (message.action === 'signal') {
      if (!message.signal || typeof message.signal !== 'object' || JSON.stringify(message.signal).length >= 8192) {
        throw new Error('Message invalide.');
      }
      const data = JSON.stringify({ type: 'webcam', action: 'signal', from: ws.memberId, name: ws.displayName, signal: message.signal });
      let delivered = 0;
      for (const client of others) {
        if (message.to !== undefined && client.memberId !== message.to) continue;
        client.send(data); delivered++;
      }
      // Le pair visé peut avoir été remplacé par un socket neuf (reconnexion du
      // même participant) : sa réponse s'adresserait alors à un memberId mort.
      // La livrer au socket vivant de la même session évite une négociation
      // perdue d'avance, où l'arrivant attend une caméra qui ne viendra jamais.
      if (message.to !== undefined && !delivered) {
        const session = room.memberSessions.get(message.to);
        const live = session ? [...others].reverse().find(client => client.session === session) : null;
        if (live) {
          live.send(data); delivered++;
          record(room, { type: 'webcam', kind: 'signal-rerouted', from: ws.memberId, to: message.to, member: live.memberId });
        }
      }
      record(room, { type: 'webcam', kind: 'signal', from: ws.memberId, to: message.to ?? null, delivered });
      return;
    }
    if (message.action === 'status') {
      const person = room.people.get(ws.memberId);
      if (person) person.camera = !!message.active;
      const data = JSON.stringify({ type: 'webcam', action: 'status', from: ws.memberId, name: ws.displayName, active: !!message.active });
      for (const client of others) client.send(data);
      record(room, { type: 'webcam', kind: 'status', from: ws.memberId, active: !!message.active });
      return;
    }
    // Un pair qui n'a toujours pas d'image demande une nouvelle négociation : la
    // demande est bornée par le client, le hub ne fait que la relayer.
    if (message.action === 'renegotiate') {
      const now = Date.now();
      if (now - (ws.renegotiatedAt ?? 0) < 1000) return;
      ws.renegotiatedAt = now;
      const data = JSON.stringify({ type: 'webcam', action: 'renegotiate', from: ws.memberId, name: ws.displayName });
      for (const client of others) client.send(data);
      record(room, { type: 'webcam', kind: 'renegotiate', from: ws.memberId, peers: others.length });
      return;
    }
    throw new Error('Message inconnu.');
  };
  // Local speech gate evaluated over a sliding window of 30 ms frames so initial
  // silence never dilutes later speech and a single-frame click never opens a session.
  const gatePush = (gate, pcm) => {
    for (let offset = 0; offset + VOICE_FRAME <= pcm.length; offset += VOICE_FRAME) {
      let energy = 0, crossings = 0, previous = pcm.readInt16LE(offset);
      energy += Math.abs(previous);
      for (let i = offset + 2; i < offset + VOICE_FRAME; i += 2) {
        const sample = pcm.readInt16LE(i);
        energy += Math.abs(sample);
        if (sample < 0 !== previous < 0) crossings++;
        previous = sample;
      }
      const samples = VOICE_FRAME / 2;
      const level = energy / samples / 32768;
      const zcr = crossings / (samples - 1);
      const speech = level > 0.01 && zcr > 0.005 && zcr < 0.4 ? 1 : 0;
      gate.window.push(speech);
      gate.speech += speech;
      if (gate.window.length > GATE_WINDOW) gate.speech -= gate.window.shift();
      if (gate.speech >= GATE_MIN_SPEECH) gate.detected = true;
    }
  };
  const gateHasSpeech = gate => gate.detected;
  // À l'arrêt (appui ou plafond d'écoute) la session reçoit son silence de
  // terminaison puis on attend le texte qui traîne : le modèle n'émet aucun
  // signal de fin fiable, on clôt après idleMs sans nouveau texte.
  const finishUtterance = (room, utterance) => {
    if (room.utterance !== utterance || utterance.state !== 'listening') return;
    utterance.state = 'processing';
    clearTimeout(utterance.timer);
    for (const chunk of utterance.chunks ?? []) chunk.fill(0);
    utterance.chunks = null;
    if (!utterance.live) return failUtterance(room, utterance, 'no-speech');
    utterance.live.flush();
    utterance.stoppedAt = Date.now();
    utterance.timer = setTimeout(() => failUtterance(room, utterance, 'timeout'), timing.processMs);
    utterance.idlePoll = setInterval(() => {
      if (Date.now() - Math.max(utterance.stoppedAt, utterance.lastOutput) >= timing.idleMs) {
        settleUtterance(room, utterance);
      }
    }, Math.max(20, Math.min(100, timing.idleMs / 4)));
  };
  // Clôture normale : la traduction accumulée est validée dans le sens figé
  // (#45) puis partagée à tous ; la transcription reste chez l'orateur. Une
  // phrase sans traduction exploitable est retirée et comptée comme échec.
  const settleUtterance = (room, utterance) => {
    if (room.utterance !== utterance || utterance.state !== 'processing') return;
    const { translation, heard, bytes } = utterance;
    if (!translation || translation.length > VOICE_TEXT_MAX ||
      (heard && heard.length > VOICE_TEXT_MAX)) {
      return failUtterance(room, utterance, 'invalid-response');
    }
    if (wrongScript(room.voice.pair, utterance.source, utterance.target, translation, heard)) {
      return failUtterance(room, utterance, 'inconsistent');
    }
    utterance.resultSent = true;
    releaseUtterance(room, utterance, `completed ${Math.round(bytes / 32)}ms`);
    if (heard) voiceSend(utterance.ws, { state: 'understood', utterance: utterance.id, seq: utterance.seq, text: heard });
    broadcastVoice(room, { state: 'result', utterance: utterance.id, seq: utterance.seq,
      speaker: utterance.speaker, text: translation });
  };

  // `saved`: a room of the last run, which keeps its identity and its deadline.
  const create = ({ movieId, duration, code, probe, voice, webcam, languages = ['fr', 'ko'] }, saved = null) => {
    if (!saved && rooms.size >= settings.get('maxRooms')) throw fail(409, 'Fermer une room avant d’en créer une autre.');
    if (code !== undefined && (typeof code !== 'string' || !/^[a-z0-9-]{4,32}$/i.test(code.trim()))) throw fail(400, 'Code : 4 à 32 lettres, chiffres ou tirets.');
    code = code?.trim().toLowerCase() || randomBytes(8).toString('hex');
    if ([...rooms.values()].some(room => room.code === code && room.expires > Date.now())) throw fail(409, 'Ce code est déjà utilisé.');
    // Séance instrumentée : dix ans au lieu de douze heures, télémétrie activée.
    // Journaux voix : identifiant pseudonymisé (#39), jamais le code ni un nom.
    const id = saved?.id ?? randomUUID();
    const room = { id, tag: id.slice(0, 8), code, expires: saved?.expires ?? Date.now() + (probe ? 10 * 365 * 86400_000 : settings.get('ttlHours') * 3600_000), movieId,
      engine: new Room({ ...thresholds, reportTimeout: settings.get('reportTimeout') * 1000,
        startDelay: settings.get('startDelay') * 1000, outageMax: settings.get('outageMax') * 1000 }), clients: new Set(),
      // Who is in the room, by member: name, session, seat, and the socket they are on now.
      // `ws` is null while they are cut off and their seat is kept.
      people: new Map(), outageMax: settings.get('outageMax') * 1000,
      probe: !!probe, logged: new Map(), loggedPhase: null, loggedEpoch: null, freezes: createFreezeMeter(),
      phaseAt: Date.now(), played: false,
      // Every websocket ever accepted: telemetry stays valid for a member even
      // after disconnect, for the room's whole life. memberSessions garde la
      // session de chaque memberId : un signal adressé à un socket mort reste
      // routable vers le socket vivant de la même session.
      seenMembers: new Set(), memberSessions: new Map(), reported: new Map() };
    room.languages = Object.freeze([...languages]);
    // Traduction vocale : capacité figée à la création. La disponibilité reflète
    // le service injecté, absent tant qu'aucun fournisseur n'est câblé.
    if (voice) {
      room.voice = Object.freeze({ enabled: true, pair: Object.freeze([...languages]), available: !!voiceService });
      // Quotas et délais copiés à la création (#39) : immuables pendant la séance.
      room.voiceLimits = { quota: settings.get('voiceQuota'), windowMs: settings.get('voiceWindow') * 1000,
        cooldownMs: settings.get('voiceCooldown') * 1000 };
      room.voiceSeq = 0; room.utterance = null;
      room.voiceCalls = new Map(); room.voiceReleased = new Map();
    }
    // Visio face-à-face : capacité figée à la création, pensée pour les séances
    // à deux ; le serveur ne garde aucun état au-delà du relais.
    if (webcam) room.webcam = Object.freeze(iceServers ? { enabled: true, iceServers } : { enabled: true });
    if (!saved) room.engine.load(duration);
    rooms.set(room.id, room);
    record(room, { type: 'create', probe: room.probe, movie: movieId, voice: !!voice, webcam: !!webcam,
      languages: [...room.languages], minBuffer: room.engine.minBuffer, lowBuffer: room.engine.lowBuffer,
      ttl: room.expires - Date.now() });
    onChange(true);
    return room;
  };

  // The rooms as another run will find them, and back. `sessionKey` and `sessionOf` translate a
  // session to what may be written of it.
  const save = sessionKey => [...rooms.values()].map(room => ({ id: room.id, code: room.code, movieId: room.movieId, probe: room.probe,
    voice: !!room.voice, webcam: !!room.webcam, languages: [...room.languages], expires: room.expires, engine: room.engine.save(),
    people: [...room.people.values()].filter(person => person.seat).map(person => ({ id: person.id, seat: person.seat, name: person.name, camera: person.camera, session: sessionKey(person.session) })) }));
  const restore = (saved, { savedAt, sessionOf }) => {
    const downtime = Math.max(0, Date.now() - savedAt);
    const room = create({ ...saved, duration: saved.engine.duration }, saved);
    const people = saved.people.map(person => ({ ...person, session: sessionOf(person.session) })).filter(person => person.session);
    room.engine.restore({ ...saved.engine, members: saved.engine.members.filter(member => people.some(person => person.id === member.id)) }, { downtime });
    for (const { id, seat, name, camera, session } of people) {
      if (!room.engine.members.has(id)) continue;
      const person = { id, session, seat, name, camera, ws: null, absentAt: Date.now(), expiry: null };
      room.people.set(id, person); room.seenMembers.add(id); room.memberSessions.set(id, session);
      keepSeat(room, person, room.outageMax);
    }
    record(room, { type: 'restore', downtime, phase: room.engine.phase, pos: room.engine.position, members: room.people.size });
    broadcast(room);
    return room;
  };

  // Buffer thresholds are runtime-tunable: live rooms and future ones follow,
  // and the next state broadcast carries them to connected clients.
  const tune = ({ minBuffer, lowBuffer } = {}) => {
    if (!Number.isFinite(minBuffer) || !Number.isFinite(lowBuffer) ||
      lowBuffer < 1 || minBuffer > 300 || !validThresholds({ minBuffer, lowBuffer })) {
      throw fail(400, 'Seuils invalides : 1 ≤ réserve < démarrage ≤ 300 s.');
    }
    Object.assign(thresholds, { minBuffer, lowBuffer });
    for (const room of rooms.values()) {
      room.engine.minBuffer = minBuffer; room.engine.lowBuffer = lowBuffer;
      room.engine.tick('tune');
      broadcast(room);
      record(room, { type: 'tune', minBuffer, lowBuffer });
    }
    return { minBuffer, lowBuffer };
  };

  const isAllowedOrigin = (headerOrigin, request) => {
    if (headerOrigin === origin) return true;
    if (!origin.startsWith('https://') && headerOrigin) {
      try {
        const u = new URL(headerOrigin);
        if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
        if (request?.headers?.host && u.host === request.headers.host) return true;
        if (u.hostname.endsWith('.loca.lt') || u.hostname.endsWith('.trycloudflare.com') || u.hostname.endsWith('.ngrok-free.app')) return true;
      } catch {}
    }
    return false;
  };
  // The member behind a socket that a newer one of the same session replaced
  // leaves the engine at once; the socket itself stays until it closes or the
  // sweep kills it, so it still counts toward the session's socket allowance.
  const supersede = (room, ws) => {
    ws.superseded = true;
    if (room.utterance?.ws === ws) releaseUtterance(room, room.utterance, 'aborted:disconnect');
    if (room.engine.members.has(ws.memberId)) room.engine.leave(ws.memberId, { superseded: true });
    room.people.delete(ws.memberId);
    record(room, { type: 'superseded', member: ws.memberId });
  };

  // ------------------------------------------------------------------------- seats
  //
  // A page of protocol 2 sends a `seat`, drawn once per page load. Its member belongs to that
  // seat and not to a socket: a connection lost for any reason but a goodbye leaves the seat
  // kept for `outageMax`, and the same seat coming back is the same member, without a freeze.
  const forget = (room, person, outcome) => {
    onChange();
    clearTimeout(person.expiry);
    room.people.delete(person.id);
    if (room.engine.members.has(person.id)) room.engine.leave(person.id, outcome);
  };
  // The camera of somebody gone for good: the other side hangs up.
  const peerLeft = (room, person) => {
    if (!room.webcam || [...room.people.values()].some(other => other.session === person.session)) return;
    const left = JSON.stringify({ type: 'webcam', action: 'peer-left', from: person.id });
    for (const client of room.clients) if (client.readyState === WebSocket.OPEN && !client.superseded) client.send(left);
    record(room, { type: 'webcam', kind: 'peer-left', from: person.id });
  };
  // The same person in another tab, still there.
  const elsewhere = (room, person) => [...room.people.values()].some(other => other !== person && other.session === person.session && other.ws);
  // The film stops for a departure, but not when its viewer is still here in another tab, nor
  // for somebody the room had already gone on without.
  const depart = (room, person) => {
    const unnoticed = elsewhere(room, person) || (!person.ws && room.engine.members.get(person.id)?.catching && room.clients.size > 0);
    forget(room, person, { superseded: !!unnoticed });
    peerLeft(room, person);
    if (rooms.has(room.id)) broadcast(room);
  };
  const cutOff = (room, person) => {
    // A dead network closes nothing: the sweep noticed it, some time after the last word heard.
    const kept = Math.max(0, room.outageMax - (Date.now() - person.ws.heardAt));
    Object.assign(person, { ws: null, absentAt: Date.now() });
    if (room.engine.members.has(person.id)) room.engine.absent(person.id, { aside: elsewhere(room, person) });
    record(room, { type: 'seat', kind: 'kept', member: person.id, ms: kept });
    keepSeat(room, person, kept);
    if (rooms.has(room.id)) broadcast(room);
  };
  const keepSeat = (room, person, ms) => {
    person.expiry = setTimeout(() => {
      record(room, { type: 'seat', kind: 'expired', member: person.id });
      depart(room, person);
    }, ms);
    person.expiry.unref?.();
  };
  // The old socket may still be open on this side: from now on nothing it says or does counts.
  const sitDown = (room, person, ws, at) => {
    const old = person.ws;
    if (old) { old.replaced = true; if (room.utterance?.ws === old) releaseUtterance(room, room.utterance, 'aborted:disconnect'); room.clients.delete(old); old.terminate(); }
    clearTimeout(person.expiry);
    record(room, { type: 'seat', kind: 'resumed', member: person.id, ms: person.absentAt ? Date.now() - person.absentAt : 0 });
    Object.assign(person, { ws, absentAt: null });
    room.engine.resume(person.id, at);
  };
  const attach = server => server.on('upgrade', (request, socket, head) => {
    const refuse = status => { socket.write(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`); socket.destroy(); };
    // Nothing catches what this listener throws, and a path such as `//` is not a URL.
    let url;
    try { url = new URL(request.url, origin); } catch { return refuse('400 Bad Request'); }
    if (url.pathname !== '/ws') return refuse('403 Forbidden');
    const session = sessionFor(request), room = rooms.get(url.searchParams.get('room'));
    // Capacity is per participant: sessions, not sockets. A session may hold a
    // spare socket so a reconnect is not locked out by its dying predecessor.
    const v2 = url.searchParams.get('v') === '2', seat = url.searchParams.get('seat');
    const mine = room && session ? [...room.people.values()].filter(person => person.session === session) : [];
    const known = v2 ? mine.find(person => person.seat === seat) : undefined;
    const held = room ? [...room.clients].filter(client => client.session === session && client !== known?.ws).length : 0;
    const sessions = room ? countSessions(room) : 0;
    const maxCapacity = room?.webcam ? 2 : settings.get('maxClients');
    // A rejected upgrade names its failing condition so the journal can say why.
    const refused = !isAllowedOrigin(request.headers.origin, request) ? 'origin'
      : !session ? 'session'
      : (!room || !canAccess(session, room)) ? 'access'
      : room.expires <= Date.now() ? 'expired'
      : (v2 && !/^[a-f0-9]{16,64}$/.test(seat ?? '')) ? 'seat'
      : held >= settings.get('maxSocketsPerSession') ? 'sockets'
      : (!held && !mine.length && sessions >= maxCapacity) ? 'capacity'
      : !moviePlayable(room.movieId) ? 'movie' : null;
    if (refused) {
      if (room) record(room, { type: 'refused', reason: refused, path: url.pathname + url.search,
        origin: request.headers.origin, ua: request.headers['user-agent'], ip: request.socket.remoteAddress });
      // A browser cannot read a refused upgrade, so a full séance closes with a code the client can show.
      // That socket lives until the peer answers the close: without a listener, a broken frame
      // received in between is an unhandled `error` event, fatal to the process.
      if (refused === 'capacity') return wss.handleUpgrade(request, socket, head, ws => { ws.on('error', () => {}); ws.close(4001, 'capacity'); });
      return refuse('403 Forbidden');
    }
    wss.handleUpgrade(request, socket, head, ws => {
      // Looked up again: the seat can have expired while the connection was being accepted.
      const back = v2 ? [...room.people.values()].find(person => person.session === session && person.seat === seat) : undefined;
      const id = back?.id ?? randomUUID(); let messages = 0, frames = 0, windowAt = Date.now();
      ws.session = session; ws.alive = true; ws.memberId = id; ws.v2 = v2;
      ws.connectedAt = ws.heardAt = Date.now(); ws.received = { messages: 0, frames: 0, dropped: 0 };
      const isVi = room.languages?.includes('vi');
      const person = back ?? { id, session, seat: v2 ? seat : null, ws, absentAt: null, expiry: null, camera: false,
        name: session.admin ? (isVi ? 'Hôte / Chủ nhà' : 'Hôte / 호스트') : (isVi ? 'Invité / Khách' : 'Invité / 게스트') };
      ws.displayName = person.name;
      // A reconnect can arrive while the server still holds the socket it
      // replaces: a phone that changed network or a laptop back from sleep never
      // sent its FIN, and that socket will not report again before the liveness
      // sweep kills it. Its member blocked every start with no-report, then its
      // close paused the séance. It leaves the engine now, without touching
      // wantsPlay; a second tab that is really alive is readmitted by its next message.
      // That guess is only needed for an older page: a seat says by itself who comes back.
      const at = url.searchParams.get('at');
      if (back) sitDown(room, back, ws, at ? Number(at) : undefined);
      else {
        if (!v2) for (const other of room.clients) if (other.session === session && !other.superseded && !other.v2) supersede(room, other);
        // A page that was reloaded, or whose tab was restored: it takes the place it had left.
        let from = null;
        for (const other of [...room.people.values()]) if (other.session === session && !other.ws) {
          from = room.engine.members.get(other.id)?.lastPosition ?? null;
          forget(room, other, { superseded: true });
        }
        room.people.set(id, person); onChange();
        room.engine.join(id, { v2, from, at: v2 && at ? Number(at) : null });
      }
      room.clients.add(ws); room.seenMembers.add(id);
      room.memberSessions.set(id, session);
      // The client derives its cadence and buffer targets from these thresholds:
      // shipping them keeps the timing contract explicit instead of hardcoded twice.
      const { minBuffer, lowBuffer, reportTimeout, startDelay } = room.engine;
      ws.send(JSON.stringify({ type: 'welcome', id, protocol: 2, bootId, resumed: !!back, probe: !!room.probe,
        languages: room.languages,
        ...(room.voice ? { voice: room.voice } : {}),
        ...(room.webcam ? { webcam: room.webcam } : {}),
        sync: { minBuffer, lowBuffer, reportTimeout, startDelay, tickMs: cadence.tickMs, outageMax: room.outageMax } }));
      // Arrivée tardive sans rechargement : les pairs déjà en caméra déclarent
      // leur flux au nouveau venu, qui se signale à eux pour renégocier.
      if (room.webcam) {
        for (const other of room.clients) {
          if (other === ws || other.session === ws.session || other.superseded || other.readyState !== WebSocket.OPEN) continue;
          if (room.people.get(other.memberId)?.camera) ws.send(JSON.stringify({ type: 'webcam', action: 'status', from: other.memberId, name: other.displayName, active: true }));
          // Somebody back on their seat may still have their picture on the other side: it is for
          // each to see whether the connection held.
          const action = back ? 'peer-resumed' : 'peer-joined';
          other.send(JSON.stringify({ type: 'webcam', action, from: ws.memberId, name: ws.displayName }));
          record(room, { type: 'webcam', kind: action, from: ws.memberId, to: other.memberId });
        }
      }
      record(room, { type: 'connect', member: id, resumed: !!back || undefined, name: ws.displayName, admin: !!session.admin,
        ua: request.headers['user-agent'], ip: request.socket.remoteAddress,
        sockets: [...room.clients].filter(client => client.session === session).length,
        sessions: countSessions(room), members: room.engine.members.size });
      broadcast(room);
      ws.on('pong', () => { ws.alive = true; ws.heardAt = Date.now(); });
      ws.on('error', () => {});
      // Over budget, the surplus is dropped, never the socket: a burst is what a
      // network that froze for a few seconds flushes at once, or a drag on the
      // progress bar. Closing there showed a valid session as expired, left the
      // client without a reconnect and paused the séance for everyone. One
      // journal line per window and kind marks the burst, the disconnect line
      // totals what was dropped; 1008 stays reserved to an expired session.
      let limited = new Set();
      const overBudget = reason => {
        ws.received.dropped++;
        if (limited.has(reason)) return;
        limited.add(reason);
        record(room, { type: 'limit', member: id, reason, dropped: true });
      };
      ws.on('message', (data, isBinary) => {
        if (ws.replaced) return;
        ws.heardAt = Date.now();
        if (Date.now() - windowAt >= 1000) { windowAt = Date.now(); messages = 0; frames = 0; limited = new Set(); }
        // Les trames PCM ont un budget propre, trois fois le rythme nominal
        // d'une écoute : une rafale est bornée sans toucher le compteur JSON.
        // La prise borne en plus taille de trame et total d'octets.
        if (isBinary) {
          ws.received.frames++;
          if (++frames > VOICE_FRAME_RATE) return overBudget('frames');
          return voiceFrame(room, ws, data);
        }
        ws.received.messages++;
        if (session.expires <= Date.now()) {
          record(room, { type: 'limit', member: id, reason: 'session' });
          ws.killed = 'limit';
          return ws.close(1008, 'Session invalide');
        }
        if (++messages > 40) return overBudget('messages');
        if (ws.superseded) {
          ws.superseded = false; room.engine.join(id); room.people.set(id, person);
          record(room, { type: 'readmitted', member: id });
          broadcast(room);
        }
        try {
          const message = JSON.parse(data);
          if (message.type === 'identify') {
            if (typeof message.name !== 'string' || message.name.length > 40) throw new Error('Pseudo invalide.');
            const name = cleanText(message.name).trim();
            if (!name) throw new Error('Pseudo requis.');
            const from = ws.displayName;
            ws.displayName = person.name = name; onChange(); broadcast(room);
            record(room, { type: 'identify', member: id, from, to: name });
            return;
          }
          if (message.type === 'ping' && Number.isFinite(message.sentAt)) {
            return ws.send(JSON.stringify({ type: 'pong', sentAt: message.sentAt, serverNow: performance.now() }));
          }
          if (message.type === 'voice') return voiceControl(room, ws, message);
          if (message.type === 'webcam') return webcamControl(room, ws, message);
          if (message.type === 'report') {
            let outcome;
            try { outcome = room.engine.report(id, message); }
            catch (error) {
              record(room, { type: 'report-rejected', member: id, epoch: message.epoch,
                seq: message.sequence, error: error.message });
              throw error;
            }
            if (outcome.rejected) {
              record(room, { type: 'report-rejected', member: id, epoch: message.epoch,
                seq: message.sequence, error: outcome.rejected });
              return;
            }
            // Only a changed readiness signature is worth a journal line.
            const signature = JSON.stringify([message.ready, message.blockers, message.failure]);
            if (room.reported.get(id) !== signature) {
              room.reported.set(id, signature);
              record(room, { type: 'report', member: id, epoch: message.epoch, seq: message.sequence,
                pos: message.position, bufferedUntil: message.bufferedUntil,
                bufferedStart: message.bufferedStart ?? null, ready: message.ready,
                blockers: message.blockers ?? null, failure: message.failure ?? null });
            }
            // Ordinary buffer reports share the ticker, transitions are sent immediately.
            if (!outcome.changed) return;
          } else if (message.type === 'command') {
            // Held back by a network that froze, then delivered: the moment it was meant for is gone.
            if (Number.isFinite(message.at) && performance.now() - message.at > COMMAND_MAX_MS) {
              record(room, { type: 'command', member: id, cmd: message.command, pos: message.position, epoch: message.epoch, result: 'late' });
              return;
            }
            let outcome;
            try { outcome = room.engine.command(id, { ...message, type: message.command }); }
            catch (error) {
              record(room, { type: 'command', member: id, cmd: message.command,
                pos: message.position, epoch: message.epoch, result: 'invalid' });
              throw error;
            }
            record(room, { type: 'command', member: id, cmd: message.command,
              pos: message.position, epoch: message.epoch, target: message.member, result: outcome.changed ? 'applied' : 'stale-epoch' });
          } else throw new Error('Message inconnu.');
          broadcast(room);
        } catch (error) {
          console.warn(`[room ${room.tag}] ${ws.memberId}: ${error.message}`);
          record(room, { type: 'error', member: ws.memberId, error: error.message });
          ws.send(JSON.stringify({ type: 'error', error: 'Commande invalide.' }));
        }
      });
      ws.on('close', code => {
        const gone = { type: 'disconnect', member: id, code, ms: Date.now() - ws.connectedAt,
          messages: ws.received.messages, frames: ws.received.frames,
          dropped: ws.received.dropped || undefined, reason: ws.replaced ? 'replaced' : ws.killed ?? (ws.superseded ? 'superseded' : 'client') };
        if (ws.replaced) return record(room, gone);
        if (room.utterance?.ws === ws) releaseUtterance(room, room.utterance, 'aborted:disconnect');
        room.clients.delete(ws);
        // Only the page itself says goodbye, with 1000. A reload, a proxy that restarts or a dead
        // network all look the same from here, and all may come back.
        if (v2 && rooms.has(room.id)) {
          record(room, gone);
          if (code === 1000 || !sessionActive(session)) depart(room, person);
          else cutOff(room, person);
          return;
        }
        room.people.delete(id);
        // Another live socket of the same session still stands for this person:
        // the departure of this one is not theirs and must not pause the séance.
        const present = [...room.clients].some(client => client.session === ws.session && !client.superseded);
        if (room.engine.members.has(id)) room.engine.leave(id, { superseded: present });
        record(room, gone);
        if (!rooms.has(room.id)) return;
        // Le pair restant raccroche sa session WebRTC : le flux n'a plus de
        // destinataire et sa vignette retombe sur l'attente. Un socket supplanté
        // (reconnexion de la même session) n'annonce rien : le pair est toujours
        // là, derrière son socket neuf, et sa vignette doit rester en place.
        peerLeft(room, person);
        broadcast(room);
      });
    });
  });

  const tick = () => {
    for (const room of rooms.values()) {
      const { changed } = room.engine.tick();
      if (room.clients.size === 0 && !changed) continue;
      broadcast(room);
    }
  };
  const sweep = () => {
    for (const room of rooms.values()) {
      if (room.expires <= Date.now()) {
        summarize(room, 'expire'); record(room, { type: 'expire' });
        if (room.utterance) releaseUtterance(room, room.utterance, 'closed');
        for (const ws of room.clients) { ws.killed = 'room'; ws.close(1000, 'Room expirée'); }
        empty(room); rooms.delete(room.id); onChange(); continue;
      }
      // A session that ended while its viewer was cut off has nobody left to wait for.
      for (const person of [...room.people.values()]) if (!person.ws && !sessionActive(person.session)) depart(room, person);
      for (const ws of room.clients) {
        if (!ws.alive || !sessionActive(ws.session)) { ws.killed = 'sweep'; ws.terminate(); }
        else { ws.alive = false; ws.ping(); }
      }
    }
  };
  const empty = room => { for (const person of room.people.values()) clearTimeout(person.expiry); };
  const ticker = setInterval(tick, cadence.tickMs);
  const sweeper = setInterval(sweep, cadence.sweepMs);

  return {
    create,
    save,
    restore,
    attach,
    tune,
    get: id => rooms.get(id),
    countSessions: room => room ? countSessions(room) : 0,
    state,
    findByCode: code => typeof code === 'string'
      ? [...rooms.values()].find(room => room.code === code.trim().toLowerCase() && room.expires > Date.now())
      : undefined,
    list: () => [...rooms.values()].map(room => ({ id: room.id, code: room.code, movieId: room.movieId,
      probe: !!room.probe, languages: room.languages ?? room.voice?.pair ?? ['fr', 'ko'],
      expires: room.expires, participants: countSessions(room),
      link: `${origin}/#invite=${room.code}` })),
    setMovie(room, movie) {
      room.movieId = movie.id; room.engine.load(movie.duration);
      record(room, { type: 'movie', movie: movie.id, duration: movie.duration });
      broadcast(room);
    },
    remove(id) {
      const room = rooms.get(id);
      if (room) {
        summarize(room, 'remove'); record(room, { type: 'remove' });
        if (room.utterance) releaseUtterance(room, room.utterance, 'closed');
        for (const client of room.clients) { client.killed = 'room'; client.close(1000, 'Room fermée'); }
        empty(room); rooms.delete(id); onChange(true);
      }
    },
    // A member id stays valid for telemetry even after its socket is gone.
    memberSeen: (roomId, memberId) => rooms.get(roomId)?.seenMembers.has(memberId) ?? false,
    // The session a member id was handed to: only that session speaks for it.
    memberSession: (roomId, memberId) => rooms.get(roomId)?.memberSessions.get(memberId) ?? null,
    // idleMovie guards edits; movie deletion guards any reference.
    // Who would notice a restart now: films running, and films stopped or waiting for less than
    // half an hour. A room nobody opened, or left open since yesterday, holds nothing back.
    activity() {
      let playing = 0, waiting = 0;
      for (const room of rooms.values()) {
        if (room.engine.phase === 'playing') playing++;
        else if ((room.played || room.clients.size) && Date.now() - room.phaseAt < PAUSE_COUNTS_MS) waiting++;
      }
      return { playing, waiting, busy: playing + waiting > 0 };
    },
    // One line in the journal of each room somebody is in.
    note: entry => { for (const room of rooms.values()) if (room.clients.size) record(room, entry); },
    movieInUse: movieId => [...rooms.values()].some(room => room.movieId === movieId && room.engine.members.size),
    movieAssigned: movieId => [...rooms.values()].some(room => room.movieId === movieId),
    async close() {
      clearInterval(ticker); clearInterval(sweeper);
      for (const room of rooms.values()) { summarize(room, 'stop'); empty(room); }
      // Une prise encore en vol est un état terminal : l'audio est effacé.
      for (const room of rooms.values()) if (room.utterance) releaseUtterance(room, room.utterance, 'closed');
      // 1012, service restart: these pages come back to a room that waits for them.
      for (const ws of wss.clients) ws.close(1012, 'Redémarrage');
      const cut = setTimeout(() => { for (const ws of wss.clients) ws.terminate(); }, CLOSE_MS);
      await new Promise(resolve => wss.close(resolve));
      clearTimeout(cut);
    },
  };
}
