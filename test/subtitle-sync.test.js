import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { findOffset } from '../src/subtitle-sync.js';
import { speechMask } from '../src/speech-mask.js';
import { run } from '../src/media.js';

// Signaux de synthèse déterministes, sans E/S : des prises de parole
// régulières avec un jitter fixe (jamais d'aléatoire, jamais de période
// exacte — un motif pur rendrait plusieurs décalages équivalents).
const speechTrack = (count = 60, step = 4) => Array.from({ length: count }, (_, index) => {
  const start = 2 + index * step + (index * 7919 % 100) / 100;
  return { start, end: start + 1.2 + (index * 104729 % 100) / 200 };
});
const shifted = (intervals, delta) => intervals.map(({ start, end }) => ({ start: start + delta, end: end + delta }));

test('findOffset finds ~0 when cues already sit on speech', () => {
  const speech = speechTrack();
  const result = findOffset({ cues: shifted(speech, 0), speech, duration: 300 });
  assert.ok(Math.abs(result.offset) <= 0.02, `offset=${result.offset}`);
  assert.equal(result.confidence, 'high');
});

test('findOffset recovers a known shift of +5.5 s and -5.5 s', () => {
  const speech = speechTrack();
  for (const delta of [5.5, -5.5]) {
    const result = findOffset({ cues: shifted(speech, -delta), speech, duration: 320 });
    assert.ok(Math.abs(result.offset - delta) <= 0.02, `delta=${delta} → ${result.offset}`);
  }
});

test('findOffset answers no-speech when the mask is silent', () => {
  const speech = [{ start: 10, end: 12 }];
  const result = findOffset({ cues: speechTrack(30), speech, duration: 300 });
  assert.equal(result.offset, null);
  assert.equal(result.reason, 'no-speech');
  assert.equal(result.confidence, 'low');
});

test('findOffset answers too-few-cues below ten cues', () => {
  const speech = speechTrack();
  const result = findOffset({ cues: shifted(speech, 0).slice(0, 5), speech, duration: 300 });
  assert.equal(result.offset, null);
  assert.equal(result.reason, 'too-few-cues');
});

test('findOffset calls an ambiguous match low confidence', () => {
  // Motif strictement périodique : décaler d'une période colle aussi bien.
  const speech = Array.from({ length: 14 }, (_, index) => ({ start: 10 + index * 30, end: 12 + index * 30 }));
  const result = findOffset({ cues: speech.slice(0, 13), speech, duration: 440 });
  assert.equal(result.confidence, 'low');
});

test('findOffset agreement collapses when only half the film is shifted', () => {
  const speech = speechTrack(80, 4);
  const half = Math.floor(speech.length / 2);
  const cues = [...shifted(speech.slice(0, half), -5), ...speech.slice(half)];
  const result = findOffset({ cues, speech, duration: 340 });
  assert.ok(result.agreement !== null && result.agreement < 0.75, `agreement=${result.agreement}`);
  assert.notEqual(result.confidence, 'high');
});

test('the off-thread measure keeps the event loop free on a two-hour film', { timeout: 60_000 }, async () => {
  const { findOffsetInWorker } = await import('../src/subtitle-sync.js');
  // ~1200 cues over two hours, speech 1.3 s after each cue: the synchronous
  // sweep holds the CPU for one to two seconds on this host.
  const duration = 7200, cues = [], speech = [];
  for (let at = 5; at < duration - 10; at += 4.7 + (at % 3)) {
    cues.push({ start: at, end: at + 2.5, text: 'x' });
    speech.push({ start: at + 1.3, end: at + 3.6 });
  }
  let lag = 0, last = performance.now(), result;
  const probe = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - last - 20); last = now; }, 20);
  try {
    result = typeof findOffsetInWorker === 'function'
      ? await findOffsetInWorker({ cues, speech, duration })
      : findOffset({ cues, speech, duration });
    // Let the probe run once more: a blocked loop only shows when it resumes.
    await new Promise(resolve => setTimeout(resolve, 60));
  } finally { clearInterval(probe); }
  // Rooms tick every 200 ms and clients pause after 1.5 s of silence.
  assert.ok(lag < 400, `event loop blocked ${Math.round(lag)} ms`);
  // The thread answers exactly what the synchronous measure answers.
  assert.deepEqual(result, findOffset({ cues, speech, duration }));
});

test('speechMask serves cache fast, honors AbortSignal, runs off-thread and enforces timeout', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'speech-mask-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // Cache hit returns immediately without spawning ffmpeg or a worker.
  const cachePath = path.join(dir, 'cached.json');
  const cached = { intervals: [{ start: 1, end: 2 }], duration: 10, speechRatio: 0.1 };
  await writeFile(cachePath, JSON.stringify(cached));
  assert.deepEqual(await speechMask('/nonexistent/source.mkv', { cache: cachePath, ffmpeg: '/no/such/ffmpeg' }), cached);

  // Pre-aborted signal fails immediately with AbortError.
  const pre = new AbortController();
  pre.abort();
  await assert.rejects(speechMask('/nonexistent/source.mkv', { signal: pre.signal }), error => error.name === 'AbortError' || error.code === 'ABORT_ERR');

  // Generate a short synthetic audio clip and run the real Silero VAD worker off the main thread.
  const audio = path.join(dir, 'clip.wav');
  await run(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=2', audio,
  ]);
  const outCache = path.join(dir, 'computed.json');
  let lag = 0, last = performance.now();
  const probe = setInterval(() => { const now = performance.now(); lag = Math.max(lag, now - last - 20); last = now; }, 20);
  let result;
  try {
    result = await speechMask(audio, { cache: outCache });
    await new Promise(resolve => setTimeout(resolve, 40));
  } finally { clearInterval(probe); }
  assert.ok(lag < 400, `event loop blocked ${Math.round(lag)} ms`);
  assert.ok(Array.isArray(result.intervals));
  assert.ok(result.duration > 1.5 && result.duration < 2.5);
  assert.deepEqual(JSON.parse(await readFile(outCache, 'utf8')), result);

  // Mid-flight AbortSignal and timeout kill ffmpeg cleanly on a longer clip.
  const longAudio = path.join(dir, 'long.wav');
  await run(process.env.FFMPEG_PATH || 'ffmpeg', [
    '-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=16000:duration=15', longAudio,
  ]);
  await assert.rejects(speechMask(longAudio, { timeout: 1 }), /Analyse audio trop longue/);

  const controller = new AbortController();
  const pending = speechMask(longAudio, { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(pending, error => error.name === 'AbortError' || error.code === 'ABORT_ERR');
});
