import express from 'express';
import helmet from 'helmet';
import { rateLimit } from 'express-rate-limit';
import { createServer } from 'node:http';
import { randomBytes, randomUUID, scrypt, scryptSync, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { mkdir, readFile, writeFile, stat, statfs, rename, unlink, rm, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStore } from './storage.js';
import { createSettings, FIELDS } from './settings.js';
import { reprobeMovie, prepareMovie, addSubtitle, writeMaster, decodeSubtitleText, subtitleFileFormat, readSubtitleCues, readSubtitleOrigin, writeSubtitleCues, writeSubtitleText } from './media.js';
import { SUBTITLE_FORMATS, SUBTITLE_EXT, IMAGE_SUBTITLE_CODECS } from '../public/subtitle-formats.js';
import { clampCues, parseVtt, shiftSummary } from '../public/subtitle-timing.js';
import { speechMask } from './speech-mask.js';
import { findOffsetInWorker } from './subtitle-sync.js';
import { createRoomHub } from './sync/hub.js';
import { createJournal } from './telemetry.js';
import { createJobs } from './jobs.js';
import { createState, fingerprint, oldProbeRooms, readState } from './state.js';

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const ID = /^[a-f0-9-]{36}$/;
const fail = (status, message) => Object.assign(new Error(message), { status });
const SUBTITLE_EXT_MESSAGE = size => `Choisir un fichier de sous-titres de moins de ${size} Mo (SRT, VTT, SMI, ASS, SUB…).`;
// Release names carry encoding jargon that has no place in the interface.
const FORMAT_TAG = /^(2160p|1440p|1080[pi]|720p|576p|480p|4k|4klight|uhd|hdr10?(\+|plus)?|hlg|dovi|10bits?|8bits?|bluray|blu|brrip|bdrip|bdremux|remux|webrip|webdl|web|hdtv|dvdrip|dvdscr|x26[45]|h26[45]|hevc|avc|av1|vp9|xvid|divx|aac\d?|ac3|eac3|ddp?\d?|dts|dtshd|truehd|atmos|flac|opus|mp3)$/i;
const EDITION_TAG = /^(multi\d?|vf[fqi2]?|vo|vost|vostfr|subfrench|french|truefrench|english|repack|proper|extended|unrated|uncut|imax|limited|integrale|amzn|nf|dsnp|hmax|atvp|itunes|dv|sdr)$/i;
const tag = word => word.replace(/^[[(<]+/, '').replace(/[\])>]+$/, '').split('-')[0];
export function cleanTitle(filename) {
  const words = filename.replace(/\.[^.]+$/, '').replace(/[._]+/g, ' ').split(/\s+/).filter(Boolean);
  const cut = words.findIndex(word => FORMAT_TAG.test(tag(word)));
  const kept = cut > 0 ? words.slice(0, cut) : [...words];
  while (kept.length > 1 && EDITION_TAG.test(tag(kept.at(-1)))) kept.pop();
  return kept.join(' ').replace(/[\s\-–—[({]+$/, '').trim().slice(0, 150) || filename.slice(0, 150);
}
const trackNames = source => Object.fromEntries(Object.entries(source ?? {})
  .filter(([index]) => /^\d{1,3}$/.test(index))
  .map(([index, value]) => [index, String(value ?? '').trim().slice(0, 60)])
  .filter(([, value]) => value).slice(0, 48));
// Re-preparing a ready movie repeats its current selection. Prepared tracks keep
// their source index; subtitles prepared before they did are matched back by
// language, unambiguous only.
const previousSubtitles = movie => {
  const pool = (movie.probe?.subtitles ?? []).filter(track => track.compatible || track.recognisable);
  return (movie.subtitles ?? []).filter(track => !track.external).map(track => {
    if (track.index !== undefined) return track.index;
    const matches = pool.filter(item => item.language === track.language);
    if (matches.length !== 1) throw fail(400, 'Sélection invalide.');
    pool.splice(pool.indexOf(matches[0]), 1);
    return matches[0].index;
  });
};
const publicMovie = movie => ({ id: movie.id, title: movie.title, status: movie.status,
  duration: movie.duration, audio: movie.audio, subtitles: movie.subtitles,
  maxSegmentSeconds: movie.maxSegmentSeconds, maxSegmentBytes: movie.maxSegmentBytes,
  bufferRisk: movie.bufferRisk, bitrate: movie.probe?.bitrate, renditions: movie.renditions, generation: movie.generation });

// Deux comptes admin dédiés : chaque rôle fige la paire de langues des
// séances qu'il ouvre et des listes qu'il voit. `password` seul reste
// l'unique compte fr-ko historique.
const ACCOUNT_LANGUAGES = { 'fr-ko': ['fr', 'ko'], 'fr-vi': ['fr', 'vi'] };
// Débit de télémétrie par session, fixé en dur comme les autres bornes de
// protocole (docs/telemetry.md).
const scryptAsync = promisify(scrypt);
const MAX_SESSIONS = 2000;
// How long the answers under way have to finish when the server stops.
const DRAIN_MS = 1500;
const LOOP_RESOLUTION_MS = 20, LOOP_EVERY_MS = 60_000;
const TELEMETRY_WINDOW_MS = 60_000, TELEMETRY_REQUESTS = 60, TELEMETRY_BYTES = 8 * 1024 ** 2;
export function createApplication({ dataDir = path.join(ROOT, 'data'), store = createStore(dataDir), password, passwords,
  origin = 'http://localhost:3000', secure = false, trustProxy = false, env = process.env,
  voiceService = null, voiceTiming, maxSessions = MAX_SESSIONS } = {}) {
  const accounts = passwords ?? { 'fr-ko': password };
  // The last run's sessions and séances. Its salt as well: what a session keeps of the password
  // it was opened with can only be compared under the same one.
  const saved = readState(store.root), oldRooms = saved ? [] : oldProbeRooms(store.root);
  const salt = /^[a-f0-9]{64}$/.test(saved?.salt ?? '') ? Buffer.from(saved.salt, 'hex') : randomBytes(32), hashes = {};
  for (const role of Object.keys(ACCOUNT_LANGUAGES)) {
    const secret = accounts[role];
    if (secret === undefined) continue;
    if (typeof secret !== 'string' || secret.length < 16) throw new Error('ADMIN_PASSWORD doit contenir au moins 16 caractères.');
    hashes[role] = scryptSync(secret, salt, 64);
  }
  if (!Object.keys(hashes).length) throw new Error('ADMIN_PASSWORD doit contenir au moins 16 caractères.');
  // An administrator's session only outlives a restart under the password it was opened with.
  const stamp = role => hashes[role] && fingerprint(hashes[role]);
  if (secure && !origin.startsWith('https://')) throw new Error('APP_ORIGIN doit utiliser HTTPS en production.');
  const app = express();
  const server = createServer(app);
  const sessions = new Map();
  app.disable('x-powered-by');
  if (trustProxy) app.set('trust proxy', 1);
  app.use(helmet({ contentSecurityPolicy: { directives: {
    defaultSrc: ["'self'"], scriptSrc: ["'self'"], styleSrc: ["'self'"], fontSrc: ["'self'"],
    mediaSrc: ["'self'", 'blob:', 'mediastream:'], workerSrc: ["'self'", 'blob:'],
    connectSrc: ["'self'", 'stun:'], upgradeInsecureRequests: secure ? [] : null,
  } }, strictTransportSecurity: secure ? undefined : false }));
  // Once the last state is written, nothing more may change: the next run would not know of it.
  let closing = false;
  app.use((req, res, next) => closing && !['GET', 'HEAD'].includes(req.method) ? res.status(503).set('Retry-After', '5').json({ error: 'Le serveur redémarre, réessayez dans un instant.' }) : next());
  const sessionFor = request => {
    const token = request.headers.cookie?.split(';').map(value => value.trim()).find(value => value.startsWith('sid='))?.slice(4);
    if (!token) return null;
    const key = fingerprint(token), session = sessions.get(key);
    if (!session) return null;
    if (session.expires <= Date.now()) { endSession(key); return null; }
    return session;
  };
  // Sessions are kept by the fingerprint of their cookie, in memory like on disk.
  let state = null;
  const endSession = key => { if (sessions.delete(key)) state?.touch(); };
  const isAllowedOrigin = (headerOrigin, request) => {
    if (headerOrigin === origin) return true;
    if (!secure && headerOrigin) {
      try {
        const u = new URL(headerOrigin);
        if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') return true;
        if (request?.headers?.host && u.host === request.headers.host) return true;
        if (u.hostname.endsWith('.loca.lt') || u.hostname.endsWith('.trycloudflare.com') || u.hostname.endsWith('.ngrok-free.app')) return true;
      } catch {}
    }
    return false;
  };
  app.use((req, res, next) => {
    req.session = sessionFor(req);
    // A non-JSON content type leaves req.body undefined; routes read it freely.
    req.body ??= {};
    if (req.path.startsWith('/api')) res.set('Cache-Control', 'no-store');
    if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && !isAllowedOrigin(req.headers.origin, req)) {
      return res.status(403).json({ error: 'Origine refusée.' });
    }
    next();
  });
  // Corps volumineux de l'API : le lot de télémétrie (400 événements de
  // 3800 caractères) et l'écriture des cues de sous-titres (un film entier
  // dépasse 32 Ko), quand le reste garde 32 Ko. Le grand parseur n'est monté
  // que sur ces deux routes, derrière leur garde d'accès : un appelant anonyme
  // n'obtient jamais l'analyse de 4 Mio. Il refuse aussi les corps compressés,
  // qu'aucun client n'envoie et dont quelques Kio se gonfleraient en 4 Mio.
  const jsonSmall = express.json({ limit: '32kb' });
  const jsonLarge = express.json({ limit: '4mb', inflate: false, verify: (req, res, buffer) => { req.bodyBytes = buffer.length; } });
  const LARGE_BODIES = [['POST', /^\/api\/rooms\/[^/]+\/telemetry$/], ['PUT', /^\/api\/movies\/[^/]+\/subtitles\/[^/]+\/cues$/]];
  app.use((req, res, next) => LARGE_BODIES.some(([method, route]) => req.method === method && route.test(req.path))
    ? next() : jsonSmall(req, res, next));
  const admin = (req, res, next) => req.session?.admin ? next() : next(fail(401, 'Connexion administrateur requise.'));
  const authenticated = (req, res, next) => req.session ? next() : next(fail(401, 'Rejoindre une room ou se connecter.'));
  const adminInScope = (session, room) => {
    if (!session?.admin || !room) return false;
    const scope = session.adminLanguages ?? ['fr', 'ko'];
    return (room.languages ?? ['fr', 'ko']).every(code => scope.includes(code));
  };
  const access = (req, room) => !!room && (adminInScope(req.session, room) || !!req.session?.rooms?.has(room.id));
  const getMovie = id => {
    const movie = store.movies.get(id);
    if (!movie) throw fail(404, 'Film introuvable.');
    return movie;
  };
  const jobs = createJobs({ getMovie, movieInUse: id => hub.movieInUse(id) });
  // Réglages opérationnels : les défauts viennent du registre (ou de l'env),
  // puis data/settings.json pose les valeurs sauvegardées par l'admin.
  const settings = createSettings({ env, saved: store.settings() });
  // Journal de télémétrie : les bornes sont relues à chaque usage, un changement
  // admin de rétention n'exige pas de redémarrage.
  const journal = createJournal({ root: store.root,
    days: () => settings.get('telemetryDays'), mb: () => settings.get('telemetryMb'),
    fileMb: () => settings.get('telemetryFileMb') });
  const ttlMs = () => settings.get('ttlHours') * 3600_000;
  const chunkBytes = () => settings.get('chunkMb') * 1024 ** 2;
  const subtitleBytes = () => settings.get('maxSubtitleMb') * 1024 ** 2;
  const applySettings = () => {
    hub.tune({ minBuffer: settings.get('minBuffer'), lowBuffer: settings.get('lowBuffer') });
  };
  const hub = createRoomHub({ origin, settings, sessionFor,
    sessionActive: session => !!session && session.expires > Date.now() && sessions.get(session.key) === session,
    canAccess: (session, room) => access({ session }, room),
    movieFor: id => publicMovie(getMovie(id)),
    moviePlayable: id => jobs.playable(store.movies.get(id)), voiceService, voiceTiming, journal, onChange: now => now ? state?.write() : state?.touch() });
  for (const { key, stamp: opened, rooms, ...session } of saved?.sessions ?? []) {
    if (!(session.expires > Date.now()) || (session.admin && opened !== stamp(session.adminRole))) continue;
    sessions.set(key, { ...session, key, rooms: new Set(rooms) });
  }
  // A séance comes back as long as its film is still playable.
  for (const room of saved?.rooms ?? []) {
    if (!(room.expires > Date.now()) || !jobs.playable(store.movies.get(room.movieId))) continue;
    try { hub.restore(room, { savedAt: saved.savedAt, sessionOf: key => sessions.get(key) }); }
    catch (error) { console.warn(`[state] séance ${String(room.id).slice(0, 8)} non restaurée : ${error.message}`); }
  }
  for (const { movieId, code, voice, webcam, languages } of oldRooms) {
    const movie = store.movies.get(movieId);
    try { if (jobs.playable(movie)) hub.create({ movieId, duration: movie.duration, code, probe: true, voice: voice === true, webcam: webcam === true, languages }); } catch { }
  }
  // Written from here on only: a restoration cut short must find the whole file again.
  state = createState(store.root, { probes: () => hub.save(() => null).filter(room => room.probe).map(({ code, movieId, voice, webcam, languages }) => ({ code, movieId, probe: true, voice, webcam, languages })), playing: () => hub.activity().playing > 0, collect: () => ({ salt: salt.toString('hex'),
    sessions: [...sessions].filter(([, session]) => session.expires > Date.now()).map(([key, { admin, adminRole, adminLanguages, rooms, expires }]) =>
      ({ key, admin, adminRole, adminLanguages, rooms: [...rooms], expires, ...(admin ? { stamp: stamp(adminRole) } : {}) })),
    rooms: hub.save(session => session.key) }) });
  state.write();
  const pruneSessions = () => {
    const now = Date.now();
    for (const [key, existing] of sessions) if (existing.expires <= now) endSession(key);
  };
  const cookie = (res, session) => {
    if (sessions.size >= maxSessions) {
      pruneSessions();
      while (sessions.size >= maxSessions) {
        let victim = null;
        for (const [key, existing] of sessions) {
          if (!existing.admin) { victim = key; break; }
        }
        if (victim === null) victim = sessions.keys().next().value;
        if (victim === undefined) break;
        endSession(victim);
      }
    }
    const token = randomBytes(32).toString('hex');
    session.key = fingerprint(token);
    sessions.set(session.key, session);
    state.write();
    res.cookie('sid', token, { httpOnly: true, sameSite: 'strict', secure, maxAge: ttlMs(), path: '/' });
  };
  const loginLimiter = rateLimit({ windowMs: 15 * 60_000, limit: () => settings.get('loginLimit'), standardHeaders: 'draft-8', legacyHeaders: false });
  const inviteLimiter = rateLimit({ windowMs: 60_000, limit: () => settings.get('inviteLimit'), standardHeaders: 'draft-8', legacyHeaders: false });
  app.get('/healthz', (req, res) => res.json({ ok: true }));
  // For the machine itself: a deployment asks, from inside the container, whether a film is on.
  // The proxy reaches the app from another address and always names who it speaks for.
  app.get('/api/activity', (req, res) => {
    const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) && !req.headers['x-forwarded-for'];
    if (!local) throw fail(404, 'Page introuvable.');
    res.json(hub.activity());
  });
  app.get('/api/session', (req, res) => res.json({ authenticated: !!req.session, admin: !!req.session?.admin, adminRole: req.session?.adminRole ?? null, adminLanguages: req.session?.adminLanguages ?? null }));
  app.post('/api/login', loginLimiter, async (req, res) => {
    const attempt = typeof req.body.password === 'string' && req.body.password.length <= 512 ? req.body.password : null;
    let role = null;
    if (attempt) {
      const derived = await scryptAsync(attempt, salt, 64);
      for (const candidate of Object.keys(hashes)) {
        const match = timingSafeEqual(hashes[candidate], derived);
        if (match && !role) role = candidate;
      }
    }
    if (!role) throw fail(401, 'Mot de passe incorrect.');
    if (req.session?.key) endSession(req.session.key);
    cookie(res, { admin: true, adminRole: role, adminLanguages: ACCOUNT_LANGUAGES[role], rooms: new Set(), expires: Date.now() + ttlMs() });
    res.json({ ok: true });
  });
  app.post('/api/logout', (req, res) => {
    if (req.session?.key) endSession(req.session.key);
    res.clearCookie('sid', { path: '/', httpOnly: true, sameSite: 'strict', secure }); res.json({ ok: true });
  });
  app.get('/api/movies', authenticated, (req, res) => res.json([...store.movies.values()]
    .filter(movie => req.session.admin || [...req.session.rooms].some(id => hub.get(id)?.movieId === movie.id)).map(movie => req.session.admin ? movie : publicMovie(movie))));
  app.get('/api/storage', admin, async (req, res) => {
    const disk = await statfs(store.root);
    res.json({ free: disk.bavail * disk.bsize, total: disk.blocks * disk.bsize });
  });
  app.post('/api/rooms', admin, (req, res) => {
    const movie = getMovie(req.body.movieId);
    if (!jobs.playable(movie)) throw fail(409, 'Film non préparé.');
    const room = hub.create({ movieId: movie.id, duration: movie.duration, code: req.body.code, probe: req.body.probe === true, voice: req.body.voice === true, webcam: req.body.webcam === true, languages: req.session?.adminLanguages ?? ['fr', 'ko'] });
    res.status(201).json({ id: room.id, code: room.code, link: `${origin}/#invite=${room.code}` });
  });
  app.get('/api/rooms', admin, (req, res) => {
    res.json(hub.list().filter(room => adminInScope(req.session, room)));
  });
  app.get('/api/settings', admin, (req, res) => res.json({ fields: settings.describe() }));
  app.patch('/api/settings', admin, (req, res) => {
    settings.update(req.body);
    applySettings();
    store.saveSettings(settings.overrides());
    res.json({ fields: settings.describe() });
  });
  app.post('/api/settings/reset', admin, (req, res) => {
    settings.reset();
    applySettings();
    store.saveSettings(settings.overrides());
    res.json({ fields: settings.describe() });
  });
  app.post('/api/join', inviteLimiter, (req, res) => {
    const room = hub.findByCode(req.body.code);
    if (!room) throw fail(404, 'Code invalide ou expiré.');
    if (!req.session?.rooms?.has(room.id) && hub.countSessions(room) >= (room.webcam ? 2 : settings.get('maxClients'))) {
      throw fail(409, room.webcam ? 'Séance complète (2 personnes maximum avec caméra).' : 'Séance complète.');
    }
    const session = req.session ?? { admin: false, rooms: new Set(), expires: Date.now() + ttlMs() };
    session.rooms.add(room.id);
    if (!req.session) cookie(res, session); else state.write();
    res.json({ id: room.id });
  });
  app.get('/api/rooms/:id', authenticated, (req, res) => {
    const room = hub.get(req.params.id);
    if (!access(req, room)) throw fail(404, 'Room introuvable.');
    // The clock of the room's deadlines: with it a newcomer knows where a playing
    // film is before opening a socket.
    res.json({ ...hub.state(room, { details: !!req.session?.admin }), serverNow: performance.now() });
  });
  app.delete('/api/rooms/:id', admin, (req, res) => {
    const room = hub.get(req.params.id);
    if (!adminInScope(req.session, room)) throw fail(404, 'Room introuvable.');
    hub.remove(req.params.id);
    telemetryFiles.delete(room.id);
    res.json({ ok: true });
  });
  app.post('/api/rooms/:id/movie', admin, (req, res) => {
    const room = hub.get(req.params.id);
    if (!adminInScope(req.session, room)) throw fail(404, 'Room introuvable.');
    const movie = getMovie(req.body.movieId);
    if (!jobs.playable(movie)) throw fail(409, 'Film non préparé.');
    hub.setMovie(room, movie); state.touch(); res.json({ ok: true });
  });
  // Télémétrie : chaque participant envoie ses événements, journalisés en
  // NDJSON sous data/telemetry/<code>-<membre>.ndjson pour analyse a posteriori.
  // Le membre doit être connu de la séance : un identifiant jamais connecté est
  // rejeté comme une room introuvable. L'écriture est tamponnée par le journal
  // et ne peut jamais échouer côté client.
  const telemetryFiles = new Map();
  const telemetryRoom = (req, res, next) => {
    req.room = hub.get(req.params.id);
    next(access(req, req.room) ? undefined : fail(404, 'Room introuvable.'));
  };
  // Débit par session, avant toute lecture du corps : un client légitime
  // envoie un lot de 256 Kio au plus toutes les 5 s, et quelques lots
  // d'affilée après une coupure. Le budget laisse passer un corps de 4 Mio
  // entier mais pas un flot continu qui remplirait le disque. Un corps sans
  // longueur déclarée est compté une fois lu.
  const telemetryBudgets = new WeakMap();
  const telemetryBudget = (req, res, next) => {
    const at = Date.now();
    let budget = telemetryBudgets.get(req.session);
    if (!budget || at - budget.since >= TELEMETRY_WINDOW_MS) telemetryBudgets.set(req.session, budget = { since: at, requests: 0, bytes: 0 });
    const declared = Number(req.headers['content-length']) || 0;
    if (budget.requests >= TELEMETRY_REQUESTS || budget.bytes + declared > TELEMETRY_BYTES) {
      res.set('Retry-After', String(Math.ceil((budget.since + TELEMETRY_WINDOW_MS - at) / 1000)));
      return next(fail(429, 'Trop de télémétrie, réessayer plus tard.'));
    }
    budget.requests++; budget.bytes += declared;
    req.telemetryBudget = budget;
    next();
  };
  app.post('/api/rooms/:id/telemetry', authenticated, telemetryRoom, telemetryBudget, jsonLarge, (req, res) => {
    const { room } = req;
    if (!req.headers['content-length']) req.telemetryBudget.bytes += req.bodyBytes ?? 0;
    const { memberId, events } = req.body;
    if (typeof memberId !== 'string' || !/^[a-f0-9-]{1,40}$/.test(memberId) ||
      !Array.isArray(events) || !events.length || events.length > 1000 ||
      events.some(event => !event || typeof event !== 'object' || !Number.isFinite(event.t) ||
        typeof event.type !== 'string' || event.type.length > 40 || JSON.stringify(event).length > 4000)) {
      throw fail(400, 'Commande invalide.');
    }
    // Un membre jamais vu, ou vu sous une autre session, est inconnu : un
    // invité ne parle pas au nom d'un autre participant.
    if (!hub.memberSeen(room.id, memberId) || hub.memberSession(room.id, memberId) !== req.session) throw fail(404, 'Room introuvable.');
    const base = `${room.code}-${memberId}`;
    let seen = telemetryFiles.get(room.id);
    if (!seen) telemetryFiles.set(room.id, seen = new Set());
    if (!seen.has(base)) { seen.add(base); console.log(`[room ${room.tag}] télémétrie → data/telemetry/${base}.ndjson`); }
    const at = Date.now();
    // L'horodatage et le membre du serveur passent en dernier : un événement
    // ne les réécrit pas. `room` reste au client quand il en porte un : c'est
    // le descripteur de séance de `caps` (docs/telemetry.md).
    journal.write(base, events.map(event => ({ room: room.code, ...event, at, member: memberId })));
    res.status(204).end();
  });
  const uploadPath = id => {
    if (!ID.test(id)) throw fail(404, 'Upload introuvable.');
    return path.join(store.root, 'uploads', id);
  };
  const uploadInfo = async id => {
    try {
      const info = JSON.parse(await readFile(path.join(uploadPath(id), 'upload.json'), 'utf8'));
      // Les envois ouverts avant le cliché de création gardent la taille courante.
      info.chunkSize ??= chunkBytes();
      return info;
    } catch (error) { if (error.code === 'ENOENT') throw fail(404, 'Upload introuvable.'); throw error; }
  };
  // Only directories are pending uploads; a stray file must not count toward the cap.
  const listUploads = async () => {
    try { return (await readdir(path.join(store.root, 'uploads'), { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name); }
    catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  };
  let uploadCreateChain = Promise.resolve();
  const serializeUpload = fn => {
    const next = uploadCreateChain.then(fn, fn);
    uploadCreateChain = next.catch(() => {});
    return next;
  };
  app.post('/api/uploads', admin, async (req, res) => {
    const { size, name, fingerprint } = req.body;
    const { kind = 'movie', movieId, label = name, language = 'und' } = req.body;
    if (!['movie', 'subtitle'].includes(kind)) throw fail(400, 'Fichier invalide.');
    if (kind !== 'movie') {
      const movie = jobs.idle(movieId);
      if ((movie.externalTracks?.length ?? 0) >= settings.get('maxExternalTracks')) throw fail(400, 'Trop de fichiers ajoutés.');
      if (typeof label !== 'string' || !label.trim() || label.length > 100 || !/^[a-z]{2,3}$/.test(language)) throw fail(400, 'Nom ou langue invalide.');
      if (!SUBTITLE_EXT.test(name) || size > subtitleBytes()) throw fail(400, SUBTITLE_EXT_MESSAGE(settings.get('maxSubtitleMb')));
    }
    if (!Number.isSafeInteger(size) || size <= 0 || size > settings.get('maxMovieGb') * 1024 ** 3 || typeof name !== 'string' || name.length > 250) throw fail(400, `Fichier invalide (maximum ${settings.get('maxMovieGb')} Go).`);
    if (fingerprint !== undefined && (typeof fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(fingerprint))) throw fail(400, 'Empreinte invalide.');
    // Serialize pending cap and disk checks so concurrent requests cannot overshoot either bound.
    const info = await serializeUpload(async () => {
      const pendingIds = await listUploads();
      if (pendingIds.length >= settings.get('maxPending')) throw fail(409, 'Terminer ou supprimer les uploads précédents.');
      const disk = await statfs(store.root);
      let pendingRequired = 0;
      for (const pendingId of pendingIds) {
        try {
          const existing = await uploadInfo(pendingId);
          const written = await stat(path.join(uploadPath(pendingId), 'source')).then(entry => entry.size, () => 0);
          pendingRequired += Math.max(0, existing.size * 2.2 - written);
        } catch {}
      }
      if (disk.bavail * disk.bsize < pendingRequired + size * 2.2) throw fail(409, 'Espace disque insuffisant pour l’original et sa préparation.');
      const id = randomUUID(); await mkdir(uploadPath(id));
      const created = { id, name, size, fingerprint, kind, movieId, label, language, chunkSize: chunkBytes(), createdAt: Date.now() };
      // An interrupted creation must not leave a directory the cap would count forever.
      try {
        await writeFile(path.join(uploadPath(id), 'upload.json'), JSON.stringify(created));
        await writeFile(path.join(uploadPath(id), 'source'), '');
      } catch (error) { await rm(uploadPath(id), { recursive: true, force: true }); throw error; }
      return created;
    });
    res.status(201).json({ ...info, offset: 0 });
  });
  app.get('/api/uploads', admin, async (req, res) => {
    const result = [];
    for (const id of await listUploads()) {
      try { result.push({ ...await uploadInfo(id), offset: (await stat(path.join(uploadPath(id), 'source'))).size }); }
      catch (error) {
        // An upload may have just been finalized; anything else is a real corruption.
        if (error.status !== 404 && error.code !== 'ENOENT') throw error;
      }
    }
    res.json(result);
  });
  app.get('/api/uploads/:id', admin, async (req, res) => res.json({ ...await uploadInfo(req.params.id),
    offset: (await stat(path.join(uploadPath(req.params.id), 'source'))).size }));
  app.put('/api/uploads/:id', admin, express.raw({ type: 'application/octet-stream', limit: FIELDS.chunkMb.max * 1024 ** 2 }), async (req, res) => {
    const id = req.params.id;
    const release = jobs.claimUpload(id);
    try {
      const info = await uploadInfo(id), file = path.join(uploadPath(id), 'source');
      const offset = (await stat(file)).size;
      if (!Buffer.isBuffer(req.body) || !req.body.length || offset + req.body.length > info.size) throw fail(400, 'Bloc invalide.');
      if (Number(req.headers['upload-offset']) !== offset) return res.status(409).json({ error: 'Reprendre à la position courante.', offset });
      await writeFile(file, req.body, { flag: 'a' });
      res.json({ offset: offset + req.body.length });
    } finally { release(); }
  });
  app.delete('/api/uploads/:id', admin, async (req, res) => {
    const release = jobs.claimUpload(req.params.id);
    try { await rm(uploadPath(req.params.id), { recursive: true, force: true }); res.json({ ok: true }); }
    finally { release(); }
  });
  app.post('/api/uploads/:id/complete', admin, async (req, res) => {
    const id = req.params.id;
    const release = jobs.claimImport(id);
    try {
      const info = await uploadInfo(id), source = path.join(uploadPath(id), 'source');
      if ((await stat(source)).size !== info.size) throw fail(409, 'Upload incomplet.');
      if (info.kind && info.kind !== 'movie') {
        const movie = jobs.idle(info.movieId);
        // Stored files carry no extension and may use a legacy charset: normalize to UTF-8 first.
        await writeFile(source, decodeSubtitleText(await readFile(source)));
        const formats = SUBTITLE_FORMATS[path.extname(info.name).slice(1).toLowerCase()] ?? [];
        const found = await subtitleFileFormat(source, formats);
        if (!found) throw fail(400, 'Ce fichier ne contient aucune piste utilisable.');
        const filename = `external_${id}`;
        await rename(source, path.join(store.directory(movie.id), filename));
        movie.externalTracks ??= [];
        movie.externalTracks.push({ id, kind: info.kind, filename, label: info.label, language: info.language,
          format: found.format ?? undefined, index: found.format ? 0 : 's:0' });
        // A file queued for the next preparation must not unserve a working one.
        if (movie.status !== 'ready') movie.status = 'uploaded';
        store.save(movie); await rm(uploadPath(id), { recursive: true, force: true });
        res.json(movie); return;
      }
      const movie = { id, title: cleanTitle(info.name), status: 'probing', originalBytes: info.size };
      store.save(movie);
      await rename(source, path.join(store.directory(id), 'source'));
      await rm(uploadPath(id), { recursive: true, force: true });
      await reprobeMovie(store, movie);
      store.save(movie); res.json(movie);
    } finally { release(); }
  });
  // Un travail lourd sur un film : la sauvegarde qui l'ouvre ou le referme peut
  // échouer (disque plein, droits). Le verrou est toujours rendu et un film
  // dont le travail n'a pas démarré garde son statut ; une sauvegarde finale
  // perdue est journalisée, movie.json reprendra au prochain enregistrement
  // (un statut resté « en cours » sur le disque est marqué en échec au
  // redémarrage).
  const startJob = (movie, status, claim) => {
    const previous = { status: movie.status, error: movie.error };
    const done = claim();
    try { movie.status = status; movie.error = null; store.save(movie); }
    catch (error) { Object.assign(movie, previous); done(); throw error; }
    return done;
  };
  // The versions a preparation left behind, while they are being erased.
  let erasing = Promise.resolve();
  const finishJob = (movie, done) => {
    try { store.save(movie); return true; }
    catch (error) { console.error(`[movie ${movie.id.slice(0, 8)}] enregistrement impossible : ${error.message}`); return false; }
    finally { done(); }
  };
  app.post('/api/movies/:id/probe', admin, async (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (movie.status === 'ready') throw fail(409, 'Analyse indisponible.');
    const done = startJob(movie, 'probing', () => jobs.claimHeavy('Analyse indisponible.'));
    res.status(202).json({ ok: true });
    try { await reprobeMovie(store, movie); }
    finally { finishJob(movie, done); }
  });
  app.post('/api/movies/:id/prepare', admin, async (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (jobs.heavyBusy()) throw fail(409, 'Un import est déjà en cours.');
    if (req.body.names !== undefined) {
      if (typeof req.body.names !== 'object' || req.body.names === null) throw fail(400, 'Noms de pistes invalides.');
      movie.trackNames = { audio: trackNames(req.body.names.audio), subtitles: trackNames(req.body.names.subtitles) };
    }
    const done = startJob(movie, 'processing', () => jobs.claimHeavy());
    res.status(202).json({ ok: true });
    let old = [], saved = false;
    try {
      movie.progress = { stage: 'analysis', percent: 0 }; store.save(movie);
      let lastProgress = 0;
      const audio = req.body.audio ?? (movie.audio ?? []).map(track => track.index);
      const subtitles = req.body.subtitles ?? previousSubtitles(movie);
      // The room they still take would be counted as missing.
      await erasing;
      Object.assign(movie, await prepareMovie(store, movie, audio, subtitles, {
        // The second core belongs to the film somebody is watching.
        threads: hub.activity().playing ? 1 : settings.get('encodeThreads'), segmentSeconds: settings.get('segmentSeconds'),
        onProgress(progress) {
          movie.progress = progress;
          if (Date.now() - lastProgress > 1000) { store.save(movie); lastProgress = Date.now(); }
        },
      }));
      // Listed while the job still holds the film, erased once it is ready.
      old = (await readdir(store.directory(movie.id), { withFileTypes: true }))
        .filter(entry => entry.isDirectory() && ID.test(entry.name) && entry.name !== movie.generation).map(entry => path.join(store.directory(movie.id), entry.name));
      movie.status = 'ready';
      const keptTracks = new Set((movie.subtitles ?? []).map(track => `${movie.id}:${track.id}`));
      for (const key of timingAnalyses.keys()) {
        if (key.startsWith(`${movie.id}:`) && !keptTracks.has(key)) timingAnalyses.delete(key);
      }
    } catch (error) {
      // A failed run never replaces a working one: a previous generation keeps playing.
      const servable = movie.generation && await stat(path.join(store.directory(movie.id), movie.generation)).then(() => true, () => false);
      movie.status = servable ? 'ready' : 'failed'; movie.error = error.message;
      console.error(`[movie ${movie.id.slice(0, 8)}] préparation en échec : ${error.message}`);
    }
    // Ready and free at the same instant: what is asked of a film shown as ready is not refused.
    finally { delete movie.progress; saved = finishJob(movie, done); }
    // No viewer can reference a previous generation by now. They only go once the film on disk names
    // the new one: a restart in between must find it.
    if (saved) erasing = Promise.all(old.map(folder => rm(folder, { recursive: true, force: true }).catch(error => console.warn(`[movie ${movie.id.slice(0, 8)}] ancienne version non effacée : ${error.message}`))));
  });
  app.patch('/api/movies/:id', admin, (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (typeof req.body.title !== 'string' || !req.body.title.trim() || req.body.title.length > 150) throw fail(400, 'Titre invalide.');
    movie.title = req.body.title.trim(); store.save(movie); res.json(movie);
  });
  app.delete('/api/movies/:id', admin, async (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (hub.movieAssigned(movie.id)) throw fail(409, 'Fermer les rooms de ce film avant suppression.');
    const release = jobs.claimMovie(movie.id);
    try {
      await rm(store.directory(movie.id), { recursive: true, force: true });
      store.movies.delete(movie.id);
      purgeTiming(movie.id);
      res.json({ ok: true });
    }
    finally { release(); }
  });
  app.post('/api/movies/:id/subtitles', admin, express.raw({ type: 'text/plain', limit: FIELDS.maxSubtitleMb.max * 1024 ** 2 }), async (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (movie.status !== 'ready' || jobs.heavyBusy()) throw fail(409, 'Film indisponible.');
    if (!Buffer.isBuffer(req.body) || !req.body.length) throw fail(400, 'Sous-titre vide.');
    if (req.body.length > subtitleBytes()) throw fail(400, SUBTITLE_EXT_MESSAGE(settings.get('maxSubtitleMb')));
    if (req.query.name !== undefined && (typeof req.query.name !== 'string' || !SUBTITLE_EXT.test(req.query.name))) throw fail(400, SUBTITLE_EXT_MESSAGE(settings.get('maxSubtitleMb')));
    const release = jobs.claimEdit(movie);
    const directory = path.join(store.directory(movie.id), movie.generation);
    const input = path.join(directory, 'subtitle-input');
    try {
      await writeFile(input, decodeSubtitleText(req.body));
      const formats = req.query.name ? SUBTITLE_FORMATS[path.extname(req.query.name).slice(1).toLowerCase()] ?? [] : [];
      let track;
      for (const format of [...formats, undefined]) {
        try {
          track = await addSubtitle(directory, input, { label: req.query.label || 'Subtitles',
            language: req.query.language || 'und', duration: movie.duration, format });
          break;
        } catch { }
      }
      if (!track) throw fail(400, 'Ce fichier ne contient aucune piste utilisable.');
      track.external = true;
      movie.subtitles.push(track); await writeMaster(directory, movie.audio, movie.subtitles, movie.renditions); store.save(movie);
      res.json(movie);
    } finally { await unlink(input).catch(() => {}); release(); }
  });
  app.delete('/api/movies/:id/subtitles/:track', admin, async (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (jobs.heavyBusy()) throw fail(409, 'Un import est déjà en cours.');
    const track = movie.subtitles?.find(item => item.id === req.params.track);
    if (!track) throw fail(404, 'Piste introuvable.');
    const release = jobs.claimMovie(movie.id);
    try {
      const subtitles = movie.subtitles.filter(item => item !== track);
      const directory = path.join(store.directory(movie.id), movie.generation);
      await writeMaster(directory, movie.audio, subtitles, movie.renditions);
      movie.subtitles = subtitles; store.save(movie);
      purgeTiming(movie.id, track.id);
      await unlink(path.join(directory, track.filename)); await unlink(path.join(directory, `sub_${track.id}.m3u8`));
      await rm(path.join(directory, `sub_${track.id}.original.vtt`), { force: true });
      for (const rendition of movie.renditions ?? []) {
        for (const ext of ['vtt', 'm3u8']) await rm(path.join(directory, `sub_${track.id}_${rendition.id}.${ext}`), { force: true });
      }
      res.json(movie);
    } finally { release(); }
  });
  // Le .vtt est la seule source de vérité du timing : rien à persister dans
  // movie.json. Une séance ouverte sur ce film n'est pas bloquée — ses clients
  // verront le nouveau timing à la revalidation de l'ETag (taille+mtime).
  const timingTrack = (movie, id) => {
    const track = movie.subtitles?.find(item => item.id === id);
    if (!track?.external) throw fail(404, 'Piste introuvable.');
    const codec = track.codec ?? movie.probe?.subtitles?.find(item => item.index === track.index)?.codec;
    if (IMAGE_SUBTITLE_CODECS.includes(codec)) throw fail(400, 'Ce format de sous-titres ne contient pas de texte.');
    return track;
  };
  app.get('/api/movies/:id/subtitles/:track/cues', admin, async (req, res) => {
    const movie = getMovie(req.params.id);
    if (movie.status !== 'ready') throw fail(409, 'Film non préparé.');
    const track = timingTrack(movie, req.params.track);
    const directory = path.join(store.directory(movie.id), movie.generation);
    const cues = await readSubtitleCues(directory, track);
    const origin = await readSubtitleOrigin(directory, track);
    res.json({ duration: movie.duration, cues, shift: shiftSummary(cues, origin),
      origin: origin?.map(({ start, end }) => ({ start, end })) ?? null });
  });
  app.put('/api/movies/:id/subtitles/:track/cues', admin, jsonLarge, async (req, res) => {
    const movie = getMovie(req.params.id);
    if (movie.status !== 'ready' || jobs.heavyBusy()) throw fail(409, 'Film indisponible.');
    const track = timingTrack(movie, req.params.track);
    const cues = req.body.cues;
    // Only malformed data is refused. A real file can hold thousands of lines, long ones, or some
    // past the end of the film: the editor sends them back as it read them. The body limit bounds the rest.
    const valid = Array.isArray(cues) && cues.every(cue =>
      cue && typeof cue === 'object' &&
      Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.start >= 0 &&
      typeof cue.text === 'string' &&
      (cue.settings === undefined || (typeof cue.settings === 'string' && cue.settings.length <= 200)));
    if (!valid) throw fail(400, 'Timing de sous-titres invalide.');
    const release = jobs.claimEdit(movie);
    try {
      const directory = path.join(store.directory(movie.id), movie.generation);
      const clean = clampCues(cues, movie.duration);
      await writeSubtitleCues(directory, track, movie.renditions, clean);
      res.json({ cues: clean });
    } finally { release(); }
  });
  // Retour au timing d'origine : la copie figée à l'import réécrit le .vtt de
  // travail verbatim — les retouches, enregistrées ou en brouillon, sont
  // perdues ; le client le confirme avant d'appeler.
  app.post('/api/movies/:id/subtitles/:track/cues/reset', admin, async (req, res) => {
    const movie = getMovie(req.params.id);
    if (movie.status !== 'ready' || jobs.heavyBusy()) throw fail(409, 'Film indisponible.');
    const track = timingTrack(movie, req.params.track);
    const release = jobs.claimEdit(movie);
    try {
      const directory = path.join(store.directory(movie.id), movie.generation);
      const text = await readFile(path.join(directory, `sub_${track.id}.original.vtt`), 'utf8').catch(() => null);
      if (text === null) throw fail(409, 'Aucune copie d’origine conservée pour cette piste.');
      await writeSubtitleText(directory, track, movie.renditions, text);
      const cues = parseVtt(text);
      res.json({ cues, shift: shiftSummary(cues, cues) });
    } finally { release(); }
  });
  // Recalage automatique : la mesure (ffmpeg + VAD neuronal) est un gros
  // travail lancé en tâche de fond, le client sonde l'état sur la même URL.
  // Un décalage introuvable (pas de parole, trop peu de répliques) est un
  // résultat honnête, pas une erreur — et un résultat resté « done » reste
  // consultable à la réouverture de la boîte.
  const timingAnalyses = new Map();
  const purgeTiming = (movieId, trackId) => {
    if (trackId) timingAnalyses.delete(`${movieId}:${trackId}`);
    else for (const key of timingAnalyses.keys()) if (key.startsWith(`${movieId}:`)) timingAnalyses.delete(key);
  };
  app.post('/api/movies/:id/subtitles/:track/auto-timing', admin, async (req, res) => {
    const movie = getMovie(req.params.id);
    if (movie.status !== 'ready') throw fail(409, 'Film non préparé.');
    const track = timingTrack(movie, req.params.track);
    const key = `${movie.id}:${track.id}`;
    const current = timingAnalyses.get(key);
    if (current?.state === 'running') return res.status(202).json(current);
    const done = jobs.claimHeavy('Une analyse de timing est déjà en cours.');
    const entry = { state: 'running', startedAt: Date.now() };
    timingAnalyses.set(key, entry);
    res.status(202).json(entry);
    const directory = path.join(store.directory(movie.id), movie.generation);
    const audioIndex = movie.audio?.[0]?.index ?? 0;
    (async () => {
      try {
        const mask = await speechMask(path.join(store.directory(movie.id), 'source'),
          { index: audioIndex, cache: path.join(directory, `speech_${audioIndex}.json`) });
        const cues = await readSubtitleCues(directory, track);
        const result = await findOffsetInWorker({ cues, speech: mask.intervals, duration: movie.duration });
        Object.assign(entry, { state: 'done', result: { ...result, speechRatio: mask.speechRatio, audioMinutes: +(mask.duration / 60).toFixed(1) } });
      } catch (error) {
        Object.assign(entry, { state: 'error', error: error.message });
      } finally { done(); }
    })();
  });
  app.get('/api/movies/:id/subtitles/:track/auto-timing', admin, (req, res) => {
    const movie = getMovie(req.params.id);
    const track = timingTrack(movie, req.params.track);
    res.json(timingAnalyses.get(`${movie.id}:${track.id}`) ?? { state: 'idle' });
  });
  app.delete('/api/movies/:id/external/:track', admin, async (req, res) => {
    const movie = jobs.idle(req.params.id);
    if (jobs.heavyBusy()) throw fail(409, 'Un import est déjà en cours.');
    const track = movie.externalTracks?.find(item => item.id === req.params.track);
    if (!track) throw fail(404, 'Piste introuvable.');
    const release = jobs.claimMovie(movie.id);
    try {
      movie.externalTracks = movie.externalTracks.filter(item => item !== track);
      await unlink(path.join(store.directory(movie.id), track.filename)).catch(() => {});
      store.save(movie); res.json(movie);
    } finally { release(); }
  });
  app.get('/media/:id/:file', authenticated, async (req, res, next) => {
    // TCP_NODELAY : pas de latence Nagle sur le flux des segments vidéo.
    req.socket?.setNoDelay?.(true);
    req.socket?.setKeepAlive?.(true, 1000);
    const movie = getMovie(req.params.id);
    if (!req.session.admin && ![...req.session.rooms].some(id => hub.get(id)?.movieId === movie.id)) throw fail(403, 'Accès au film refusé.');
    if (movie.status !== 'ready' || !/^(master(?:_original|_compatible)?|stream_\d+|sub_[a-f0-9-]+(?:_original|_compatible)?)\.m3u8$|^(init_\d+\.mp4|segment_\d+_\d+\.m4s|sub_[a-f0-9-]+(?:_original|_compatible)?\.vtt|segments\.json)$/.test(req.params.file)) throw fail(404, 'Média introuvable.');
    res.set('Cache-Control', 'private, no-store');
    const ext = path.extname(req.params.file);
    const directory = path.join(store.directory(movie.id), movie.generation);
    if (ext === '.m4s' || ext === '.mp4' || ext === '.vtt' || ext === '.json') {
      // Incident : une réparation in-place a réécrit les octets de segments
      // déjà publiés sans changer de génération ; l'ETag de génération validait
      // encore et les navigateurs rejouaient leur copie périmée (304, ~300
      // octets pour un segment de 20 Mo). L'ETag porte donc taille + mtime du
      // fichier servi et les bytes revalident à chaque requête (no-cache) :
      // le corps vient toujours du cache local quand le fichier n'a pas bougé.
      // Fichier absent : forme courte et sendFile produit le 404.
      const info = await stat(path.join(directory, req.params.file)).catch(() => null);
      const tag = info ? `${movie.generation}-${info.size}-${Math.trunc(info.mtimeMs)}` : movie.generation;
      res.set('Cache-Control', 'private, no-cache');
      res.set('ETag', `"${tag}-${req.params.file}"`);
    }
    res.type(({ '.m3u8': 'application/vnd.apple.mpegurl', '.m4s': 'video/mp4', '.vtt': 'text/vtt', '.mp4': 'video/mp4', '.json': 'application/json' })[ext]);
    const started = Date.now();
    res.sendFile(req.params.file, { root: directory }, error => {
      // Une ligne par requête seulement (LOG_MEDIA=1), jamais par byte.
      if (process.env.LOG_MEDIA === '1') {
        const owners = hub.list().filter(item => item.movieId === movie.id);
        const code = owners.length === 1 ? owners[0].code : null;
        journal.write(code ? `${code}-server` : 'server', [{ at: Date.now(), ...(code ? { room: code } : {}),
          type: 'media', file: req.params.file, status: res.statusCode,
          bytes: Number(res.getHeader('content-length')) || 0,
          ms: Date.now() - started, cache: res.statusCode === 304 }]);
      }
      if (error && !req.aborted && !['ECONNABORTED', 'ECONNRESET', 'EPIPE'].includes(error.code)) {
        if (error.status !== 404) return next(error);
        // The file system's own message carries the full path of the data directory.
        res.removeHeader('ETag');
        next(fail(404, 'Média introuvable.'));
      }
    });
  });
  // Served relative to a root: an absolute path with a dot folder anywhere in it is a 404 for sendFile.
  app.get('/vendor/hls.js', (req, res) => res.sendFile('hls.min.js', { root: path.join(ROOT, 'node_modules/hls.js/dist'), maxAge: '1d' }));
  app.get('/admin', (req, res) => res.sendFile('index.html', { root: path.join(ROOT, 'public') }));
  for (const [file, source] of [['plyr.js', 'plyr.min.js'], ['plyr.css', 'plyr.css'], ['plyr.svg', 'plyr.svg']]) app.get(`/vendor/${file}`, (req, res) =>
    res.sendFile(source, { root: path.join(ROOT, 'node_modules/plyr/dist'), maxAge: '1d' }));
  app.use('/fonts', express.static(path.join(ROOT, 'public/fonts'), { maxAge: '30d' }));
  app.use(express.static(path.join(ROOT, 'public')));
  app.use((req, res) => res.status(404).json({ error: 'Page introuvable.' }));
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (!error.status || error.status >= 500) {
      console.error(error.message);
      // Une erreur serveur sur une route de séance rejoint le journal de la room.
      const room = /^\/api\/rooms\/([a-f0-9-]{36})/.exec(req.path)?.[1];
      const found = room && hub.get(room);
      if (found) journal.write(`${found.code}-server`, [{ at: Date.now(), room: found.code,
        type: 'error', method: req.method, path: req.path,
        status: error.status || 500, error: error.message }]);
    }
    // The message of a 5xx is a raw system error, paths included: it stays in the logs.
    res.status(error.status || 500).type('json').json({ error: error.status < 500 ? error.message : 'Erreur serveur. Consulter les journaux.' });
  });

  hub.attach(server);
  // Rétention des journaux : au démarrage puis toutes les heures. L'échec d'un
  // nettoyage ne doit jamais empêcher le serveur de tourner.
  journal.prune().catch(() => {});
  const pruner = setInterval(() => journal.prune().catch(() => {}), 3600_000);
  // Whether this server ever keeps the séances waiting: how late its event loop ran, each
  // minute, in the journal of the rooms in use. The histogram counts its own period in.
  const loop = monitorEventLoopDelay({ resolution: LOOP_RESOLUTION_MS });
  loop.enable();
  const loopTimer = setInterval(() => {
    const late = value => Math.max(0, Math.round(value / 1e6 - LOOP_RESOLUTION_MS));
    hub.note({ type: 'loop', p50: late(loop.percentile(50)), p99: late(loop.percentile(99)), max: late(loop.max) });
    loop.reset();
  }, LOOP_EVERY_MS);
  const cleaner = setInterval(() => {
    pruneSessions();
    for (const roomId of telemetryFiles.keys()) if (!hub.get(roomId)) telemetryFiles.delete(roomId);
  }, 10_000);
  // The order matters: what the closing sockets do to the rooms must not be written, and a
  // viewer in the middle of a 35 MB segment must not hold the restart until its end.
  const close = async () => {
    closing = true; state.seal();
    clearInterval(cleaner); clearInterval(pruner); clearInterval(loopTimer); loop.disable();
    await hub.close();
    const drop = setTimeout(() => server.closeAllConnections(), DRAIN_MS);
    await new Promise(resolve => server.close(resolve));
    clearTimeout(drop);
    await journal.close();
  };
  return { app, server, store, hub, journal, close };
}
