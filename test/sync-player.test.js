import test from 'node:test';
import assert from 'node:assert/strict';
import { SyncPlayer } from '../public/sync-player.js';
import { Room } from '../src/sync/room.js';

test('an engine without the dynamic-range query probes the decoder instead of forcing the shader', () => {
  const colorPath = media => {
    const calls = [];
    const player = Object.assign(Object.create(SyncPlayer.prototype), {
      rendition: { color: { version: 1, transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc', bitDepth: 10 } },
      hdrScreen: { matches: false, media }, loadToken: 1, setShader: on => calls.push(on),
    });
    const saved = globalThis.navigator;
    Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
    try { player.updateColorPath(); } finally { Object.defineProperty(globalThis, 'navigator', { value: saved, configurable: true, writable: true }); }
    return { calls, probing: player.probing };
  };
  assert.deepEqual(colorPath('(dynamic-range: high)'), { calls: [true], probing: undefined });
  assert.deepEqual(colorPath('not all'), { calls: [], probing: true });
});

// Minimal DOM for a real SyncPlayer: recorded listeners, a scriptable media
// element and a socket whose sent messages the test reads back.
function fakeDom(t) {
  const recorded = () => {
    const events = {};
    return { events, addEventListener: (name, handler) => (events[name] ??= []).push(handler), removeEventListener() {},
      fire(name, event = {}) { for (const handler of events[name] ?? []) handler(event); } };
  };
  const video = recorded(), doc = recorded(), win = recorded(), textTracks = recorded();
  textTracks[Symbol.iterator] = function* () {};
  Object.assign(video, { textTracks, paused: true, seeking: false, readyState: 4, currentTime: 0, playbackRate: 1,
    buffered: { length: 1, start: () => 0, end: () => 100 },
    play() { this.paused = false; return Promise.resolve(); }, pause() { this.paused = true; },
    load() {}, removeAttribute() {}, closest() { return null; }, getBoundingClientRect: () => ({ width: 0, height: 0 }) });
  const globals = ['document', 'window', 'location', 'matchMedia', 'ResizeObserver', 'WebSocket', 'requestAnimationFrame', 'navigator'];
  const saved = Object.fromEntries(globals.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const define = (key, value) => Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  define('document', Object.assign(doc, { hidden: false }));
  define('window', win);
  define('location', { protocol: 'https:', host: 'example.test' });
  define('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  define('ResizeObserver', class { observe() {} disconnect() {} });
  const sockets = [];
  define('WebSocket', class {
    static OPEN = 1; static CLOSING = 2; static CLOSED = 3;
    constructor() { this.readyState = 0; this.bufferedAmount = 0; sockets.push(this); }
    send() {} close() { this.readyState = 3; }
  });
  define('requestAnimationFrame', () => {});
  define('navigator', { onLine: true });
  let player;
  const activations = [];
  // A member that has not joined yet: load() only records the film, no engine runs here.
  const hold = () => {
    player = new SyncPlayer({ video, roomId: 'room', held: true, onStatus() {}, onState() {}, onTracks() {},
      onActivation: on => activations.push(on) });
    const loaded = [];
    player.load = movie => { loaded.push(movie.id); Object.assign(player, { movie, failure: null }); player.entryAt = player.entryPoint(); };
    return { player, loaded };
  };
  const create = () => {
    player = new SyncPlayer({ video, roomId: 'room', onStatus() {}, onState() {}, onTracks() {},
      onActivation: on => activations.push(on) });
    const sent = [];
    Object.assign(player.ws, { readyState: 1, send: message => sent.push(JSON.parse(message)) });
    for (let i = 0; i < 3; i++) player.clock.sample(performance.now() - 10, performance.now(), performance.now());
    player.lastMessage = performance.now();
    return { player, sent };
  };
  t.after(() => {
    if (player) { player.disposed = true; for (const timer of [player.interval, player.pinger, player.clocker, player.initialPings, player.follower]) clearInterval(timer);
      clearTimeout(player.seekTimer); clearTimeout(player.startTimer); clearTimeout(player.retry); }
    for (const key of globals) saved[key] ? Object.defineProperty(globalThis, key, saved[key]) : delete globalThis[key];
  });
  return { video, win, sockets, create, hold, activations };
}
// A state message through the socket handler, the way the room broadcasts it.
const deliver = (player, state) => player.ws.onmessage({ data: JSON.stringify({ type: 'state', state, members: [] }) });
const commands = sent => sent.filter(message => message.type === 'command');

test('reports are not stacked behind a socket that is not draining', t => {
  const { create } = fakeDom(t);
  const { player, sent } = create();
  player.state = { epoch: 1, phase: 'paused', position: 0, startsAt: null, duration: 100 };
  const reports = () => sent.filter(message => message.type === 'report').map(message => message.sequence);
  // A short backlog (PCM frames of a voice take) does not hold reports back.
  player.ws.bufferedAmount = 2048;
  player.report();
  assert.deepEqual(reports(), [0]);
  // A socket not seen empty for over a second is frozen: nothing is stacked.
  player.drainedAt = performance.now() - 1500;
  player.report(); player.report(false);
  assert.deepEqual(reports(), [0]);
  player.ws.bufferedAmount = 0;
  player.report();
  assert.deepEqual(reports(), [0, 1]);
});

test('a track that outlasts the film is reported up to the end of the film', t => {
  const { create } = fakeDom(t);
  const { player, sent } = create();
  // The element holds 100 s. The room refuses a report far past its own duration.
  player.state = { epoch: 1, phase: 'paused', position: 0, startsAt: null, duration: 90 };
  player.report();
  assert.equal(sent.find(message => message.type === 'report').bufferedUntil, 90);
});

test('a progress-bar drag sends one seek per gesture and one per epoch', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { create } = fakeDom(t);
  const { player, sent } = create();
  deliver(player, { epoch: 3, phase: 'paused', position: 10, startsAt: null, duration: 100 });
  // A drag fires one input per pointer move, about 60 per second.
  for (let i = 0; i < 60; i++) { player.seek(10 + i); t.mock.timers.tick(16); }
  assert.deepEqual(commands(sent), []);
  t.mock.timers.tick(150);
  assert.deepEqual(commands(sent).map(({ command, position, epoch }) => [command, position, epoch]), [['seek', 69, 3]]);
  // The gesture goes on before the room answered: nothing more is sent at this epoch.
  player.seek(80); t.mock.timers.tick(150);
  assert.equal(commands(sent).length, 1);
  // The answer opens a new epoch: the position the gesture settled on follows.
  deliver(player, { epoch: 4, phase: 'paused', position: 69, startsAt: null, duration: 100 });
  assert.deepEqual(commands(sent).map(({ command, position, epoch }) => [command, position, epoch]),
    [['seek', 69, 3], ['seek', 80, 4]]);
});

test('a click on the progress bar while the séance plays seeks without pausing it', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  const room = new Room({ now: () => performance.now() });
  room.join('me'); room.load(100);
  room.command('me', { epoch: room.epoch, type: 'play' });
  Object.assign(room, { phase: 'playing', startsAt: performance.now() - 1000, position: 19 });
  player.ws.send = message => {
    const parsed = JSON.parse(message); sent.push(parsed);
    if (parsed.type === 'command') room.command('me', { ...parsed, type: parsed.command });
  };
  player.activated = true;
  deliver(player, room.snapshot());
  video.paused = false; video.currentTime = 20;
  // Plyr's press handler pauses the media element; app.js brackets it.
  player.beginLocalToggle(); video.pause(); player.endLocalToggle();
  // The range input reports the clicked position.
  player.seek(60);
  t.mock.timers.tick(150);
  video.fire('pause');
  deliver(player, room.snapshot());
  // Release: Plyr plays the element again, its event lands after the self-caused window.
  player.beginLocalToggle(); video.play(); player.endLocalToggle();
  player.internalUntil = 0;
  video.fire('play');
  // Obeying the room, the player paused the element again: its own pause event follows.
  video.fire('pause');
  assert.deepEqual(commands(sent).map(message => message.command), ['seek']);
  assert.equal(room.wantsPlay, true);
  assert.notEqual(room.phase, 'paused');
  assert.equal(room.position, 60);
  // The room is preparing the new position: the element waits for the shared start.
  assert.equal(video.paused, true);
  // A real pause afterwards still reaches the room.
  deliver(player, { ...room.snapshot(), phase: 'playing', startsAt: performance.now() - 1000 });
  video.paused = false; video.pause(); video.fire('pause');
  assert.deepEqual(commands(sent).map(message => message.command), ['seek', 'pause']);
});

test('a report due while a seek settles does not cost the room its seek', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  const room = new Room({ now: () => performance.now() });
  room.join('me'); room.load(100);
  Object.assign(room, { phase: 'playing', wantsPlay: true, startsAt: performance.now() - 1000, position: 19 });
  const refused = [];
  // A distant room: what it answers has not come back when the seek leaves.
  player.ws.send = message => {
    const parsed = JSON.parse(message); sent.push(parsed);
    if (parsed.type === 'report') room.report('me', parsed);
    if (parsed.type === 'command' && !room.command('me', { ...parsed, type: parsed.command }).changed) refused.push(parsed.command);
  };
  player.activated = true;
  video.paused = false; video.currentTime = 20;
  deliver(player, room.snapshot());
  // The click lands 100 ms before the next report is due, inside the 150 ms the seek takes to settle.
  t.mock.timers.tick(100);
  player.beginLocalToggle(); video.pause(); player.endLocalToggle();
  player.seek(60);
  t.mock.timers.tick(150);
  assert.deepEqual(commands(sent).map(message => message.command), ['seek']);
  assert.deepEqual(refused, []);
  assert.equal(room.position, 60);
  // Reports come back with the first tick after the seek left.
  t.mock.timers.tick(150);
  assert.equal(sent.filter(message => message.type === 'report').length, 1);
});

test('a start interrupted by our own pause keeps the activation', async t => {
  const { video, create } = fakeDom(t);
  const { player } = create();
  let rejectPending = null;
  video.play = function () { this.paused = false; return new Promise((resolve, reject) => { rejectPending = reject; }); };
  video.pause = function () {
    this.paused = true;
    rejectPending?.(Object.assign(new Error('The play() request was interrupted by a call to pause()'), { name: 'AbortError' }));
    rejectPending = null;
  };
  player.activated = true; player.autoActivationTried = true; player.movie = { id: 'm' };
  const startsAt = player.serverTime() - 1;
  player.state = { epoch: 4, phase: 'playing', position: 10, startsAt, duration: 100 };
  player.scheduled = startsAt;
  const started = player.begin();
  // Another member stalls at the start: the room freezes and reconcile pauses.
  player.state = { epoch: 5, phase: 'buffering', position: 10, startsAt: null, duration: 100 };
  player.pauseLocal();
  await started;
  assert.equal(player.activated, true);
  assert.ok(!player.activationBlocked);
});

for (const late of [200, 1000]) test(`a start announced ${late} ms too late begins at once and is acknowledged`, t => {
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  player.activated = true; video.currentTime = 10;
  const startsAt = player.serverTime() - late;
  deliver(player, { epoch: 4, phase: 'playing', position: 10, startsAt, duration: 100 });
  assert.equal(video.paused, false);
  const report = sent.find(message => message.type === 'report');
  assert.equal(report.ready, true);
  assert.equal(report.ackStartsAt, startsAt);
});

test('a start due while a bar gesture settles leaves the film to the coming seek', async t => {
  const { video, create } = fakeDom(t);
  const { player } = create();
  player.activated = true;
  const startsAt = player.serverTime() - 1;
  player.state = { epoch: 4, phase: 'playing', position: 10, startsAt, duration: 100 };
  player.scheduled = startsAt;
  player.seek(60);
  await player.begin();
  assert.equal(video.paused, true);
});

test('a waiting room hears at once that a member has all it needs, and only once', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  const reports = () => sent.filter(message => message.type === 'report');
  let end = 12;
  video.buffered = { length: 1, start: () => 0, end: () => end };
  player.activated = true; player.decoded = true;
  deliver(player, { epoch: 4, phase: 'buffering', position: 10, startsAt: null, duration: 100 });
  video.seeking = true; player.report();
  const before = reports().length;
  // The seek landed, but 8 s of film are not there yet: nothing the room can use.
  video.seeking = false; video.fire('seeked');
  end = 16; player.reportSoon();
  assert.equal(reports().length, before);
  end = 20; player.reportSoon();
  assert.equal(reports().length, before + 1);
  assert.equal(reports().at(-1).ready, true);
  // The round trip rides along, for the room to size its next start.
  assert.ok(reports().at(-1).rtt >= 10);
  // The segments that follow say nothing new.
  for (end = 24; end < 80; end += 4) player.reportSoon();
  assert.equal(reports().length, before + 1);
  // Nor does a seek during playback, where the regular cadence is enough.
  player.state = { ...player.state, epoch: 5, phase: 'playing', startsAt: player.serverTime() + 1000 };
  video.fire('seeked');
  assert.equal(reports().length, before + 1);
});

test('a refused start still asks for a gesture', async t => {
  const { video, create, activations } = fakeDom(t);
  const { player } = create();
  video.play = () => Promise.reject(Object.assign(new Error('blocked'), { name: 'NotAllowedError' }));
  player.activated = true; player.movie = { id: 'm' };
  const startsAt = player.serverTime() - 1;
  player.state = { epoch: 4, phase: 'playing', position: 10, startsAt, duration: 100 };
  player.scheduled = startsAt;
  await player.begin();
  assert.equal(player.activated, false);
  assert.equal(player.activationBlocked, true);
  assert.equal(activations.at(-1), false);
});

test('an automatic activation that stalls asks for a click instead of loading forever', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { video, create, activations } = fakeDom(t);
  const { player } = create();
  let rejectPending = null;
  video.play = function () { this.paused = false; return new Promise((resolve, reject) => { rejectPending = reject; }); };
  video.pause = function () {
    this.paused = true;
    rejectPending?.(Object.assign(new Error('interrupted'), { name: 'AbortError' }));
    rejectPending = null;
  };
  player.movie = { id: 'm' }; player.loadToken = 1;
  player.state = { epoch: 1, phase: 'buffering', position: 0, startsAt: null, duration: 100 };
  const pending = player.activate();
  t.mock.timers.tick(3000);
  await pending;
  assert.equal(player.activated, false);
  assert.equal(player.activating, false);
  assert.equal(player.activationBlocked, true);
  assert.equal(activations.at(-1), false);
});

// What GET /api/rooms/:id answers, on a server clock far from the page's own.
const SERVER = 5e6;
const answer = (state, movie = { id: 'm', generation: 'g', maxSegmentSeconds: 4 }) => ({ movie, serverNow: performance.now() + SERVER,
  sync: { minBuffer: 8 }, state: { epoch: 1, startsAt: null, duration: 1000, ...state } });
const playingAt = position => answer({ phase: 'playing', position, startsAt: performance.now() + SERVER });
// The clock and the timers move together, promises settle between two steps.
function virtualTime(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  return async ms => { for (const end = now + ms; now < end;) { now += 50; t.mock.timers.tick(50); await Promise.resolve(); await Promise.resolve(); } };
}

test('a held member opens no socket before it joins, not even when the network returns', async t => {
  const advance = virtualTime(t);
  const { video, win, sockets, hold } = fakeDom(t);
  const { player } = hold();
  player.preload(answer({ phase: 'paused', position: 30 }));
  win.fire('online'); await advance(5000);
  assert.equal(sockets.length, 0);
  // A paused room has nothing to lose: the member joins at once.
  const goals = [];
  player.backend = { setBufferGoal: (...goal) => goals.push(goal) };
  player.welcome('Alex'); player.join(answer({ phase: 'paused', position: 30 }));
  assert.equal(sockets.length, 1);
  // It loads as far as everyone else once the room can start with it, not before: what
  // comes after the needed segments would slow them down.
  const sent = [];
  Object.assign(player.ws, { readyState: 1, send: message => sent.push(JSON.parse(message).type) });
  player.activated = true; player.ws.onopen();
  // The room waits for the first three round trips: they leave close together.
  await advance(150);
  assert.equal(sent.filter(type => type === 'ping').length, 3);
  for (let i = 0; i < 3; i++) player.clock.sample(performance.now() - 10, performance.now(), performance.now());
  let end = 36;
  video.buffered = { length: 1, start: () => 0, end: () => end }; video.currentTime = 30;
  deliver(player, { epoch: 1, phase: 'paused', position: 30, startsAt: null, duration: 1000 });
  await advance(400);
  assert.deepEqual(goals, []);
  end = 40; await advance(400);
  assert.deepEqual(goals, [[8, 25, false]]);
});

test('a server that does not give its clock is joined at once, as before', async t => {
  virtualTime(t);
  const { sockets, hold } = fakeDom(t);
  const { player, loaded } = hold();
  player.welcome('Alex'); player.join({ ...playingAt(30), serverNow: undefined });
  assert.equal(sockets.length, 1);
  // The film comes with the first state, and so does its position.
  assert.deepEqual(loaded, []);
});

test('the film of a held member stays silent until the viewer has given a name', async t => {
  const { video, hold } = fakeDom(t);
  const { player } = hold();
  let plays = 0;
  video.play = () => { plays++; return Promise.resolve(); };
  player.preload(answer({ phase: 'paused', position: 0 }));
  video.fire('canplay');
  assert.equal(plays, 0);
  player.welcome('Alex');
  assert.equal(plays, 1);
  await new Promise(setImmediate);
  assert.equal(player.activated, true);
});

test('a member joins a playing room once it holds the film, without stopping it before', async t => {
  const advance = virtualTime(t);
  const { video, sockets, hold } = fakeDom(t);
  const { player } = hold();
  const entries = [];
  player.observe((type, fields) => { if (type === 'entry') entries.push(fields); });
  let end = 32;
  video.buffered = { length: 1, start: () => 28, end: () => end };
  // 40 ms away, the film is loaded from two seconds ahead of the room.
  player.preload(playingAt(26), 40);
  assert.equal(player.entryAt, 28);
  video.currentTime = 28; video.fire('loadeddata');
  player.welcome('Alex'); player.join(playingAt(26), 40);
  await advance(3000);
  assert.equal(sockets.length, 0);
  // At 29 s, the room asks for 8 s and moves on while the socket opens.
  end = 37; await advance(100);
  assert.equal(sockets.length, 0);
  end = 40; await advance(200);
  assert.equal(sockets.length, 1);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].phase, 'playing');
});

test('a link that never catches up joins after five seconds, but not before the room is where the film starts', async t => {
  const advance = virtualTime(t);
  const { video, sockets, hold } = fakeDom(t);
  const { player } = hold();
  video.buffered = { length: 1, start: () => 27, end: () => 31 };
  player.preload(playingAt(26), 40); video.currentTime = 28; video.fire('loadeddata');
  player.welcome('Alex'); player.join(playingAt(26), 40);
  await advance(4900);
  assert.equal(sockets.length, 0);
  await advance(300);
  assert.equal(sockets.length, 1);
  // The room went back behind the dialog and the film is aimed again, five seconds ahead:
  // joined before that point, all of it would be thrown away.
  const far = hold(), before = sockets.length;
  far.player.welcome('Alex'); far.player.join(playingAt(26), 280);
  await advance(3000);
  video.buffered = { length: 1, start: () => 33, end: () => 36 };
  far.player.entryAt = video.currentTime = 33;
  await advance(3000);
  assert.equal(sockets.length, before);
  await advance(1000);
  assert.equal(sockets.length, before + 1);
});

test('a film changed behind the name dialog is loaded again, the same one is kept', t => {
  virtualTime(t);
  const { hold } = fakeDom(t);
  const { player, loaded } = hold();
  player.preload(playingAt(10)); player.preload(playingAt(12));
  assert.deepEqual(loaded, ['m']);
  player.preload(answer({ phase: 'paused', position: 0 }, { id: 'other', generation: 'g' }));
  assert.deepEqual(loaded, ['m', 'other']);
  // A download that failed while nobody was looking gets another try.
  player.failure = 'Chargement interrompu.';
  player.preload(answer({ phase: 'paused', position: 0 }, { id: 'other', generation: 'g' }));
  assert.deepEqual(loaded, ['m', 'other', 'other']);
});

test('the film follows a room that plays behind the name dialog, inside what is loaded', async t => {
  const advance = virtualTime(t);
  const { video, hold } = fakeDom(t);
  const { player } = hold();
  let end = 60;
  video.buffered = { length: 1, start: () => 26, end: () => end };
  player.preload(playingAt(26), 40); video.currentTime = 28; video.fire('loadeddata');
  await advance(4500);
  assert.equal(video.currentTime, 28);
  await advance(8500);
  assert.ok(video.currentTime > 35 && video.currentTime <= 39, `${video.currentTime}`);
  // The room passed the end of the buffer: the segment on its way still serves.
  end = 38; const kept = video.currentTime;
  await advance(2000);
  assert.equal(video.currentTime, kept);
  // Out of its reach, the film is aimed ahead of the room again.
  await advance(3000);
  assert.ok(video.currentTime > 43, `${video.currentTime}`);
  // A seek back leads there as well.
  player.preload(answer({ phase: 'paused', position: 5 }));
  assert.equal(video.currentTime, 5);
});

// The room plays at 20 s, this member is in step and holds 100 s.
const inStep = (player, video, { ahead = 100 } = {}) => {
  player.activated = true; player.sync.lowBuffer = 5;
  video.buffered = { length: 1, start: () => 0, end: () => video.currentTime + ahead };
  Object.assign(video, { currentTime: 20, paused: false });
  for (let i = 0; i < 3; i++) player.clock.sample(performance.now() - 10, performance.now(), performance.now());
  deliver(player, { epoch: 4, phase: 'playing', position: 15, startsAt: performance.now() - 5000, duration: 1000 });
};

// Cut off: the socket is gone, the room was playing when last heard.
const cutOff = player => { player.protocol = 2; player.sync.outageMax = 120_000; player.ws.readyState = 3; player.ws.onclose({ code: 1006 }); };

test('the end of the film during a cut is the end, not a loop', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player } = create();
  inStep(player, video, { ahead: 30 }); player.decoded = true;
  let plays = 0; video.play = function () { plays++; this.paused = false; return Promise.resolve(); };
  deliver(player, { epoch: 5, phase: 'playing', position: 990, startsAt: performance.now() - 8000, duration: 1000 });
  Object.assign(video, { currentTime: 998, paused: false });
  cutOff(player); clearTimeout(player.retry); plays = 0;
  // What an element does on reaching its end.
  await advance(2000); Object.assign(video, { currentTime: 1000, paused: true, ended: true }); video.fire('pause');
  await advance(5000);
  assert.equal(plays, 0); assert.equal(video.currentTime, 1000);
});

test('a page that holds no more film no longer says it goes on', async t => {
  virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player } = create();
  let ahead = 30;
  inStep(player, video); video.buffered = { length: 1, start: () => 0, end: () => video.currentTime + ahead };
  cutOff(player); clearTimeout(player.retry);
  assert.equal(player.coasting, true);
  ahead = 0; assert.equal(player.coasting, false);
});

test('a question to the room that never gets its answer does not end the reconnections', async t => {
  const advance = virtualTime(t);
  const { video, create, sockets } = fakeDom(t);
  const { player } = create();
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
  Object.defineProperty(globalThis, 'fetch', { configurable: true, writable: true, value: (url, { signal } = {}) => new Promise((resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('aborted')))) });
  t.after(() => Object.defineProperty(globalThis, 'fetch', saved));
  inStep(player, video); player.protocol = 2; player.sync.outageMax = 120_000;
  const refuse = () => { const { ws } = player; if (ws.readyState === 0) { ws.readyState = 3; ws.onclose({ code: 1006 }); } };
  cutOff(player);
  for (let i = 0; i < 60; i++) { refuse(); await advance(1000); }
  // Cut off and playing on its own film, it also tries often: what it holds runs out.
  assert.ok(sockets.length > 6, `${sockets.length} sockets in a minute`);
});

test('a change of language is announced until the sound is back, not until the next report', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  let ahead = 30;
  inStep(player, video); video.buffered = { length: 1, start: () => 0, end: () => video.currentTime + ahead };
  const last = () => sent.filter(message => message.type === 'report').at(-1), step = async () => { player.lastMessage = performance.now(); video.currentTime += 0.2; await advance(200); };
  player.changeTrack('audio', 1);
  await step(); assert.equal(last().switching, 1);
  ahead = 3; await step(); assert.equal(last().switching, 1); assert.equal(last().ready, true);
  ahead = 12; await step(); await step(); assert.equal(last().switching, undefined);
});

test('a page keeps one seat through its connections, and says so', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { create, sockets, hold } = fakeDom(t);
  const urls = [], Socket = WebSocket;
  globalThis.WebSocket = class extends Socket { constructor(url) { super(url); urls.push(new URL(url)); } };
  const { player } = create();
  const webcam = []; player.onWebcam = message => webcam.push(message && message.action);
  const welcome = message => player.ws.onmessage({ data: JSON.stringify({ type: 'welcome', sync: {}, ...message }) });
  welcome({ id: 'me', resumed: false });
  player.ws.onclose({ code: 1006 }); t.mock.timers.tick(250);
  assert.deepEqual(urls.map(url => url.searchParams.get('v')), ['2', '2']);
  assert.match(urls[0].searchParams.get('seat'), /^[a-f0-9]{32}$/);
  assert.equal(urls[0].searchParams.get('seat'), urls[1].searchParams.get('seat'));
  // The camera goes from one page to the other: a cut of the room is not its end.
  assert.deepEqual(webcam, []);
  welcome({ id: 'me', resumed: true });
  assert.deepEqual(webcam, ['resumed']);
  player.ws.onclose({ code: 1006 }); t.mock.timers.tick(250);
  welcome({ id: 'someone-new', resumed: false });
  assert.deepEqual(webcam, ['resumed', null]);
  assert.equal(player.memberId, 'someone-new');
  player.ws.onclose({ code: 1000 });
  assert.deepEqual(webcam, ['resumed', null, null]);
});

test('a restarted server is read on its own clock, even if the first connection to it drops at once', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { create } = fakeDom(t);
  const { player } = create();
  const say = message => player.ws.onmessage({ data: JSON.stringify(message) });
  const connect = (bootId, offset, pongs = 3) => {
    player.ws.onopen(); say({ type: 'welcome', id: 'me', sync: {}, protocol: 2, bootId, resumed: true });
    for (let i = 0; i < pongs; i++) { const now = performance.now(); say({ type: 'pong', sentAt: now, serverNow: now + offset }); }
  };
  const state = epoch => say({ type: 'state', state: { epoch, phase: 'paused', position: epoch, startsAt: null, duration: 100 }, members: [] });
  const drop = () => { player.ws.onclose({ code: 1006 }); t.mock.timers.tick(5000); };
  connect('first', 5000); state(1);
  assert.equal(Math.round(player.clock.offset), 5000);
  // Reached, then lost before its clock could be measured: what it said stays unread.
  drop(); connect('second', -9000, 1); state(2);
  assert.equal(player.state.epoch, 1);
  drop(); connect('second', -9000, 1); state(3);
  assert.equal(player.state.epoch, 1);
  for (let i = 0; i < 2; i++) { const now = performance.now(); say({ type: 'pong', sentAt: now, serverNow: now - 9000 }); }
  assert.deepEqual([player.state.epoch, Math.round(player.clock.offset)], [3, -9000]);
  // The same run from then on: read at once, on the clock in use.
  drop(); connect('second', -9000, 0); state(4);
  assert.equal(player.state.epoch, 4);
});

test('the page that ran short gathers film before it is ready again, and no other', t => {
  for (const [ahead, gathers, cause] of [[4, true, 'low-buffer'], [4, true, 'stale-report'], [4, true, 'resume'], [40, false, 'low-buffer'], [4, false, 'seek'], [4, false, 'join']]) {
    const { video, create } = fakeDom(t);
    const { player, sent } = create();
    inStep(player, video, { ahead });
    // Half the speed of the film, ten minutes to go.
    const segments = Array.from({ length: 150 }, (_, i) => ({ start: i * 4, end: i * 4 + 4, bytes: 400, left: 400 }));
    let lead = ahead, full = false;
    player.movie = { id: 'movie' }; player.map = { version: 1, tracks: [] };
    player.backend = { coverage: end => end, meter: { rate: 50 }, get full() { return full; }, outlook: () => ({ segments: segments.filter(({ end }) => end > video.currentTime).map(segment => segment.end <= video.currentTime + lead ? { ...segment, left: 0 } : segment), position: video.currentTime, rate: 50 }) };
    player.report();
    // A segment lands before the room is heard: too late, it has stopped.
    lead = 12; video.buffered = { length: 1, start: () => 0, end: () => video.currentTime + lead };
    deliver(player, { epoch: 5, phase: 'buffering', position: video.currentTime, startsAt: null, duration: 1000, cause });
    const last = () => { player.forecastAt = -Infinity; player.foresee(); player.report(); return sent.filter(message => message.type === 'report').at(-1); };
    assert.deepEqual([last().ready, last().blockers], gathers ? [false, ['ahead']] : [true, undefined], `${ahead} s, ${cause}`);
    assert.equal(last().outlook.state, 'wait');
    if (!gathers) continue;
    // Nothing more comes in, or there is enough: ready.
    full = true; assert.equal(last().ready, true); full = false; assert.equal(last().ready, false);
    lead = 91; assert.equal(last().ready, true); lead = 12;
    // Started all the same: the page follows, and the next stop is judged anew.
    deliver(player, { epoch: 5, phase: 'playing', position: video.currentTime, startsAt: performance.now(), duration: 1000 });
    assert.equal(last().blockers?.includes('ahead') ?? false, false);
  }
});

test('a seek lost on the way does not block the next ones, and is never sent later', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  inStep(player, video);
  const seeks = () => commands(sent).filter(({ command }) => command === 'seek').map(({ position }) => position);
  const step = async ms => { for (let i = 0; i < ms / 100; i++) { player.lastMessage = performance.now(); await advance(100); } };
  player.seek(100); await step(200);
  assert.deepEqual(seeks(), [100]);
  // The room never answers: the epoch stays. The next gesture waits for a while, then goes.
  player.seek(200); await step(200);
  assert.deepEqual(seeks(), [100]);
  await step(3000); deliver(player, { ...player.state });
  assert.deepEqual(seeks(), [100, 200]);
  // Cut off with a gesture still waiting: back on the same seat, it is forgotten and the next one goes.
  player.seek(300); await step(200);
  player.ws.onclose({ code: 1006 }); await advance(300);
  Object.assign(player.ws, { readyState: 1, send: message => sent.push(JSON.parse(message)) });
  player.lastMessage = performance.now(); deliver(player, { ...player.state });
  assert.deepEqual(seeks(), [100, 200]);
  player.seek(400); await step(200);
  assert.deepEqual(seeks(), [100, 200, 400]);
});

test('a hiccup of less than a second with film in hand stays unknown to the room', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  inStep(player, video);
  const reports = () => sent.filter(message => message.type === 'report'), keep = () => { player.lastMessage = performance.now(); };
  video.readyState = 2; video.fire('waiting');
  for (let i = 0; i < 4; i++) { await advance(200); keep(); }
  assert.ok(reports().length > 2 && reports().every(report => report.ready), JSON.stringify(reports().find(report => !report.ready)));
  // It lasts: the room has to know.
  await advance(400);
  assert.equal(reports().at(-1).ready, false);
  assert.ok(reports().at(-1).blockers.includes('stalled') && reports().at(-1).blockers.includes('data'));
  // The picture is back, even if the browser never says so.
  video.readyState = 4; video.currentTime = 21.5; keep();
  await advance(200);
  assert.equal(reports().at(-1).ready, true);
});

test('running out of film is told at once', async t => {
  virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  inStep(player, video, { ahead: 2 });
  video.readyState = 2; video.fire('waiting');
  const report = sent.filter(message => message.type === 'report').at(-1);
  assert.equal(report.ready, false);
  assert.ok(report.blockers.includes('stalled'));
});

test('a hole the engine steps over is no command, a seek of the system player is one', t => {
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  inStep(player, video); player.decoded = true;
  player.backend = {};
  video.fire('seeking');
  assert.deepEqual(commands(sent), []);
  player.backend = { relaysSeeks: true };
  video.fire('seeking');
  assert.deepEqual(commands(sent).map(({ command }) => command), ['seek']);
});

test('losing the network asks nobody to pause', t => {
  const { video, win, create } = fakeDom(t);
  const { player, sent } = create();
  inStep(player, video);
  navigator.onLine = false; win.fire('offline');
  assert.deepEqual(commands(sent), []);
  assert.ok(sent.at(-1).blockers.includes('offline'));
});

test('a hidden tab whose timers sleep still answers the room and starts with it', async t => {
  const { video, create } = fakeDom(t);
  const { player, sent } = create();
  inStep(player, video);
  for (const timer of [player.interval, player.pinger]) clearInterval(timer);
  document.hidden = true; sent.length = 0;
  player.sentAt = performance.now() - 600;
  const state = { epoch: 5, phase: 'buffering', position: 20, startsAt: null, duration: 1000 };
  deliver(player, state);
  const pings = () => sent.filter(({ type }) => type === 'ping').length;
  assert.ok(sent.some(({ type }) => type === 'report'));
  assert.equal(pings(), 1);
  // Not once per message: five states a second reach it.
  deliver(player, state);
  assert.equal(pings(), 1);
  // The start was armed on a timer that never fires: the next message past it does.
  deliver(player, { epoch: 6, phase: 'playing', position: 20, startsAt: performance.now() + 30, duration: 1000 });
  clearTimeout(player.startTimer); assert.equal(video.paused, true);
  await new Promise(resolve => setTimeout(resolve, 60));
  deliver(player, { epoch: 6, phase: 'playing', position: 20, startsAt: player.state.startsAt, duration: 1000 });
  assert.equal(video.paused, false);
});

test('one hiccup does not condemn playback speed, a device deaf to it is found out', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player } = create();
  inStep(player, video);
  clearInterval(player.interval);
  const run = async (rate, seconds, lost = 0) => {
    video.playbackRate = rate;
    for (let i = 0; i < seconds * 5; i++) { player.checkSpeed(); await advance(200); video.currentTime += 0.2 * rate; }
    video.currentTime -= lost; player.checkSpeed();
  };
  // 100 ms lost between two looks, in one measure out of three.
  await run(1.04, 4.8, 0.1); await run(1.04, 11);
  assert.equal(player.rateWorks, true);
  video.playbackRate = 1; player.checkSpeed();
  const deaf = async seconds => { video.playbackRate = 1.04; for (let i = 0; i < seconds * 5; i++) { player.checkSpeed(); await advance(200); video.currentTime += 0.2; } };
  await deaf(6); assert.equal(player.rateWorks, true);
  await deaf(6); assert.equal(player.rateWorks, false);
  assert.equal(video.playbackRate, 1);
});

test('a pause asked for during a local hold is not undone when the hold ends', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player } = create();
  inStep(player, video); clearInterval(player.interval);
  player.hold(1.5);
  assert.equal(video.paused, true);
  player.seek(50);
  await advance(100); player.lastMessage = performance.now();
  assert.equal(player.holdUntil, null);
  assert.equal(player.holding(), false);
  assert.equal(video.paused, true);
});

test('a seek the browser lost is made again, while one still waiting for its film is left alone', async t => {
  const advance = virtualTime(t);
  const { video, hold } = fakeDom(t);
  const { player } = hold();
  let end = 4.01;
  video.buffered = { length: 1, start: () => 0, end: () => end };
  player.preload(playingAt(4), 0);
  Object.assign(video, { currentTime: 3.95, seeking: true }); video.fire('seeking'); player.decoded = true;
  await advance(6000);
  // Nothing received past it: the seek waits for the network, another one would change nothing.
  assert.equal(video.currentTime, 3.95);
  end = 28;
  await advance(1000);
  assert.ok(video.currentTime > 9, `still at ${video.currentTime}`);
});

test('a lost seek does not hold the room back', async t => {
  const advance = virtualTime(t);
  const { video, create } = fakeDom(t);
  const { player } = create();
  player.decoded = true;
  Object.assign(video, { currentTime: 3.95, seeking: true }); video.fire('seeking');
  const state = { epoch: 1, phase: 'paused', position: 12, startsAt: null, duration: 100 };
  deliver(player, state);
  assert.equal(video.currentTime, 3.95);
  await advance(3100); player.lastMessage = performance.now();
  for (let i = 0; i < 3; i++) player.clock.sample(performance.now() - 10, performance.now(), performance.now());
  player.reconcile();
  assert.equal(video.currentTime, 12);
});

test('a room that went back behind the oldest segment kept is aimed at again', t => {
  virtualTime(t);
  const { video, hold } = fakeDom(t);
  const { player } = hold();
  player.preload(playingAt(26), 40); video.currentTime = 28; video.fire('loadeddata');
  // The playhead followed the room for a while, and the start of the film was dropped.
  video.buffered = { length: 1, start: () => 60, end: () => 140 }; video.currentTime = 120;
  // Still inside what is kept: nothing to load again.
  player.preload(playingAt(70), 40);
  assert.equal(video.currentTime, 120);
  player.preload(playingAt(40), 40);
  assert.equal(video.currentTime, 42);
});

test('after a server restart the player stops retrying once the room is gone', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { create } = fakeDom(t);
  const { player } = create();
  const statuses = [], asked = [];
  player.onStatus = message => statuses.push(message);
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  let status = 503;
  globalThis.fetch = url => { asked.push(url); return Promise.resolve({ status }); };
  player.ws.onclose({ code: 1006 });
  assert.deepEqual(asked, []);
  t.mock.timers.tick(2000);
  player.ws.onclose({ code: 1006 });
  await new Promise(setImmediate);
  assert.deepEqual(asked, ['/api/rooms/room']);
  assert.equal(player.failure, undefined);
  t.mock.timers.tick(4000);
  status = 401;
  player.ws.onclose({ code: 1006 });
  await new Promise(setImmediate);
  assert.equal(player.failure, 'Room fermée ou session expirée.');
  assert.equal(statuses.at(-1), 'Room fermée ou session expirée.');
  const sockets = asked.length;
  t.mock.timers.tick(60_000);
  assert.equal(asked.length, sockets);
});

test('a dropped socket is retried after 250 ms, then 2, 4, 8 s up to 30 s, and a full séance every 15 s', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { sockets, create } = fakeDom(t);
  const { player } = create();
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  globalThis.fetch = () => Promise.resolve({ status: 503 });
  // Closes the current socket and returns how long the player waits before opening the next one.
  const delay = async code => {
    const before = sockets.length;
    player.ws.onclose({ code });
    // After two failed opens the player asks the server whether the room still exists before it retries.
    await new Promise(setImmediate);
    for (let ms = 0; ms <= 40_000; ms += 50) {
      if (sockets.length > before) return ms;
      t.mock.timers.tick(50);
    }
    return null;
  };
  const drops = async count => { const delays = []; while (count--) delays.push(await delay(1006)); return delays; };
  assert.deepEqual(await drops(7), [250, 2000, 4000, 8000, 16_000, 30_000, 30_000]);
  // A socket that opens starts the sequence again.
  player.ws.onopen();
  assert.deepEqual(await drops(2), [250, 2000]);
  // A full séance accepts the socket only to say so, and keeps its steady pace.
  for (let i = 0; i < 2; i++) { player.ws.onopen(); assert.equal(await delay(4001), 15_000); }
  assert.deepEqual(await drops(2), [250, 2000]);
});

test('window online reconnects immediately without waiting for exponential backoff', t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { win, sockets, create } = fakeDom(t);
  const { player } = create();
  const saved = globalThis.fetch;
  t.after(() => { globalThis.fetch = saved; });
  globalThis.fetch = () => Promise.resolve({ status: 200 });
  // Simulate a closed socket with deep exponential backoff already built up.
  player.retries = 4;
  player.ws.readyState = 3;
  player.ws.onclose({ code: 1006 });
  const beforeOnline = sockets.length;
  assert.ok(player.retries >= 5);
  // Network returns: reconnect immediately, reset retries, cancel pending backoff timer.
  win.fire('online');
  assert.equal(player.retries, 0);
  assert.equal(sockets.length, beforeOnline + 1);
  // Pending backoff timer was cleared, so ticking does not open an extra socket.
  t.mock.timers.tick(35_000);
  assert.equal(sockets.length, beforeOnline + 1);
  // Firing online while already connecting or open does not open another socket.
  player.ws.readyState = 1;
  win.fire('online');
  assert.equal(sockets.length, beforeOnline + 1);
  // After a permanent closure (code 1000), online does not reconnect.
  player.ws.readyState = 3;
  player.ws.onclose({ code: 1000 });
  win.fire('online');
  assert.equal(sockets.length, beforeOnline + 1);
});

test('lightweight state ticks omitting movie do not unload the current film', t => {
  const { create } = fakeDom(t);
  const { player } = create();
  const loaded = [];
  player.load = movie => { loaded.push(movie); player.movie = movie; };
  const film = { id: 'm1', generation: 'g1', title: 'Film' };
  player.ws.onmessage({ data: JSON.stringify({ type: 'state', movie: film, state: { epoch: 1, phase: 'paused', position: 0, startsAt: null, duration: 100 }, members: [] }) });
  assert.equal(loaded.length, 1);
  assert.equal(player.movie.id, 'm1');
  // A lightweight tick omits `movie` (undefined): film stays loaded.
  player.ws.onmessage({ data: JSON.stringify({ type: 'state', state: { epoch: 1, phase: 'paused', position: 0, startsAt: null, duration: 100 }, members: [] }) });
  assert.equal(loaded.length, 1);
  assert.equal(player.movie.id, 'm1');
  // Explicitly clearing the film with `movie: null` still unloads it.
  player.ws.onmessage({ data: JSON.stringify({ type: 'state', movie: null, state: { epoch: 2, phase: 'paused', position: 0, startsAt: null, duration: 0 }, members: [] }) });
  assert.equal(loaded.length, 2);
  assert.equal(player.movie, null);
});

test('cuechange avoids layout reads, full cue scans and redundant caption updates', t => {
  const { video, create } = fakeDom(t);
  let rectReads = 0, propWrites = 0, captionUpdates = 0, controlsHidden = true;
  const stage = { style: { setProperty: () => { propWrites++; } } };
  const controls = { getBoundingClientRect: () => { rectReads++; return { height: 150 }; } };
  const container = { classList: { contains: name => name === 'plyr--hide-controls' && controlsHidden }, querySelector: () => controls };
  video.closest = selector => selector === '.video-stage' ? stage : selector === '.plyr' ? container : null;
  video.getBoundingClientRect = () => { rectReads++; return { width: 1280, height: 720 }; };
  video.videoWidth = 1280; video.videoHeight = 720;
  const { player } = create();
  player.subtitleChoice = 0;
  player.colorRenderer = { updateCaptions: () => { captionUpdates++; } };
  const listeners = {};
  let inactiveReads = 0, laterReads = 0;
  const activeCue = { startTime: 0, endTime: 5, snapToLines: true, line: 'auto', lineAlign: 'start' };
  const inactiveCue = { startTime: 10, endTime: 15, snapToLines: false, line: 84, lineAlign: 'end' };
  const laterCue = { startTime: 20, endTime: 25, snapToLines: false, line: 84, lineAlign: 'end' };
  const cues = { length: 3, 0: activeCue, [Symbol.iterator]() { return [this[0], this[1], this[2]][Symbol.iterator](); } };
  Object.defineProperty(cues, 1, { enumerable: true, get: () => { inactiveReads++; return inactiveCue; } });
  Object.defineProperty(cues, 2, { enumerable: true, get: () => { laterReads++; return laterCue; } });
  const track = {
    kind: 'subtitles', mode: 'showing', cues, activeCues: [activeCue],
    addCue(cue) { return cue; }, removeCue() {},
    addEventListener(name, fn) { (listeners[name] ??= []).push(fn); },
    removeEventListener() {},
  };
  video.textTracks[Symbol.iterator] = function* () { yield track; };
  // Initial addtrack runs positionSubtitles once and sets --subtitle-size once.
  video.textTracks.fire('addtrack', { track });
  assert.equal(propWrites, 1);
  assert.equal(captionUpdates, 1);
  // Reset counters before cuechange.
  rectReads = 0; propWrites = 0; captionUpdates = 0; inactiveReads = 0; laterReads = 0;
  video.currentTime = 6;
  const freshActive = { startTime: 5, endTime: 9, snapToLines: true, line: 'auto', lineAlign: 'start' };
  track.activeCues = [freshActive];
  for (const fn of listeners.cuechange ?? []) fn();
  assert.equal(rectReads, 0);
  assert.equal(propWrites, 0);
  assert.equal(captionUpdates, 0);
  assert.equal(inactiveReads, 0);
  assert.equal(laterReads, 0);
  assert.equal(freshActive.snapToLines, false);
  assert.equal(freshActive.line, 84);
  // Unchanged size and line during positionSubtitles skip setProperty and full cue re-stamp.
  player.positionSubtitles();
  assert.equal(propWrites, 0);
  assert.equal(laterReads, 0);
  // Controls becoming visible changes subtitleLine and re-stamps all cues + captions.
  controlsHidden = false;
  captionUpdates = 0;
  player.positionSubtitles();
  assert.ok(laterReads > 0);
  assert.ok(laterCue.line < 84);
  assert.equal(captionUpdates, 1);
});

test('the film starts loading before the colour renderer, and stops if the renderer cannot start', t => {
  const { create, video } = fakeDom(t);
  const { player } = create();
  // Safari path: the engine is ready as soon as the element has its source.
  Object.assign(video, { canPlayType: () => 'probably', removeAttribute(name) { delete this[name]; } });
  globalThis.navigator.vendor = 'Apple Computer, Inc.';
  let source;
  globalThis.document.createElement = () => {
    source ??= video.src;
    return { style: {}, setAttribute() {}, getContext: () => null };
  };
  player.load({ id: 'film', renditions: [{ id: 'original', manifest: 'master.m3u8',
    color: { version: 1, transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc', bitDepth: 10 } }] });
  assert.equal(source, '/media/film/master.m3u8');
  assert.match(player.failure, /accélération graphique/);
  assert.deepEqual([player.colorRenderer, player.backend, video.src], [null, null, undefined]);
});
