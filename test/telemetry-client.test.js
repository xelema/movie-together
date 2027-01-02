import test from 'node:test';
import assert from 'node:assert/strict';
import { attachTelemetry, frameSkips, framePeriod, rafRate } from '../public/telemetry.js';
import { hlsEventPayload, hlsErrorPayload, sourceBufferState } from '../public/hls-events.js';

// Les doublures tiennent dans la page : globals navigateur minimaux, <video>
// factice avec TimeRanges maison, joueur de synchronisation lu en seul.
const ranges = pairs => ({ length: pairs.length, start: i => pairs[i][0], end: i => pairs[i][1] });

const fakeVideo = () => {
  const listeners = {};
  return {
    listeners,
    buffered: ranges([[0, 40]]), seekable: ranges([[0, 300]]),
    readyState: 4, networkState: 1, paused: false, currentTime: 12.5, duration: 300,
    playbackRate: 1, seeking: false, videoWidth: 1920, videoHeight: 1080,
    volume: 0.8, muted: false, textTracks: [],
    canPlayType: mime => /avc1|mp4a|mpegurl/.test(mime) ? 'probably' : '',
    getVideoPlaybackQuality: () => ({ totalVideoFrames: 600, droppedVideoFrames: 3, corruptedVideoFrames: 0 }),
    rvfcs: [],
    requestVideoFrameCallback(cb) { this.rvfcs.push(cb); return this.rvfcs.length; },
    cancelVideoFrameCallback() { },
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] ?? []).filter(other => other !== fn); },
  };
};

const fakePlayer = (overrides = {}) => ({
  memberId: 'member-1',
  position: () => 10.5, target: () => 11, offset: 0,
  state: { phase: 'playing', epoch: 2 },
  clock: { best: { rtt: 64, offset: -9 }, offset: -9, ready: true,
    samples: [{ rtt: 64, offset: -9 }, { rtt: 80, offset: -8 }, { rtt: 70, offset: -9 }] },
  ws: { readyState: 1 },
  sync: { minBuffer: 8, lowBuffer: 2, tickMs: 200, startDelay: 1000, reportTimeout: 45000 },
  movie: { id: 'm1', title: 'Film', duration: 300, bitrate: 4_000_000,
    maxSegmentSeconds: 4, maxSegmentBytes: 900_000, bufferRisk: 'ok', generation: 2,
    audio: [{}], subtitles: [{}],
    renditions: [{ id: 'original', codec: 'h264', width: 1920, height: 1080, streamIndex: 0 }] },
  audioChoice: 0, subtitleChoice: -1, activated: true,
  observe: () => () => { },
  ...overrides,
});

// Les globaux lus par telemetry.js sont posés pour le test puis restitués.
const stubBrowser = t => {
  const names = ['navigator', 'document', 'localStorage', 'matchMedia', 'location',
    'window', 'fetch', 'screen', 'innerWidth', 'innerHeight', 'devicePixelRatio'];
  const saved = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const posts = [], beacons = [];
  const storage = {};
  const define = (name, value) => Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  const gl = {
    getExtension: () => ({ UNMASKED_VENDOR_WEBGL: 0, UNMASKED_RENDERER_WEBGL: 1 }),
    getParameter: param => param === 1 ? 'stub-gpu' : `gl-${param}`,
  };
  define('navigator', {
    userAgent: 'stub-agent', language: 'fr-FR', languages: ['fr-FR', 'en'], platform: 'stub',
    hardwareConcurrency: 8, deviceMemory: 8, maxTouchPoints: 0, onLine: true,
    permissions: { query: async () => ({ state: 'granted' }) },
    mediaCapabilities: { decodingInfo: async () => ({ supported: true, smooth: true, powerEfficient: false }) },
    storage: { estimate: async () => ({ quota: 1e9, usage: 1e6 }) },
    getBattery: async () => ({ level: 0.9, charging: true }),
    sendBeacon: (url, body) => { beacons.push({ url, body }); return true; },
  });
  define('document', {
    hidden: false, visibilityState: 'visible', hasFocus: () => true,
    pictureInPictureEnabled: true, fullscreenEnabled: true, fullscreenElement: null,
    createElement: () => ({ getContext: kind => kind === 'webgl2' ? gl : null }),
    addEventListener() { }, removeEventListener() { },
  });
  define('localStorage', { getItem: key => storage[key] ?? null, setItem: (key, v) => { storage[key] = v; } });
  define('matchMedia', query => ({ matches: /srgb/.test(query), addEventListener() { }, removeEventListener() { } }));
  define('location', { pathname: '/', href: 'http://localhost/', hash: '' });
  define('window', {
    Hls: { version: '9.9.9', isSupported: () => true },
    MediaSource: { isTypeSupported: mime => /avc1|mp4a/.test(mime) },
    addEventListener() { }, removeEventListener() { },
  });
  define('screen', { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24 });
  define('innerWidth', 1600); define('innerHeight', 900); define('devicePixelRatio', 2);
  define('fetch', async (url, init) => { posts.push({ url, body: JSON.parse(init.body) }); return { ok: true, status: 204 }; });
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return { posts, beacons, storage };
};

// Les promesses de fetch et de sondes asynchrones se vident hors des
// minuteurs simulés : quelques tours de boucle suffisent.
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)); };
const allEvents = posts => posts.flatMap(post => post.body.events);
const attach = (t, overrides = {}, options = {}) => {
  const video = fakeVideo();
  const player = fakePlayer(overrides);
  const telemetry = attachTelemetry(player, video, 'room-1', { context: {
    code: 'ABCD', probe: false, languages: ['fr', 'ko'], movie: player.movie,
    sync: player.sync, admin: false, enter: 'join' }, ...options });
  return { video, player, telemetry };
};

test('caps porte identité, GPU, codecs et profil de risque du film', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  await settle();
  t.mock.timers.tick(5000);
  await settle();
  const caps = allEvents(posts).find(event => event.type === 'caps');
  assert.ok(caps);
  assert.equal(caps.ua, 'stub-agent');
  assert.equal(caps.gpu.renderer, 'stub-gpu');
  assert.equal(caps.webgl2, true);
  assert.equal(caps.canPlay.h264, true);
  assert.equal(caps.mse.h264, true);
  assert.equal(caps.mse.vp9, undefined);
  assert.equal(caps.mediaCap.h264.supported, true);
  assert.equal(caps.mediaCap.film.codec, 'h264');
  assert.equal(caps.movie.bufferRisk, 'ok');
  assert.equal(caps.movie.maxSegmentBytes, 900_000);
  assert.equal(caps.room.minBuffer, 8);
  assert.equal(caps.session.enter, 'join');
  assert.ok(allEvents(posts).some(event => event.type === 'perms' && event.camera === 'granted'));
  const start = allEvents(posts).find(event => event.type === 'session-start');
  assert.equal(start.code, 'ABCD');
  assert.equal(start.probe, false);
  telemetry.dispose();
});

test('tick porte position, avance, plages, fps et compteurs d\'horloge', async t => {
  const { posts } = stubBrowser(t);
  // performance.now n'est pas moquable par mock.timers sous ce Node : on
  // remplace l'horloge par une valeur pilotée pour mesurer le fps réel.
  let fakeNow = 0;
  const savedPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true,
    value: { now: () => fakeNow } });
  t.after(() => Object.defineProperty(globalThis, 'performance', savedPerf));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { video, telemetry } = attach(t);
  video.rvfcs.at(-1)?.(0, {});
  video.rvfcs.at(-1)?.(0, {});
  fakeNow = 1000;
  t.mock.timers.tick(1000);
  video.rvfcs.at(-1)?.(0, {});
  video.rvfcs.at(-1)?.(0, {});
  fakeNow = 5000;
  t.mock.timers.tick(4000);
  await settle();
  const tick = allEvents(posts).find(event => event.type === 'tick');
  assert.ok(tick);
  assert.equal(tick.pos, 10.5);
  assert.equal(tick.ahead, 29.5);
  assert.deepEqual(tick.ranges, [[0, 40]]);
  assert.deepEqual(tick.se, [[0, 300]]);
  assert.equal(tick.frames, 600);
  assert.equal(tick.dropped, 3);
  assert.equal(typeof tick.fps, 'number');
  assert.ok(tick.fps > 0);
  assert.equal(tick.rtt, 64);
  assert.equal(tick.off, -9);
  assert.equal(tick.cok, true);
  assert.equal(tick.samples, 3);
  assert.equal(tick.phase, 'playing');
  telemetry.dispose();
});

test('hlsEventPayload traduit BUFFER_FLUSHING avec les plages par piste', () => {
  const hls = { bufferController: { sourceBuffers: [
    ['audiovideo', { buffered: ranges([[0, 8], [8, 16]]), updating: false, mode: 'segments', appendWindowStart: 0, appendWindowEnd: 100, timestampOffset: 1.5 }],
    ['audio', { buffered: ranges([[0, 16]]), updating: true, mode: 'segments' }],
  ] } };
  const payload = hlsEventPayload('BUFFER_FLUSHING', { startOffset: 4, endOffset: 12, type: 'video' }, hls);
  assert.equal(payload.ev, 'buffer-flushing');
  assert.equal(payload.start, 4);
  assert.equal(payload.end, 12);
  assert.equal(payload.track, 'video');
  assert.deepEqual(payload.tracks.video, [[0, 8], [8, 16]]);
  assert.deepEqual(payload.tracks.audio, [[0, 16]]);
  const state = sourceBufferState(hls);
  assert.equal(state.sb.length, 2);
  assert.equal(state.sb[0].n, 'audiovideo');
  assert.equal(state.sb[0].to, 1.5);
});

test('hlsErrorPayload porte type, détails, fragment et longueur de tampon', () => {
  const media = { currentTime: 26, buffered: ranges([[0, 30]]) };
  const hls = { media, bufferController: { sourceBuffers: [] } };
  const payload = hlsErrorPayload({
    type: 'networkError', details: 'fragLoadError', fatal: true,
    frag: { level: 0, sn: 7, start: 24, end: 32, stats: { loaded: { total: 999 } } },
    error: { name: 'TypeError', message: 'boom' },
  }, hls);
  assert.equal(payload.type, 'networkError');
  assert.equal(payload.details, 'fragLoadError');
  assert.equal(payload.fatal, true);
  assert.equal(payload.errmsg, 'boom');
  assert.equal(payload.level, 0);
  assert.equal(payload.sn, 7);
  assert.equal(payload.start, 24);
  assert.equal(payload.end, 32);
  assert.equal(payload.bytes, 999);
  assert.equal(payload.bufferLen, 4);
  assert.deepEqual(payload.ranges, [[0, 30]]);
});

test('1000 événements partent en lots de 400 au plus', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  await settle();
  for (let i = 0; i < 1000; i++) telemetry.event('probe', { i });
  t.mock.timers.tick(5000);
  await settle();
  assert.ok(posts.length >= 3);
  for (const post of posts) assert.ok(post.body.events.length <= 400);
  assert.equal(allEvents(posts).filter(event => event.type === 'probe').length, 1000);
  assert.equal(posts[0].body.memberId, 'member-1');
  telemetry.dispose();
});

test('un lot reste sous le budget d’octets d’un POST', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  await settle();
  // 400 événements de 2 Ko : sans budget d'octets le corps ferait 840 Ko et le
  // serveur répondrait 413, rejetant la séance entière.
  for (let i = 0; i < 400; i++) telemetry.event('probe', { blob: 'x'.repeat(2000) });
  t.mock.timers.tick(5000);
  await settle();
  assert.ok(posts.length > 1);
  for (const post of posts) assert.ok(JSON.stringify(post.body).length <= 260 * 1024);
  assert.equal(allEvents(posts).filter(event => event.type === 'probe').length, 400);
  telemetry.dispose();
});

test('une boîte du pseudo laissée ouverte une heure ne purge pas le début du journal', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const clock = { best: null, offset: 0, ready: false, samples: [] };
  const { player, telemetry } = attach(t, { held: true, memberId: undefined, clock });
  await settle();
  t.mock.timers.tick(3600_000);
  assert.equal(posts.length, 0);
  Object.assign(player, { held: false, memberId: 'member-1' });
  t.mock.timers.tick(5000);
  await settle();
  const events = allEvents(posts), ticks = events.filter(event => event.type === 'tick').length;
  assert.equal(events[0].type, 'session-start');
  assert.ok(events.some(event => event.type === 'caps'));
  // Une horloge sans mesure ne se dit pas à zéro.
  assert.ok(events.every(event => event.type !== 'tick' || event.off === undefined));
  // Le battement reprend avec l'inscription.
  assert.ok(ticks > 120 && ticks <= 125, `${ticks}`);
  telemetry.dispose();
});

test('la purge à 2000 événements se signale par un événement queue', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  // Sans memberId aucun flush ne part : la file grossit jusqu'à la purge.
  const { telemetry, player } = attach(t, { memberId: null });
  await settle();
  for (let i = 0; i < 2100; i++) telemetry.event('probe', { i });
  player.memberId = 'member-1';
  t.mock.timers.tick(5000);
  await settle();
  const queue = allEvents(posts).find(event => event.type === 'queue');
  assert.ok(queue);
  assert.ok(queue.dropped >= 100);
  assert.ok(allEvents(posts).filter(event => event.type === 'probe').length <= 2000);
  telemetry.dispose();
});

test('un getter de joueur qui jette ne casse ni le tick ni l\'attache', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const video = fakeVideo();
  const player = fakePlayer({
    memberId: 'member-1',
    position: () => { throw new Error('boom'); },
    target: () => { throw new Error('boom'); },
  });
  let telemetry;
  assert.doesNotThrow(() => { telemetry = attachTelemetry(player, video, 'room-1', {}); });
  t.mock.timers.tick(1000);
  t.mock.timers.tick(5000);
  await settle();
  const tick = allEvents(posts).find(event => event.type === 'tick');
  assert.ok(tick);
  assert.equal(tick.pos, undefined);
  assert.ok('phase' in tick);
  telemetry.dispose();
});

test('dispose vide la file par sendBeacon et arrête les minuteurs', async t => {
  const { posts, beacons } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  await settle();
  telemetry.event('probe', { i: 1 });
  telemetry.dispose();
  assert.ok(beacons.length >= 1);
  const beaconed = [];
  for (const beacon of beacons) beaconed.push(...JSON.parse(await beacon.body.text()).events);
  assert.ok(beaconed.some(event => event.type === 'session-end'));
  const before = posts.length;
  t.mock.timers.tick(60_000);
  await settle();
  assert.equal(posts.length, before);
});

// Les navigateurs refusent tout sendBeacon de plus de 64 Kio : une file
// gonflée pendant un recul (lots refusés) partait d'un bloc et la fin de
// séance était perdue. Le lot de sortie est découpé sous ce plafond.
test('le lot de sortie est découpé sous la limite de 64 Kio de sendBeacon', async t => {
  const { beacons } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const sizes = [];
  globalThis.navigator.sendBeacon = (url, body) => {
    sizes.push(body.size);
    if (body.size > 64 * 1024) return false;
    beacons.push({ url, body });
    return true;
  };
  globalThis.fetch = async () => ({ ok: false, status: 503 });
  const { telemetry } = attach(t);
  await settle();
  for (let i = 0; i < 80; i++) telemetry.event('probe', { i, pad: 'x'.repeat(3000) });
  t.mock.timers.tick(5000);
  await settle();
  telemetry.dispose();
  assert.ok(sizes.length >= 4);
  assert.ok(sizes.every(size => size <= 64 * 1024), JSON.stringify(sizes));
  const beaconed = [];
  for (const beacon of beacons) beaconed.push(...JSON.parse(await beacon.body.text()).events);
  assert.equal(beaconed.filter(event => event.type === 'probe').length, 80);
  assert.ok(beaconed.some(event => event.type === 'session-end'));
});

test('l\'opt-out par l\'URL coupe l\'envoi même quand le hash porte aussi la salle', async t => {
  const { posts } = stubBrowser(t);
  // L'application réécrit le hash à l'entrée en salle : le drapeau doit y être
  // conservé, sinon la lecture faite à l'attache arrive après son effacement.
  globalThis.location.hash = '#room=room-1&telemetry=off';
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  assert.equal(telemetry.enabled, false);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(posts.length, 0);
  telemetry.dispose();
  // Sans le drapeau, la même entrée en salle journalise normalement.
  globalThis.location.hash = '#room=room-1';
  const { telemetry: live } = attach(t);
  assert.equal(live.enabled, true);
  live.dispose();
});

test('l\'opt-out localStorage empêche tout envoi mais rend le handle', async t => {
  const { posts, storage } = stubBrowser(t);
  storage.movieTelemetry = 'off';
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  assert.equal(telemetry.enabled, false);
  t.mock.timers.tick(10_000);
  await settle();
  assert.equal(posts.length, 0);
  telemetry.enabled = true;
  telemetry.event('probe', {});
  t.mock.timers.tick(5000);
  await settle();
  assert.ok(allEvents(posts).some(event => event.type === 'probe'));
  telemetry.dispose();
});

// Un serveur qui répond 404 en boucle : la séance a été fermée. Avant, le lot
// refusé était remis en file et flush() se relançait dans son .finally — une
// boucle chaude d'une cinquantaine de POST par seconde, sans fin.
const failingFetch = (posts, status) => async (url, init) => {
  posts.push({ url, body: JSON.parse(init.body) });
  return { ok: false, status: typeof status === 'function' ? status(posts.length) : status };
};

test('un 404 (séance disparue) arrête définitivement l’envoi', async t => {
  const { posts } = stubBrowser(t);
  globalThis.fetch = failingFetch(posts, 404);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  await settle();
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(posts.length, 1, 'un seul POST, pas de relance immédiate');
  for (let i = 0; i < 24; i++) { t.mock.timers.tick(5000); await settle(); }
  assert.equal(posts.length, 1, 'aucun POST après un 404');
  telemetry.dispose();
});

test('un lot refusé est réessayé avec un recul exponentiel borné, sans perte', async t => {
  const { posts } = stubBrowser(t);
  let failing = true;
  globalThis.fetch = async (url, init) => {
    posts.push({ url, body: JSON.parse(init.body) });
    return failing ? { ok: false, status: 503 } : { ok: true, status: 204 };
  };
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  await settle();
  telemetry.event('probe', { i: 1 });
  t.mock.timers.tick(5000);
  await settle();
  assert.equal(posts.length, 1, 'pas de relance dans la foulée de l’échec');
  // Instants des relances suivantes : 1 s, puis 2, 4, 8… jusqu'au plafond de 60 s.
  const at = [];
  for (let ms = 0; ms < 400_000; ms += 500) {
    const before = posts.length;
    t.mock.timers.tick(500);
    await settle();
    if (posts.length > before) at.push(ms + 500);
  }
  const gaps = at.map((ms, i) => ms - (i ? at[i - 1] : 0));
  assert.deepEqual(gaps.slice(0, 7), [1000, 2000, 4000, 8000, 16000, 32000, 60000]);
  assert.ok(gaps.slice(6).every(gap => gap === 60000), `plafond de 60 s : ${gaps}`);
  // Le serveur revient : le lot gardé en file part, puis le recul repart de zéro.
  failing = false;
  const delivered = posts.length;
  t.mock.timers.tick(60_000);
  await settle();
  assert.ok(posts.length > delivered);
  assert.ok(allEvents(posts.slice(delivered)).some(event => event.type === 'probe' && event.i === 1));
  telemetry.dispose();
});

test('un échec après la fin de séance ne relance rien', async t => {
  const { posts } = stubBrowser(t);
  globalThis.fetch = failingFetch(posts, 503);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry, player } = attach(t);
  await settle();
  player.disposed = true;
  t.mock.timers.tick(5000);
  await settle();
  for (let i = 0; i < 24; i++) { t.mock.timers.tick(5000); await settle(); }
  assert.equal(posts.length, 1);
  telemetry.dispose();
});

test('frameSkips sépare les images sautées à l’écran des callbacks manqués', () => {
  const period = 1 / 24;
  const at = (n, presented) => ({ mediaTime: n * period, presentedFrames: presented });
  // Image suivante, présentation suivante : rien ne manque.
  assert.deepEqual(frameSkips(at(10, 10), at(11, 11), period), { skip: 0, miss: 0 });
  // Deux images franchies, une seule présentation : une image sautée à l'écran.
  assert.deepEqual(frameSkips(at(10, 10), at(12, 11), period), { skip: 1, miss: 0 });
  // Deux images franchies, deux présentations : l'écran est juste, le callback a manqué.
  assert.deepEqual(frameSkips(at(10, 10), at(12, 12), period), { skip: 0, miss: 1 });
  // Sans presentedFrames (moteur qui ne le fournit pas), seul mediaTime parle.
  assert.deepEqual(frameSkips({ mediaTime: 10 * period }, { mediaTime: 14 * period }, period), { skip: 3, miss: undefined });
  // Écart sous 1,5 période (gigue d'horodatage) : pas de saut.
  assert.equal(frameSkips({ mediaTime: 0 }, { mediaTime: 1.4 * period }, period).skip, 0);
  // Seek arrière ou bond de plus d'une seconde : discontinuité, jamais un saut.
  assert.deepEqual(frameSkips(at(100, 50), at(10, 51), period), { skip: 0, miss: 0 });
  assert.deepEqual(frameSkips(at(0, 50), at(48, 51), period), { skip: 0, miss: 0 });
  // Période inconnue : aucun comptage par mediaTime.
  assert.equal(frameSkips({ mediaTime: 0 }, { mediaTime: 1 / 6 }, undefined).skip, 0);
});

test('framePeriod ignore les écarts doublés, rafRate donne la cadence de l’écran', () => {
  const period = 1 / 24;
  const gaps = [...Array(20).fill(period), ...Array(4).fill(2 * period)];
  assert.equal(framePeriod(gaps), period);
  assert.equal(framePeriod([period, period]), undefined, 'trop peu d’échantillons');
  const stamps = Array.from({ length: 61 }, (_, i) => i * (1000 / 60));
  assert.equal(rafRate(stamps), 60);
  assert.equal(rafRate(Array.from({ length: 23 }, (_, i) => i * 45.87)), 21.8);
  assert.equal(rafRate([0, 16, 900, 916]), undefined, 'trou d’onglet caché');
  assert.equal(rafRate([5]), undefined);
});

test('tick porte skip, miss, ovl et le raf échantillonné', async t => {
  const { posts } = stubBrowser(t);
  let fakeNow = 0;
  const savedPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true, value: { now: () => fakeNow } });
  t.after(() => Object.defineProperty(globalThis, 'performance', savedPerf));
  const frames = [];
  globalThis.window.requestAnimationFrame = cb => { frames.push(cb); return frames.length; };
  globalThis.window.cancelAnimationFrame = () => { };
  const overlay = { display: 'block' };
  globalThis.document.getElementById = id => id === 'gecko-overlay-fix' ? overlay : null;
  globalThis.window.getComputedStyle = element => ({ display: element.display });
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { video, telemetry } = attach(t);
  const period = 1 / 24;
  // 12 images consécutives (période estimée), puis une sautée à l'écran
  // (mediaTime +2, presentedFrames +1) et un callback manqué (+2, +2).
  let media = 0, presented = 0;
  const frame = (dm, dp) => { media += dm; presented += dp; video.rvfcs.at(-1)(0, { mediaTime: media * period, presentedFrames: presented }); };
  frame(0, 0);
  for (let i = 0; i < 12; i++) frame(1, 1);
  frame(2, 1);
  frame(2, 2);
  fakeNow = 1000; t.mock.timers.tick(1000);
  // Deuxième tick : l'échantillon rAF démarre ; 61 images à 60 Hz.
  fakeNow = 2000; t.mock.timers.tick(1000);
  for (let i = 0; i <= 60; i++) frames.at(-1)(2000 + i * (1000 / 60));
  overlay.display = 'none';
  fakeNow = 3000; t.mock.timers.tick(1000);
  fakeNow = 5000; t.mock.timers.tick(2000);
  await settle();
  const ticks = allEvents(posts).filter(event => event.type === 'tick');
  assert.equal(ticks[0].skip, 1);
  assert.equal(ticks[0].miss, 1);
  assert.equal(ticks[0].ovl, true);
  assert.equal(ticks[0].raf, undefined);
  assert.equal(ticks[1].skip, 0, 'les compteurs repartent à zéro à chaque tick');
  assert.equal(ticks[2].raf, 60);
  assert.equal(ticks[2].ovl, false);
  assert.equal(ticks[3].raf, undefined, 'un échantillon par minute, publié une fois');
  telemetry.dispose();
});

test('un seek ne compte pas comme des images sautées', async t => {
  const { posts } = stubBrowser(t);
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { video, telemetry } = attach(t);
  const period = 1 / 24;
  for (let i = 0; i < 12; i++) video.rvfcs.at(-1)(0, { mediaTime: i * period });
  // Petit seek de recalage (0,5 s) : l'événement seeking oublie la paire.
  for (const fn of video.listeners.seeking ?? []) fn();
  video.rvfcs.at(-1)(0, { mediaTime: 11 * period + 0.5 });
  video.rvfcs.at(-1)(0, { mediaTime: 12 * period + 0.5 });
  t.mock.timers.tick(5000);
  await settle();
  const tick = allEvents(posts).find(event => event.type === 'tick');
  assert.equal(tick.skip, 0);
  telemetry.dispose();
});

test('sans aucun callback rVFC, fps est inconnu et non nul', async t => {
  const { posts } = stubBrowser(t);
  let fakeNow = 0;
  const savedPerf = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true, value: { now: () => fakeNow } });
  t.after(() => Object.defineProperty(globalThis, 'performance', savedPerf));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  // TV à plan vidéo matériel : rVFC existe mais ne tire jamais, alors que
  // totalVideoFrames avance.
  const { video, telemetry } = attach(t);
  fakeNow = 1000; t.mock.timers.tick(1000);
  fakeNow = 2000; t.mock.timers.tick(1000);
  video.rvfcs.at(-1)(0, {});
  fakeNow = 5000; t.mock.timers.tick(3000);
  await settle();
  const ticks = allEvents(posts).filter(event => event.type === 'tick');
  assert.equal(ticks[0].fps, undefined);
  assert.equal(ticks[0].skip, undefined);
  assert.equal(ticks[0].frames, 600);
  assert.equal(typeof ticks[2].fps, 'number', 'dès le premier callback, le fps redevient mesuré');
  telemetry.dispose();
});

test('watchDpr removes its matchMedia listener on dispose and never re-arms', t => {
  stubBrowser(t);
  const queries = [];
  globalThis.matchMedia = query => {
    const entry = { query, matches: /srgb/.test(query), added: [], removed: [] };
    entry.addEventListener = (type, fn) => entry.added.push([type, fn]);
    entry.removeEventListener = (type, fn) => entry.removed.push([type, fn]);
    queries.push(entry);
    return entry;
  };
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  const dprQueries = () => queries.filter(item => item.query.startsWith('(resolution:'));
  assert.equal(dprQueries().length, 1);
  assert.equal(dprQueries()[0].added.length, 1);
  // Triggering a DPR change re-arms once on the new ratio.
  globalThis.devicePixelRatio = 1.5;
  dprQueries()[0].added[0][1]();
  assert.equal(dprQueries().length, 2);
  const active = dprQueries()[1];
  const [, activeHandler] = active.added[0];
  telemetry.dispose();
  assert.equal(active.removed.length, 1);
  assert.equal(active.removed[0][1], activeHandler);
  // Even if the stale handler fires after dispose, it does not re-arm.
  activeHandler();
  assert.equal(dprQueries().length, 2);
});

test('tick caches gecko-overlay-fix computed style until data-shader changes', async t => {
  const { posts } = stubBrowser(t);
  let shader = false, styleReads = 0;
  const stage = { hasAttribute: name => name === 'data-shader' && shader };
  const overlay = { closest: selector => selector === '.video-stage' ? stage : null };
  globalThis.document.getElementById = id => id === 'gecko-overlay-fix' ? overlay : null;
  globalThis.window.getComputedStyle = () => { styleReads++; return { display: shader ? 'none' : 'block' }; };
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const { telemetry } = attach(t);
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.equal(styleReads, 1);
  shader = true;
  t.mock.timers.tick(1000);
  t.mock.timers.tick(1000);
  assert.equal(styleReads, 2);
  t.mock.timers.tick(1000);
  await settle();
  const ticks = allEvents(posts).filter(event => event.type === 'tick');
  assert.deepEqual(ticks.slice(0, 4).map(item => item.ovl), [true, true, false, false]);
  telemetry.dispose();
});

// performance.now à la main, comme plus haut : les durées mesurées sont exactes.
const fakeClock = t => {
  const clock = { now: 0 };
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'performance');
  Object.defineProperty(globalThis, 'performance', { configurable: true, writable: true, value: { now: () => clock.now } });
  t.after(() => Object.defineProperty(globalThis, 'performance', saved));
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  clock.advance = ms => { clock.now += ms; t.mock.timers.tick(ms); };
  return clock;
};

test('[F02] un arrêt de l\'image est journalisé avec sa durée, son avance et la dernière action', async t => {
  const { posts, beacons } = stubBrowser(t);
  const clock = fakeClock(t);
  const { video, telemetry } = attach(t);
  const fire = type => video.listeners[type].forEach(fn => fn({ type }));
  clock.advance(1000);
  telemetry.event('action', { act: 'track-subs', value: 0 });
  clock.advance(4);
  fire('waiting');
  clock.advance(250);
  fire('waiting');
  fire('pause');
  clock.advance(450);
  fire('playing');
  // Un départ normal n'est pas un arrêt.
  fire('playing');
  clock.advance(10_000);
  await settle();
  const stalls = allEvents(posts).filter(event => event.type === 'stall');
  assert.equal(stalls.length, 1);
  assert.deepEqual((({ ms, ahead, phase, act, actMs, paused }) => ({ ms, ahead, phase, act, actMs, paused }))(stalls[0]),
    { ms: 700, ahead: 29.5, phase: 'playing', act: 'track-subs', actMs: 4, paused: true });
  // Encore figé à la sortie : l'arrêt est journalisé quand même.
  fire('waiting'); clock.advance(2000); telemetry.dispose();
  const last = (await Promise.all(beacons.map(({ body }) => body.text()))).flatMap(text => JSON.parse(text).events);
  assert.deepEqual(last.filter(event => event.type === 'stall').map(({ ms, open }) => ({ ms, open })), [{ ms: 2000, open: true }]);
});

test('[F02] le plus long silence de la websocket est publié par tranche de dix secondes', async t => {
  const { posts } = stubBrowser(t);
  const clock = fakeClock(t);
  let observer;
  const { telemetry } = attach(t, { observe: fn => { observer = fn; return () => {}; } });
  for (let i = 0; i < 50; i++) { observer('message'); clock.advance(i === 20 ? 2200 : 160); }
  observer('message');
  await settle();
  // Le silence en cours compte aussi : rien n'arrive plus.
  for (let i = 0; i < 12; i++) clock.advance(1000);
  await settle();
  const events = allEvents(posts);
  assert.equal(events.some(event => event.type === 'message'), false);
  const gaps = events.filter(event => event.type === 'tick' && event.wsGapMax !== undefined).map(event => event.wsGapMax);
  assert.equal(gaps[0], 2200);
  assert.ok(gaps[1] >= 9000, `second window ${gaps[1]}`);
  telemetry.dispose();
});

test('[F02] un fil principal bloqué se lit dans la dérive du battement, pas un onglet caché', async t => {
  const { posts } = stubBrowser(t);
  const clock = fakeClock(t);
  const { telemetry } = attach(t);
  clock.advance(1000); clock.advance(1000);
  clock.now += 640; clock.advance(1000);
  document.hidden = true;
  clock.now += 59_000; clock.advance(1000);
  document.hidden = false;
  clock.advance(1000); clock.advance(1000);
  await settle();
  const lags = allEvents(posts).filter(event => event.type === 'tick').map(event => event.lag);
  assert.deepEqual(lags.filter(Number.isFinite), [640]);
  telemetry.dispose();
});

test('les capacités sondent le codec réel du film', async t => {
  const { posts } = stubBrowser(t);
  const asked = [];
  navigator.mediaCapabilities.decodingInfo = async config => { asked.push(config.video.contentType); return { supported: true, smooth: true, powerEfficient: true }; };
  t.mock.timers.enable({ apis: ['setInterval', 'setTimeout'] });
  const movie = { id: 'm1', renditions: [{ id: 'original', codec: 'hevc', codecs: 'hvc1.2.4.L153.B0,mp4a.40.2', width: 3840, height: 2160, streamIndex: 0 }] };
  const { telemetry } = attach(t, { movie });
  await settle(); t.mock.timers.tick(5000); await settle();
  assert.equal(asked[0], 'video/mp4; codecs="hvc1.2.4.L153.B0"');
  assert.equal(allEvents(posts).find(event => event.type === 'caps').mediaCap.film.codec, 'hevc');
  telemetry.dispose();
});
