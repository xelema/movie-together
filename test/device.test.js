import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { isTv, videoCodec } from '../public/device.js';
import { supportsAudioBoost } from '../public/audio-boost.js';
import { decide, speedObeyed } from '../public/sync-core.js';
import { SyncPlayer } from '../public/sync-player.js';

const LG = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.211 Safari/537.36 WebAppManager';
const PC = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0.0.0 Safari/537.36';

test('a TV is known by its user agent, and a wrong guess can be corrected', t => {
  assert.equal(isTv({ userAgent: LG }), true);
  assert.equal(isTv({ userAgent: 'Mozilla/5.0 (SMART-TV; LINUX; Tizen 7.0) AppleWebKit/537.36' }), true);
  assert.equal(isTv({ userAgent: PC }), false);
  assert.equal(isTv(undefined), false);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  t.after(() => saved ? Object.defineProperty(globalThis, 'localStorage', saved) : delete globalThis.localStorage);
  const storage = {};
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true });
  storage.movieTv = 'on'; assert.equal(isTv({ userAgent: PC }), true);
  storage.movieTv = 'off'; assert.equal(isTv({ userAgent: LG }), false);
});

test('a TV gets no audio graph and no shader, whatever it says of its screen', () => {
  assert.equal(supportsAudioBoost({ userAgent: LG, vendor: 'Google Inc.' }), false);
  assert.equal(supportsAudioBoost({ userAgent: PC, vendor: 'Google Inc.' }), true);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const shader = (userAgent, options = {}) => {
    Object.defineProperty(globalThis, 'navigator', { value: { userAgent }, configurable: true });
    const calls = [];
    Object.assign(Object.create(SyncPlayer.prototype), { rendition: { color: { version: 1, transfer: 'smpte2084' } }, loadToken: 1,
      hdrScreen: { matches: false, media: '(dynamic-range: high)' }, setShader: on => calls.push(on), ...options }).updateColorPath();
    return calls;
  };
  try {
    assert.deepEqual(shader(PC), [true]);
    assert.deepEqual(shader(LG), [false]);
    assert.deepEqual(shader(LG, { hdrPipeline: false }), [false]);
    assert.deepEqual(shader(LG, { forceShader: true }), [true]);
    // HDR on the video plane alone: the decoder is asked, like for an HDR screen.
    assert.deepEqual(shader(PC, { hdrVideo: { matches: true } }), []);
  } finally { Object.defineProperty(globalThis, 'navigator', saved); }
});

test('the picture codec is told from the sound that follows it', () => {
  assert.equal(videoCodec('hvc1.2.4.L153.B0,mp4a.40.2'), 'hvc1.2.4.L153.B0');
  assert.equal(videoCodec('avc1.640028'), 'avc1.640028');
  assert.equal(videoCodec(''), undefined);
  assert.equal(videoCodec(undefined), undefined);
});

test('a device deaf to speed waits when ahead and jumps when behind, only onto film it holds', () => {
  const state = { phase: 'playing', startsAt: 0, position: 0, duration: 1000 };
  const at = (currentTime, more = {}) => decide({ state, clockReady: true, online: true, decoded: true, paused: false, seeking: false,
    activated: true, scheduled: 0, rate: 1, target: 100, serverNow: 100_000, currentTime, rateWorks: false, bufferedUntil: 130, ...more });
  assert.deepEqual(at(101.5), { hold: 1.5 });
  assert.deepEqual(at(98.5), { seekTo: 100 });
  assert.deepEqual(at(98.5, { bufferedUntil: 100.5 }), { normalizeRate: true });
  assert.deepEqual(at(100.4), { normalizeRate: true });
  assert.deepEqual(at(101.5, { holding: true }), {});
  assert.deepEqual(at(101.5, { rateWorks: true }), { rate: 0.96 });
  assert.equal(speedObeyed(1.04, 1.039), true);
  assert.equal(speedObeyed(1.04, 1.001), false);
  assert.equal(speedObeyed(0.96, 0.962), true);
  assert.equal(speedObeyed(0.96, 0.999), false);
});

// LG's webOS 22 runs Chromium 87. What came later throws there, and takes the page down.
test('the pages stay within what a 2022 TV understands', async () => {
  const root = new URL('../public/', import.meta.url);
  for (const file of (await readdir(root)).filter(name => name.endsWith('.js'))) {
    const source = (await readFile(new URL(file, root), 'utf8')).replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(source, /\.at\(-|\.findLast(Index)?\(|\bstructuredClone\(|Object\.hasOwn\(|AbortSignal\.(timeout|any)|\brandomUUID\(|\.toSorted\(|\.with\(|Object\.groupBy|^\s*static \{/m, file);
  }
});
