import { describe, expect, measure, playing, sleep, test } from '../helpers/bench.js';

// Lot 1: loading never gives up, and a choice of track stops nobody.
const LINK = { rtt: 260, mbit: 10 };
const noReserve = () => { localStorage.movieReserve = 'off'; };

// The film unreachable for one viewer, the websocket untouched.
async function mediaOutage(evening, mode, seconds, options) {
  const bench = await evening(options);
  const [a, b] = bench.viewers;
  const from = Date.now();
  b.relay.fault(mode, 'media');
  await sleep(seconds * 1000);
  b.relay.ok();
  const restored = Date.now();
  const back = await playing(bench.viewers, { timeout: 45_000 });
  const delay = back === null ? null : Math.max(0, Math.round((back - restored) / 100) / 10);
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
  measure(`médias ${mode === 'silent' ? 'muets' : 'refusés'} ${seconds} s${options?.init ? ', sans réserve' : ''} : reprise ${delay === null ? 'jamais' : `${delay} s après le retour`}, B ${describe(freezes.b)}, A ${describe(freezes.a)}`);
  expect((await b.state()).failure).toBeNull();
  return { delay, freezes };
}

test('[F03] film refused for 120 s, reserve in hand: nothing stops', async ({ evening }) => {
  const { delay, freezes } = await mediaOutage(evening, 'refuse', 120);
  expect(delay).toBe(0);
  expect(freezes).toEqual({ a: [], b: [] });
});
test('[F03] film refused for 120 s without a reserve: back in less than 10 s, no click', async ({ evening }) => {
  const { delay } = await mediaOutage(evening, 'refuse', 120, { init: noReserve });
  expect(delay).not.toBeNull();
  expect(delay).toBeLessThan(10);
});
test('[F04] film silent for 60 s without a reserve: back in less than 15 s, no click', async ({ evening }) => {
  const { delay } = await mediaOutage(evening, 'silent', 60, { init: noReserve });
  expect(delay).not.toBeNull();
  expect(delay).toBeLessThan(15);
});

test('[F05] @both subtitles off: not one subtitle request, even through an outage', async ({ evening }) => {
  const { viewers } = await evening();
  const [, b] = viewers;
  const subtitles = viewer => viewer.requests.filter(({ file }) => file.startsWith('sub_'));
  b.relay.fault('refuse', 'media'); await sleep(12_000); b.relay.ok(); await sleep(6000);
  const unasked = [...subtitles(viewers[0]), ...subtitles(b)];
  // Chosen then switched off again: what hls.js selects by itself would show here.
  await b.pick('subtitles', 0); await sleep(1500); await b.pick('subtitles', -1); await sleep(1500);
  const chosen = new Set(subtitles(b).map(({ file }) => file));
  const before = b.requests.length;
  b.relay.fault('refuse', 'media'); await sleep(8000); b.relay.ok(); await sleep(4000);
  const late = b.requests.slice(before).filter(({ file }) => file.startsWith('sub_'));
  measure(`${unasked.length} requête sub_ sans choix, ${chosen.size} fichiers pour un choix, ${late.length} après l'avoir coupé`);
  expect(unasked).toEqual([]);
  // The one chosen, and the other language kept at hand from then on: a playlist and a file each.
  expect(chosen.size).toBe(4);
  expect(late).toEqual([]);
  // hls.js takes a hidden track for a choice of the viewer, unless the application alone decides.
  expect(await b.page.evaluate(() => window.player.backend.hls.subtitleTrack)).toBe(-1);
});

test('[F06] @both ten subtitle changes 260 ms away do not stop the other viewer', async ({ evening }) => {
  const { viewers: [a, b] } = await evening();
  b.relay.link(LINK);
  const from = Date.now();
  for (let i = 0; i < 10; i++) { await b.pick('subtitles', [0, 1, -1][i % 3]); await sleep(1500); }
  await sleep(3000);
  const freezes = await a.freezes(from), waiting = await b.events(from, 'waiting');
  measure(`A ${describe(freezes)}, ${waiting.length} waiting chez B`);
  expect(freezes).toEqual([]);
  expect(await b.page.evaluate(() => [...document.querySelector('#video').textTracks].filter(track => track.mode === 'showing' && track.cues?.length).length)).toBe(1);
});

test('[F07] ten language changes 260 ms away: never short of sound where the change is made', async ({ evening }) => {
  const { viewers: [, b] } = await evening();
  b.relay.link(LINK);
  const from = Date.now();
  for (let i = 0; i < 10; i++) { await b.pick('audio', (i + 1) % 2); await sleep(3000); }
  await sleep(3000);
  const waiting = await b.events(from, 'waiting');
  const track = await b.page.evaluate(() => window.player.backend.hls.audioTrack);
  measure(`${waiting.length} waiting, B ${describe(await b.freezes(from))}`);
  expect(waiting).toEqual([]);
  expect(track).toBe(0);
});

test('[F08] a missing segment ends on a message, not on a loop', async ({ evening }) => {
  const { viewers: [, b] } = await evening({ play: false });
  const asked = [];
  // The whole film is loaded ahead on a fast link: the film is opened again without its tenth segment.
  await b.page.route('**/segment_0_000009.m4s', route => { asked.push(Date.now()); return route.fulfill({ status: 404, body: '' }); });
  await b.page.evaluate(() => { const { movie } = window.player; window.player.load(movie); });
  await b.page.waitForFunction(() => window.player.activated && window.player.state);
  await b.command('play');
  await expect.poll(async () => (await b.state()).failure, { timeout: 90_000 }).toBeTruthy();
  const count = asked.length;
  await expect(b.page.locator('#buffering-label')).toHaveText((await b.state()).failure);
  await sleep(10_000);
  measure(`${count} demandes du segment absent, puis « ${(await b.state()).failure} »`);
  expect(count).toBeLessThan(20);
  expect(asked.length - count).toBeLessThanOrEqual(1);
});

test('[F09] 8 Mbit/s: every 35 MB segment arrives, and once', async ({ evening }) => {
  test.setTimeout(480_000);
  const bench = await evening({ film: 'heavy', names: [], play: false }), { movie } = bench;
  const slow = await bench.join('A', { link: { rtt: 40, mbit: 8 }, arrive: false });
  const done = [];
  slow.page.on('requestfinished', request => { const sn = /segment_0_(\d+)/.exec(request.url())?.[1]; if (sn) done.push(Number(sn)); });
  const from = Date.now();
  await slow.enter();
  const wanted = Math.ceil(movie.duration / movie.maxSegmentSeconds);
  await expect.poll(() => new Set(done).size, { timeout: 400_000, intervals: [1000] }).toBe(wanted);
  const requests = slow.requests.filter(({ file }) => file.startsWith('segment_0_')).length;
  measure(`${wanted} segments de ${Math.round(movie.maxSegmentBytes / 1e6)} Mo en ${Math.round((Date.now() - from) / 1000)} s, ${requests} requêtes`);
  expect(requests).toBe(wanted);
  expect((await slow.state()).failure).toBeNull();
});
