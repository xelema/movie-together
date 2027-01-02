import { expect, measure, playing, sleep, test } from '../helpers/bench.js';

// Lot 4a: what happens to somebody's place, and to their camera.
const camera = viewer => viewer.page.evaluate(() => new Promise(resolve => {
  const video = document.querySelector('#webcam-remote-video');
  if (!video?.srcObject) return resolve(false);
  const from = video.currentTime;
  setTimeout(() => resolve(video.currentTime > from), 600);
}));

test('[F25] the camera is back after a cut, and a place nobody came back to pauses the film', async ({ evening }) => {
  const bench = await evening({ names: [], play: false });
  const { server } = bench;
  // The place is kept for a shorter time than in production: what is measured is what happens then.
  await server.call(server.admin, 'PATCH', '/api/settings', { outageMax: 15 });
  bench.room = await server.room(bench.movie.id, { webcam: true });
  const a = await bench.join('A'), b = await bench.join('B');
  for (const viewer of [a, b]) {
    await viewer.page.waitForFunction(() => window.player?.activated && window.player.state);
    await viewer.page.evaluate(() => document.querySelector('#webcam-toggle').click());
    await sleep(1500);
  }
  await expect.poll(async () => (await Promise.all([a, b].map(camera))).every(Boolean), { timeout: 30_000, message: 'both cameras are seen' }).toBe(true);
  await a.command('play');
  expect(await playing([a, b])).not.toBeNull();
  const { memberId } = await b.state(), from = Date.now();
  b.relay.fault('refuse', 'ws'); await sleep(5000); b.relay.ok();
  await expect.poll(async () => (await b.state()).memberId === memberId && await b.page.evaluate(() => window.player.ws.readyState), { timeout: 15_000 }).toBe(1);
  await expect.poll(async () => (await Promise.all([a, b].map(camera))).every(Boolean), { timeout: 15_000, message: 'both cameras are back' }).toBe(true);
  measure(`websocket coupée 5 s : même place, caméras visibles ${((Date.now() - from) / 1000 - 5).toFixed(1)} s après le retour`);
  expect(await playing([a, b], { timeout: 20_000 })).not.toBeNull();
  const gone = Date.now();
  b.relay.fault('silent');
  await expect.poll(async () => (await a.state()).phase, { timeout: 60_000, intervals: [200] }).toBe('paused');
  const waited = (Date.now() - gone) / 1000;
  measure(`place de 15 s jamais reprise : pause ${waited.toFixed(0)} s après la coupure (${(await a.state()).cause})`);
  expect((await a.state()).cause).toBe('leave');
  await expect(a.page.locator('#participants li')).toHaveCount(1);
});
