import test from 'node:test';
import assert from 'node:assert/strict';
import { ColorRenderer, colorNeedsRenderer, colorParameters, pipeline } from '../public/color-renderer.js';

// Node has no animation frames: the loop is driven by hand where it matters.
globalThis.requestAnimationFrame ??= () => 1;
globalThis.cancelAnimationFrame ??= () => {};
const runAs = (t, vendor) => {
  Object.defineProperty(globalThis.navigator, 'vendor', { value: vendor, configurable: true });
  t.after(() => { delete globalThis.navigator.vendor; });
};

test('only HDR transfers use the colour renderer', () => {
  const needs = color => colorNeedsRenderer({ version: 1, matrix: 'bt709', fullRange: false, bitDepth: 8, peakNits: 1000, ...color });
  // SDR plays through the native video element, whatever its gamut.
  assert.equal(needs({ transfer: 'bt709', primaries: 'bt709' }), false);
  assert.equal(needs({ transfer: 'bt709', primaries: 'bt2020', matrix: 'bt2020nc' }), false);
  assert.equal(needs({ transfer: 'smpte170m', primaries: 'smpte170m', matrix: 'smpte170m' }), false);
  assert.equal(needs({ transfer: 'iec61966-2-1', primaries: 'bt709' }), false);
  assert.equal(needs({ transfer: 'smpte2084', primaries: 'bt2020', matrix: 'bt2020nc', bitDepth: 10 }), true);
  assert.equal(needs({ transfer: 'arib-std-b67', primaries: 'bt2020', matrix: 'bt2020nc', bitDepth: 10 }), true);
  // Unknown metadata keeps the old behaviour: try the renderer, fail loudly if unmappable.
  assert.equal(colorNeedsRenderer({ version: 2 }), true);
});

test('renderer sizes to display pixels, limits GPU checks and skips idle frames', t => {
  t.mock.method(performance, 'now', () => now);
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { hidden: false }; globalThis.window = { devicePixelRatio: 2 };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  let now = 0, draws = 0, checks = 0;
  // Stub GL permissif : toute methode est absorbee, les constantes valent 0.
  const gl = new Proxy({ NO_ERROR: 0, getParameter: () => 8192,
    drawArrays() { draws++; }, getError() { checks++; return 0; },
    readPixels(x, y, w, h, f, t, pixel) { pixel[0] = x & 255; } },
    { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    canvas: { width: 300, height: 150, dataset: {}, style: {} }, captions: { style: {} },
    displayWidth: 400, displayHeight: 300,
    video: { readyState: 4, videoWidth: 3840, videoHeight: 2160, currentTime: 1, paused: false, style: {} },
    gl,
  });
  renderer.draw();
  assert.deepEqual([renderer.canvas.width, renderer.canvas.height], [800, 450]);
  assert.equal(renderer.ready, true); assert.equal(checks, 1);
  assert.equal(renderer.canvas.style.visibility, '');
  renderer.draw(false); assert.equal(draws, 1);
  for (let i = 0; i < 30; i++) { now += 30; renderer.video.currentTime += 1 / 30; renderer.draw(false); }
  assert.equal(draws, 31); assert.equal(checks, 1);
  // L'import vérifié coupe les sondes synchrones pendant la lecture active.
  now = 2000; renderer.draw(); assert.equal(checks, 1);
  renderer.displayWidth = 3840; renderer.displayHeight = 2160; renderer.draw();
  assert.equal(checks, 2);
  assert.deepEqual([renderer.canvas.width, renderer.canvas.height], [3840, 2160]);
  renderer.displayWidth = 400; renderer.displayHeight = 100; renderer.draw();
  assert.deepEqual([renderer.canvas.width, renderer.canvas.height], [356, 200]);
  const before = draws;
  document.hidden = true; renderer.draw(); assert.equal(draws, before);
  document.hidden = false; renderer.video.seeking = true; renderer.draw(); assert.equal(draws, before);
  renderer.video.seeking = false; renderer.drawErrors = 7; now = 4000;
  renderer.gl.getError = () => 1285;
  let failure;
  renderer.onFailure = message => { failure = message; };
  renderer.draw();
  assert.equal(renderer.failed, true); assert.match(failure, /rendu des couleurs/);
  renderer.draw(); assert.equal(draws, before + 1);
});

test('renderer falls back to the native video while the texture import is dead', t => {
  runAs(t, 'Google Inc.');
  t.mock.method(performance, 'now', () => now);
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { hidden: false }; globalThis.window = { devicePixelRatio: 1 };
  let now = 0;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const gl = new Proxy({ NO_ERROR: 0, getParameter: () => 8192, getError: () => 0,
    readPixels(x, y, w, h, f, t, pixel) { pixel.fill(51); } },
    { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    canvas: { width: 800, height: 400, dataset: {}, style: {} }, captions: { style: {} },
    video: { readyState: 4, videoWidth: 800, videoHeight: 400, currentTime: 1, paused: false, style: {} },
    gl,
  });
  renderer.draw();
  assert.equal(renderer.canvas.style.visibility, '');
  now = 3000; renderer.draw();
  assert.equal(renderer.canvas.style.visibility, 'hidden');
  assert.equal(renderer.captions.style.display, 'none');
  assert.equal(renderer.video.style.opacity, '');
  renderer.gl.readPixels = (x, y, w, h, f, t, pixel) => { pixel[0] = x & 255; };
  now = 6000; renderer.draw();
  assert.equal(renderer.canvas.style.visibility, '');
  assert.equal(renderer.captions.style.display, '');
  assert.equal(renderer.video.style.opacity, '0');
});

test('a black intro keeps the renderer visible and probing until a real image arrives', t => {
  t.mock.method(performance, 'now', () => now);
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { hidden: false }; globalThis.window = { devicePixelRatio: 1 };
  let now = 0;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const gl = new Proxy({ NO_ERROR: 0, getParameter: () => 8192, getError: () => 0,
    readPixels(x, y, w, h, f, t, pixel) { pixel.fill(0); pixel[3] = 255; } },
    { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    canvas: { width: 800, height: 400, dataset: {}, style: {} }, captions: { style: {} },
    video: { readyState: 4, videoWidth: 800, videoHeight: 400, currentTime: 1, paused: false, style: {} },
    gl,
  });
  for (let probe = 0; probe < 10; probe++) {
    now += 2000; renderer.video.currentTime += 2; renderer.draw();
    assert.notEqual(renderer.canvas.style.visibility, 'hidden', `probe ${probe}`);
  }
  assert.equal(renderer.importVerified, undefined);
  renderer.gl.readPixels = (x, y, w, h, f, t, pixel) => { pixel[0] = x & 255; };
  now += 2000; renderer.draw();
  assert.equal(renderer.importVerified, true);
  assert.equal(renderer.canvas.style.visibility, '');
});

test('captions deduplicate cues shared by several showing tracks', t => {
  const previous = { document: globalThis.document };
  globalThis.document = { hidden: false, createElement: () => ({ append() {} }) };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const cue = { startTime: 68.9, endTime: 71.1, text: 'ligne', line: 84, snapToLines: false, getCueAsHTML: () => 'ligne' };
  const track = mode => ({ kind: 'subtitles', mode, activeCues: [cue] });
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    captions: { style: {}, nodes: null, replaceChildren(...nodes) { this.nodes = nodes; } },
    video: { textTracks: [track('showing'), track('showing'), track('disabled'), { kind: 'metadata', mode: 'showing', activeCues: [cue] }] },
  });
  renderer.updateCaptions();
  assert.equal(renderer.captions.nodes.length, 1);
  assert.equal(renderer.captions.style.bottom, '16%');
});

test('renderer skips an already-presented frame and stays silent during resume grace', t => {
  t.mock.method(performance, 'now', () => now);
  const previous = { document: globalThis.document, window: globalThis.window };
  globalThis.document = { hidden: false }; globalThis.window = { devicePixelRatio: 1 };
  let now = 0, uploads = 0, draws = 0, errors = 0, reads = 0, totalVideoFrames = 1;
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const gl = new Proxy({ NO_ERROR: 0, getParameter: () => 8192,
    texImage2D() { uploads++; }, drawArrays() { draws++; },
    getError() { errors++; return 0; },
    readPixels(x, y, w, h, f, ty, pixel) { reads++; pixel[0] = x & 255; } },
    { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    canvas: { width: 800, height: 450, dataset: {}, style: {} }, captions: { style: {} },
    displayWidth: 800, displayHeight: 450,
    video: { readyState: 4, videoWidth: 1920, videoHeight: 1080, currentTime: 1, paused: false, style: {},
      getVideoPlaybackQuality: () => ({ totalVideoFrames }) },
    gl,
  });
  // Première frame présentée : upload, rendu et vérification unique de l'import.
  renderer.draw(false);
  assert.equal(uploads, 1); assert.equal(draws, 1);
  assert.equal(reads, 2); assert.equal(renderer.importVerified, true);
  // La même frame re-présentée ne re-uploade pas la texture ni ne re-dessine.
  renderer.draw(false);
  assert.equal(uploads, 1); assert.equal(draws, 1);
  // Grace de reprise : aucune sonde synchrone alors qu'un check serait dû.
  renderer.resumeGraceUntil = now + 2500; renderer.lastErrorCheck = now - 3000;
  totalVideoFrames = 2; renderer.draw(false);
  assert.equal(errors, 1); assert.equal(reads, 2); assert.equal(uploads, 2);
  // Grace passée, l'import vérifié dispense aussi le polling getError des 2 s.
  now = 5000; totalVideoFrames = 3; renderer.draw(false);
  assert.equal(errors, 1); assert.equal(reads, 2);
  // La pause conserve sa sonde, inoffensive sur une image figée.
  renderer.video.paused = true; renderer.draw();
  assert.equal(errors, 2); assert.equal(reads, 2);
});

test('a long cue lifted over the controls stops at the top of the picture', () => {
  const cue = { startTime: 1, endTime: 3, text: '긴 자막', line: 36, snapToLines: false, getCueAsHTML: () => '긴 자막' };
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({ append() {} }) };
  try {
    const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
      video: { textTracks: [{ mode: 'showing', kind: 'subtitles', activeCues: [cue] }] },
      captions: { style: {}, offsetTop: 4, replaceChildren() {} },
    });
    renderer.updateCaptions();
    assert.equal(renderer.captions.style.bottom, '64%');
    renderer.captions.offsetTop = -30;
    renderer.displayHeight = 200;
    renderer.updateCaptions();
    assert.equal(renderer.captions.style.bottom, 'calc(64% + -30px)');
  } finally { if (previous === undefined) delete globalThis.document; else globalThis.document = previous; }
});

test('the render loop draws on every refresh, and on new frames while paused', t => {
  const frames = [], draws = [];
  const saved = { requestAnimationFrame: globalThis.requestAnimationFrame, cancelAnimationFrame: globalThis.cancelAnimationFrame };
  globalThis.requestAnimationFrame = callback => frames.push(callback);
  globalThis.cancelAnimationFrame = () => {};
  t.after(() => Object.assign(globalThis, saved));
  let callback;
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    video: { paused: true, requestVideoFrameCallback: fn => { callback = fn; return 1; }, cancelVideoFrameCallback() {} },
    draw(force) { draws.push(force); this.presented = false; },
  });
  renderer.watchFrames();
  renderer.startLoop();
  frames.at(-1)();
  assert.deepEqual(draws, []);
  // A seek made while paused shows its picture a moment after 'seeked'.
  callback();
  frames.at(-1)(); frames.at(-1)();
  assert.deepEqual(draws, [false]);
  renderer.video.paused = false;
  frames.at(-1)(); frames.at(-1)();
  assert.equal(draws.length, 3);
  renderer.disposed = true;
  frames.at(-1)();
  assert.equal(draws.length, 3);
});

// Replays what a browser exposes at each screen refresh and reports what reached the
// canvas: pictures never drawn, pictures drawn late, uploads per picture.
function playback(t, { fps, hz, counter, stamp, callback = () => false, seconds = 20 }) {
  let time = 0, uploads = 0, open = 0;
  const saved = { document: globalThis.document, window: globalThis.window, VideoFrame: globalThis.VideoFrame };
  t.mock.method(performance, 'now', () => 5000 + time * 1000);
  globalThis.document = { hidden: false }; globalThis.window = { devicePixelRatio: 1 };
  if (stamp) globalThis.VideoFrame = class {
    constructor() { open++; this.timestamp = stamp(Math.floor(time * fps + 1e-6), time); }
    close() { open--; }
  };
  const picture = () => Math.floor(time * fps + 1e-6), drawn = new Set();
  const gl = new Proxy({ NO_ERROR: 0, getParameter: () => 8192, getError: () => 0,
    texImage2D() { uploads++; drawn.add(picture()); }, readPixels(x, y, w, h, f, ty, pixel) { pixel[0] = x & 255; } },
  { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
    canvas: { width: 1920, height: 1080, dataset: {}, style: {} }, captions: { style: {} }, displayWidth: 1920, displayHeight: 1080, gl,
    video: { readyState: 4, videoWidth: 1920, videoHeight: 1080, paused: false, style: {}, get currentTime() { return time; },
      ...(counter && { getVideoPlaybackQuality: () => ({ totalVideoFrames: counter(time) }) }) },
  });
  let late = 0;
  for (let tick = 1; tick <= seconds * hz; tick++) {
    time = tick / hz;
    if (callback(tick)) renderer.presented = true;
    renderer.draw(false);
    if (time > 1 && !drawn.has(picture())) late++;
  }
  t.mock.restoreAll();
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
  let missed = 0;
  for (let i = Math.ceil(fps); i < picture(); i++) if (!drawn.has(i)) missed++;
  return { missed, late, open, uploads: uploads / (picture() + 1) };
}

test('exact frame stamps draw every picture once even when the counter lumps two together', t => {
  runAs(t, 'Google Inc.');
  for (const [fps, hz] of [[24, 60], [24, 180], [60, 60], [60, 144]]) {
    const run = playback(t, { fps, hz, stamp: id => Math.round((id + 2) * 1e6 / fps),
      counter: time => 1 + 2 * Math.floor(time * fps / 2) });
    assert.deepEqual([run.missed, run.late, run.open], [0, 0, 0], `${fps} fps at ${hz} Hz`);
    assert.ok(run.uploads < 1.05, `${run.uploads} uploads per picture`);
  }
});

test('without exact stamps a late counter and missing callbacks still lose no picture', t => {
  runAs(t, '');
  // Firefox as measured: one count in ten comes up to 11 ms late, callbacks are left out.
  for (const [fps, hz] of [[24, 60], [24, 120], [24, 180], [25, 60], [30, 60], [60, 60], [60, 120]]) {
    const run = playback(t, { fps, hz, stamp: (id, time) => Math.floor(time), callback: tick => tick % 7 === 0,
      counter: time => 1 + Math.floor((time - (Math.floor(time * fps) % 10 === 3 ? .011 : 0)) * fps) });
    assert.deepEqual([run.missed, run.open], [0, 0], `${fps} fps at ${hz} Hz`);
    assert.ok(run.late < .01 * 20 * fps, `${run.late} late pictures, ${fps} fps at ${hz} Hz`);
    assert.ok(run.uploads < 3.5, `${run.uploads} uploads per picture`);
  }
  // No counter at all: the media clock decides, one upload per refresh at most.
  assert.equal(playback(t, { fps: 24, hz: 60 }).missed, 0);
});

test('a stamp that stops moving never freezes the picture outside Chromium', t => {
  runAs(t, 'Apple Computer, Inc.');
  let shown = -1;
  const run = playback(t, { fps: 24, hz: 60, stamp: () => 5_000_000, counter: time => 1 + Math.floor(time * 24),
    callback: tick => { const id = Math.floor(tick / 60 * 24 + 1e-6), fresh = id !== shown; shown = id; return fresh; } });
  assert.deepEqual([run.missed, run.late], [0, 0]);
  assert.ok(run.uploads < 1.05, `${run.uploads} uploads per picture`);
});

test('a stalled video stops uploading the same picture', t => {
  const run = playback(t, { fps: 24, hz: 120, counter: time => 1 + Math.floor(Math.min(time, 2) * 24) });
  assert.ok(run.uploads * 24 * 20 < 140, `${run.uploads * 24 * 20} uploads`);
});

test('gamutLut matches reference math accurately, runs fast and caches by primaries', t => {
  const params = colorParameters({ version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084' });
  const min = pipeline.nitsToPq(pipeline.TARGET_BLACK), max = pipeline.nitsToPq(pipeline.TARGET_NITS);
  const matrices = { srcRgb2lms: params.rgb2lms, srcLms2rgb: params.lms2rgb, dstRgb2lms: params.dstRgb2lms, dstLms2rgb: params.dstLms2rgb };
  // The build delays the start of an HDR film, and it once took about a second against
  // a tenth now. It is measured in processor time, because the wall clock also counts
  // the other programs of a busy machine. The best of three leaves the warm-up out.
  let lut, elapsed = Infinity;
  for (let build = 0; build < 3; build++) {
    const start = process.cpuUsage();
    lut = pipeline.gamutLut(matrices, min, max);
    const { user, system } = process.cpuUsage(start);
    elapsed = Math.min(elapsed, (user + system) / 1000);
  }
  assert.equal(lut.length, 48 * 32 * 256 * 4);
  assert.ok(elapsed < 500, `gamutLut took ${elapsed.toFixed(1)} ms of processor time`);
  // Slice 0 (-pi) and slice 255 (+pi) must match identically for seamless linear hue wrap.
  const sliceStride = 48 * 32 * 4;
  for (let i = 0; i < sliceStride; i++) {
    assert.equal(lut[i], lut[255 * sliceStride + i], `seam mismatch at ${i}`);
  }
  // Check exact values on achromatic axis (C = 0): output I stays at input I with zero chroma.
  for (let iI = 0; iI < 48; iI++) {
    const I = min + (max - min) * iI / 47;
    const o = iI * 4;
    assert.ok(Math.abs(lut[o] - I) < 1e-5, `achromatic I diff at ${iI}`);
    assert.ok(Math.abs(lut[o + 1]) < 1e-5, `achromatic P diff at ${iI}`);
    assert.ok(Math.abs(lut[o + 2]) < 1e-5, `achromatic T diff at ${iI}`);
  }
  // Verify blueNoise(64) returns a cached Uint8Array reference on repeat calls.
  const bn1 = pipeline.blueNoise(64);
  const bn2 = pipeline.blueNoise(64);
  assert.equal(bn1, bn2);
  assert.equal(bn1.length, 64 * 64);
  assert.ok(bn1.some(v => v > 200) && bn1.some(v => v < 10));

  // Verify ColorRenderer reuses cached gamutLut for repeat HDR instances on the same primaries.
  const previous = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const uploaded = [];
  const makeGl = () => new Proxy({ NO_ERROR: 0, getParameter: () => 8192,
    getShaderParameter: () => true, getProgramParameter: () => true,
    getShaderPrecisionFormat: () => ({ precision: 23 }),
    getExtension: name => name === 'OES_texture_float_linear' ? {} : null,
    texImage3D(...args) { uploaded.push(args[9]); } },
    { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    hidden: false,
    createElement: tag => tag === 'canvas'
      ? { className: '', style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, removeEventListener() {},
          remove() {}, getContext: () => makeGl() }
      : { className: '', style: {}, remove() {} },
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const makeVideo = () => ({
    readyState: 0, paused: true, style: {}, addEventListener() {}, removeEventListener() {},
    parentElement: { append() {} },
    textTracks: { addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: function* () {} },
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {},
  });
  const hdrColor = { version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 };
  const r1 = new ColorRenderer(makeVideo(), hdrColor, () => {});
  const r2 = new ColorRenderer(makeVideo(), hdrColor, () => {});
  assert.equal(uploaded.length, 2);
  assert.equal(uploaded[0], uploaded[1]);
  r1.dispose(); r2.dispose();
});

test('hardware linear LUT filtering matches manual trilinear interpolation within 1/255', t => {
  const { splineLut, gamutLut, float32ToFloat16, rgb2ipt, ipt2rgb, nitsToPq, TARGET_NITS, TARGET_BLACK } = pipeline;
  const f16ToF32 = h => {
    const s = (h & 0x8000) ? -1 : 1, e = (h >>> 10) & 0x1f, m = h & 0x3ff;
    if (e === 0) return s * (m / 1024) * 2 ** -14;
    if (e === 31) return m ? NaN : s * Infinity;
    return s * (1 + m / 1024) * 2 ** (e - 15);
  };
  // Sanity-check float32ToFloat16 edge values.
  const edges = new Float32Array([0, -0, 1, -1, 0.5, 0.0612, 65504, 1e6, 1e-6]);
  const encoded = float32ToFloat16(edges);
  assert.equal(f16ToF32(encoded[0]), 0);
  assert.equal(Object.is(f16ToF32(encoded[1]), -0), true);
  assert.equal(f16ToF32(encoded[2]), 1);
  assert.equal(f16ToF32(encoded[3]), -1);
  assert.equal(f16ToF32(encoded[4]), 0.5);
  assert.ok(Math.abs(f16ToF32(encoded[5]) - 0.0612) < 1e-4);
  assert.equal(f16ToF32(encoded[6]), 65504);
  assert.equal(f16ToF32(encoded[7]), Infinity);
  assert.ok(Math.abs(f16ToF32(encoded[8]) - 1e-6) < 1e-7);

  const params = colorParameters({ version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 });
  const min = nitsToPq(TARGET_BLACK), max = nitsToPq(TARGET_NITS);
  const inMin = nitsToPq(1e-6), inMax = nitsToPq(1000), ginv = 1 / (max - min);
  const tone32 = splineLut(inMin, inMax, 0, min, max);
  const tone16 = float32ToFloat16(tone32);
  const lut32 = gamutLut({ srcRgb2lms: params.rgb2lms, srcLms2rgb: params.lms2rgb, dstRgb2lms: params.dstRgb2lms, dstLms2rgb: params.dstLms2rgb }, min, max);
  const lut16 = float32ToFloat16(lut32);
  const clamp = (x, a, b) => Math.min(Math.max(x, a), b);
  const hull = x => ((x - 6) * x + 9) * x;
  const outScale = 10000 / (TARGET_NITS - TARGET_BLACK), outOffset = -TARGET_BLACK / (TARGET_NITS - TARGET_BLACK);
  const pqToLin = v => {
    const p = Math.pow(clamp(v, 0, 1), 1 / 78.84375);
    return Math.pow(Math.max(p - .8359375, 0) / Math.max(18.8515625 - 18.6875 * p, 1e-10), 1 / .1593017578125);
  };
  const manualGamut = idx => {
    const fetch = (x, y, z) => {
      const h = ((z % 255) + 255) % 255;
      const o = ((h * 32 + clamp(y, 0, 31)) * 48 + clamp(x, 0, 47)) * 4;
      return [lut32[o], lut32[o + 1], lut32[o + 2]];
    };
    const f = [clamp(idx[0], 0, 1) * 47, clamp(idx[1], 0, 1) * 31, idx[2] * 255];
    const i0 = f.map(Math.floor), fr = f.map((v, i) => v - i0[i]);
    const m3 = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
    const c00 = m3(fetch(i0[0], i0[1], i0[2]), fetch(i0[0] + 1, i0[1], i0[2]), fr[0]);
    const c10 = m3(fetch(i0[0], i0[1] + 1, i0[2]), fetch(i0[0] + 1, i0[1] + 1, i0[2]), fr[0]);
    const c01 = m3(fetch(i0[0], i0[1], i0[2] + 1), fetch(i0[0] + 1, i0[1], i0[2] + 1), fr[0]);
    const c11 = m3(fetch(i0[0], i0[1] + 1, i0[2] + 1), fetch(i0[0] + 1, i0[1] + 1, i0[2] + 1), fr[0]);
    return m3(m3(c00, c10, fr[1]), m3(c01, c11, fr[1]), fr[2]);
  };
  const hwGamut = (arr, is16, idx) => {
    const u0 = ((clamp(idx[0], 0, 1) * 47 + .5) / 48) * 48 - .5;
    const u1 = ((clamp(idx[1], 0, 1) * 31 + .5) / 32) * 32 - .5;
    const u2 = (((idx[2] - Math.floor(idx[2])) * 255 + .5) / 256) * 256 - .5;
    const fetch = (x, y, z) => {
      const o = ((clamp(z, 0, 255) * 32 + clamp(y, 0, 31)) * 48 + clamp(x, 0, 47)) * 4;
      return is16 ? [f16ToF32(arr[o]), f16ToF32(arr[o + 1]), f16ToF32(arr[o + 2])] : [arr[o], arr[o + 1], arr[o + 2]];
    };
    const x0 = Math.floor(u0), tx = u0 - x0, y0 = Math.floor(u1), ty = u1 - y0, z0 = Math.floor(u2), tz = u2 - z0;
    const m3 = (a, b, k) => [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k, a[2] + (b[2] - a[2]) * k];
    const c00 = m3(fetch(x0, y0, z0), fetch(x0 + 1, y0, z0), tx);
    const c10 = m3(fetch(x0, y0 + 1, z0), fetch(x0 + 1, y0 + 1, z0), tx);
    const c01 = m3(fetch(x0, y0, z0 + 1), fetch(x0 + 1, y0, z0 + 1), tx);
    const c11 = m3(fetch(x0, y0 + 1, z0 + 1), fetch(x0 + 1, y0 + 1, z0 + 1), tx);
    return m3(m3(c00, c10, ty), m3(c01, c11, ty), tz);
  };
  const hwTone = (arr, is16, x) => {
    const t = clamp((x - inMin) / (inMax - inMin), 0, 1);
    const u = ((t * 255 + .5) / 256) * 256 - .5;
    const i0 = Math.floor(u), f = u - i0;
    const a = is16 ? f16ToF32(arr[clamp(i0, 0, 255)]) : arr[clamp(i0, 0, 255)];
    const b = is16 ? f16ToF32(arr[clamp(i0 + 1, 0, 255)]) : arr[clamp(i0 + 1, 0, 255)];
    return a + (b - a) * f;
  };
  const evalRgb = (lin, mode) => {
    const ipt = rgb2ipt(lin, params.rgb2lms), iOrig = ipt[0];
    if (mode === 'ref') {
      const fi = clamp((iOrig - inMin) / (inMax - inMin), 0, 1) * 255, i0 = Math.floor(fi), f = fi - i0;
      ipt[0] = clamp(tone32[i0] * (1 - f) + tone32[Math.min(i0 + 1, 255)] * f, min, max);
    } else {
      ipt[0] = clamp(hwTone(mode === 'f16' ? tone16 : tone32, mode === 'f16', iOrig), min, max);
    }
    const k = Math.min(iOrig / Math.max(ipt[0], 1e-6), hull(ipt[0]) / Math.max(hull(iOrig), 1e-6));
    ipt[1] *= k; ipt[2] *= k;
    const idx = [(ipt[0] - min) * ginv, 2 * Math.hypot(ipt[1], ipt[2]), Math.atan2(ipt[2], ipt[1]) * .15915494 + .5];
    const mapped = mode === 'ref' ? manualGamut(idx) : hwGamut(mode === 'f16' ? lut16 : lut32, mode === 'f16', idx);
    return ipt2rgb(mapped, params.dstLms2rgb).map(x => Math.max(x * outScale + outOffset, 0) ** (1 / 2.2) * 255);
  };

  let maxF32Err = 0, sumF16Err = 0, count = 0;
  for (let r = 0; r <= 8; r++) for (let g = 0; g <= 8; g++) for (let b = 0; b <= 8; b++) {
    const lin = [pqToLin(r / 8), pqToLin(g / 8), pqToLin(b / 8)];
    const ref = evalRgb(lin, 'ref');
    const f32 = evalRgb(lin, 'f32');
    const f16 = evalRgb(lin, 'f16');
    for (let c = 0; c < 3; c++) {
      maxF32Err = Math.max(maxF32Err, Math.abs(f32[c] - ref[c]));
      sumF16Err += Math.abs(f16[c] - ref[c]);
      count++;
    }
  }
  assert.ok(maxF32Err < 1e-3, `float32 HW linear max error ${maxF32Err}`);
  assert.ok(sumF16Err / count < 0.2, `float16 HW linear mean error ${sumF16Err / count}`);

  // Pure black pixel (0, 0, 0) produces finite near-zero output with hull rescale guard.
  const black = evalRgb([0, 0, 0], 'f32');
  assert.equal(black.every(v => Number.isFinite(v) && v >= 0 && v < 0.5), true);
  assert.deepEqual(black.map(Math.round), [0, 0, 0]);

  // Verify GL upload selects R32F/RGBA32F with OES_texture_float_linear and R16F/RGBA16F without it,
  // and featureFragment renders at half resolution.
  const previous = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  const inspectInit = hasFloatLinear => {
    const calls2D = [], calls3D = [], viewports = [], sources = [];
    const gl = new Proxy({
      NO_ERROR: 0, R32F: 101, R16F: 102, RGBA32F: 201, RGBA16F: 202, FLOAT: 301, HALF_FLOAT: 302, LINEAR: 401, NEAREST: 402,
      TEXTURE_2D: 501, TEXTURE_3D: 502,
      getParameter: () => 8192, getShaderParameter: () => true, getProgramParameter: () => true,
      getShaderPrecisionFormat: () => ({ precision: 23 }),
      getExtension: name => (name === 'OES_texture_float_linear' ? (hasFloatLinear ? {} : null) : name === 'EXT_color_buffer_float' ? {} : null),
      shaderSource(s, text) { sources.push(text); },
      texImage2D(...args) { calls2D.push(args); },
      texImage3D(...args) { calls3D.push(args); },
      viewport(...args) { viewports.push(args); },
    }, { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
    globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
    globalThis.document = {
      hidden: false,
      createElement: tag => tag === 'canvas'
        ? { className: '', style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, removeEventListener() {},
            remove() {}, getContext: () => gl }
        : { className: '', style: {}, remove() {} },
    };
    globalThis.ResizeObserver = class { observe() {} disconnect() {} };
    const video = {
      readyState: 0, paused: true, style: {}, addEventListener() {}, removeEventListener() {},
      parentElement: { append() {} },
      textTracks: { addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: function* () {} },
      requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {},
    };
    const r = new ColorRenderer(video, { version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 }, () => {});
    r.render(3840, 2160);
    r.dispose();
    return { calls2D, calls3D, viewports, sources };
  };
  const withExt = inspectInit(true);
  assert.equal(withExt.calls2D[0][2], 101); // R32F
  assert.equal(withExt.calls2D[0][7], 301); // FLOAT
  assert.equal(withExt.calls3D[0][2], 201); // RGBA32F
  assert.equal(withExt.calls3D[0][8], 301); // FLOAT
  // Half-resolution feature pass (1920x1080) -> low-res (1097x617) -> full-res main (3840x2160).
  assert.deepEqual(withExt.viewports, [[0, 0, 1920, 1080], [0, 0, 1097, 617], [0, 0, 3840, 2160]]);
  // Shader guards hull rescale denominators against zero.
  const mainSrc = withExt.sources.find(s => s.includes('gamutSample'));
  assert.match(mainSrc, /max\(ipt\.x,\s*1e-6\)/);
  assert.match(mainSrc, /max\(hull\.x,\s*1e-6\)/);

  const withoutExt = inspectInit(false);
  assert.equal(withoutExt.calls2D[0][2], 102); // R16F
  assert.equal(withoutExt.calls2D[0][7], 302); // HALF_FLOAT
  assert.ok(withoutExt.calls2D[0][8] instanceof Uint16Array);
  assert.equal(withoutExt.calls3D[0][2], 202); // RGBA16F
  assert.equal(withoutExt.calls3D[0][8], 302); // HALF_FLOAT
  assert.ok(withoutExt.calls3D[0][9] instanceof Uint16Array);
});

test('webglcontextlost pauses rendering, restores cleanly, and fails on permanent loss timeout', t => {
  runAs(t, 'Google Inc.');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const previous = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  let linkOk = true, programsBuilt = 0, draws = 0;
  const canvasListeners = new Map();
  const gl = new Proxy({
    NO_ERROR: 0, getParameter: () => 8192,
    getShaderParameter: () => true,
    getProgramParameter: () => linkOk,
    getShaderPrecisionFormat: () => ({ precision: 23 }),
    getExtension: name => name === 'OES_texture_float_linear' ? {} : null,
    createProgram() { programsBuilt++; return {}; },
    getProgramInfoLog: () => 'link failed',
    drawArrays() { draws++; },
    getError: () => 0,
    readPixels(x, y, w, h, f, ty, pixel) { pixel[0] = x & 255; },
  }, { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    hidden: false,
    createElement: tag => tag === 'canvas'
      ? {
          className: '', style: {}, dataset: {}, width: 0, height: 0,
          setAttribute() {},
          addEventListener(name, fn) { canvasListeners.set(name, fn); },
          removeEventListener(name) { canvasListeners.delete(name); },
          remove() {},
          getContext: () => gl,
        }
      : { className: '', style: {}, remove() {} },
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const makeVideo = () => ({
    readyState: 4, videoWidth: 1920, videoHeight: 1080, currentTime: 1, paused: false, style: {},
    addEventListener() {}, removeEventListener() {},
    parentElement: { append() {} },
    textTracks: { addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: function* () {} },
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {},
  });
  const failures = [], events = [];
  const renderer = new ColorRenderer(
    makeVideo(),
    { version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 },
    message => failures.push(message),
    (type, fields) => events.push({ type, ...fields }),
  );
  const initialPrograms = programsBuilt;
  const initialDraws = draws;
  assert.ok(initialDraws >= 1);
  assert.equal(renderer.ready, true);
  // The native video leaves Chrome's compositor while the canvas covers it, and only then.
  assert.equal(renderer.video.style.opacity, '0');

  // Context lost pauses rendering and marks renderer not ready without failing immediately.
  let prevented = false;
  canvasListeners.get('webglcontextlost')({ preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(renderer.contextLost, true);
  assert.equal(renderer.video.style.opacity, '');
  assert.equal(renderer.ready, false);
  assert.equal(renderer.failed, false);
  assert.deepEqual(failures, []);
  renderer.draw();
  assert.equal(draws, initialDraws);

  // Context restored before timeout cancels the timer, rebuilds GL resources and resumes drawing.
  t.mock.timers.tick(500);
  canvasListeners.get('webglcontextrestored')();
  t.mock.timers.tick(3000);
  assert.equal(renderer.contextLost, false);
  assert.equal(renderer.video.style.opacity, '0');
  assert.equal(renderer.ready, true);
  assert.equal(renderer.failed, false);
  assert.deepEqual(failures, []);
  assert.equal(programsBuilt, initialPrograms * 2);
  assert.ok(draws > initialDraws);
  assert.ok(events.some(e => e.ctx === 'lost'));
  assert.ok(events.some(e => e.ctx === 'restored'));

  // Permanent context loss without restore fails after the bounded restore timeout.
  canvasListeners.get('webglcontextlost')({ preventDefault() {} });
  t.mock.timers.tick(1999);
  assert.equal(renderer.failed, false);
  assert.deepEqual(failures, []);
  t.mock.timers.tick(1);
  assert.equal(renderer.failed, true);
  assert.equal(failures.length, 1);
  assert.match(failures[0], /rendu des couleurs/);
  assert.ok(events.some(e => e.ctx === 'restore-timeout'));
  // A late webglcontextrestored after timeout failure must not resurrect the failed renderer.
  const programsAfterTimeout = programsBuilt;
  canvasListeners.get('webglcontextrestored')();
  assert.equal(programsBuilt, programsAfterTimeout);
  assert.equal(renderer.failed, true);
  renderer.dispose();
  assert.equal(renderer.video.style.opacity, '');

  // Failure during restoration itself invokes onFailure immediately.
  const failures2 = [], events2 = [];
  const renderer2 = new ColorRenderer(
    makeVideo(),
    { version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 },
    message => failures2.push(message),
    (type, fields) => events2.push({ type, ...fields }),
  );
  canvasListeners.get('webglcontextlost')({ preventDefault() {} });
  linkOk = false;
  canvasListeners.get('webglcontextrestored')();
  assert.equal(renderer2.failed, true);
  assert.equal(failures2.length, 1);
  assert.match(failures2[0], /rendu des couleurs/);
  assert.ok(events2.some(e => e.ctx === 'restore-failed'));
  renderer2.dispose();

  // Disposing while waiting for context restore cancels the restore timer.
  linkOk = true;
  const failures3 = [];
  const renderer3 = new ColorRenderer(
    makeVideo(),
    { version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 },
    message => failures3.push(message),
  );
  canvasListeners.get('webglcontextlost')({ preventDefault() {} });
  renderer3.dispose();
  t.mock.timers.tick(5000);
  assert.deepEqual(failures3, []);
});

test('updateCaptions memoizes unchanged cues and avoids redundant DOM rebuilds or offsetTop reads', () => {
  const previous = globalThis.document;
  globalThis.document = { createElement: () => ({ append() {} }) };
  try {
    let replaces = 0, offsetReads = 0, currentTop = 4;
    const cue = { startTime: 1, endTime: 3, text: 'hello', line: 84, snapToLines: false, getCueAsHTML: () => 'hello' };
    const track = { mode: 'showing', kind: 'subtitles', activeCues: [cue] };
    const captions = {
      style: {},
      get offsetTop() { offsetReads++; return currentTop; },
      replaceChildren() { replaces++; },
    };
    const renderer = Object.assign(Object.create(ColorRenderer.prototype), {
      video: { textTracks: [track] },
      captions,
    });
    renderer.updateCaptions();
    assert.equal(replaces, 1);
    assert.equal(offsetReads, 1);
    assert.equal(captions.style.bottom, '16%');
    // Identical cue and line skips both DOM rebuild and offsetTop layout read.
    renderer.updateCaptions();
    assert.equal(replaces, 1);
    assert.equal(offsetReads, 1);
    // Moving only the line updates bottom and checks offsetTop without rebuilding DOM.
    cue.line = 60;
    renderer.updateCaptions();
    assert.equal(replaces, 1);
    assert.equal(offsetReads, 2);
    assert.equal(captions.style.bottom, '40%');
    // Changing cue text rebuilds DOM once.
    track.activeCues = [{ startTime: 3, endTime: 5, text: 'world', line: 60, snapToLines: false, getCueAsHTML: () => 'world' }];
    renderer.updateCaptions();
    assert.equal(replaces, 2);
    assert.equal(offsetReads, 3);
    // Clearing cues twice rebuilds once and does not read offsetTop.
    track.activeCues = [];
    renderer.updateCaptions();
    renderer.updateCaptions();
    assert.equal(replaces, 3);
    assert.equal(offsetReads, 3);
  } finally {
    if (previous === undefined) delete globalThis.document; else globalThis.document = previous;
  }
});

test('the WebGL context is requested on the high-performance GPU', t => {
  const previous = { document: globalThis.document, window: globalThis.window, ResizeObserver: globalThis.ResizeObserver };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key]; else globalThis[key] = value;
    }
  });
  let attributes;
  const gl = new Proxy({ NO_ERROR: 0, getParameter: () => 8192,
    getShaderParameter: () => true, getProgramParameter: () => true,
    getShaderPrecisionFormat: () => ({ precision: 23 }), getExtension: () => null },
    { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  globalThis.document = {
    hidden: false,
    createElement: tag => tag === 'canvas'
      ? { className: '', style: {}, dataset: {}, setAttribute() {}, addEventListener() {}, removeEventListener() {},
          remove() {}, getContext: (name, options) => { attributes = options; return gl; } }
      : { className: '', style: {}, remove() {} },
  };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  const video = {
    readyState: 0, paused: true, style: {}, addEventListener() {}, removeEventListener() {},
    parentElement: { append() {} },
    textTracks: { addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: function* () {} },
    requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {},
  };
  const renderer = new ColorRenderer(video, { version: 1, matrix: 'bt709', primaries: 'bt709', transfer: 'bt709' }, () => {});
  assert.equal(attributes.powerPreference, 'high-performance');
  assert.equal(attributes.alpha, false);
  assert.equal(attributes.preserveDrawingBuffer, false);
  renderer.dispose();
});

// The tables are cached per module instance: each case loads its own copy.
let copies = 0;
async function tableBench(t, makeWorker) {
  const { ColorRenderer: Renderer } = await import(`../public/color-renderer.js?tables=${++copies}`);
  runAs(t, 'Google Inc.');
  const saved = ['document', 'window', 'ResizeObserver', 'Worker'].map(key => [key, globalThis[key]]);
  t.after(() => { for (const [key, value] of saved) if (value === undefined) delete globalThis[key]; else globalThis[key] = value; });
  const bench = { programs: 0, draws: 0, tables: [], workers: [], failures: [], canvas: null };
  const gl = new Proxy({
    NO_ERROR: 0, getParameter: () => 8192, getShaderParameter: () => true, getProgramParameter: () => true,
    getShaderPrecisionFormat: () => ({ precision: 23 }), getExtension: name => name === 'OES_texture_float_linear' ? {} : null,
    createProgram() { bench.programs++; return {}; }, createTexture: () => ({}), getError: () => 0,
    drawArrays() { bench.draws++; }, texImage3D(...args) { bench.tables.push(args[9]); },
    readPixels(x, y, w, h, f, ty, pixel) { pixel[0] = x & 255; },
  }, { get: (target, prop) => (prop in target ? target[prop] : /^[A-Z_0-9]+$/.test(String(prop)) ? 0 : () => {}) });
  globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  globalThis.ResizeObserver = class { observe() {} disconnect() {} };
  globalThis.document = { hidden: false, createElement: tag => {
    const listeners = {};
    const node = { className: '', style: {}, dataset: {}, width: 0, height: 0, setAttribute() {}, remove() {}, getContext: () => gl,
      addEventListener(name, fn) { listeners[name] = fn; }, removeEventListener() {},
      fire: name => listeners[name]({ preventDefault() {} }) };
    if (tag === 'canvas') bench.canvas = node;
    return node;
  } };
  globalThis.Worker = makeWorker === undefined ? class {
    constructor(url, options) { Object.assign(this, { url: String(url), options, terminated: false }); bench.workers.push(this); }
    postMessage(message) { this.message = message; }
    terminate() { this.terminated = true; }
  } : makeWorker;
  // Like in load(), the renderer comes before the first picture unless told otherwise.
  bench.create = (readyState = 0) => {
    const video = {
      readyState, videoWidth: 1920, videoHeight: 1080, currentTime: 1, paused: false, style: {},
      addEventListener() {}, removeEventListener() {}, parentElement: { append() {} },
      textTracks: { addEventListener() {}, removeEventListener() {}, [Symbol.iterator]: function* () {} },
      requestVideoFrameCallback: () => 1, cancelVideoFrameCallback() {},
    };
    const renderer = new Renderer(video, { version: 1, matrix: 'bt2020nc', primaries: 'bt2020', transfer: 'smpte2084', peakNits: 1000 },
      message => bench.failures.push(message));
    video.readyState = 4;
    return renderer;
  };
  return bench;
}
const reply = () => ({ data: { gamut: new Float32Array(48 * 32 * 256 * 4), noise: new Uint8Array(64 * 64) } });

test('the gamut table comes from a worker, and nothing is drawn before it arrives', async t => {
  const bench = await tableBench(t);
  const renderer = bench.create(), other = bench.create();
  assert.equal(bench.workers.length, 1, 'two renderers waiting for the same table share one worker');
  const [worker] = bench.workers;
  assert.match(worker.url, /\/public\/color-lut-worker\.js$/);
  assert.deepEqual(worker.options, { type: 'module' });
  renderer.draw();
  assert.deepEqual([bench.tables.length, bench.draws, renderer.ready], [0, 0, undefined]);
  other.dispose();

  // The real worker script answers, with the very table the main thread would have computed.
  const saved = globalThis.self;
  t.after(() => { if (saved === undefined) delete globalThis.self; else globalThis.self = saved; });
  let answer;
  globalThis.self = { postMessage: (data, transfer) => { answer = { data, transfer }; } };
  await import('../public/color-lut-worker.js');
  globalThis.self.onmessage({ data: structuredClone(worker.message) });
  const { matrices, min, max } = worker.message;
  assert.equal(Buffer.compare(Buffer.from(answer.data.gamut.buffer), Buffer.from(pipeline.gamutLut(matrices, min, max).buffer)), 0);
  assert.deepEqual(answer.data.noise, pipeline.blueNoise(64));
  assert.deepEqual(answer.transfer, [answer.data.gamut.buffer, answer.data.noise.buffer]);
  worker.onmessage({ data: answer.data });
  await Promise.all([renderer.prepared, other.prepared]);
  assert.equal(worker.terminated, true);
  assert.equal(bench.tables.length, 1, 'a renderer disposed meanwhile uploads nothing');
  assert.equal(bench.tables[0], answer.data.gamut);
  assert.equal(renderer.ready, true);
  assert.ok(bench.draws > 0);

  // Once cached, the next renderer starts no worker and draws the first picture.
  const next = bench.create(); next.draw();
  assert.deepEqual([bench.workers.length, bench.tables.length, next.ready], [1, 2, true]);
  assert.equal(bench.tables[1], answer.data.gamut);
  renderer.dispose(); next.dispose();
});

test('a context lost while the table is computed is rebuilt once, whichever comes back first', async t => {
  for (const tableFirst of [false, true]) {
    const bench = await tableBench(t), renderer = bench.create(), { canvas, workers: [worker] } = bench;
    const programs = bench.programs;
    const deliver = async () => { worker.onmessage(reply()); await renderer.prepared; };
    canvas.fire('webglcontextlost');
    if (tableFirst) {
      await deliver();
      assert.deepEqual([bench.programs, bench.tables.length, bench.draws], [programs, 0, 0], 'nothing is sent to a lost context');
    }
    canvas.fire('webglcontextrestored');
    if (!tableFirst) {
      assert.deepEqual([bench.programs, bench.tables.length, bench.draws], [programs * 2, 0, 0], 'the main thread does not compute the table too');
      await deliver();
    }
    assert.deepEqual([bench.programs, bench.tables.length], [programs * 2, 1]);
    assert.equal(renderer.ready, true);
    assert.deepEqual(bench.failures, []);
    renderer.dispose();
  }
  // Given up on, the renderer stays down when the table finally lands.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const bench = await tableBench(t), renderer = bench.create();
  bench.canvas.fire('webglcontextlost'); t.mock.timers.tick(2000);
  bench.workers[0].onmessage(reply()); await renderer.prepared;
  assert.deepEqual([renderer.failed, bench.failures.length, bench.tables.length, bench.draws], [true, 1, 0, 0]);
  renderer.dispose();
});

test('a renderer built over a playing film draws at once, a wait would freeze the room', async t => {
  const bench = await tableBench(t), renderer = bench.create(4);
  assert.deepEqual([bench.workers.length, bench.tables.length, renderer.ready], [0, 1, true]);
  renderer.dispose();
});

test('without a usable worker the main thread computes the table as before', async t => {
  for (const refused of [null, class { constructor() { throw new Error('SecurityError'); } }]) {
    const bench = await tableBench(t, refused), renderer = bench.create();
    assert.deepEqual([renderer.prepared, bench.tables.length], [undefined, 1], 'computed as soon as it is built');
    renderer.draw();
    assert.equal(renderer.ready, true);
    renderer.dispose();
  }
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const giveUp of [worker => worker.onerror({}), () => t.mock.timers.tick(10_000)]) {
    const bench = await tableBench(t), renderer = bench.create();
    assert.equal(bench.tables.length, 0);
    giveUp(bench.workers[0]); await renderer.prepared;
    assert.equal(bench.workers[0].terminated, true);
    assert.deepEqual([bench.tables.length, renderer.ready], [1, true]);
    assert.ok(bench.tables[0].some(value => value > 0));
    renderer.dispose();
  }
});
