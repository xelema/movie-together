import { expect, measure, playing, sleep, test } from '../helpers/bench.js';

// Lot 8: knowing before the film whether the link will hold it. The film is asked for through a
// link at nine tenths of what it weighs: it has to stop, and the page has to say when.
test('[F36] @long a link at 0.9 times the film: the first stop comes where it was announced', async ({ evening }) => {
  test.setTimeout(900_000);
  const bench = await evening({ names: [], play: false });
  const map = await fetch(`${bench.server.origin}/media/${bench.movie.id}/segments.json`, { headers: { cookie: await bench.server.guest(bench.room.code) } }).then(response => response.json());
  const sum = values => values.reduce((total, value) => total + value, 0);
  const [video, sound] = map.tracks, mbit = (sum(video.bytes) + sum(sound.bytes)) * 8 / 1e6 / bench.movie.duration;
  const a = await bench.join('A', { link: { mbit: mbit * 0.9 } });
  await a.page.waitForFunction(() => window.player?.activated && window.player.state, null, { timeout: 60_000 });
  // Enough for the stop to be minutes away: a segment of four seconds is then a small part of it.
  await expect.poll(async () => { const { ahead, reserve } = await a.last(); return ahead + reserve; }, { timeout: 120_000 }).toBeGreaterThan(25);
  const before = await a.page.locator('#forecast').textContent();
  await a.command('play');
  const from = await playing([a], { seconds: 2 });
  expect(from).not.toBeNull();
  // What was said before the start was about waiting: the next look at the film is about the stop.
  await a.page.waitForFunction(() => window.player.forecast?.state === 'risk', null, { timeout: 10_000 });
  const told = await a.page.evaluate(() => ({ ...window.player.forecast, text: document.querySelector('#forecast').textContent, position: window.player.position(), mbps: window.player.backend.meter.rate * 8 / 1e6 }));
  measure(`film ${mbit.toFixed(2)} Mbit/s, lien ${(mbit * 0.9).toFixed(2)}, mesuré ${told.mbps.toFixed(2)}, avant « ${before} », pendant « ${told.text} »`);
  let stop = null;
  await expect.poll(async () => { stop = (await a.samples(from)).find(sample => sample.phase === 'buffering'); return !!stop; }, { timeout: 600_000, intervals: [1000] }).toBe(true);
  const error = Math.abs(told.at - stop.time) / (stop.time - told.position);
  measure(`arrêt annoncé à ${told.at.toFixed(0)} s, réel à ${stop.time.toFixed(0)} s, écart de ${(error * 100).toFixed(1)} %`);
  expect(error).toBeLessThan(0.15);
  // It gathers film rather than stop again at once, unless somebody would rather not wait.
  await expect(a.page.locator('#go-now')).toBeVisible({ timeout: 30_000 });
  await expect(a.page.locator('#buffering-label')).toHaveText('Le film prend un peu d’avance…');
  await sleep(1000);
  expect((await a.state()).phase).toBe('buffering');
  await a.page.locator('#go-now').click();
  expect(await playing([a], { seconds: 1, timeout: 15_000 })).not.toBeNull();
});
