import { ColorRenderer, colorNeedsRenderer, nativeHdrPipeline } from './color-renderer.js';
import { codecPlayable, createBackend, supportsMime } from './backends.js';
import { isTv } from './device.js';
import { forecast, worthWaiting } from './forecast.js';
import { INTERNAL_EVENT_MS, SEEK_SETTLE_MS, HEAD_GAP, SPEED_CHECK_MS, speedObeyed, aimLead, selfCaused, roomTarget, decide, playableSpan, readyBlockers, canBegin, subtitleFontSize, shownSubtitleTrack, reviveSubtitleCues } from './sync-core.js';

// A socket not seen empty for this long is frozen: reports wait for it to drain.
const SOCKET_STALL_MS = 1000;
// The film loads before its viewer joins: a paused room waits for a newcomer, and one that
// plays would leave it behind. It is loaded from a point ahead of a room that plays, in seconds: what plays
// while the first segments travel would be downloaded for nothing. A distant server
// needs more of it, and the newcomer sits it out, hence the ceiling.
const ENTRY_LEAD_MAX = 5;
const entryLead = rtt => Math.min(ENTRY_LEAD_MAX, rtt / 20);
// The room keeps playing while the socket opens: loaded beyond `minBuffer`, in seconds.
const ENTRY_MARGIN = 1;
// Longest a newcomer waits for that once named, in milliseconds. Then the room waits
// for the rest. Measured 280 ms away: up to 5 s the newcomer starts no later than by
// joining at once, and past it the room gains nothing more (docs/playback.md).
const ENTRY_CAP_MS = 5000;
// Loaded beyond `minBuffer` behind the name dialog, in seconds: enough to follow the room.
const ENTRY_BUFFER = 12;
// A seek still unfinished this long after it landed on film already received is lost: WebKit
// drops one aimed at the last pictures it holds, and the whole room then waits for that member.
const SEEK_LOST_MS = 3000;
// Longest a hidden tab stays quiet while messages reach it.
const HIDDEN_EVERY_MS = 500;
// A socket that says nothing for this long is replaced, whatever it looks like: a dead network
// closes nothing, and the page would wait for an event that may never come. An opening that
// takes longer than the second delay is given up, and retried like any other.
const REPLACE_AFTER_MS = 4000, CONNECT_MAX_MS = 5000;
// How long a command waits for the room's answer before the film is put back in step.
const ASKED_MS = 3000;
// Longest the room is told that a change of language explains a short buffer.
const SWITCHING_MS = 5000;
// Left alone on the name dialog, the film stops following the room after this long.
const ENTRY_IDLE_MS = 120_000;
// How often the rest of the film is played out in advance (see forecast.js), and how long a map
// of it that did not come is left alone.
const FORECAST_MS = 2000, MAP_RETRY_MS = 15_000;
// How long ago this page was at the end of its film for a stop of the room to be its doing.
const LEAN_MS = 2500;
// Stops somebody asked for, or that say nothing of the film in hand. After an outage, a shortage
// reads `stale-report` or `resume`.
const ASKED_FOR = ['play', 'pause', 'seek', 'join', 'leave', 'load', 'end'];

export class Clock {
  constructor() { this.samples = []; }
  sample(sentAt, receivedAt, serverNow) {
    const rtt = receivedAt - sentAt;
    if (!Number.isFinite(rtt) || rtt < 0 || rtt > 2500) return;
    this.samples.push({ rtt, offset: serverNow - (sentAt + receivedAt) / 2, at: receivedAt });
    this.samples = this.samples.filter(sample => receivedAt - sample.at < 20_000).slice(-20);
  }
  get best() { return this.samples.reduce((best, sample) => !best || sample.rtt < best.rtt ? sample : best, null); }
  get offset() { return this.best?.offset ?? 0; }
  // The slowest of the last three round trips: what the link does now, not at its best.
  get worst() { return Math.max(...this.samples.slice(-3).map(sample => sample.rtt)); }
  get ready() { return this.samples.length >= 3 && this.best.rtt < 1200; }
}

export const timeRanges = buffered => Array.from({ length: buffered?.length ?? 0 }, (_, i) => [buffered.start(i), buffered.end(i)]);

// How far the element can play from where it stands, gaps of a few pictures
// included (see playableSpan): the playhead itself may sit inside one.
export function bufferEnd(video) {
  return playableSpan(timeRanges(video.buffered), video.currentTime)?.end ?? video.currentTime;
}

export class SyncPlayer {
  constructor({ video, roomId, name = '', forceShader = false, onStatus, onState, onTracks, onActivation, onVoice, onWebcam, onLink, held = false }) {
    Object.assign(this, { video, roomId, forceShader, onStatus, onState, onTracks, onActivation, onVoice, onWebcam, onLink });
    this.offset = 0; this.audioChoice = 0; this.subtitleChoice = -1;
    // WebVTT's floor for the cue line: the value positionSubtitles keeps while the
    // controls are hidden, so a cue stamped before the first measurement still lands
    // above the control bar instead of on the frame's last line.
    this.subtitleLine = 84;
    this.name = name;
    // This page's place in the room, which outlives its connections. Kept in memory only: a
    // duplicated tab would copy it from sessionStorage and fight for it. No randomUUID on old TVs.
    this.seat = Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
    this.clock = new Clock(); this.sequence = 0; this.activated = false; this.disposed = false;
    this.lastMessage = 0; this.lastEpoch = -1; this.internalUntil = 0; this.pendingPauses = 0; this.pendingPlays = 0;
    this.waitingAt = null; this.stallAt = null;
    this.rateWorks = true; this.holdUntil = null;
    // A clock measured on a new connection takes over once it is as good as the one in use.
    this.nextClock = null; this.bootId = null; this.clockBoot = null; this.protocol = 1; this.restarted = false; this.heldState = null;
    this.aim = null; this.asked = null; this.switchingUntil = 0;
    // What is expected of the film on this link, and whether this page stopped the room for want of film.
    this.forecast = null; this.forecastAt = -Infinity; this.short = false; this.gathering = false; this.leanAt = -Infinity;
    this.retries = 0; this.listeners = []; this.observers = [];
    // Defaults until the room publishes its sync policy in welcome.
    this.sync = { minBuffer: 8, lowBuffer: 3, tickMs: 200, startDelay: 1000 };
    this.silenceMs = 1500; this.bufferSeconds = 30; this.reportEveryMs = 200;
    // The element says it has nothing to show. The report decides whether the room must know.
    this.listen(video, 'waiting', () => { this.waitingAt = video.currentTime; this.speed = null; if (this.state?.phase === 'playing' && this.serverTime() >= this.state.startsAt) this.report(); });
    for (const event of ['playing', 'emptied']) this.listen(video, event, () => { this.waitingAt = null; });
    this.listen(video, 'canplay', () => {
      this.recovering = false;
      this.autoActivate();
    });
    this.listen(video, 'loadedmetadata', () => { this.applyTrackChoices(); this.tracks(); this.positionSubtitles(); });
    this.listen(video, 'loadeddata', () => { this.decoded = true; this.follow(); });
    this.listen(video, 'emptied', () => { this.decoded = false; });
    this.listen(video, 'seeked', () => this.reportSoon());
    this.listen(video.textTracks, 'addtrack', event => {
      this.listen(event.track, 'cuechange', () => this.onSubtitleCueChange(event.track));
      this.positionSubtitles();
    });
    this.listen(video.textTracks, 'change', () => this.positionSubtitles());
    // Les transitions d'interface arrivent en rafale au play/pause : le mesurage
    // (getBoundingClientRect) est coalescé sur un seul rAF pour éviter un Forced
    // Synchronous Layout pendant que le décodeur démarre.
    for (const event of ['controlsshown', 'controlshidden']) this.listen(video, event, () => this.scheduleSubtitles());
    // The element box tracks window resizes, fullscreen and orientation changes:
    // observing it keeps the glyph size glued to the picture with no skipped frame.
    this.subtitleObserver = new ResizeObserver(() => this.positionSubtitles());
    this.subtitleObserver.observe(video);
    this.listen(document, 'fullscreenchange', () => this.positionSubtitles());
    this.listen(document, 'webkitfullscreenchange', () => this.positionSubtitles());
    // iOS native fullscreen moves the video into a system layer: the layout box
    // does not change and document fullscreenchange never fires, so its own
    // events drive the refresh, with a second pass once the layout settles.
    const refreshSubtitles = () => { this.positionSubtitles(); requestAnimationFrame(() => this.positionSubtitles()); };
    for (const event of ['webkitbeginfullscreen', 'webkitendfullscreen', 'webkitpresentationmodechanged']) this.listen(video, event, refreshSubtitles);
    // Rotation inside iOS native fullscreen changes the screen but never the
    // element box, so neither the observer nor the events above can see it.
    // Other resizes already reach the observer.
    this.listen(window, 'resize', () => { if (this.video.webkitDisplayingFullscreen) refreshSubtitles(); });
    this.listen(video, 'error', () => { if (!this.backend?.recoversErrors) this.failPlayback('Lecture impossible sur cet appareil.'); });
    this.listen(video, 'play', () => {
      // A play the seek gesture caused (see endLocalToggle) is spent first, so a
      // count never outlives its event; it still obeys the room locally.
      const local = this.pendingPlays > 0;
      if (local) this.pendingPlays--;
      // Browsers can dispatch a queued play event after activate() already paused: the
      // self-caused window keeps that stale notification from leaking a play command.
      if (this.activating || selfCaused(performance.now(), this.internalUntil)) return;
      if (this.state?.phase !== 'playing') { this.pauseLocal(); if (!local) this.command('play'); }
      else if (this.serverTime() < this.state.startsAt) this.pauseLocal();
    });
    // pause() only queues its event: a stalled main thread can deliver it
    // past the self-caused window, so count our pauses and spend one per event.
    this.listen(video, 'pause', () => {
      if (this.pendingPauses) { this.pendingPauses--; return; }
      if (this.state?.phase === 'playing' && this.serverTime() > this.state.startsAt) this.command('pause');
    });
    // The bar and the keys seek through player.seek(). Under hls.js, any other seek is the engine
    // stepping over a hole, and relaying it moved the whole room. Only the native player has
    // controls of its own (iOS fullscreen). A seek before the first decoded frame is the engine's
    // jump to its start position, never the viewer's.
    this.listen(video, 'seeking', () => {
      this.seekingAt = performance.now();
      if (this.backend?.relaysSeeks && this.decoded && !selfCaused(performance.now(), this.internalUntil) && this.state) this.command('seek', this.position());
    });
    this.listen(document, 'visibilitychange', () => {
      if (!document.hidden && this.activated) this.acquireWakeLock();
    });
    // A dead network leaves the socket open but silent: report once, and surface the reason
    // now rather than waiting for a close event. Nobody asked for a pause: the room stays
    // willing to play and starts again by itself when the network is back.
    this.listen(window, 'offline', () => {
      this.tellLink();
      if (this.coasting) return;
      this.report(false); this.onStatus('Connexion perdue. Séance en pause. / 연결이 끊겨 일시정지되었습니다.');
    });
    this.listen(window, 'online', () => {
      if (this.disposed || this.failure || this.held) return;
      if (!this.ws || this.ws.readyState >= (WebSocket.CLOSING ?? 2)) {
        this.retries = 0;
        clearTimeout(this.retry); this.retry = null;
        this.connect();
      }
    });
    // dynamic-range follows the screen the window sits on: dragging between
    // monitors re-runs the native-HDR vs shader decision.
    this.hdrScreen = matchMedia('(dynamic-range: high)');
    this.listen(this.hdrScreen, 'change', () => this.updateColorPath());
    // Some devices only have HDR on the plane their video goes to.
    this.hdrVideo = matchMedia('(video-dynamic-range: high)');
    this.listen(this.hdrVideo, 'change', () => this.updateColorPath());
    this.interval = setInterval(() => this.beat(), 200);
    this.pinger = setInterval(() => this.ping(), 2000);
    // Journalisation : résumé de l'horloge toutes les cinq secondes, lu par la
    // télémétrie sans toucher à la synchronisation.
    this.clocker = setInterval(() => {
      const rtts = this.clock.samples.map(sample => sample.rtt).sort((a, b) => a - b);
      if (!rtts.length) return;
      this.emit('clock', {
        rtt: this.clock.best ? Math.round(this.clock.best.rtt) : undefined,
        rttMin: Math.round(rtts[0]), rttMed: Math.round(rtts[rtts.length >> 1]),
        off: Math.round(this.clock.offset), samples: rtts.length, ready: this.clock.ready,
      });
    }, 5000);
    // Sous Node un intervalle oublié retient le process ; unref est absent des
    // navigateurs où la page vit de toute façon jusqu'à son déchargement.
    this.clocker.unref?.();
    // Held: no socket until join(), so the film can load without stopping anybody.
    this.held = this.sparing = held;
    if (!held) this.connect();
  }
  listen(target, event, handler) { target.addEventListener(event, handler); this.listeners.push(() => target.removeEventListener(event, handler)); }
  // Observateurs en lecture seule (télémétrie) : un observateur qui jette ne
  // doit jamais remonter dans le lecteur ni empêcher les suivants.
  observe(fn) {
    if (typeof fn !== 'function') return () => {};
    this.observers.push(fn);
    return () => { this.observers = this.observers.filter(other => other !== fn); };
  }
  emit(type, fields) {
    for (const observer of this.observers ?? []) {
      try { observer(type, fields); } catch { }
    }
  }
  scheduleSubtitles() {
    // Sans boucle d'animation (tests, DOM minimal) la mesure reste synchrone.
    if (typeof requestAnimationFrame !== 'function') { this.positionSubtitles(); return; }
    if (this.subtitleFrame) return;
    this.subtitleFrame = requestAnimationFrame(() => { this.subtitleFrame = 0; if (!this.disposed) this.positionSubtitles(); });
  }
  // WebVTT renders a cue on the frame's last line, i.e. partly behind the controls
  // and clipped by the video box, until the geometry below moves it. It is only
  // written for the ACTIVE cues, on `cuechange`, so a cue the browser activates and
  // paints in the same frame shows in the default position for a frame or two —
  // seen on Firefox, invisible on Chrome, whose paint order differs. Every cue
  // therefore carries the geometry from the moment it enters the track: an adopted
  // track stamps what it receives (hls.js adds cues per subtitle fragment, well
  // before they activate) and the whole list follows the line when it moves.
  stampSubtitleCue(cue) {
    if (cue.snapToLines !== false) cue.snapToLines = false;
    // Le défaut de la classe couvre la mesure pas encore faite (tests, DOM minimal).
    const line = this.subtitleLine ?? 84;
    if (cue.line !== line) cue.line = line;
    if (cue.lineAlign !== 'end') cue.lineAlign = 'end';
  }
  adoptSubtitleTrack(track) {
    this.adoptedTracks ??= new WeakSet();
    if (!track || this.adoptedTracks.has(track)) return;
    this.adoptedTracks.add(track);
    const addCue = track.addCue?.bind(track);
    if (addCue) track.addCue = cue => { this.stampSubtitleCue(cue); return addCue(cue); };
    for (const cue of track.cues ?? []) this.stampSubtitleCue(cue);
  }
  // cuechange fires every few seconds during playback: keep it free of layout
  // measurements, full cue-list loops and duplicate colorRenderer refreshes.
  onSubtitleCueChange(changed) {
    const text = ['subtitles', 'captions'].includes(changed?.kind);
    if (text) this.adoptSubtitleTrack(changed);
    const keep = this.subtitleChoice < 0 ? null : shownSubtitleTrack(Array.from(this.video.textTracks), this.subtitleChoice);
    for (const track of this.video.textTracks) {
      if (track !== keep && track.mode === 'showing' && ['subtitles', 'captions'].includes(track.kind)) track.mode = 'hidden';
    }
    if (keep) {
      for (const cue of keep.activeCues ?? []) this.stampSubtitleCue(cue);
    }
  }
  positionSubtitles() {
    const container = this.video.closest('.plyr'), controls = container?.querySelector('.plyr__controls');
    // iOS native fullscreen paints through a system layer where the element box
    // does not change and plyr controls do not apply: measure the screen itself.
    const fullscreen = this.video.webkitDisplayingFullscreen === true;
    const rect = fullscreen ? { width: screen.width, height: screen.height } : this.video.getBoundingClientRect(), height = rect.height;
    const visible = !fullscreen && (!container?.classList.contains('plyr--hide-controls') || this.video.closest('#screen')?.classList.contains('settings-open'));
    const controlsHeight = visible && height ? (controls?.getBoundingClientRect().height || 64) : 0;
    // object-fit: contain letterboxes inside the element; the glyph size follows
    // the painted picture, which a --subtitle-size custom property carries to
    // ::cue, the colour renderer's captions and the translated supertitle.
    const aspect = this.video.videoWidth / this.video.videoHeight || 16 / 9;
    const pictureHeight = Math.min(rect.height, rect.width / aspect);
    if (pictureHeight > 0) {
      const stage = this.video.closest('.video-stage');
      const size = `${subtitleFontSize(pictureHeight)}px`;
      if (stage && size !== this.lastSubtitleSize) {
        this.lastSubtitleSize = size;
        stage.style.setProperty('--subtitle-size', size);
      }
    }
    const previousLine = this.subtitleLine;
    const line = visible && height ? Math.max(35, Math.min(84, 100 - (controlsHeight + 12) / height * 100)) : 84;
    this.subtitleLine = line;
    const lineChanged = previousLine !== line;
    const keep = this.subtitleChoice < 0 ? null : shownSubtitleTrack(Array.from(this.video.textTracks), this.subtitleChoice);
    const trackChanged = keep !== this.lastSubtitleTrack;
    this.lastSubtitleTrack = keep;
    for (const track of this.video.textTracks) {
      const text = ['subtitles', 'captions'].includes(track.kind);
      // Chaque piste de texte est adoptée : une piste choisie plus tard a déjà ses
      // cues porteurs de la géométrie, sans repasser par une écriture tardive.
      if (text) this.adoptSubtitleTrack(track);
      if (track !== keep && track.mode === 'showing' && text) track.mode = 'hidden';
      if (track !== keep) continue;
      reviveSubtitleCues(track, this.video.currentTime);
      // The line moved with the controls, a resize or fullscreen: the whole list
      // follows, active cues included.
      if (lineChanged || trackChanged) {
        for (const cue of track.cues ?? []) this.stampSubtitleCue(cue);
      }
    }
    this.colorRenderer?.updateCaptions();
  }
  // Seeking, unless the seek is lost: it is then worth another one.
  get seeking() {
    const { video } = this;
    return video.seeking && !(performance.now() - (this.seekingAt ?? Infinity) > SEEK_LOST_MS && bufferEnd(video) - video.currentTime > 1);
  }
  serverTime() { return performance.now() + this.clock.offset; }
  position() { return Math.max(0, this.video.currentTime - this.offset); }
  target() {
    return this.held ? roomTarget(this.entry?.state, performance.now() + (this.entry?.offset ?? 0)) : roomTarget(this.state, this.serverTime());
  }
  send(message) { if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message)); }
  // PCM frames ride the same socket. The 64 Kio bufferedAmount bound from #39
  // aborts the prise rather than dropping audio silently or stalling the page.
  sendFrame(bytes) {
    if (this.ws?.readyState !== WebSocket.OPEN || this.ws.bufferedAmount >= 65536) return false;
    this.ws.send(bytes);
    return true;
  }
  ping() { this.send({ type: 'ping', sentAt: performance.now() }); }
  beat() { this.watchLink(); this.tellLink(); this.reconcile(); this.foresee(); this.report(); }
  // Will this link hold the film to the end, and is it worth gathering some before going on?
  foresee() {
    const now = performance.now(), { backend } = this;
    if (!backend?.outlook || now - this.forecastAt < FORECAST_MS) return;
    this.forecastAt = now;
    if (!this.map) { if (backend.meter.rate && now >= (this.mapAt ?? 0)) this.fetchMap(now); return; }
    const end = bufferEnd(this.video), input = backend.outlook(this.map, end);
    if (!input) return;
    Object.assign(input, { low: this.sync.lowBuffer, start: this.sync.minBuffer });
    const { state, at, seconds } = forecast(input, (this.state ?? this.entry?.state)?.phase === 'playing');
    const next = { state, ...(state === 'ready' ? {} : { at: Math.max(0, at - this.offset) }), ...(seconds ? { seconds } : {}) };
    const told = this.forecast && this.outlook().minutes;
    const changed = next.state !== this.forecast?.state;
    this.forecast = next;
    this.gathering = this.short && worthWaiting({ ...input, rate: backend.meter.recent ?? input.rate }, { lead: backend.coverage(end) - this.video.currentTime, full: backend.full });
    if (changed || told !== this.outlook().minutes) this.emit('forecast', { ...this.outlook(), mbps: Math.round(input.rate * 8 / 1e5) / 10 });
  }
  // The same in minutes, for the others.
  outlook() {
    const { state, at, seconds } = this.forecast;
    return { state, minutes: state === 'wait' ? Math.ceil(seconds / 60) : state === 'risk' ? Math.floor(at / 60) : 0 };
  }
  async fetchMap(now) {
    this.mapAt = now + MAP_RETRY_MS;
    const token = this.loadToken;
    const map = await fetch(`/media/${this.movie.id}/segments.json`).then(response => response.ok ? response.json() : null).catch(() => null);
    if (token === this.loadToken && map?.version === 1) this.map = map;
  }
  // No message comes to say the link is gone: the page is told when it changes.
  tellLink() {
    const link = this.linked ? 'on' : this.coasting ? 'coasting' : 'off';
    if (link === this.link || (this.held && !this.ws)) return;
    this.link = link;
    if (link === 'on') this.refused = false;
    this.emit('link', { link, cover: this.cover }); this.onLink?.(link);
  }
  // The room hears us and we hear it.
  get linked() {
    return this.ws?.readyState === WebSocket.OPEN && navigator.onLine !== false && performance.now() - this.lastMessage <= this.silenceMs;
  }
  // It does not, and it was playing: the film goes on with what is in hand, on the last clock
  // known, while there is film left and the seat is kept. In a room that waits or is paused, nothing moves.
  get coasting() {
    return !this.linked && this.state?.phase === 'playing' && this.protocol >= 2 && !this.failure &&
      this.serverTime() >= this.state.startsAt && performance.now() - this.lastMessage < (this.sync.outageMax ?? 0) &&
      (this.video.ended === true || bufferEnd(this.video) - this.video.currentTime > 0.1);
  }
  watchLink() {
    if (this.disposed || this.held || this.failure || !this.ws) return;
    const now = performance.now();
    if (this.ws.readyState === WebSocket.OPEN && now - Math.max(this.lastMessage, this.openedAt ?? 0) > REPLACE_AFTER_MS) this.connect();
    else if (this.ws.readyState === 0 && now - this.connectAt > CONNECT_MAX_MS) this.ws.close();
  }
  connect() {
    if (this.disposed) return;
    clearTimeout(this.retry); this.retry = null;
    // What the last connection had begun to measure, and the state that waited for it, go with it.
    this.nextClock = null; this.heldState = null;
    // A seek that left on it may be lost, and one still waiting is no longer wanted.
    this.seekEpoch = null; this.seekWanted = undefined;
    // One connection at a time: what the last one still says is ignored from here on.
    const old = this.ws, connectAt = this.connectAt = performance.now();
    // Where the picture is, for a room that stopped because nobody was left to watch.
    const at = this.state && this.decoded ? `&at=${this.position().toFixed(2)}` : '';
    this.emit('ws', { ev: 'connect', to: 0, retries: this.retries || undefined });
    this.drainedAt = performance.now();
    const ws = this.ws = new WebSocket(`${location.protocol === 'https:' ? 'wss:' : 'ws:'}//${location.host}/ws?room=${this.roomId}&v=2&seat=${this.seat}${at}`);
    if (old && old.readyState < 2) old.close();
    let opened = false;
    ws.onopen = () => {
      if (this.disposed || this.ws !== ws) return;
      this.emit('ws', { ev: 'open', to: 1, ms: Math.round(performance.now() - connectAt), retries: this.retries || undefined });
      this.retries = 0; opened = true;
      if (this.name) this.send({ type: 'identify', name: this.name });
      if (this.clock.samples.length) this.nextClock = new Clock();
      this.sequence = 0; this.openedAt = performance.now();
      clearInterval(this.initialPings);
      this.ping();
      this.initialPings = setInterval(() => { this.ping(); if ((this.nextClock ?? this.clock).ready) clearInterval(this.initialPings); }, 60);
    };
    ws.onmessage = event => {
      if (this.disposed || this.ws !== ws) return;
      const message = JSON.parse(event.data);
      this.lastMessage = performance.now();
      this.emit('message');
      if (message.type === 'pong') {
        (this.nextClock ?? this.clock).sample(message.sentAt, performance.now(), message.serverNow);
        if (this.nextClock?.ready) {
          this.clock = this.nextClock; this.nextClock = null; this.clockBoot = this.bootId;
          // The first state of a server that restarted waited for the clock it is written in.
          if (this.heldState) { const held = this.heldState; this.heldState = null; this.receiveState(held); }
        }
      }
      if (message.type === 'voice') this.onVoice?.(message);
      if (message.type === 'webcam') this.onWebcam?.(message);
      if (message.type === 'welcome') {
        // Back on the same seat, a camera may still be running between the two pages. Under
        // another identity, the old link leads nowhere.
        if (this.memberId !== undefined) this.onWebcam?.(message.resumed ? { type: 'webcam', action: 'resumed' } : null);
        this.memberId = message.id;
        // Another run of the server: its clock started over. What the room says next is read on
        // it, and until it is measured the film goes on, on the old state and the old clock.
        // Compared to the run the clock in use was measured on: the connection before this one may have
        // dropped before it measured anything.
        this.bootId = message.bootId ?? null;
        if (!this.nextClock) this.clockBoot = this.bootId;
        this.restarted = this.clockBoot !== null && this.bootId !== this.clockBoot;
        this.protocol = message.protocol ?? 1;
        this.applySync(message.sync);
      }
      if (message.type === 'error') this.onStatus(message.error);
      if (message.type === 'state') {
        if (this.restarted && this.nextClock) this.heldState = message;
        else this.receiveState(message);
      }
      // A hidden tab has its timers held back, to one a minute in Chrome: messages are not, so
      // they carry what the timers should have sent. Without the ping, the clock runs empty and
      // the member is no longer ready.
      if (document.hidden && performance.now() - (this.sentAt ?? 0) > HIDDEN_EVERY_MS) { this.sentAt = performance.now(); this.report(); this.ping(); }
    };
    ws.onclose = event => this.onClose(event, ws, connectAt, opened);
    ws.onerror = () => {
      if (this.disposed || this.ws !== ws) return;
      this.emit('ws', { ev: 'error', to: this.ws?.readyState, ms: Math.round(performance.now() - connectAt) });
      if (!this.coasting) this.onStatus('Connexion à la room impossible. Vérifier l’invitation.');
    };
  }
  receiveState(message) {
    const previousPhase = this.state?.phase;
    this.state = message.state; this.lost = false;
    if (previousPhase !== message.state.phase) this.phaseAt = performance.now();
    // The room has just stopped, and this page has nothing left: it is for want of its film.
    // A whole segment can land between the room's decision and its message: what counts is before.
    if (previousPhase === 'playing' && this.state.phase === 'buffering') { this.short = !ASKED_FOR.includes(this.state.cause) && performance.now() - this.leanAt < LEAN_MS; this.forecastAt = -Infinity; this.foresee(); }
    else if (this.state.phase !== 'buffering' || this.lastEpoch !== this.state.epoch) this.short = this.gathering = false;
    // Vue serveur telle que reçue ; la télémétrie la déduplique elle-même.
    this.emit('state', { phase: message.state.phase, epoch: message.state.epoch,
      pos: message.state.position, startsAt: message.state.startsAt, dur: message.state.duration,
      members: message.members?.map(member => ({ ...member, self: member.id === this.memberId || undefined })) });
    if (previousPhase !== undefined && previousPhase !== message.state.phase)
      this.emit('phase', { from: previousPhase, to: message.state.phase });
    if (message.sync) this.applySync(message.sync);
    // A paused room does not need to hold the screen awake.
    if (this.activated && message.state.phase !== 'paused') this.acquireWakeLock(); else this.releaseWakeLock();
    if (message.movie !== undefined && (message.movie?.id !== this.movie?.id || message.movie?.generation !== this.movie?.generation)) this.load(message.movie);
    if (this.lastEpoch !== this.state.epoch) { clearTimeout(this.startTimer); this.startTimer = null; this.scheduled = null; this.aim = null; this.asked = null; this.lastEpoch = this.state.epoch; }
    this.reconcile();
    // A gesture that went on while its first seek was in flight sends where it settled.
    if (!this.seekTimer) this.flushSeek();
    if (this.scheduled === this.state.startsAt) this.report();
    this.onState(message, this);
  }
  onClose(event, ws, connectAt, opened) {
    if (this.disposed || this.ws !== ws) return;
    this.emit('ws', { ev: 'close', to: 3, code: event.code, reason: event.reason || undefined,
      retries: this.retries || undefined, ms: Math.round(performance.now() - connectAt) });
    this.onVoice?.(null);
    if ([1000, 1008].includes(event.code)) this.onWebcam?.(null);
    clearInterval(this.initialPings); this.nextClock = null; this.heldState = null; this.lost = true;
    clearTimeout(this.seekTimer); this.seekTimer = null; this.seekWanted = undefined;
    const full = event.code === 4001, over = full || [1000, 1008].includes(event.code);
    if ([1000, 1008].includes(event.code)) this.failure = 'Room fermée ou session expirée.';
    // A connection that drops says nothing of the film: what the room was doing and its clock
    // are kept, and coasting() tells whether the picture may go on.
    if (over || !this.coasting) { this.pauseLocal(); clearTimeout(this.startTimer); this.startTimer = null; }
    if (over) this.state = null;
    if (over || !this.coasting) this.onStatus([1000, 1008].includes(event.code) ? 'Room fermée ou session expirée.'
      : full ? 'Séance complète. Nouvelle tentative automatique.' : 'Connexion perdue. Séance en pause, reconnexion…');
    // Most drops are blips: the first retry comes almost at once, then 2, 4, 8 s and so on so a down
    // server is not hammered. A full séance retries at a steady pace instead, so a freed seat is taken
    // without a reload.
    if (this.disposed || [1000, 1008].includes(event.code)) return;
    const retry = () => {
      // Playing on what it holds, this page has no time to lose.
      const delay = full ? 15_000 : this.retries ? Math.min(1000 * 2 ** this.retries, this.coasting ? 4000 : 30_000) : 250;
      if (!full) this.retries++;
      this.retry = setTimeout(() => this.connect(), delay);
    };
    // A restart forgets sessions and rooms: the refused upgrade reads as a plain drop,
    // so after two failed opens the room itself says whether a retry can ever succeed.
    this.failedOpens = opened || full ? 0 : (this.failedOpens ?? 0) + 1;
    if (this.failedOpens < 2) { retry(); return; }
    // On a dead network this question may never be answered, and no retry is armed meanwhile.
    const question = new AbortController(), timer = setTimeout(() => question.abort(), CONNECT_MAX_MS);
    fetch(`/api/rooms/${this.roomId}`, { signal: question.signal }).then(response => [401, 404].includes(response.status), () => false).then(gone => {
      clearTimeout(timer);
      if (this.disposed || this.ws !== ws) return;
      if (!gone) { retry(); return; }
      this.failure = 'Room fermée ou session expirée.';
      this.onStatus(this.failure);
    });
  }
  // Loads the film of a room this member has not joined yet. `room` is what
  // GET /api/rooms/:id answered and `rtt` how long it took.
  preload(room, rtt = 0) {
    this.entry = { state: room.state, offset: room.serverNow - performance.now(), lead: entryLead(rtt), at: performance.now() };
    if (room.sync) this.applySync(room.sync);
    if (this.failure || room.movie?.id !== this.movie?.id || room.movie?.generation !== this.movie?.generation) this.load(room.movie);
    else this.follow();
    this.follower ??= setInterval(() => this.follow(), 500);
  }
  entryPoint() {
    const { state, lead } = this.entry, target = this.target();
    // Close to the end there is nothing left to be ahead of.
    return state.phase === 'playing' && target + lead + this.sync.minBuffer < state.duration ? target + lead : target;
  }
  // Where what is loaded for the arrival begins, the aim until its first segment lands.
  // The aim alone goes stale: the oldest segments leave the buffer as the playhead
  // follows the room.
  entryHead() {
    const { video } = this;
    return playableSpan(timeRanges(video.buffered), video.currentTime)?.start ?? this.entryAt + this.offset;
  }
  // The room plays on while the name is typed. The playhead follows it through what is
  // loaded. It aims again only once the room is out of reach of the segment on its way,
  // because a seek outside the buffer throws that one away.
  follow() {
    const { video } = this;
    if (!this.held || !this.entry || !this.decoded || this.seeking || this.activating) return;
    if (!this.name && performance.now() - this.entry.at > ENTRY_IDLE_MS) return;
    const target = this.target() + this.offset, span = playableSpan(timeRanges(video.buffered), target);
    if (span) { if (target - video.currentTime > 3 && span.end - target > 3) this.seekLocal(target); }
    else if (target > bufferEnd(video) + (this.movie.maxSegmentSeconds ?? 10) || target < this.entryHead() - ENTRY_LEAD_MAX - 1) this.seekLocal((this.entryAt = this.entryPoint()) + this.offset);
  }
  // The viewer agreed to join: the sound can be unlocked while the film still loads.
  welcome(name) { this.name = name; this.welcomedAt = performance.now(); this.autoActivate(); }
  // Opens the socket, which freezes the room for everyone, once this member has what
  // it takes to start again at once. `room` is a fresh answer: the film or the position
  // can have changed since preload(). A room that is not playing has nothing to lose.
  async join(room, rtt) {
    const waited = () => performance.now() - this.welcomedAt;
    const loading = room.movie && Number.isFinite(room.serverNow);
    if (loading) this.preload(room, rtt);
    this.autoActivate();
    while (loading && room.state.phase === 'playing' && !this.disposed && !this.failure && !this.loaded() &&
      (waited() < ENTRY_CAP_MS || (!this.reached() && waited() < ENTRY_CAP_MS + ENTRY_LEAD_MAX * 1000))) await new Promise(resolve => setTimeout(resolve, 100));
    if (this.disposed) return;
    clearInterval(this.follower);
    this.emit('entry', { phase: room.state?.phase, ms: Math.round(waited()), ahead: +(bufferEnd(this.video) - this.offset - this.target()).toFixed(1) });
    this.held = false;
    this.connect();
  }
  // Joining before the room gets to what was loaded for it would throw that away.
  reached() { return this.target() + this.offset >= this.entryHead() - HEAD_GAP; }
  loaded() {
    const { video } = this, target = this.target(), end = playableSpan(timeRanges(video.buffered), target + this.offset)?.end;
    return this.activated && video.readyState >= 3 && !video.seeking && (!this.colorRenderer || this.colorRenderer.ready) &&
      end - this.offset - target >= Math.min(this.sync.minBuffer + ENTRY_MARGIN, this.entry.state.duration - target - .5);
  }
  // Drapeaux d'activation lus par la télémétrie : un événement uniquement quand
  // la paire bouge, avec le nom de l'erreur quand l'autoplay est refusé.
  emitFlags(reason) {
    const flags = `${this.activated}|${this.activationBlocked}`;
    if (flags === this.lastFlags) return;
    this.lastFlags = flags;
    if (this.activationBlocked) this.emit('activation-blocked', { reason });
    else if (this.activated) this.emit('activation', {});
  }
  // Plyr pauses the element while its progress bar is held and plays it again on
  // release, from its own handlers. Relayed, that pause stopped the séance at the
  // new position and the release play fell into the self-caused window of the
  // seek. app.js brackets each of those handlers: a toggle made between the two
  // calls belongs to the seek gesture, and its event is counted to stay local.
  beginLocalToggle() { this.localPaused = this.video.paused; }
  endLocalToggle() {
    const before = this.localPaused;
    this.localPaused = undefined;
    if (before === undefined || before === this.video.paused) return;
    if (this.video.paused) this.pendingPauses++; else this.pendingPlays++;
  }
  pauseLocal() {
    // Whatever stops the element now has its own way to start it again.
    this.holdUntil = null;
    this.internalUntil = performance.now() + INTERNAL_EVENT_MS;
    if (!this.video.paused) { this.pendingPauses++; this.video.pause(); }
    if (this.video.playbackRate !== 1) this.video.playbackRate = 1;
  }
  // The room's thresholds arrive with welcome and can change mid-session via state.
  applySync(sync) {
    const retune = sync.minBuffer !== undefined && sync.minBuffer !== this.sync.minBuffer;
    this.sync = { ...this.sync, ...sync };
    // Buffer targets must exceed what the room requires to start; silence is
    // declared after several missed ticks; reports must land inside startDelay
    // for the ack-of-start handshake.
    this.bufferSeconds = Math.max(25, Math.min(45, Math.ceil(this.sync.minBuffer * 2.5)));
    this.silenceMs = Math.max(1500, this.sync.tickMs * 7.5);
    const cadence = Math.min(200, this.sync.startDelay / 5);
    if (cadence !== this.reportEveryMs) {
      this.reportEveryMs = cadence;
      clearInterval(this.interval);
      this.interval = setInterval(() => this.beat(), cadence);
    }
    if (retune) this.tuneBuffer();
  }
  // Until the room can start with it, a newcomer loads what that takes and no more: the
  // segments after it would share the link with the ones everybody waits for.
  get bufferGoal() { return this.sparing ? this.sync.minBuffer + ENTRY_BUFFER : this.bufferSeconds; }
  tuneBuffer() { this.backend?.setBufferGoal?.(this.sync.minBuffer, this.bufferGoal, this.sparing); }
  // Keeps a phone awake while the film runs; the OS drops the lock when the tab hides.
  async acquireWakeLock() {
    if (!('wakeLock' in navigator) || document.hidden || (this.wakeLock && !this.wakeLock.released)) return;
    try { this.wakeLock = await navigator.wakeLock.request('screen'); } catch { }
  }
  releaseWakeLock() { this.wakeLock?.release().catch(() => {}); this.wakeLock = null; }
  failPlayback(message) {
    this.failure = message; this.activated = false; this.recovering = false;
    this.pauseLocal(); this.report(false); this.onActivation(false); this.onStatus(message);
  }
  // The server answered no for a file of the film. The room says whether the session is over,
  // like after a refused socket, or whether the file alone is missing.
  async loadingRefused(message, status) {
    this.failPlayback(message);
    if (![401, 403, 404, 410].includes(status)) return;
    const token = this.loadToken;
    const room = await fetch(`/api/rooms/${this.roomId}`).then(response => response.status, () => null);
    if (this.disposed || token !== this.loadToken || room === null) return;
    this.failPlayback([401, 403, 404].includes(room) ? 'Room fermée ou session expirée.' : 'Une partie du film est introuvable sur le serveur.');
  }
  // What the film still waits for from the network, once it is worth saying: a retry nobody
  // would notice stays silent as long as the buffer covers it.
  get loadTrouble() {
    const trouble = this.backend?.trouble ?? null;
    return trouble && bufferEnd(this.video) - this.video.currentTime < this.sync.minBuffer ? trouble : null;
  }
  seekLocal(position) { this.internalUntil = performance.now() + INTERNAL_EVENT_MS; this.video.currentTime = position; }
  load(movie) {
    const sameMovie = movie?.id === this.movie?.id;
    const activated = sameMovie && this.activated;
    if (!sameMovie) { this.audioChoice = 0; this.subtitleChoice = -1; }
    clearTimeout(this.startTimer); this.scheduled = null;
    this.pauseLocal(); this.colorRenderer?.dispose(); this.colorRenderer = null; this.markShader(); this.backend?.destroy(); this.backend = null;
    this.loadToken = (this.loadToken || 0) + 1; this.activating = false; this.recovering = false; this.lastSubtitleTrack = null;
    this.map = null; this.mapAt = 0; this.forecast = null; this.short = this.gathering = false;
    this.movie = movie; this.failure = null; this.activated = activated; this.autoActivationTried = false; this.activationBlocked = false; this.emitFlags(); this.onActivation(activated);
    // video.load() drops media events still queued on the element, so pauses
    // counted but never delivered must not outlive the reload.
    this.video.removeAttribute('src'); this.video.load(); this.pendingPauses = 0; this.pendingPlays = 0;
    if (!movie) return;
    const versions = movie.renditions?.length ? movie.renditions : [{ id: 'original', manifest: 'master.m3u8', timelineOffset: 0 }];
    this.rendition = versions[0];
    const playable = supportsMime(this.video);
    if (!codecPlayable(this.rendition, playable)) {
      this.failPlayback('Ce film utilise un codec vidéo que cet appareil ne peut pas lire.');
      return;
    }
    const url = `/media/${movie.id}/${this.rendition.manifest}`;
    const timelineOffset = this.rendition.timelineOffset ?? 0;
    const start = this.entryAt = this.held ? this.entryPoint() : this.target();
    this.backend = createBackend(this.video, url,
      { timelineOffset, bufferSeconds: this.bufferGoal, minBuffer: this.sync.minBuffer, sparing: this.sparing, bitrate: movie.bitrate, segmentBytes: movie.maxSegmentBytes,
        startPosition: start > 0 ? start + timelineOffset : -1 },
      { onTracksChanged: () => { this.applyTrackChoices(); this.tracks(); },
        onBuffered: () => { if (this.video.readyState >= 3) this.recovering = false; this.reportSoon(); },
        onStalled: () => { this.pauseLocal(); this.report(false); this.recovering = true; },
        onFatal: (message, status) => this.loadingRefused(message, status),
        // Gone from the server while chosen: back to none, and the film goes on.
        onSubtitlesLost: () => { this.subtitleChoice = -1; this.tracks(); this.onStatus('Ces sous-titres ne sont plus disponibles.'); },
        onEvent: (type, fields) => this.emit(type, fields) });
    if (!this.backend) { this.failPlayback('Ce navigateur ne permet pas la lecture HLS.'); return; }
    this.offset = this.backend.timelineOffset;
    // After the engine: the first film requests are in flight while the renderer sets up.
    this.hdrPipeline = undefined; this.probing = false; this.updateColorPath();
    if (this.failure) {
      this.backend.destroy(); this.backend = null;
      this.video.removeAttribute('src'); this.video.load();
    }
  }
  // On an HDR screen the native video already presents PQ/HLG correctly (the
  // passthrough equivalent of mpv, at zero GPU cost), so the tone-map shader
  // only earns its keep on SDR. forceShader is the escape hatch if a native
  // HDR presentation ever turns out wrong.
  updateColorPath() {
    const color = this.rendition?.color;
    if (!color || !colorNeedsRenderer(color)) { this.setShader(false); return; }
    // No TV can hold the shader at 4K, whatever it answers about its screen or its decoder: it
    // would stutter for the whole film. Its own pipeline presents HDR, or maps it itself.
    if (isTv() && !this.forceShader) { this.setShader(false); return; }
    // An engine that does not know the dynamic-range query says nothing about the screen: it goes
    // through the decoder probe like an HDR screen.
    const sdrScreen = !this.hdrScreen.matches && !this.hdrVideo?.matches && this.hdrScreen.media !== 'not all';
    if (this.forceShader || sdrScreen || this.hdrPipeline === false) { this.setShader(true); return; }
    if (this.hdrPipeline === true) { this.setShader(false); return; }
    if (this.probing) return;
    this.probing = true; const token = this.loadToken;
    nativeHdrPipeline(this.rendition, this.movie?.bitrate).then(ok => {
      if (token !== this.loadToken) return;
      this.probing = false; this.hdrPipeline = ok; this.updateColorPath();
    });
  }
  setShader(on) {
    if (on !== Boolean(this.colorRenderer)) {
      this.colorRenderer?.dispose(); this.colorRenderer = null;
      if (on) {
        try { this.colorRenderer = new ColorRenderer(this.video, this.rendition.color, message => this.failPlayback(message),
          (type, fields) => this.emit(type, fields)); }
        catch (error) { this.failPlayback(error.message); }
      }
    }
    this.markShader();
  }
  // The stage says whether the opaque WebGL canvas covers the native video:
  // the Firefox anti-MPO overlay (#gecko-overlay-fix) only protects the native
  // SDR plane, so under the shader it is hidden by CSS instead of adding a
  // full-frame backdrop-filter pass on every vsync.
  markShader() {
    const stage = this.video?.closest?.('.video-stage');
    if (!stage) return;
    if (this.colorRenderer) stage.setAttribute('data-shader', '');
    else stage.removeAttribute('data-shader');
  }
  tracks() {
    this.onTracks(this.backend?.audioTracks() ?? [], this.backend?.subtitleTracks() ?? []);
  }
  // Behind the name dialog nothing plays: the viewer has not agreed to join yet, and
  // a refusal then would cost them a second click.
  autoActivate() {
    if (this.held && !this.name) return;
    if (this.activated || this.activating || this.autoActivationTried || this.video.readyState < 3) return;
    this.autoActivationTried = true; this.activate();
  }
  async activate() {
    if (!this.movie || this.activating || this.failure) return;
    this.activating = true; this.failure = null;
    const token = this.loadToken;
    // A play() that never settles would hold activating for the whole timeout,
    // and its promise rejects as AbortError when we pause it: a stall, not a refusal.
    // Still, nothing retries it (canplay activates once): without the prompt the
    // viewer sat on « Chargement du film… » and held the séance on `activation`,
    // so the stall asks for the same click a refusal does.
    let interrupted = false;
    const timeout = setTimeout(() => {
      if (token !== this.loadToken || this.disposed) return;
      interrupted = true; this.activating = false; this.pauseLocal();
      if (this.activated) return;
      this.activationBlocked = true; this.emitFlags('stalled'); this.onActivation(false);
    }, 3_000);
    this.internalUntil = performance.now() + 1500;
    try {
      // User gesture must reach play() even before metadata loads on mobile Safari.
      await this.video.play();
      if (this.disposed || token !== this.loadToken) return;
      this.pauseLocal(); this.activated = true; this.activationBlocked = false; this.emitFlags(); this.onActivation(true);
      this.acquireWakeLock();
    } catch (error) {
      if (this.disposed || token !== this.loadToken) return;
      if (interrupted && error.name === 'AbortError') return;
      this.activated = false; this.activationBlocked = error.name === 'NotAllowedError';
      this.emitFlags(error.name); this.onActivation(false); this.onStatus('Autorisez le son pour rejoindre la séance. / 함께 시청하려면 소리를 허용하세요.');
    }
    finally {
      clearTimeout(timeout);
      if (!this.disposed && token === this.loadToken) { this.activating = false; this.reconcile(); this.report(); }
    }
  }
  command(command, position, fields) {
    if (!this.state || this.refusedOffline()) return false;
    if (command === 'pause' || command === 'seek') this.pauseLocal();
    this.asked = { epoch: this.state.epoch, at: performance.now() };
    this.send({ type: 'command', command, position, epoch: this.state.epoch, at: this.clock.ready ? Math.round(this.serverTime()) : undefined, ...fields });
    return true;
  }
  // Cut off from the room, the transport does nothing: a film paused here alone would be one
  // nobody can start again. Sound and tracks stay free.
  refusedOffline() {
    if (this.linked) return false;
    this.refused = true;
    this.onStatus('Hors ligne, la séance continue.');
    return true;
  }
  // Starts the room without somebody it waits for, who will catch up.
  skip(member) { this.command('skip', undefined, { member }); }
  // A drag on the progress bar fires one input per pointer move, about 60 per
  // second: relayed one by one they blew the socket's message budget and each
  // applied seek froze the room again. Only where the gesture settles is worth a
  // command, and one seek per epoch is enough: the next one waits for the state
  // that answers it.
  seek(position) {
    if (!this.state || this.refusedOffline()) return;
    this.pauseLocal();
    this.seekWanted = position;
    clearTimeout(this.seekTimer);
    this.seekTimer = setTimeout(() => { this.seekTimer = null; this.flushSeek(); }, SEEK_SETTLE_MS);
  }
  flushSeek() {
    // One under way at a time, unless it was lost on the way.
    if (this.seekWanted === undefined || !this.state || (this.seekEpoch === this.state.epoch && performance.now() - this.seekSentAt < ASKED_MS)) return;
    const position = this.seekWanted;
    this.seekWanted = undefined;
    if (this.command('seek', position)) { this.seekEpoch = this.state.epoch; this.seekSentAt = performance.now(); }
  }
  async togglePlayback() {
    if (this.activated && ['playing', 'buffering'].includes(this.state?.phase)) { this.command('pause'); return; }
    if (!this.activated) await this.activate();
    if (this.activated) this.command('play');
  }
  identify(name) {
    this.name = name.trim().slice(0, 40);
    if (this.name) this.send({ type: 'identify', name: this.name });
  }
  // A switch is local to this viewer; if the new audio track stalls, the room
  // drops to buffering and resumes on its own once we are ready again.
  changeTrack(type, index) {
    // The old sound goes before the new one has arrived: for a few seconds a short buffer is the
    // change itself, not a shortage the others should stop for.
    if (type === 'audio' && index !== this.audioChoice) { this.switchingUntil = performance.now() + SWITCHING_MS; this.switches = (this.switches ?? 0) + 1; this.dipped = false; }
    if (type === 'audio') this.audioChoice = index; else this.subtitleChoice = index;
    this.applyTrackChoices();
  }
  applyTrackChoices() { this.backend?.applyChoices(this.audioChoice, this.subtitleChoice); }
  // The policy lives in sync-core.js; this only gathers observables and applies actions.
  reconcile() {
    // The timer of a common start can be held back in a hidden tab: any message past it will do.
    if (this.startTimer && this.state?.phase === 'playing' && this.serverTime() >= this.state.startsAt) { clearTimeout(this.startTimer); this.begin(); }
    const action = decide({
      activating: this.activating, state: this.state, clockReady: this.clock.ready,
      hidden: document.hidden, online: navigator.onLine !== false,
      silent: !this.linked, coasting: this.coasting, selfReliant: this.protocol >= 2,
      asked: !!this.seekTimer || (this.asked !== null && this.asked.epoch === this.state?.epoch && performance.now() - this.asked.at < ASKED_MS),
      ended: this.video.ended === true, decoded: this.decoded, seeking: this.seeking, paused: this.video.paused,
      currentTime: this.video.currentTime,
      bufferedStart: playableSpan(timeRanges(this.video.buffered), this.target() + this.offset)?.start ?? 0,
      target: this.target() + this.offset, serverNow: this.serverTime(),
      activated: this.activated, scheduled: this.scheduled, rate: this.video.playbackRate,
      rateWorks: this.rateWorks, bufferedUntil: bufferEnd(this.video), holding: this.holding(),
    });
    if (action.pause) this.pauseLocal();
    if (action.hold) this.hold(action.hold);
    if (action.catchUp) this.catchUp();
    if (action.seekTo !== undefined) this.seekLocal(action.seekTo);
    if (action.scheduleStart) {
      clearTimeout(this.startTimer); this.scheduled = this.state.startsAt;
      // A start already due begins here: the report that follows a state would
      // otherwise find the element paused and call it a drift.
      if (action.startIn) this.startTimer = setTimeout(() => this.begin(), action.startIn);
      else this.begin();
    }
    if (action.reportUnready) this.report(false);
    const rate = action.rate ?? (action.normalizeRate ? 1 : undefined);
    if (rate !== undefined && this.video.playbackRate !== rate) this.video.playbackRate = rate;
    this.checkSpeed();
    // A track whose cues were unscheduled stays silent forever without a
    // periodic poke: cuechange cannot fire on cues that never activate.
    const keep = this.subtitleChoice < 0 ? null : shownSubtitleTrack(Array.from(this.video.textTracks), this.subtitleChoice);
    if (keep) reviveSubtitleCues(keep, this.video.currentTime);
  }
  // On its way to a room that plays. `struggling`: the link never catches up with the film.
  get joining() {
    if (this.state?.phase !== 'playing' || !this.activated || !this.video.paused || this.holdUntil !== null || this.serverTime() < this.state.startsAt + 500) return null;
    return this.aim?.tries >= 2 ? 'struggling' : 'joining';
  }
  // Goes to where the room is. In what is already loaded, that is one jump. Otherwise the aim is
  // ahead of the room, which comes to it while the first segments arrive, and is moved only once
  // the room is out of reach of what is on its way.
  catchUp() {
    const { video } = this, target = this.target() + this.offset, span = playableSpan(timeRanges(video.buffered), target);
    const needed = this.aim ? Math.min(this.sync.minBuffer, (this.state.duration ?? Infinity) + this.offset - target - 0.5) : 1;
    if (span && span.end - target > needed) {
      this.emit('catch-up', { from: Math.round(this.position() * 10) / 10, to: Math.round(this.target() * 10) / 10, aims: this.aim?.tries });
      this.aim = null;
      // The jump itself takes a moment.
      this.seekLocal(Math.max(span.start, target + 0.15));
      if (video.paused) { this.scheduled = this.state.startsAt; this.begin(); }
      return;
    }
    if (!video.paused) this.pauseLocal();
    // What was loaded behind the name dialog starts a little ahead of the room: it gets there.
    const head = playableSpan(timeRanges(video.buffered), video.currentTime)?.start;
    if (!this.aim && head > target && head - target < ENTRY_LEAD_MAX + 2) this.aim = { at: head, tries: 0, lead: entryLead(this.clock.worst || 0) };
    if (this.aim) {
      const reach = bufferEnd(video) + (this.movie?.maxSegmentSeconds ?? 10);
      if (target <= reach && target >= this.aim.at - aimLead(this.aim.lead, this.aim.tries) - 2) return;
    }
    const tries = this.aim ? this.aim.tries + 1 : 0, lead = this.aim?.lead ?? entryLead(this.clock.worst || 0);
    const end = (this.state.duration ?? Infinity) + this.offset, ahead = target + aimLead(lead, tries);
    this.aim = { at: ahead + this.sync.minBuffer < end ? ahead : target, tries, lead };
    this.seekLocal(this.aim.at);
  }
  // Measured over each correction long enough to tell. A seek, a stall or a new speed starts
  // the measure again. The verdict, once bad, holds for the séance.
  checkSpeed() {
    const { video } = this, now = performance.now(), rate = video.playbackRate;
    if (!this.rateWorks) return;
    if (rate === 1 || video.paused) { this.speed = null; return; }
    if (video.seeking || video.readyState < 3 || this.waitingAt !== null || this.speed?.rate !== rate) { this.speed = { rate, at: now, from: video.currentTime }; return; }
    const elapsed = now - this.speed.at;
    if (elapsed < SPEED_CHECK_MS) return;
    const progress = (video.currentTime - this.speed.from) / (elapsed / 1000);
    const obeyed = speedObeyed(rate, progress);
    // One bad measure can be a hiccup too short to be seen here. Two in a row are the device.
    this.deafMeasures = obeyed ? 0 : (this.deafMeasures ?? 0) + 1;
    this.rateWorks = this.deafMeasures < 2;
    if (!obeyed || this.speedTold === undefined) this.emit('speed', { asked: rate, got: Math.round(progress * 1000) / 1000, works: this.rateWorks });
    this.speedTold = true; this.speed = null;
    if (!this.rateWorks) video.playbackRate = 1;
  }
  // A pause nobody hears of: the element stands still until the room has caught up.
  hold(seconds) {
    this.pauseLocal();
    this.holdUntil = performance.now() + seconds * 1000;
    setTimeout(() => { if (!this.disposed) this.reconcile(); }, seconds * 1000);
  }
  holding() {
    if (this.holdUntil === null) return false;
    if (performance.now() < this.holdUntil) return true;
    this.holdUntil = null;
    if (this.state?.phase === 'playing' && this.video.paused) { this.internalUntil = performance.now() + INTERNAL_EVENT_MS; this.video.play().catch(() => {}); }
    return false;
  }
  async begin() {
    this.startTimer = null;
    // A bar gesture is settling: its seek is about to move the room, which announces another start.
    if (this.seekTimer) return;
    if (!canBegin({ state: this.state, scheduled: this.scheduled, activated: this.activated,
      failure: this.failure, hidden: document.hidden,
      silent: !this.linked && !this.coasting })) return;
    if (this.serverTime() < this.state.startsAt) {
      this.startTimer = setTimeout(() => this.begin(), Math.ceil(this.state.startsAt - this.serverTime())); return;
    }
    this.internalUntil = performance.now() + INTERNAL_EVENT_MS;
    try { await this.video.play(); }
    catch (error) {
      // A pause while the start was pending (the room froze, reconcile paused)
      // rejects play() with AbortError: an interruption we caused, not a lost
      // activation. Dropping it left the member blocked on `activation` with no
      // prompt to click, since only a refusal raises activationBlocked.
      if (this.disposed || error.name === 'AbortError') return;
      this.activated = false; this.activationBlocked = error.name === 'NotAllowedError'; this.emitFlags(error.name); this.onActivation(false); this.report(false);
    }
  }
  // What stands between the element and its next picture, and for how long already.
  stall(now) {
    const { video } = this;
    // Some engines never say `playing` again: a picture that moved is as good.
    if (this.waitingAt !== null && video.currentTime > this.waitingAt + 0.05) this.waitingAt = null;
    const stalled = this.waitingAt !== null && !video.paused;
    this.stallAt = stalled || video.seeking || video.readyState < 3 ? this.stallAt ?? now : null;
    return { stalled, stalledFor: this.stallAt === null ? 0 : now - this.stallAt };
  }
  // A room that is not playing may be waiting for this member alone. When a landed
  // seek or a received segment completes what it needs to start, it learns it now, not
  // at the next tick. Only that turn is worth a message of its own: segments can arrive
  // by the dozen, and the room drops what exceeds a socket's budget.
  reportSoon() { if (this.state && this.state.phase !== 'playing' && !this.activating) this.report(undefined, true); }
  report(force, soon = false) {
    if (!this.state) return;
    // The film stands paused under a progress-bar gesture whose seek has not left
    // yet. Reported as drift, that pause froze the room, and the seek then carried
    // an epoch the room had just left: refused, the click was lost.
    if (this.seekTimer) return;
    // The room of a restarted server is not known yet: what is said of the old one means nothing.
    if (this.restarted && this.nextClock) return;
    // A socket that is not draining (a network frozen for a few seconds) would
    // queue reports that are stale on arrival and land as one burst: skip until
    // it drains, the next tick reports the situation as it is then. A backlog
    // alone is not a freeze: the PCM frames of a voice take share this socket
    // and keep it briefly non-empty on a slow uplink, so only a socket that has
    // not been seen empty for a while holds the reports back.
    const now = performance.now();
    if (!(this.ws?.bufferedAmount > 0)) this.drainedAt = now;
    else if (now - (this.drainedAt ?? now) > SOCKET_STALL_MS) return;
    const position = this.position();
    const switching = now < this.switchingUntil;
    let blockers = readyBlockers({
      switching,
      state: this.state, failure: this.failure,
      rendererReady: !this.colorRenderer || (this.colorRenderer.ready && !this.colorRenderer.failed),
      recovering: this.recovering, activated: this.activated, refused: this.activationBlocked && !this.activated, clockReady: this.clock.ready,
      hidden: document.hidden, online: navigator.onLine !== false,
      silent: !this.linked, coasting: this.coasting,
      seeking: this.video.seeking, readyState: this.video.readyState, paused: this.video.paused && this.holdUntil === null,
      ...this.stall(now), ahead: bufferEnd(this.video) - this.video.currentTime, lowBuffer: this.sync.lowBuffer,
      position, target: this.target(), serverNow: this.serverTime(),
    });
    // Nothing else holds this page back: it only wants some film ahead, and anybody can say no.
    if (this.gathering && !blockers.length) blockers = ['ahead'];
    const ready = force !== false && !blockers.length;
    // An event-forced report with every gate green means the element itself stalled.
    if (force === false && !blockers.length) blockers = ['stalled'];
    // This viewer's audio track can outlast the film the room shares: the rest is not its concern.
    const bufferedUntil = Math.max(position, Math.min(this.state.duration ?? Infinity, bufferEnd(this.video) - this.offset));
    if (this.state.phase === 'playing' && bufferedUntil - position <= this.sync.lowBuffer + 0.5) this.leanAt = now;
    const complete = ready && bufferedUntil >= Math.min(this.state.duration ?? Infinity, this.target() + this.sync.minBuffer);
    if (complete && this.sparing) { this.sparing = false; this.tuneBuffer(); }
    if (soon && (!complete || this.completeEpoch === this.state.epoch)) return;
    this.completeEpoch = complete ? this.state.epoch : null;
    // Where the span the playhead stands in begins: the room accepts a member parked
    // a few frames past its position when that is the first picture it can show.
    const head = playableSpan(timeRanges(this.video.buffered), this.video.currentTime)?.start;
    const bufferedStart = head === undefined ? null : Math.max(0, head - this.offset);
    // How far the picture can go without the network: what this page last said of it is what the
    // room relies on when it no longer hears from it.
    const coverUntil = Math.max(bufferedUntil, Math.min(this.state.duration ?? Infinity, (this.backend?.coverage?.(bufferEnd(this.video)) ?? 0) - this.offset));
    this.cover = Math.round(coverUntil - position);
    // The old sound goes only once the new one arrives: full now, the buffer has yet to empty.
    if (bufferedUntil - position < this.sync.minBuffer) this.dipped = true;
    else if (this.dipped) this.switchingUntil = 0;
    const sequence = this.sequence++;
    this.send({ type: 'report', epoch: this.state.epoch, sequence, position,
      bufferedUntil,
      bufferedStart, coverUntil: Math.round(coverUntil * 1000) / 1000, switching: switching ? this.switches : undefined,
      ready, rtt: this.clock.ready ? Math.round(this.clock.worst) : undefined,
      blockers: ready ? undefined : blockers, failure: this.failure ?? null, outlook: this.forecast ? this.outlook() : undefined,
      ackStartsAt: ready && this.scheduled === this.state.startsAt ? this.scheduled : null });
    // Le journal ne garde que les rapports dont la situation a changé.
    const signature = `${this.state.epoch}|${ready}|${(ready ? [] : blockers).join('+')}|${this.failure ?? ''}`;
    if (signature !== this.reportSignature) {
      this.reportSignature = signature;
      this.emit('report', { epoch: this.state.epoch, seq: sequence, pos: position, bufferedUntil, bufferedStart,
        ready, blockers: ready ? undefined : blockers, failure: this.failure ?? null,
        ahead: Math.max(0, bufferedUntil - position), cover: Math.round(coverUntil - position) });
    }
  }
  dispose() {
    this.disposed = true; if (this.subtitleFrame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(this.subtitleFrame);
    clearInterval(this.interval); clearInterval(this.pinger); clearInterval(this.initialPings); clearInterval(this.clocker); clearInterval(this.follower);
    clearTimeout(this.startTimer); clearTimeout(this.retry); clearTimeout(this.seekTimer); this.subtitleObserver?.disconnect(); this.listeners.forEach(remove => remove());
    this.ws?.close(1000); this.pauseLocal(); this.colorRenderer?.dispose(); this.colorRenderer = null; this.markShader(); this.backend?.destroy(); this.lastSubtitleTrack = null; this.video.removeAttribute('src'); this.video.load(); this.pendingPauses = 0; this.pendingPlays = 0;
    this.releaseWakeLock();
  }
}
