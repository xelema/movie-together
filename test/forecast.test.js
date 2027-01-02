import test from 'node:test';
import assert from 'node:assert/strict';
import { LinkMeter, RESUME_MAX, firstStop, forecast, worthWaiting } from '../public/forecast.js';

// A film of ten-second segments of `size` bytes, `held` seconds of it already there.
const film = ({ seconds = 7200, size = 1000, held = 0, position = 0 } = {}) => Array.from({ length: seconds / 10 }, (_, i) =>
  ({ start: i * 10, end: (i + 1) * 10, bytes: size, left: (i + 1) * 10 <= position + held ? 0 : size })).filter(({ end }) => end > position);

const meter = () => {
  let clock = 0;
  const link = new LinkMeter(() => clock);
  // `seconds` of a download at `speed` bytes per second, in steps of 50 ms.
  const load = (url, seconds, speed, { from = 0 } = {}) => { let loaded = from; for (let i = 0; i < seconds * 20; i++) { clock += 50; loaded += speed / 20; link.progress(url, loaded); } return loaded; };
  return { link, load, wait: ms => { clock += ms; } };
};

test('the link is measured over what really arrives, whoever asked and however many at once', () => {
  const { link, load } = meter();
  assert.equal(link.rate, null);
  link.start('a'); load('a', 20, 1e6); link.stop('a');
  assert.ok(Math.abs(link.rate - 1e6) < 1e4, `${link.rate}`);
  // Two at once share the same link: half each, and the same speed altogether.
  const shared = meter();
  shared.link.start('a'); shared.link.start('b');
  let a = 0, b = 0;
  for (let i = 0; i < 200; i++) { a = shared.load('a', 0.05, 1e6, { from: a }); b = shared.load('b', 0.05, 1e6, { from: b }); }
  assert.ok(Math.abs(shared.link.rate - 1e6) < 1e4, `${shared.link.rate}`);
});

test('a link that varies is judged on what it nearly always does', () => {
  const { link, load } = meter();
  link.start('a');
  let from = 0;
  for (const speed of [2e6, 2e6, 1e6, 2e6, 2e6, 2e6, 1e6, 2e6, 2e6, 1e6]) from = load('a', 5, speed, { from });
  assert.ok(link.rate <= 1.1e6, `${link.rate}`);
});

test('an outage and an idle link say nothing of the speed', () => {
  const { link, load, wait } = meter();
  link.start('a'); const from = load('a', 10, 1e6);
  wait(60_000); load('a', 10, 1e6, { from }); link.stop('a');
  wait(30_000);
  assert.equal(link.idleMs, 30_000);
  link.start('b'); load('b', 10, 1e6);
  assert.ok(Math.abs(link.rate - 1e6) < 2e4, `${link.rate}`);
  assert.equal(link.idleMs, 0);
  // What is older than three minutes is forgotten.
  wait(300_000);
  assert.equal(link.rate, null);
});

test('the time a distant server takes to answer counts as the link', () => {
  const { link, load, wait } = meter();
  for (let i = 0; i < 20; i++) { link.start(`s${i}`); wait(500); load(`s${i}`, 0.5, 2e6); link.stop(`s${i}`); }
  assert.ok(link.rate < 1.2e6, `${link.rate}`);
});

test('a link that recovered is judged on what it does now when a stopped room asks', () => {
  const { link, load } = meter();
  link.start('a');
  const from = load('a', 100, 125_000);
  assert.ok(link.recent < 130_000, `${link.recent}`);
  load('a', 12, 7.5e6, { from });
  // The prudent value, for the whole film, still remembers.
  assert.ok(link.rate < 130_000, `${link.rate}`); assert.ok(link.recent > 5e6, `${link.recent}`);
});

test('small files far away do not make a fast link look slow', () => {
  const { link, load, wait } = meter();
  // Every ten seconds a picture at 12 MB/s, then the sound of three languages, one after the other.
  for (let i = 0; i < 18; i++) {
    link.start(`p${i}`); wait(280); load(`p${i}`, 2, 12e6); link.stop(`p${i}`);
    for (let n = 0; n < 9; n++) { link.start(`s${i}-${n}`); wait(280); link.progress(`s${i}-${n}`, 60_000); wait(5); link.progress(`s${i}-${n}`, 80_000); link.stop(`s${i}-${n}`); }
    wait(5000);
  }
  assert.ok(link.rate > 9e6, `${link.rate}`);
});

test('a link at nine tenths of the film runs short after ten times what is held', () => {
  // 100 bytes of film a second, 90 on the link, 40 s in hand, and the room stops at 3 s.
  const at = firstStop({ segments: film({ held: 40 }), position: 0, rate: 90, low: 3 });
  // A segment is no use before its last byte: of the forty seconds, three and a whole segment are out of reach.
  assert.equal(at, 277);
  assert.equal(firstStop({ segments: film({ held: 40 }), position: 0, rate: 101, low: 3 }), null);
  // From the middle of the film, in film time.
  const later = firstStop({ segments: film({ held: 40, position: 3000 }), position: 3000, rate: 90, low: 3 });
  assert.ok(Math.abs(later - 3000 - at) < 1, `${later}`);
});

test('the three answers: ready, minutes to wait, and the stop no wait avoids', () => {
  const input = { segments: film({ seconds: 1800, held: 40 }), position: 0, rate: 90, low: 3 };
  assert.deepEqual(forecast({ ...input, rate: 200 }), { state: 'ready' });
  const { state, seconds } = forecast(input);
  assert.equal(state, 'wait');
  // That wait is enough, and a little less is not.
  assert.equal(firstStop({ ...input, wait: seconds }), null);
  assert.notEqual(firstStop({ ...input, wait: seconds - 6 }), null);
  // 1 800 s at a tenth short: 180 s of film to have in advance, 40 of them there.
  assert.ok(seconds > 120 && seconds < 220, `${seconds}`);
  // Half an hour will not do when only 60 s can be held.
  const bounded = forecast({ ...input, room: 6000 });
  assert.equal(bounded.state, 'risk');
  assert.ok(bounded.at > 200 && bounded.at < 1000, `${bounded.at}`);
  assert.equal(forecast({ ...input, ahead: 60 }).state, 'risk');
  // Once it plays, waiting is not on offer.
  assert.equal(forecast(input, true).state, 'risk');
});

test('what the room loads before any start is not a wait', () => {
  const input = { segments: film({ seconds: 1800 }), position: 0, rate: 150, low: 3, start: 8 };
  assert.equal(firstStop(input), 0);
  assert.deepEqual(forecast(input), { state: 'ready' });
});

test('a fast link is ready whatever the weights and the speed, before anything is loaded', () => {
  for (let i = 1; i <= 500; i++) {
    const rate = 1000 + i * 7.3, segments = film({ seconds: 600 }).map((segment, n) => ({ ...segment, bytes: 1000 + (n * i * 37) % 900, left: 1000 + (n * i * 37) % 900 }));
    assert.deepEqual(forecast({ segments, position: 0, rate, low: 3, start: 25 }), { state: 'ready' }, `${rate}`);
  }
});

test('the bytes of a heavy passage count, not the average', () => {
  const segments = film({ seconds: 600, size: 500, held: 20 });
  for (const segment of segments.slice(20, 30)) segment.bytes = segment.left = 3000;
  const at = firstStop({ segments, position: 0, rate: 100, low: 3, ahead: 60 });
  assert.ok(at > 200 && at < 300, `${at}`);
});

test('two downloads at once share the link, and the film runs short sooner than one by one', () => {
  const input = { segments: film({ held: 40 }), position: 0, rate: 90, low: 3 }, alone = firstStop(input), shared = firstStop({ ...input, lanes: 2 });
  // The one that is needed waits for a good part of the next: most of a segment of lead is lost.
  assert.ok(shared < alone && shared > alone - 110, `${shared} against ${alone}`);
  assert.equal(firstStop({ ...input, lanes: 2, rate: 110 }), null);
  // Nothing is lost on the way: everything has arrived by the same time.
  assert.deepEqual(forecast({ ...input, lanes: 2, rate: 150, segments: film(), start: 25 }), { state: 'ready' });
});

test('two segments have their place however heavy they are', () => {
  assert.equal(firstStop({ segments: film({ held: 20 }), position: 0, rate: 200, low: 3, room: 10 }), null);
});

test('after a shortage, more film is worth waiting for only if the stop would come back soon', () => {
  const input = { segments: film({ held: 20 }), position: 0, rate: 50, low: 3 };
  assert.equal(worthWaiting(input, { lead: 10, full: false }), true);
  assert.equal(worthWaiting(input, { lead: RESUME_MAX, full: false }), false);
  assert.equal(worthWaiting(input, { lead: 10, full: true }), false);
  assert.equal(worthWaiting({ ...input, rate: 101 }, { lead: 10, full: false }), false);
  assert.equal(worthWaiting({ ...input, segments: film({ held: 60 }), rate: 95 }, { lead: 60, full: false }), false);
});
