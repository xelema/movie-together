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

const reserveOf = viewer => viewer.page.evaluate(() => { const { reserve } = window.player.backend; return { seconds: reserve.seconds, disk: reserve.disk?.kind ?? 'memory', onDisk: reserve.diskBytes, inMemory: reserve.bytes, broken: !!reserve.disk?.broken }; });

test('[F32] @both @long the film unreachable for five minutes after eight of filling at 22 Mbit/s', async ({ evening }) => {
  test.setTimeout(1_200_000);
  const { viewers: [a] } = await evening({ film: 'rich', names: ['A'], ahead: 15, onDisk: true });
  await sleep(480_000);
  const held = await reserveOf(a), from = Date.now();
  a.relay.fault('refuse', 'media');
  await sleep(300_000);
  const during = await a.freezes(from), waiting = await a.events(from, 'waiting'), left = await reserveOf(a);
  a.relay.ok();
  expect(held.disk).toBe('opfs');
  measure(`${Math.round(held.seconds)} s en réserve (${held.disk}, ${Math.round(held.onDisk / 1e6)} Mo sur disque, ${Math.round(held.inMemory / 1e6)} Mo en mémoire), coupure de 300 s : ${waiting.length} waiting, ${describe(during)}, reste ${Math.round(left.seconds)} s`);
  expect(waiting).toEqual([]);
  expect(during).toEqual([]);
});

// The same minute of a 1080p film on a link that keeps the reserve filling all along, with the
// segments written to a real disk and then with the disk switched off.
test('[F35] writing the reserve to disk costs no picture', async ({ evening }) => {
  const share = {};
  for (const mode of ['memory', 'disk']) {
    const bench = await evening({ film: 'rich', names: [], play: false });
    const a = await bench.join('A', { onDisk: true, link: { mbit: 60 }, init: mode === 'memory' ? () => { localStorage.movieDisk = 'off'; } : undefined });
    await a.page.waitForFunction(() => window.player?.activated && window.player.state, null, { timeout: 60_000 });
    await a.command('play');
    expect(await playing([a])).not.toBeNull();
    await sleep(5000);
    const count = () => a.page.evaluate(() => { const { droppedVideoFrames, totalVideoFrames } = document.querySelector('#video').getVideoPlaybackQuality(); return { dropped: droppedVideoFrames, all: totalVideoFrames }; });
    const from = await count(), before = await reserveOf(a);
    await sleep(60_000);
    const to = await count(), after = await reserveOf(a);
    share[mode] = (to.dropped - from.dropped) / (to.all - from.all) * 100;
    measure(`${after.disk} : ${to.dropped - from.dropped} images perdues sur ${to.all - from.all} (${share[mode].toFixed(2)} %), ${Math.round((after.onDisk - before.onDisk) / 1e6)} Mo écrits`);
    expect(to.all - from.all).toBeGreaterThan(1200);
    expect(after.disk).toBe(mode === 'disk' ? 'opfs' : 'memory');
    if (mode === 'disk') expect(after.onDisk - before.onDisk).toBeGreaterThan(100e6);
    await a.close();
  }
  expect(share.disk - share.memory).toBeLessThanOrEqual(0.5);
});

// The real worker of the page, with a disk that refuses after so many writes.
const faultyDisk = async (viewer, patch) => viewer.page.route('**/disk-worker.js', async route => {
  const response = await route.fetch();
  await route.fulfill({ response, body: `${patch}\n${await response.text()}` });
});
for (const [name, patch] of [
  ['full', `let writes = 0; const write = FileSystemSyncAccessHandle.prototype.write; FileSystemSyncAccessHandle.prototype.write = function (...args) { if (++writes > 4) throw new DOMException('full', 'QuotaExceededError'); return write.apply(this, args); };`],
  ['unreadable', `let reads = 0; const read = FileSystemSyncAccessHandle.prototype.read; FileSystemSyncAccessHandle.prototype.read = function (...args) { if (++reads > 1) throw new DOMException('broken', 'InvalidStateError'); return read.apply(this, args); };`],
]) test(`[F34] @both a ${name} disk: back to memory, and the film does not stop`, async ({ evening }) => {
  const bench = await evening({ names: [], play: false });
  const a = await bench.join('A', { arrive: false, onDisk: true });
  await faultyDisk(a, patch);
  await a.enter();
  await a.page.waitForFunction(() => window.player?.activated && window.player.state);
  await a.command('play');
  expect(await playing([a])).not.toBeNull();
  const from = Date.now();
  await expect.poll(async () => (await reserveOf(a)).broken, { timeout: 60_000 }).toBe(true);
  // Going back reads what the disk had taken, or asks the network for it.
  await sleep(12_000);
  const freezes = await a.freezes(from), held = await reserveOf(a);
  measure(`disque ${name === 'full' ? 'plein' : 'illisible'} : ${describe(freezes)}, ${Math.round(held.seconds)} s en réserve, ${Math.round(held.inMemory / 1e6)} Mo en mémoire`);
  expect(freezes).toEqual([]);
  expect(held.seconds).toBeGreaterThan(30);
});

test('[F34] @both what a closed tab left on disk is erased, what an open one holds is not', async ({ evening }) => {
  const bench = await evening({ names: [], play: false });
  const a = await bench.join('A', { arrive: false, onDisk: true });
  await a.page.goto(`${a.relay.origin}/healthz`);
  await a.page.evaluate(async () => {
    const root = await (await navigator.storage.getDirectory()).getDirectoryHandle('reserve', { create: true });
    for (const name of ['orphan', 'neighbour']) { const folder = await root.getDirectoryHandle(name, { create: true }); await folder.getFileHandle('main-0-1', { create: true }); }
  });
  // Another tab of the same browser, still watching.
  const neighbour = await a.context.newPage();
  await neighbour.goto(`${a.relay.origin}/healthz`);
  await neighbour.evaluate(() => { navigator.locks.request('reserve-neighbour', () => new Promise(() => {})); });
  await a.enter();
  await a.page.waitForFunction(() => window.player?.backend?.reserve?.disk, null, { timeout: 30_000 });
  const folders = () => neighbour.evaluate(async () => { const names = []; for await (const name of (await (await navigator.storage.getDirectory()).getDirectoryHandle('reserve')).keys()) names.push(name); return names; });
  await expect.poll(async () => (await folders()).includes('orphan'), { timeout: 15_000 }).toBe(false);
  expect(await folders()).toContain('neighbour'); expect(await folders()).toHaveLength(2);
  // Leaving the séance erases its own.
  await a.page.evaluate(() => document.querySelector('#leave').click());
  await expect.poll(folders, { timeout: 15_000 }).toEqual(['neighbour']);
  measure('dossier orphelin effacé, dossier d’un onglet ouvert gardé, le sien effacé en quittant');
});
