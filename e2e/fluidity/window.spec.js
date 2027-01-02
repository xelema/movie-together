import { describe, expect, measure, playing, sleep, test } from '../helpers/bench.js';

// Lot 7: a window of the film around the picture, two minutes behind and eight ahead.
const segments = (viewer, from) => viewer.requests.filter(({ at, file }) => at >= from && file.startsWith('segment_'));

test('[F33] @both going back a hundred seconds asks for no segment', async ({ evening }) => {
  const { viewers: [a] } = await evening({ names: ['A'], ahead: 30 });
  await expect.poll(async () => (await a.last()).time, { timeout: 180_000, intervals: [500] }).toBeGreaterThan(112);
  // The end of the film is loaded by now: what would be asked for is what is missing.
  await sleep(1000);
  const from = Date.now(), before = (await a.last()).time;
  await a.command('seek', before - 102);
  await sleep(700); await a.command('play');
  expect(await playing([a], { seconds: 2, timeout: 15_000 })).not.toBeNull();
  await sleep(8000);
  const asked = segments(a, from), now = (await a.last()).time;
  measure(`de ${before.toFixed(0)} à ${(before - 102).toFixed(0)} s : ${asked.length} segment demandé, ${describe(await a.freezes(from + 3000))} ensuite`);
  expect(now).toBeLessThan(before - 80);
  expect(asked.map(({ file }) => file)).toEqual([]);
});
