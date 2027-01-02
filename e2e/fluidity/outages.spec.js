import { describe, expect, measure, playing, sleep, test, total } from '../helpers/bench.js';

// Lot 4: a viewer whose link drops plays on what it holds, and comes back by itself.
const CUTS = {
  'réseau muet': { on: b => b.relay.fault('silent'), off: b => b.relay.ok() },
  'offline': { on: async b => { b.relay.fault('silent'); await b.context.setOffline(true); }, off: async b => { b.relay.ok(); await b.context.setOffline(false); } },
  'websocket': { on: b => b.relay.fault('refuse', 'ws'), off: b => b.relay.ok() },
};
async function outage(bench, name, seconds, { settle = 15 } = {}) {
  const [a, b] = bench.viewers, from = Date.now();
  await CUTS[name].on(b);
  await sleep(seconds * 1000);
  await CUTS[name].off(b);
  const restored = Date.now();
  await sleep(settle * 1000);
  const back = await playing(bench.viewers, { timeout: 15_000 });
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
  measure(`${name} ${seconds} s : coupé ${describe(freezes.b)}, autre ${describe(freezes.a)}${back === null ? ', jamais reparti' : ''}`);
  return { freezes, back, restored, from };
}

for (const name of Object.keys(CUTS)) for (const seconds of [2, 10, 30]) {
  test(`[F18] ${name} ${seconds} s: nobody freezes, nobody clicks`, async ({ evening }) => {
    const bench = await evening({ ahead: 45 });
    const { freezes, back } = await outage(bench, name, seconds);
    expect(back, 'both play after the outage').not.toBeNull();
    expect(freezes).toEqual({ a: [], b: [] });
  });
}

test('[F19] 60 s of silence: one freeze at most, and both start again by themselves', async ({ evening }) => {
  const bench = await evening({ ahead: 45 });
  const { freezes, back } = await outage(bench, 'réseau muet', 60, { settle: 10 });
  expect(back, 'both play after the outage').not.toBeNull();
  expect(freezes.a.length).toBeLessThanOrEqual(1);
  expect(freezes.b.length).toBeLessThanOrEqual(1);
  expect(total(freezes.a)).toBeLessThan(60);
});

const noReserve = () => { localStorage.movieReserve = 'off'; };
// What the viewer holds, cut down to so many seconds: the end of the film is refused to it.
async function starve(viewer, seconds) {
  viewer.relay.fault('refuse', 'media');
  await expect.poll(async () => (await viewer.last()).ahead, { timeout: 90_000, intervals: [100] }).toBeLessThan(seconds);
}

test('[F20] 8 s of film in hand and a 20 s cut: one freeze around the seventh second, then the film again', async ({ evening }) => {
  const bench = await evening({ init: noReserve, ahead: 20 }), [a, b] = bench.viewers;
  await starve(b, 8.3);
  const from = Date.now();
  b.relay.fault('silent'); await sleep(20_000); b.relay.ok();
  const restored = Date.now(), back = await playing(bench.viewers, { timeout: 30_000 });
  await sleep(5000);
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
  const at = (freezes.a[0]?.at - from) / 1000;
  measure(`l'autre s'arrête après ${at.toFixed(1)} s, repart ${((back - restored) / 1000).toFixed(1)} s après le retour ; coupé ${describe(freezes.b)}, autre ${describe(freezes.a)}`);
  expect(back).not.toBeNull();
  expect(freezes.a).toHaveLength(1);
  expect(at).toBeGreaterThan(5.5); expect(at).toBeLessThan(8.5);
});

test('[F22] ten language changes 260 ms away do not stop the other viewer', async ({ evening }) => {
  const { viewers: [a, b] } = await evening();
  b.relay.link({ rtt: 260, mbit: 10 });
  const from = Date.now();
  for (let i = 0; i < 10; i++) { await b.pick('audio', (i + 1) % 2); await sleep(3000); }
  await sleep(3000);
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
  measure(`autre ${describe(freezes.a)}, celui qui change ${describe(freezes.b)}`);
  expect(freezes.a).toEqual([]);
});

// The combined cases of the roadmap.
const drift = viewer => viewer.page.evaluate(() => Math.abs(window.player.position() - window.player.target()));
const together = (viewers, timeout = 20_000) => expect.poll(async () => Math.max(...await Promise.all(viewers.map(drift))), { timeout }).toBeLessThan(1.5);

test('[F23] somebody pauses while the other is cut off: the one cut off overshoots, then comes back', async ({ evening }) => {
  const bench = await evening({ ahead: 45 }), [a, b] = bench.viewers;
  b.relay.fault('silent'); await sleep(5000);
  await a.command('pause'); await sleep(4000);
  const overshoot = (await b.last()).time - (await a.last()).time;
  expect(overshoot, 'the one cut off played on').toBeGreaterThan(2);
  b.relay.ok();
  await expect.poll(async () => (await b.last()).paused, { timeout: 15_000 }).toBe(true);
  await together(bench.viewers);
  // Nobody has to do anything but ask for the film again.
  await a.command('play');
  expect(await playing(bench.viewers, { timeout: 15_000 })).not.toBeNull();
  measure(`pause pendant la coupure : ${overshoot.toFixed(1)} s de trop chez le coupé, puis ensemble`);
});

test('[F23] the film moved while somebody is cut off: it joins the others where they are', async ({ evening }) => {
  const bench = await evening({ ahead: 45 }), [a, b] = bench.viewers, from = Date.now();
  b.relay.fault('silent'); await sleep(5000);
  await a.command('seek', 200);
  expect(await playing([a], { timeout: 15_000 }), 'the others do not wait').not.toBeNull();
  const moved = Date.now(); await sleep(4000);
  b.relay.ok();
  await sleep(1000); await together(bench.viewers, 30_000);
  expect(await playing(bench.viewers, { seconds: 2, timeout: 20_000 })).not.toBeNull();
  const freezes = await a.freezes(moved);
  measure(`déplacement pendant la coupure : A repart seul en ${((moved - from) / 1000 - 5).toFixed(1)} s, B le rejoint, A ${describe(freezes)}`);
  expect(freezes).toEqual([]);
});

test('[F23] another language chosen while the film is out of reach: it plays on', async ({ evening }) => {
  const bench = await evening({ ahead: 30 }), [a, b] = bench.viewers;
  // What is next in the other language arrives once the film itself is safe.
  await expect.poll(() => b.page.evaluate(() => window.player.backend.side.files.size), { timeout: 60_000 }).toBeGreaterThan(40);
  const from = Date.now();
  b.relay.fault('refuse', 'media'); await sleep(1500);
  await b.pick('audio', 1); await sleep(40_000);
  const heard = await b.page.evaluate(() => window.player.backend.hls.audioTrack);
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) }, cover = await b.page.evaluate(() => window.player.cover);
  b.relay.ok();
  measure(`langue changée pendant une coupure de 40 s : autre ${describe(freezes.a)}, celui qui change ${describe(freezes.b)}, ${cover} s encore devant lui`);
  expect(heard).toBe(1);
  expect(freezes).toEqual({ a: [], b: [] });
  expect(cover).toBeGreaterThan(30);
});

test('[F23] two people cut off at once: nobody freezes', async ({ evening }) => {
  const bench = await evening({ names: ['A', 'B', 'C'], ahead: 45 }), [, b, c] = bench.viewers, from = Date.now();
  b.relay.fault('silent'); c.relay.fault('refuse', 'ws');
  await sleep(15_000); b.relay.ok(); await sleep(5000); c.relay.ok(); await sleep(12_000);
  const freezes = await Promise.all(bench.viewers.map(viewer => viewer.freezes(from)));
  measure(`deux absents 15 et 20 s : ${freezes.map(describe).join(' · ')}`);
  expect(await playing(bench.viewers, { timeout: 15_000 })).not.toBeNull();
  expect(freezes).toEqual([[], [], []]);
});

test('[F23] a page reloaded during the film comes back to it, as the same person', async ({ evening }) => {
  const bench = await evening({ ahead: 30 }), [a, b] = bench.viewers;
  await b.page.reload();
  await b.page.locator('#room-name').fill('B'); await b.page.locator('#name-dialog button').click();
  await b.page.waitForFunction(() => window.player?.activated && window.player.state, null, { timeout: 30_000 });
  expect(await playing(bench.viewers, { seconds: 2, timeout: 30_000 })).not.toBeNull();
  await together(bench.viewers);
  const names = await a.page.locator('#participants strong').allTextContents();
  measure(`page rechargée : ${names.length} personnes dans la salle, lecture reprise sans clic`);
  expect(names.sort()).toEqual(['A · vous', 'B']);
  expect((await a.state()).cause).not.toBe('leave');
});

test('[F23] a second tab of the same person plays beside the first', async ({ evening }) => {
  const bench = await evening({ ahead: 30 }), [a, b] = bench.viewers;
  const tab = await b.context.newPage();
  await tab.goto(`${b.relay.origin}/#room=${bench.room.id}`);
  await tab.locator('#room-name').fill('B2'); await tab.locator('#name-dialog button').click();
  await tab.waitForFunction(() => window.player?.activated && window.player.state, null, { timeout: 30_000 });
  const second = { page: tab, last: () => tab.evaluate(() => window.bench.samples[window.bench.samples.length - 1]) };
  expect(await playing([a, b, second], { seconds: 2, timeout: 30_000 })).not.toBeNull();
  const from = Date.now();
  // Sockets of one person used to throw each other out for ever.
  await sleep(6000);
  measure(`deux onglets : ${await a.page.locator('#participants li').count()} places, A ${describe(await a.freezes(from))}`);
  expect(await a.freezes(from)).toEqual([]); expect(await b.freezes(from)).toEqual([]);
  await expect(a.page.locator('#participants li')).toHaveCount(3);
});

test('[F23] somebody alone is not stopped by a 30 s cut', async ({ evening }) => {
  const bench = await evening({ names: ['A'], ahead: 45 }), [a] = bench.viewers, from = Date.now();
  a.relay.fault('silent'); await sleep(30_000); a.relay.ok(); await sleep(12_000);
  const freezes = await a.freezes(from);
  measure(`seul, coupé 30 s : ${describe(freezes)}`);
  expect(freezes).toEqual([]);
  expect((await a.state()).phase).toBe('playing');
});

test('[F23] a page from before the change shares the room under its old rules', async ({ evening }) => {
  const bench = await evening({ names: ['A'], play: false }), [a] = bench.viewers;
  // What an older page sends: no protocol, no seat.
  const b = await bench.join('B', { init: () => {
    const Real = WebSocket;
    window.WebSocket = class extends Real { constructor(url) { super(String(url).replace(/&v=2&seat=[a-f0-9]+(&at=[\d.]+)?/, '')); } };
  } });
  for (const viewer of bench.viewers) await viewer.page.waitForFunction(() => window.player?.activated && window.player.state);
  await a.command('play');
  expect(await playing(bench.viewers, { seconds: 2 })).not.toBeNull();
  await b.context.close();
  await expect.poll(async () => (await a.state()).phase, { timeout: 10_000 }).toBe('paused');
  measure(`ancienne page : lecture commune, et son départ met en pause (${(await a.state()).cause})`);
  expect((await a.state()).cause).toBe('leave');
});

test('[F24] after ten seconds of waiting, one click goes on without the missing viewer', async ({ evening }) => {
  const bench = await evening({ init: noReserve, ahead: 20 }), [a, b] = bench.viewers;
  b.relay.fault('refuse', 'media');
  await expect.poll(async () => (await a.state()).phase, { timeout: 90_000, intervals: [100] }).toBe('buffering');
  const from = Date.now(), skip = a.page.locator('#skip-member');
  await sleep(8000); await expect(skip).toBeHidden();
  await expect(skip).toBeVisible({ timeout: 4000 });
  const shown = Date.now() - from;
  await expect(skip).toHaveText('Continuer sans B');
  await skip.click();
  expect(await playing([a], { seconds: 2, timeout: 10_000 })).not.toBeNull();
  // The film reaches B again: it catches up, and A hears nothing of it.
  const back = Date.now();
  b.relay.ok();
  await together(bench.viewers, 60_000);
  expect(await playing(bench.viewers, { seconds: 3, timeout: 30_000 })).not.toBeNull();
  const freezes = await a.freezes(back);
  measure(`bouton après ${(shown / 1000).toFixed(1)} s, A repart, B le rejoint ${describe(freezes)}`);
  expect(freezes).toEqual([]);
});
