import test from 'node:test';
import assert from 'node:assert/strict';
import { Clock, bufferEnd, SyncPlayer } from '../public/sync-player.js';
import { decide, memberReady, readyBlockers, canBegin, playableSpan } from '../public/sync-core.js';
import { Room } from '../src/sync/room.js';

test('clock estimates offset using the shortest round trip and expires old samples', () => {
  const clock = new Clock();
  clock.sample(100, 140, 1120); clock.sample(200, 220, 1210); clock.sample(300, 380, 1340);
  assert.equal(clock.offset, 1000); assert.equal(clock.ready, true);
  clock.sample(30_000, 30_020, 32_010);
  assert.equal(clock.offset, 2000); assert.equal(clock.ready, false);
});

test('clock calibrates successfully on high-latency transcontinental links (up to 1200ms RTT)', () => {
  const clock = new Clock();
  // Transcontinental round-trip (e.g. 600ms RTT)
  clock.sample(100, 700, 1400); clock.sample(1000, 1620, 2310); clock.sample(2000, 2580, 3290);
  assert.equal(clock.ready, true);
  assert.equal(clock.best.rtt, 580);
  // Extremely degraded satellite or congested mobile link (> 1200ms)
  const slow = new Clock();
  slow.sample(100, 1400, 1750); slow.sample(1000, 2350, 2675); slow.sample(2000, 3300, 3650);
  assert.equal(slow.ready, false);
});

test('clock names the slowest of the latest round trips', () => {
  const clock = new Clock();
  clock.sample(0, 900, 450); clock.sample(1000, 1030, 1015); clock.sample(2000, 2050, 2025); clock.sample(3000, 3040, 3020);
  assert.equal(clock.worst, 50);
  clock.sample(4000, 4400, 4200);
  assert.equal(clock.worst, 400);
});

test('keeps audio at normal speed and pauses the group for excessive drift', () => {
  const base = {
    activating: false, state: { phase: 'playing', startsAt: 0, position: 10, duration: 100 },
    clockReady: true, hidden: false, online: true, silent: false,
    decoded: true, seeking: false, paused: false, currentTime: 9.8, bufferedStart: 0,
    target: 10, serverNow: 3000, activated: true, scheduled: 0,
  };
  assert.deepEqual(decide(base), { normalizeRate: true });
  // Drift up to 1.2 s stays at normal rate (1.0x) to preserve film audio/video fidelity.
  assert.deepEqual(decide({ ...base, currentTime: 8.9 }), { normalizeRate: true });
  // Mid-range drift gently stretches the playback rate instead of freezing the room.
  assert.deepEqual(decide({ ...base, currentTime: 8.7 }), { rate: 1.04 });
  assert.deepEqual(decide({ ...base, currentTime: 11.3 }), { rate: 0.96 });
  // A correcting member keeps correcting until drift falls under the 0.5 s release band.
  assert.deepEqual(decide({ ...base, currentTime: 9.4, rate: 1.04 }), { rate: 1.04 });
  assert.deepEqual(decide({ ...base, currentTime: 9.6, rate: 1.04 }), { normalizeRate: true });
  assert.deepEqual(decide({ ...base, currentTime: 7.2 }), { pause: true, reportUnready: true });
  // A backward seek must reload evicted segments rather than clamp to the buffered range.
  const paused = { ...base, state: { ...base.state, phase: 'paused' }, currentTime: 44, bufferedStart: 40 };
  assert.equal(decide(paused).seekTo, 10);
  // Before the first decoded frame a seek would wedge the media element on some engines.
  assert.equal(decide({ ...paused, decoded: false }).seekTo, undefined);
});

test('a start position behind the film head aims at the head instead of re-seeking', () => {
  const waiting = {
    activating: false, state: { phase: 'buffering', startsAt: null, position: 0, duration: 100 },
    clockReady: true, hidden: false, online: true, silent: false,
    decoded: true, seeking: false, paused: true, currentTime: 0.12, bufferedStart: 0.12,
    target: 0, serverNow: 3000, activated: true, scheduled: null,
  };
  // The media cannot present anything before 0.12 s, so a seek to 0 lands back on the
  // head every tick and the room never sees an alignment: the head is the target.
  assert.deepEqual(decide(waiting), { pause: true });
  // A head further ahead than a few frames is real content, not a landing offset.
  assert.equal(decide({ ...waiting, currentTime: 5, bufferedStart: 5 }).seekTo, 0);
});

test('the post-start stabilization window absorbs decoder warm-up drift', () => {
  const base = {
    activating: false, state: { phase: 'playing', startsAt: 0, position: 10, duration: 100 },
    clockReady: true, hidden: false, online: true, silent: false,
    decoded: true, seeking: false, paused: false, currentTime: 8.7, bufferedStart: 0,
    target: 10, serverNow: 200, activated: true, scheduled: 0,
  };
  // video.play() takes ~80-250 ms to move currentTime: drift inside 500 ms of
  // startsAt must not engage the WSOLA resampler mid-warm-up.
  assert.deepEqual(decide(base), { normalizeRate: true });
  assert.deepEqual(decide({ ...base, currentTime: 11.3 }), { normalizeRate: true });
  // A real desync still corrects, even inside the window.
  assert.deepEqual(decide({ ...base, currentTime: 8.4 }), { rate: 1.04 });
  assert.deepEqual(decide({ ...base, currentTime: 11.6 }), { rate: 0.96 });
  assert.deepEqual(decide({ ...base, currentTime: 7.4 }), { pause: true, reportUnready: true });
  // Past 500 ms the regular thresholds apply again.
  assert.deepEqual(decide({ ...base, serverNow: 500 }), { rate: 1.04 });
  assert.deepEqual(decide({ ...base, serverNow: 499 }), { normalizeRate: true });
});

test('a playing phase before startsAt arms the local start timer once', () => {
  const base = {
    activating: false, state: { phase: 'playing', startsAt: 5000, position: 0, duration: 100 },
    clockReady: true, hidden: false, online: true, silent: false,
    decoded: true, seeking: false, paused: true, currentTime: 0, bufferedStart: 0,
    target: 0, serverNow: 4000, activated: true, scheduled: null,
  };
  const action = decide(base);
  assert.equal(action.pause, true);
  assert.equal(action.scheduleStart, true);
  assert.equal(action.startIn, 1000);
  assert.equal(decide({ ...base, scheduled: 5000 }).scheduleStart, undefined);
});

test('a start that reaches the member after it was due begins at once', () => {
  const base = {
    activating: false, state: { phase: 'playing', startsAt: 5000, position: 0, duration: 100 },
    clockReady: true, hidden: false, online: true, silent: false,
    decoded: true, seeking: false, paused: true, currentTime: 0, bufferedStart: 0,
    target: 0.2, serverNow: 5200, activated: true, scheduled: null,
  };
  assert.deepEqual(decide(base), { scheduleStart: true, startIn: 0 });
  // Nothing restarts an element that began and was paused since, by its viewer or by the player.
  assert.deepEqual(decide({ ...base, scheduled: 5000 }), {});
  assert.deepEqual(decide({ ...base, seeking: true }), {});
  assert.deepEqual(decide({ ...base, activated: false }), {});
});

test('readiness folds activation, decode, liveness and alignment into one bit', () => {
  const base = {
    state: { phase: 'playing', startsAt: 0 }, failure: null, rendererReady: true,
    recovering: false, activated: true, clockReady: true, hidden: false, online: true,
    silent: false, seeking: false, readyState: 4, paused: false,
    position: 10, target: 10, serverNow: 1000,
  };
  assert.ok(memberReady(base));
  assert.ok(!memberReady({ ...base, activated: false }));
  assert.ok(!memberReady({ ...base, seeking: true }));
  assert.ok(!memberReady({ ...base, readyState: 2 }));
  assert.ok(!memberReady({ ...base, recovering: true }));
  assert.ok(!memberReady({ ...base, silent: true }));
  // Once the start has run past its grace window, drift beyond tolerance reports not-ready.
  assert.ok(!memberReady({ ...base, position: 12.8 }));
  assert.ok(memberReady({ ...base, position: 11.5 }));
  assert.ok(memberReady({ ...base, position: 10.6 }));
  assert.ok(memberReady({ ...base, position: 10.2 }));
  // Before that window, position checks do not apply.
  assert.ok(memberReady({ ...base, serverNow: 100, position: 11, paused: true }));
});
test('readiness blockers name each failing gate', () => {
  const base = {
    state: { phase: 'playing', startsAt: 0 }, failure: null, rendererReady: true,
    recovering: false, activated: true, clockReady: true, hidden: false, online: true,
    silent: false, seeking: false, readyState: 4, paused: false,
    position: 10, target: 10, serverNow: 1000,
  };
  assert.deepEqual(readyBlockers(base), []);
  assert.deepEqual(readyBlockers({ ...base, activated: false }), ['activation']);
  assert.deepEqual(readyBlockers({ ...base, clockReady: false }), ['clock']);
  assert.deepEqual(readyBlockers({ ...base, seeking: true, readyState: 2 }), ['seeking', 'data']);
  assert.deepEqual(readyBlockers({ ...base, position: 12.8 }), ['drift']);
  assert.deepEqual(readyBlockers({ ...base, failure: 'x', rendererReady: false, recovering: true }),
    ['failure', 'renderer', 'recovering']);
});

test('readyBlockers grants a 700 ms start grace window for decoder warm-up', () => {
  const base = {
    state: { phase: 'playing', startsAt: 1000 }, failure: null, rendererReady: true,
    recovering: false, activated: true, clockReady: true, hidden: false, online: true,
    silent: false, seeking: false, readyState: 4, paused: true,
    position: 10, target: 10, serverNow: 1250,
  };
  assert.deepEqual(readyBlockers(base), []);
  assert.equal(memberReady(base), true);
  assert.deepEqual(readyBlockers({ ...base, serverNow: 1700 }), []);
  assert.equal(memberReady({ ...base, serverNow: 1700 }), true);
  assert.deepEqual(readyBlockers({ ...base, serverNow: 1701 }), ['drift']);
  assert.equal(memberReady({ ...base, serverNow: 1701 }), false);
  assert.deepEqual(readyBlockers({ ...base, paused: false, position: 13, serverNow: 1700 }), []);
  assert.deepEqual(readyBlockers({ ...base, paused: false, position: 13, serverNow: 1701 }), ['drift']);
});

test('buffer measurement never counts ranges beyond a gap', () => {
  const video = { currentTime: 2, buffered: { length: 2, start: i => [0, 20][i], end: i => [4, 60][i] } };
  assert.equal(bufferEnd(video), 4);
  video.currentTime = 10; assert.equal(bufferEnd(video), 10);
});

test('bufferEnd bridges micro-gaps between consecutive fragments', () => {
  // Segment 3 ends at 23.522s, Segment 4 starts at 23.732s (gap = 0.21s)
  const video = {
    currentTime: 18,
    buffered: { length: 2, start: i => [0, 23.732][i], end: i => [23.522, 33.742][i] }
  };
  assert.equal(bufferEnd(video), 33.742);
});

// Florian, 29 October (Sinister, Firefox): a seek backwards re-appended a fragment
// and MSE erased four pictures of the next one. Firefox played up to the seam and
// stopped inside the hole, 23 ms past the end of the first range.
const seam = [[2816.06, 2833.956], [2834.122, 2888.06]];
const rangesOf = list => ({ length: list.length, start: i => list[i][0], end: i => list[i][1] });

test('a playhead stopped inside a seam gap still sees the buffer behind it', () => {
  assert.deepEqual(playableSpan(seam, 2833.979), { start: 2834.122, end: 2888.06 });
  assert.equal(bufferEnd({ currentTime: 2833.979, buffered: rangesOf(seam) }), 2888.06);
  // Before the seam the span runs through it; a real hole is still the end.
  assert.deepEqual(playableSpan(seam, 2820), { start: 2816.06, end: 2888.06 });
  assert.equal(playableSpan([[0, 4], [20, 60]], 10), null);
});

test('a paused member stuck in a seam gap hops to the next picture and the room accepts it', () => {
  const offset = 0.083, room = 2833.896;
  const paused = {
    activating: false, state: { phase: 'buffering', startsAt: null, position: room, duration: 6585 },
    clockReady: true, hidden: false, online: true, silent: false,
    decoded: true, seeking: false, paused: true, currentTime: room + offset,
    bufferedStart: playableSpan(seam, room + offset).start, target: room + offset, serverNow: 3000, activated: true, scheduled: null,
  };
  const { seekTo } = decide(paused);
  assert.ok(seekTo > 2834.122 && seekTo < 2834.123);
  // Parked there it reports the span start as its head, which the room counts as aligned.
  const landed = { ...paused, currentTime: seekTo };
  assert.equal(decide(landed).seekTo, undefined);
  const clock = { now: 0 };
  const r = new Room({ now: () => clock.now, minBuffer: 8, lowBuffer: 5 });
  r.join('a'); r.load(6585);
  r.position = room;
  const position = seekTo - offset;
  assert.ok(r.aligned({ position, bufferedStart: playableSpan(seam, seekTo).start - offset }, room));
  assert.ok(!r.aligned({ position, bufferedStart: 2816.06 - offset }, room));
});

test('hidden tab does not pause playback or block readiness', () => {
  const base = {
    activating: false, state: { phase: 'playing', startsAt: 0, position: 10, duration: 100 },
    clockReady: true, hidden: true, online: true, silent: false,
    decoded: true, seeking: false, paused: false, currentTime: 10, bufferedStart: 0,
    target: 10, serverNow: 3000, activated: true, scheduled: 0,
  };
  assert.deepEqual(decide(base), { normalizeRate: true });
  assert.deepEqual(readyBlockers({ ...base, rendererReady: true, recovering: false, readyState: 4, position: 10 }), []);
  assert.equal(canBegin({ state: base.state, scheduled: 0, activated: true, failure: null, hidden: true, silent: false }), true);
});

test('audio authorization reports readiness without issuing a group play command', async () => {
  const blocked = Object.assign(new Error('Autoplay blocked'), { name: 'NotAllowedError' });
  let reject = true, commands = 0;
  const player = Object.assign(Object.create(SyncPlayer.prototype), {
    movie: { id: 'test' }, video: { play: async () => { if (reject) throw blocked; } },
    pauseLocal() {}, onStatus() {}, onActivation() {}, reconcile() {}, report() {}, command() { commands++; },
  });
  await player.activate(); assert.equal(player.activationBlocked, true); assert.equal(player.activated, false);
  reject = false; await player.activate();
  assert.equal(player.activated, true); assert.equal(player.activationBlocked, false); assert.equal(commands, 0);
});

test('an old playback promise cannot activate a new movie', async () => {
  let finish;
  const player = Object.assign(Object.create(SyncPlayer.prototype), {
    movie: { id: 'old' }, loadToken: 1, video: { play: () => new Promise(resolve => { finish = resolve; }) },
    pauseLocal() { assert.fail('Old playback must not pause the new movie'); },
    onStatus() {}, onActivation() { assert.fail('Old playback must not activate the new movie'); }, reconcile() {}, report() {},
  });
  const pending = player.activate();
  player.movie = { id: 'new' }; player.loadToken++; player.activating = false;
  finish(); await pending;
  assert.notEqual(player.activated, true);
});

test('a permanent decoder error stays visible when play is pressed again', async () => {
  const player = Object.assign(Object.create(SyncPlayer.prototype), {
    movie: { id: 'test' }, failure: 'Unsupported decoder', video: { play() { assert.fail('No working decoder'); } },
  });
  await player.activate(); assert.equal(player.failure, 'Unsupported decoder');
});

test('a pause event delivered after a stalled loop stays local', () => {
  const recorded = () => {
    const events = {};
    return { events, addEventListener: (name, handler) => (events[name] ??= []).push(handler), removeEventListener() {} };
  };
  const video = recorded(), doc = recorded(), win = recorded(), textTracks = recorded();
  Object.assign(video, { textTracks, paused: true, pause() { this.paused = true; }, load() {}, removeAttribute() {} });
  const globals = ['document', 'window', 'location', 'matchMedia', 'ResizeObserver', 'WebSocket', 'requestAnimationFrame'];
  const saved = Object.fromEntries(globals.map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    document: Object.assign(doc, { hidden: false }),
    window: win,
    location: { protocol: 'https:', host: 'example.test' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    WebSocket: class { static OPEN = 1; constructor() { this.readyState = 0; } send() {} close() {} },
    requestAnimationFrame: () => {},
  });
  try {
    const player = new SyncPlayer({ video, roomId: 'room', onStatus() {}, onState() {}, onTracks() {}, onActivation() {} });
    const commands = [];
    player.command = (...args) => commands.push(args);
    player.state = { epoch: 3, phase: 'playing', position: 10, startsAt: 0, duration: 50 };
    // pause() only queues its event: a stalled main thread can deliver it after
    // the self-caused window expired, and it must still not reach the room.
    video.paused = false;
    player.pauseLocal();
    player.internalUntil = 0;
    video.events['pause'][0]();
    assert.deepEqual(commands, []);
    // A pause we did not cause while the room plays still reaches it.
    video.paused = false;
    video.pause();
    video.events['pause'][0]();
    assert.deepEqual(commands, [['pause']]);
    player.disposed = true;
    clearInterval(player.interval); clearInterval(player.pinger); clearInterval(player.initialPings);
  } finally {
    for (const key of globals) saved[key] === undefined ? delete globalThis[key] : globalThis[key] = saved[key];
  }
});

test('a pause counted before a source reload cannot swallow the next real pause', () => {
  const recorded = () => {
    const events = {};
    return { events, addEventListener: (name, handler) => (events[name] ??= []).push(handler), removeEventListener() {} };
  };
  const video = recorded(), doc = recorded(), win = recorded(), textTracks = recorded();
  Object.assign(video, { textTracks, paused: true, pause() { this.paused = true; }, load() {}, removeAttribute() {} });
  const globals = ['document', 'window', 'location', 'matchMedia', 'ResizeObserver', 'WebSocket', 'requestAnimationFrame'];
  const saved = Object.fromEntries(globals.map(key => [key, globalThis[key]]));
  Object.assign(globalThis, {
    document: Object.assign(doc, { hidden: false }),
    window: win,
    location: { protocol: 'https:', host: 'example.test' },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
    ResizeObserver: class { observe() {} disconnect() {} },
    WebSocket: class { static OPEN = 1; constructor() { this.readyState = 0; } send() {} close() {} },
    requestAnimationFrame: () => {},
  });
  let player;
  try {
    player = new SyncPlayer({ video, roomId: 'room', onStatus() {}, onState() {}, onTracks() {}, onActivation() {} });
    const commands = [];
    player.command = (...args) => commands.push(args);
    player.state = { epoch: 3, phase: 'playing', position: 10, startsAt: 0, duration: 50 };
    // load() pauses a playing element, then video.load() drops the queued
    // pause event: the counted pause must not outlive the reload.
    video.paused = false;
    player.load(null);
    video.paused = false;
    video.pause();
    video.events['pause'][0]();
    assert.deepEqual(commands, [['pause']]);
    // A pause we cause after the reload is still spent by its own event.
    video.paused = false;
    player.pauseLocal();
    video.events['pause'][0]();
    assert.deepEqual(commands, [['pause']]);
  } finally {
    player?.dispose();
    for (const key of globals) saved[key] === undefined ? delete globalThis[key] : globalThis[key] = saved[key];
  }
});

test('pauseLocal on an already paused element never calls pause or re-writes playbackRate', () => {
  let pauses = 0, rates = 0;
  const player = Object.assign(Object.create(SyncPlayer.prototype), {
    internalUntil: 0, pendingPauses: 0,
    video: {
      paused: true, _rate: 1.08,
      get playbackRate() { return this._rate; },
      set playbackRate(v) { rates++; this._rate = v; },
      pause() { pauses++; },
    },
  });
  player.pauseLocal();
  assert.equal(pauses, 0);
  assert.equal(player.pendingPauses, 0);
  assert.equal(player.video.playbackRate, 1);
  assert.equal(rates, 1);
  player.pauseLocal();
  assert.equal(rates, 1);
});

test('a pause queued for delivery is not re-counted on every tick', () => {
  let pauses = 0;
  const video = { paused: false, playbackRate: 1, pause() { pauses++; this.paused = true; } };
  const player = Object.assign(Object.create(SyncPlayer.prototype), { internalUntil: 0, pendingPauses: 0, video });
  player.pauseLocal();
  assert.equal(pauses, 1);
  assert.equal(player.pendingPauses, 1);
  assert.ok(player.internalUntil > 0);
  player.pauseLocal();
  assert.equal(pauses, 1);
  assert.equal(player.pendingPauses, 1);
});
