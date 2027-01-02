import test from 'node:test';
import assert from 'node:assert/strict';
import { freezesOf, total } from '../e2e/helpers/bench.js';

// Samples every 100 ms; `rate(second)` is how fast the picture goes at that moment.
const film = (seconds, rate) => {
  const samples = [];
  let time = 10;
  for (let i = 0; i <= seconds * 10; i++) { samples.push({ at: 1000 + i * 100, time, phase: 'playing' }); time += rate(i / 10) / 10; }
  return samples;
};

test('the freeze probe sees a stop, its length, and nothing in a smooth film', () => {
  assert.deepEqual(freezesOf(film(10, () => 1)), []);
  assert.deepEqual(freezesOf(film(10, () => 1.04)), []);
  const [freeze, ...rest] = freezesOf(film(10, at => at >= 3 && at < 5 ? 0 : 1));
  assert.deepEqual([freeze.seconds, freeze.open, rest.length], [2, undefined, 0]);
  // Too short to be one, and two stops with a flash of film between them.
  assert.deepEqual(freezesOf(film(10, at => at >= 3 && at < 3.3 ? 0 : 1)), []);
  assert.equal(freezesOf(film(10, at => (at >= 3 && at < 4) || (at >= 4.2 && at < 5) ? 0 : 1)).length, 1);
  assert.equal(total(freezesOf(film(10, at => (at >= 2 && at < 3) || (at >= 6 && at < 7) ? 0 : 1))), 2);
  assert.equal(freezesOf(film(10, at => at >= 8 ? 0 : 1))[0].open, true);
});

test('a page that could not be sampled is no freeze when its film moved on', () => {
  const samples = film(10, () => 1);
  samples.splice(30, 15);
  assert.deepEqual(freezesOf(samples), []);
  // The same gap, with less than half of it lost, is one.
  for (const sample of samples.slice(30)) sample.time -= 0.6;
  assert.equal(freezesOf(samples)[0].seconds, 0.6);
});
