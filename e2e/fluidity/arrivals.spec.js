import { describe, expect, measure, playing, sleep, test, total } from '../helpers/bench.js';

// Lot 5: arriving, or being unable to play, is nobody else's stop.
const FREEZE_LIMIT = 0.5;
const drift = viewer => viewer.page.evaluate(() => Math.abs(window.player.position() - window.player.target()));
const joined = (viewer, timeout) => expect.poll(async () => await viewer.page.evaluate(() => window.player?.activated && !document.querySelector('#video').paused) && await drift(viewer) < 1.5, { timeout, intervals: [200] }).toBe(true);

for (const mbit of [10, 4]) test(`[F26] somebody arrives 260 ms away at ${mbit} Mbit/s: the others lose less than half a second`, async ({ evening }) => {
  const bench = await evening({ ahead: 30 }), [a, b] = bench.viewers, from = Date.now();
  const c = await bench.join('C', { link: { rtt: 260, mbit } });
  await joined(c, 90_000);
  const arrived = (Date.now() - from) / 1000;
  await sleep(6000);
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
  measure(`${mbit} Mbit/s : C regarde avec les autres après ${arrived.toFixed(0)} s, A ${describe(freezes.a)}, B ${describe(freezes.b)}`);
  expect(total(freezes.a)).toBeLessThan(FREEZE_LIMIT);
  expect(total(freezes.b)).toBeLessThan(FREEZE_LIMIT);
  expect((await a.state()).phase).toBe('playing');
});

test('[F27] somebody whose film is broken for good holds nobody, and the others are told', async ({ evening }) => {
  const bench = await evening({ init: () => { localStorage.movieReserve = 'off'; }, ahead: 20 }), [a, b] = bench.viewers;
  const from = Date.now();
  await b.page.route('**/media/**/segment_0_*.m4s', route => route.fulfill({ status: 404, body: '' }));
  await expect.poll(async () => (await b.state()).failure, { timeout: 120_000 }).toBeTruthy();
  await sleep(4000);
  const freezes = await a.freezes(from);
  measure(`B en échec (« ${(await b.state()).failure} »), A ${describe(freezes)}`);
  expect(freezes).toEqual([]);
  await expect(a.page.locator('#notice')).toContainText('B ne peut plus lire le film');
  // Nor does it hold the next start.
  await a.command('pause'); await sleep(1500); await a.command('play');
  expect(await playing([a], { timeout: 10_000 })).not.toBeNull();
});

test('[F28] a sound nobody allowed holds neither the film under way nor the next start', async ({ evening }) => {
  const bench = await evening({ names: ['A'], ahead: 30 }), [a] = bench.viewers, from = Date.now();
  const b = await bench.join('B', { init: () => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { return window.soundAllowed ? play.call(this) : Promise.reject(new DOMException('Sound permission', 'NotAllowedError')); };
  } });
  await expect(b.page.locator('#allow-sound')).toBeVisible({ timeout: 20_000 });
  await sleep(8000);
  const during = await a.freezes(from);
  await a.command('pause'); await sleep(2000);
  const asked = Date.now(); await a.command('play');
  const started = await playing([a], { timeout: 10_000 });
  expect(started).not.toBeNull();
  await b.page.evaluate(() => { window.soundAllowed = true; });
  await b.page.locator('#allow-sound').click();
  await joined(b, 20_000);
  await sleep(3000);
  const after = await a.freezes(started + 300);
  measure(`son jamais autorisé : A ${describe(during)}, repart ${((started - asked) / 1000).toFixed(1)} s après sa demande, et B rejoint dès son clic (A ${describe(after)})`);
  expect(during).toEqual([]); expect(after).toEqual([]);
});
