import test, { afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { INACTIVITY_MS, Reserve, fetchBytes, reserveBudget, reserveLoader } from '../public/reserve.js';
import { SideTracks } from '../public/side-tracks.js';

const MB = 1024 ** 2;
const track = (type, level, count, duration = 4) => Array.from({ length: count }, (_, sn) =>
  ({ url: `${type}${level}_${sn}`, sn, level, type, start: sn * duration, duration }));
const created = [];
afterEach(() => { for (const reserve of created.splice(0)) reserve.destroy(); });
const tick = () => new Promise(resolve => setImmediate(resolve));

const setup = ({ budget = 100 * MB, ahead = 300, parallel = 2, size = MB } = {}) => {
  let clock = 0;
  const lists = { main: track('main', 0, 100), audio: track('audio', 0, 100) };
  const pending = new Map();
  const fetch = (url, signal) => new Promise((resolve, reject) => {
    pending.set(url, { resolve: () => resolve(new ArrayBuffer(size)), reject });
    signal.addEventListener('abort', () => pending.delete(url) && reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
  });
  const reserve = new Reserve({ budget, ahead, parallel, fetch, now: () => clock,
    fragments: (type, level) => level === 0 ? lists[type] : track(type, level, 100) });
  created.push(reserve);
  const finish = async url => { pending.get(url).resolve(); pending.delete(url); await tick(); };
  return { reserve, lists, pending, finish, advance: ms => { clock += ms; } };
};

test('reserveBudget scales with device memory, stays small on a TV and is never nothing', () => {
  assert.equal(reserveBudget(undefined), 384 * MB);
  assert.equal(reserveBudget(undefined, false), 384 * MB);
  assert.equal(reserveBudget(undefined, true), 128 * MB);
  assert.equal(reserveBudget(8), 768 * MB);
  assert.equal(reserveBudget(16), 1843 * MB);
  assert.equal(reserveBudget(32), 1843 * MB);
  assert.equal(reserveBudget(8, true), 768 * MB);
  assert.equal(reserveBudget(4), 384 * MB);
  assert.equal(reserveBudget(2), 96 * MB);
  assert.equal(reserveBudget(1), 32 * MB);
  assert.equal(reserveBudget(undefined, true, true), 96 * MB);
  assert.equal(reserveBudget(8, false, true), 96 * MB);
  assert.equal(reserveBudget(1, false, true), 32 * MB);
});

test('the reserve fetches past what hls.js asked for, in time order across tracks', async () => {
  const { reserve, lists, pending, finish } = setup();
  reserve.take(lists.main[3]); reserve.take(lists.audio[3]);
  reserve.refill();
  assert.deepEqual([...pending.keys()], ['main0_4', 'audio0_4']);
  await finish('main0_4');
  assert.deepEqual([...pending.keys()], ['audio0_4', 'main0_5']);
  await finish('audio0_4');
  assert.deepEqual([...pending.keys()], ['main0_5', 'audio0_5']);
  assert.equal(reserve.seconds, 4);
});

test('a ready fragment is handed over as often as it is asked for, a copy each time', async () => {
  const { reserve, lists, pending, finish } = setup({ parallel: 1 });
  const Loader = reserveLoader(StockLoader, reserve);
  reserve.take(lists.main[0]); reserve.refill();
  await finish('main0_1');
  await finish('main0_2');
  const given = [];
  for (let i = 0; i < 2; i++) new Loader().load({ frag: lists.main[1], url: 'main0_1' }, {}, { onSuccess: ({ data }) => given.push(data) });
  await tick();
  assert.deepEqual(given.map(data => data.byteLength), [MB, MB]);
  // hls.js empties what it is given: neither the next one nor the reserve may see it.
  assert.notEqual(given[0], given[1]);
  assert.notEqual(given[0], reserve.entries.get('main0_1').data);
  assert.ok(pending.has('main0_3'));
});

test('a load hls.js runs itself holds the reserve back until it lands', async () => {
  const { reserve, lists, pending } = setup();
  assert.equal(reserve.take(lists.main[0]), null);
  const done = reserve.urgentLoad();
  reserve.refill();
  assert.equal(pending.size, 0);
  done(); done();
  assert.equal(reserve.urgent, 0);
  assert.deepEqual([...pending.keys()], ['main0_1', 'main0_2']);
});

test('a seek drops and aborts what the new window does not cover', async () => {
  const { reserve, lists, pending, finish } = setup({ parallel: 1 });
  reserve.take(lists.main[0]); reserve.refill();
  await finish('main0_1');
  assert.deepEqual([...pending.keys()], ['main0_2']);
  reserve.take(lists.main[50]);
  await tick();
  assert.equal(reserve.entries.has('main0_1'), false);
  assert.deepEqual([...pending.keys()], ['main0_51']);
});

test('a seek inside the reserve is served without the network', async () => {
  const { reserve, lists, finish } = setup({ parallel: 3 });
  reserve.take(lists.main[0]); reserve.refill();
  await finish('main0_1'); await finish('main0_2'); await finish('main0_3');
  assert.ok(reserve.take(lists.main[3]).data);
  // What is behind stays for two minutes: the viewer may want to hear that line again.
  assert.ok(reserve.take(lists.main[1]).data);
  reserve.take(lists.main[3]); reserve.take(lists.main[40]);
  assert.equal(reserve.entries.has('main0_1'), false);
});

test('the window follows the picture, not what hls.js asked for last', async () => {
  let position = 0;
  const list = track('main', 0, 400), asked = [];
  const reserve = new Reserve({ budget: 1000 * MB, parallel: 1, position: () => position, fragments: () => list, fetch: async url => { asked.push(url); return new ArrayBuffer(MB); } });
  created.push(reserve);
  const settle = async () => { for (let i = 0; i < 300; i++) await tick(); };
  reserve.take(list[10]); reserve.refill(); await settle();
  // Eight minutes ahead of the picture, whatever hls.js already has.
  assert.equal(asked[asked.length - 1], 'main0_119');
  position = 400; reserve.refill(); await settle();
  assert.equal(asked[asked.length - 1], 'main0_219');
  const held = [...reserve.entries.values()].map(({ frag }) => frag.start);
  assert.equal(Math.min(...held), 280);
  assert.ok(reserve.take(list[75]).data, 'a hundred seconds back');
});

test('a newcomer loads one segment past what it was asked for, however far the picture is behind', () => {
  const list = track('main', 0, 100), asked = [];
  const reserve = new Reserve({ budget: 1000 * MB, ahead: 5, parallel: 1, position: () => 0, fragments: () => list, fetch: url => { asked.push(url); return new Promise(() => {}); } });
  created.push(reserve);
  reserve.take(list[4]); reserve.refill();
  assert.deepEqual(asked, ['main0_5']);
});

test('a full budget lets the past go first, then the farthest film, and keeps two segments', async () => {
  let position = 0;
  const list = track('main', 0, 100), sizes = { value: 10 * MB };
  const reserve = new Reserve({ budget: 60 * MB, parallel: 2, position: () => position, segmentBytes: 10 * MB, fragments: () => list, fetch: async () => new ArrayBuffer(sizes.value) });
  created.push(reserve);
  const settle = async () => { for (let i = 0; i < 60; i++) await tick(); };
  const held = () => [...reserve.entries.values()].map(({ frag }) => frag.sn).sort((a, b) => a - b);
  reserve.take(list[0]); reserve.refill();
  // What is on its way is counted: never more than the budget, not even for a moment.
  assert.ok(reserve.bytes <= 60 * MB); await settle();
  assert.deepEqual(held(), [1, 2, 3, 4, 5, 6]); assert.equal(reserve.bytes, 60 * MB);
  position = 13; reserve.take(list[3]); await settle();
  // hls.js has the third one by now.
  assert.deepEqual(held(), [4, 5, 6, 7, 8, 9]);
  // Other things use the same memory now: the end of the window goes.
  reserve.spent = () => 20 * MB; reserve.trim();
  assert.deepEqual(held(), [4, 5, 6, 7]);
  // Segments too big for the budget: two all the same.
  const tv = new Reserve({ budget: 32 * MB, parallel: 1, segmentBytes: 35 * MB, fragments: () => list, fetch: async () => new ArrayBuffer(35 * MB) });
  created.push(tv); tv.take(list[0]); tv.refill(); await settle();
  assert.deepEqual([...tv.entries.values()].map(({ frag }) => frag.sn), [1, 2]);
});

// A disk that answers when told to, and can break.
const fakeDisk = () => {
  const files = new Map(), log = [];
  const disk = { broken: false, files, log, closed: false,
    put: async (file, data) => { log.push(['put', file]); await tick(); if (disk.full) { disk.broken = true; throw new Error('full'); } files.set(file, data); },
    get: async file => { log.push(['get', file]); await tick(); if (disk.unreadable || !files.has(file)) { disk.broken = true; throw new Error('unreadable'); } return files.get(file).slice(0); },
    remove: file => { log.push(['remove', file]); files.delete(file); }, close: () => { disk.closed = true; } };
  return disk;
};
const filled = async (t, { budget = 60 * MB, count = 100 } = {}) => {
  const list = track('main', 0, count), disk = fakeDisk(), asked = [];
  const state = { position: 0 };
  const reserve = new Reserve({ budget, ahead: 200, behind: 40, parallel: 2, position: () => state.position, segmentBytes: 10 * MB, fragments: () => list,
    fetch: async url => { asked.push(url); return new ArrayBuffer(10 * MB); } });
  created.push(reserve);
  const settle = async () => { for (let i = 0; i < 600; i++) await tick(); };
  reserve.take(list[0]); reserve.useDisk(disk); await settle();
  return { list, disk, asked, state, reserve, settle };
};

test('with a disk the whole window is held, and memory only what is about to be needed', async t => {
  const { list, disk, asked, state, reserve, settle } = await filled(t);
  assert.equal(asked.length, 49);
  assert.ok(reserve.seconds >= 196, `${reserve.seconds} s`);
  const inMemory = () => [...reserve.entries.values()].filter(({ data }) => data).map(({ frag }) => frag.sn);
  assert.deepEqual(inMemory(), [1, 2]);
  assert.ok(reserve.bytes <= 60 * MB);
  assert.equal(reserve.coverage(4), 200);
  // The next two are always in memory by the time they are asked for.
  for (let sn = 1; sn < 16; sn++) { state.position = sn * 4; assert.ok(reserve.take(list[sn]).data, `segment ${sn}`); await settle(); }
  // What is behind the window leaves the disk as well.
  assert.ok(!disk.files.has('main-0-4')); assert.ok(disk.files.has('main-0-6'));
  // Going back reads the disk, never the network.
  asked.length = 0; state.position = 32;
  const entry = reserve.take(list[8]);
  assert.equal((await entry.promise).data.byteLength, 10 * MB);
  assert.deepEqual(asked, []);
  reserve.destroy(); assert.equal(disk.closed, true);
});

test('sound stays in memory beside the disk, unless it weighs too much for it', async () => {
  for (const [weight, toDisk] of [[MB / 16, false], [MB, true]]) {
    const lists = { main: track('main', 0, 60), audio: track('audio', 0, 60) }, disk = fakeDisk();
    const reserve = new Reserve({ budget: 60 * MB, ahead: 200, position: () => 0, segmentBytes: 10 * MB, fragments: type => lists[type], fetch: async url => new ArrayBuffer(url.startsWith('main') ? 10 * MB : weight) });
    created.push(reserve);
    reserve.take(lists.main[0]); reserve.take(lists.audio[0]); reserve.useDisk(disk);
    for (let i = 0; i < 900; i++) await tick();
    assert.ok(reserve.seconds >= 190, `${reserve.seconds}`); assert.equal(reserve.coverage(4), 200);
    assert.equal([...disk.files.keys()].some(name => name.startsWith('audio')), toDisk);
  }
});

test('segments that fill the memory two by two still go to the disk', async () => {
  for (const [budget, size] of [[96, 35], [128, 35], [96, 27]]) {
    const list = track('main', 0, 40, 10), disk = fakeDisk();
    let most = 0;
    const reserve = new Reserve({ budget: budget * MB, ahead: 300, parallel: 1, position: () => 0, segmentBytes: size * MB, fragments: () => list, fetch: async () => { most = Math.max(most, reserve.bytes); return { byteLength: size * MB, slice: () => ({ byteLength: size * MB }) }; } });
    created.push(reserve);
    reserve.useDisk(disk);
    reserve.take(list[0]); reserve.keep(list[0], { byteLength: size * MB, slice: () => ({ byteLength: size * MB }) });
    reserve.refill(); for (let i = 0; i < 600; i++) await tick();
    assert.ok(reserve.seconds >= 280, `${budget} MB for ${size} MB segments: ${reserve.seconds} s`);
    assert.ok(most <= budget * MB, `${most / MB} MB`);
  }
});

test('a disk that fills up or cannot be read back leaves the reserve in memory', async t => {
  const full = await filled(t, { count: 30 });
  full.disk.full = true; full.state.position = 24; full.reserve.take(full.list[6]); await full.settle();
  // Everything was there already: the next write is for a film that goes on.
  full.list.push(...track('main', 0, 60).slice(30)); full.reserve.refill(); await full.settle();
  assert.equal(full.disk.broken, true);
  // From then on, the same as without a disk: within the budget, and never short of the next two.
  for (let sn = 7; sn < 45; sn++) {
    full.state.position = sn * 4;
    const entry = full.reserve.take(full.list[sn]);
    if (entry) { await entry.promise.catch(() => {}); full.reserve.handed(entry); } else full.reserve.keep(full.list[sn], new ArrayBuffer(10 * MB));
    await full.settle();
    assert.ok(full.reserve.bytes <= 60 * MB, `${full.reserve.bytes / MB} MB after ${sn}`);
  }
  assert.ok([45, 46].every(sn => full.reserve.entries.get(full.list[sn].url)?.data));
  const broken = await filled(t, { count: 100 });
  broken.disk.unreadable = true;
  const entry = broken.reserve.take(broken.list[20]);
  await assert.rejects(entry.promise);
  // All of it is as good as lost, and comes again from the network.
  await broken.settle();
  assert.ok(broken.asked.filter(url => url === 'main0_22').length > 1);
  assert.ok([21, 22].every(sn => broken.reserve.entries.get(broken.list[sn].url)?.data));
  // The loader then asks the network, as for anything it does not hold.
  assert.equal(broken.reserve.take(broken.list[20]), null);
  broken.disk.broken = true; broken.state.position = 80; await broken.settle();
  broken.reserve.take(broken.list[21]); broken.reserve.refill(); await broken.settle();
  assert.ok(broken.reserve.bytes <= 60 * MB);
  assert.ok([...broken.reserve.entries.values()].filter(({ data }) => data).length >= 2);
});

test('a language chosen during an outage plays on from what was held of it, and so does the one left', async t => {
  const url = (level, sn) => `http://h/m/audio${level}_${sn}.m4s`, list = level => Array.from({ length: 200 }, (_, sn) => ({ url: url(level, sn), sn, level, type: 'audio', start: sn * 4, duration: 4 }));
  const lists = [list(0), list(1)], network = { down: false }, asked = [];
  let level = 0;
  const fetched = address => network.down ? new Promise(() => {}) : Promise.resolve(address.endsWith('m3u8') ? new TextEncoder().encode(`#EXTM3U\n${lists[1].map(frag => `#EXTINF:4,\n${frag.url}`).join('\n')}`).buffer : new ArrayBuffer(1000));
  const side = new SideTracks({ tracks: () => level === 0 ? ['http://h/m/one.m3u8'] : ['http://h/m/zero.m3u8'], position: () => 0, idle: () => true, now: () => 0, fetch: fetched });
  t.after(() => side.destroy());
  const reserve = new Reserve({ budget: 100 * MB, ahead: 240, parallel: 2, position: () => 0, fragments: (type, at) => type === 'audio' ? lists[at] : null, current: () => level, spare: (frag, data) => side.give(frag, data),
    fetch: address => { const held = side.take(address); if (held) return Promise.resolve(held); asked.push(address); return fetched(address); } });
  created.push(reserve);
  const settle = async () => { for (let i = 0; i < 400; i++) await tick(); };
  reserve.take(lists[0][0]); reserve.refill(); await side.tick(); await settle();
  network.down = true; level = 1;
  // hls.js reads the first one through its loader, the reserve takes the next ones over.
  for (let sn = 0; sn < 50; sn++) {
    side.tick();
    const data = side.read(url(1, sn)) ?? (await Promise.race([reserve.take(lists[1][sn])?.promise, settle()]))?.data;
    assert.ok(data, `segment ${sn} of the new language`);
    if (!reserve.entries.has(url(1, sn))) { reserve.take(lists[1][sn]); reserve.keep(lists[1][sn], data.slice(0)); }
    await settle();
  }
  level = 0; side.tick(); await settle();
  assert.ok(side.read(url(0, 30)), 'the old language is still there');
});

test('what hls.js already has counts in the cover, even once it left the reserve', async () => {
  // Pictures of ten seconds, sound of four: the decodable end falls inside a segment of one of them.
  const lists = { main: track('main', 0, 60, 10), audio: track('audio', 0, 150, 4) };
  const size = { main: 10 * MB, audio: MB / 8 };
  const reserve = new Reserve({ budget: 96 * MB, parallel: 1, maxParallel: 1, position: () => 0, segmentBytes: size.main, fragments: type => lists[type], fetch: async address => ({ byteLength: size[address.startsWith('main') ? 'main' : 'audio'], slice() { return this; } }) });
  created.push(reserve);
  class Stock { constructor() { this.stats = { loading: {} }; } load(context, config, callbacks) { callbacks.onSuccess({ data: { byteLength: size[context.frag.type], slice() { return this; } } }, this.stats, context, null); } abort() {} destroy() {} }
  const Loader = reserveLoader(Stock, reserve);
  const give = async frag => { new Loader().load({ frag, url: frag.url }, {}, { onSuccess() {} }); for (let i = 0; i < 60; i++) await tick(); };
  for (let i = 0; i < 3; i++) await give(lists.main[i]);
  for (let i = 0; i < 7; i++) await give(lists.audio[i]);
  reserve.entries.delete(lists.main[2].url); reserve.entries.delete(lists.audio[6].url);
  // Twenty-eight seconds of sound, thirty of picture, then what the reserve holds.
  assert.ok(reserve.seconds >= 40, `${reserve.seconds}`);
  assert.ok(reserve.coverage(28) >= 50, `${reserve.coverage(28)}`);
  // One hls.js is still loading is nowhere yet.
  reserve.anchors.main = lists.main[3]; reserve.entries.delete(lists.main[3].url);
  assert.equal(reserve.coverage(28), 30);
  // Nor is one that was jumped over.
  await give(lists.main[9]); await give(lists.audio[24]);
  for (const url of [...reserve.entries.keys()]) reserve.entries.delete(url);
  assert.equal(reserve.coverage(40), 40);
});

test('the smallest memory still gets two pictures ahead of sound that does not fit', async () => {
  const lists = { main: track('main', 0, 30, 10), audio: track('audio', 0, 75, 4) };
  const reserve = new Reserve({ budget: 32 * MB, parallel: 1, maxParallel: 1, position: () => 0, segmentBytes: 35 * MB, fragments: type => lists[type], fetch: async address => ({ byteLength: address.startsWith('main') ? 35 * MB : MB / 8 }) });
  created.push(reserve);
  reserve.take(lists.main[0]); reserve.take(lists.audio[0]); reserve.refill();
  for (let i = 0; i < 200; i++) await tick();
  assert.deepEqual([...reserve.entries.values()].filter(({ data }) => data).map(({ frag }) => frag.url).sort(), ['audio0_1', 'audio0_2', 'main0_1', 'main0_2']);
});

// A small budget against a buffer of hls.js that holds thirty seconds: what it was given used to
// take the place of what it needs next, which was then fetched again and again.
test('a budget smaller than the buffer of hls.js still downloads two segments ahead, once each', async () => {
  for (const [size, duration] of [[11, 4], [16.5, 6], [35, 10], [60, 10]]) {
    let position = 0, asked = [];
    const list = track('main', 0, 60, duration);
    const reserve = new Reserve({ budget: 96 * MB, parallel: 1, maxParallel: 1, fragments: type => type === 'main' ? list : null, position: () => position, now: () => 0, segmentBytes: size * MB,
      fetch: (url, signal) => new Promise((resolve, reject) => { asked.push(url); if (asked.length > 200) throw new Error('fetched in a loop'); setImmediate(() => resolve({ byteLength: size * MB })); signal.addEventListener('abort', () => reject(Object.assign(new Error(), { name: 'AbortError' }))); }) });
    created.push(reserve);
    const settle = async () => { for (let i = 0; i < 40; i++) await tick(); };
    for (let sn = 0; sn < 20; sn++) {
      // hls.js stays thirty seconds ahead of a picture that stands, then moves.
      position = Math.max(0, (sn + 1) * duration - 30);
      if (!reserve.take(list[sn])) reserve.keep(list[sn], { byteLength: size * MB });
      reserve.refill();
      await settle(); reserve.refill(); await settle();
      const next = [list[sn + 1], list[sn + 2]].map(frag => Boolean(reserve.entries.get(frag.url)?.data));
      assert.deepEqual(next, [true, true], `${size} MB, ${duration} s, after ${sn}`);
      // Two heavy segments may exceed the budget, nothing else may.
      assert.ok(reserve.bytes <= Math.max(96, 2 * size) * MB, `${reserve.bytes / MB} MB`);
    }
    assert.deepEqual(asked.filter((url, i) => asked.indexOf(url) !== i), [], `${size} MB`);
  }
});

test('what hls.js fetched itself is kept, and a picture it waits for clears the link', async () => {
  const { reserve, lists, pending } = setup({ parallel: 2 });
  const Loader = reserveLoader(StockLoader, reserve);
  const first = new Loader(); let given;
  first.load({ frag: lists.main[0], url: 'main0_0' }, {}, { onSuccess: ({ data }) => { given = data; } });
  first.calls[0].callbacks.onSuccess({ data: new ArrayBuffer(MB) });
  assert.equal(given.byteLength, MB);
  assert.ok(reserve.take(lists.main[0]).data, 'kept');
  assert.notEqual(reserve.entries.get('main0_0').data, given);
  reserve.take(lists.audio[0]); reserve.refill();
  assert.deepEqual([...pending.keys()], ['main0_1', 'main0_2']);
  // A little sound does not throw half a picture segment away.
  const sound = new Loader(); sound.load({ frag: lists.audio[0], url: 'audio0_0' }, {}, {});
  assert.equal(pending.size, 2);
  sound.destroy();
  const far = new Loader(); far.load({ frag: lists.main[60], url: 'main0_60' }, {}, {});
  await tick();
  assert.equal(pending.size, 0);
});

test('the reserve stops at its byte budget and its time horizon', async () => {
  const budgeted = setup({ budget: 2 * MB, parallel: 1 });
  budgeted.reserve.take(budgeted.lists.main[0]); budgeted.reserve.refill();
  await budgeted.finish('main0_1'); await budgeted.finish('main0_2');
  assert.equal(budgeted.pending.size, 0);
  const near = setup({ ahead: 8, parallel: 5 });
  near.reserve.take(near.lists.main[0]); near.reserve.refill();
  assert.deepEqual([...near.pending.keys()], ['main0_1']);
  // Once the room can start with the newcomer, the horizon moves out and the reserve goes on by itself.
  near.reserve.pace({});
  assert.equal(near.pending.size, 2);
});

test('a failed fetch is dropped and the reserve waits before trying again', async () => {
  const { reserve, lists, pending, advance } = setup({ parallel: 1 });
  reserve.take(lists.main[0]); reserve.refill();
  pending.get('main0_1').reject(new Error('HTTP 503')); pending.delete('main0_1');
  await tick();
  assert.equal(reserve.entries.size, 0);
  assert.equal(pending.size, 0);
  advance(5000); reserve.refill();
  assert.deepEqual([...pending.keys()], ['main0_1']);
});

test('a failed fetch schedules an automatic retry timer and destroy clears it', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { reserve, lists, pending } = setup({ parallel: 1 });
  reserve.take(lists.main[0]); reserve.refill();
  pending.get('main0_1').reject(new Error('HTTP 503')); pending.delete('main0_1');
  await tick();
  assert.equal(pending.size, 0);
  t.mock.timers.tick(4999);
  assert.equal(pending.size, 0);
  // Without any new hls.js request (e.g. paused/buffering), the timer wakes refill.
  t.mock.timers.tick(1);
  assert.deepEqual([...pending.keys()], ['main0_1']);
  // Destroying while the retry timer is armed cancels any future refill.
  pending.get('main0_1').reject(new Error('HTTP 503')); pending.delete('main0_1');
  await tick();
  reserve.destroy();
  t.mock.timers.tick(10_000);
  assert.equal(pending.size, 0);
});

test('init segments, subtitles and audio track switches stay out of the reserve', async () => {
  const { reserve, lists, pending, finish } = setup({ parallel: 1 });
  assert.equal(reserve.take({ sn: 'initSegment', type: 'main', level: 0, url: 'init' }), null);
  assert.equal(reserve.take({ sn: 3, type: 'subtitle', level: 0, url: 'sub' }), null);
  assert.deepEqual(reserve.anchors, {});
  reserve.take(lists.audio[0]); reserve.refill();
  await finish('audio0_1');
  reserve.take(track('audio', 1, 10)[1]); reserve.refill();
  assert.equal(reserve.entries.size, 1);
  assert.ok(pending.has('audio1_2'));
});

class StockLoader {
  constructor() { this.stats = { aborted: false, loaded: 0, total: 0, loading: { start: 0, first: 0, end: 0 } }; this.calls = []; }
  load(context, config, callbacks) { this.calls.push({ context, callbacks }); }
  abort() { this.aborted = true; }
  // hls.js drops the stats of a destroyed loader.
  destroy() { this.destroyed = true; this.stats = null; }
}

test('the loader serves reserved fragments with their real download timing', async () => {
  const { reserve, lists, finish, advance } = setup({ parallel: 1 });
  const taken = [];
  const Loader = reserveLoader(StockLoader, reserve, (frag, entry) => taken.push([frag.sn, entry ? 'hit' : 'miss']));
  const first = new Loader();
  first.load({ frag: lists.main[0], url: 'main0_0', rangeStart: 0, rangeEnd: 0 }, {}, { onSuccess() {} });
  assert.equal(first.calls.length, 1);
  assert.equal(reserve.urgent, 1);
  first.calls[0].callbacks.onSuccess({}, first.stats, {}, null);
  assert.equal(reserve.urgent, 0);
  advance(700);
  await finish('main0_1');
  const second = new Loader();
  let delivered;
  second.load({ frag: lists.main[1], url: 'main0_1', rangeStart: 0, rangeEnd: 0 }, {}, { onSuccess: (response, stats) => { delivered = { response, stats }; } });
  await tick();
  assert.equal(second.calls.length, 0);
  assert.equal(delivered.response.data.byteLength, MB);
  assert.equal(delivered.stats.loaded, MB);
  assert.deepEqual(delivered.stats.loading, { start: 0, first: 700, end: 700 });
  assert.deepEqual(taken, [[0, 'miss'], [1, 'hit']]);
});

test('the loader falls back to the network when a pending fragment fails, and honours abort', async () => {
  const { reserve, lists, pending, advance } = setup({ parallel: 2 });
  const Loader = reserveLoader(StockLoader, reserve);
  reserve.take(lists.main[0]); reserve.refill();
  const failing = new Loader();
  failing.load({ frag: lists.main[1], url: 'main0_1', rangeStart: 0, rangeEnd: 0 }, {}, {});
  pending.get('main0_1').reject(new Error('HTTP 500'));
  await tick();
  assert.equal(failing.calls.length, 1);
  // It has the link to itself until it lands.
  assert.equal(pending.has('main0_2'), false);
  failing.calls[0].callbacks.onSuccess({ data: new ArrayBuffer(MB) });
  advance(5000); reserve.refill();
  const aborted = new Loader();
  let onAbort = 0, onSuccess = 0;
  aborted.load({ frag: lists.main[2], url: 'main0_2', rangeStart: 0, rangeEnd: 0 }, {}, { onAbort: () => onAbort++, onSuccess: () => onSuccess++ });
  assert.equal(pending.has('main0_2'), true);
  aborted.abort();
  assert.equal(pending.has('main0_2'), false);
  await tick();
  assert.equal(onAbort, 1);
  assert.equal(onSuccess, 0);
  assert.equal(aborted.calls.length, 0);
});

test('loader abort and destroy cancel pending fetch and timeout, and reuse resets aborted', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { reserve, lists, pending, finish } = setup({ parallel: 2 });
  const Loader = reserveLoader(StockLoader, reserve);
  reserve.take(lists.main[0]); reserve.refill();
  const loader = new Loader();
  let aborts = 0, successes = 0;
  loader.load({ frag: lists.main[1], url: 'main0_1', rangeStart: 0, rangeEnd: 0 },
    { loadPolicy: { maxLoadTimeMs: 50 } }, { onAbort: () => aborts++, onSuccess: () => successes++ });
  assert.equal(pending.has('main0_1'), true);
  loader.abort();
  assert.equal(pending.has('main0_1'), false);
  t.mock.timers.tick(100);
  await tick();
  assert.equal(aborts, 1);
  assert.equal(loader.calls.length, 0);
  // Reusing the same loader clears stats.aborted and delivers the next ready fragment.
  await finish('main0_2');
  loader.load({ frag: lists.main[2], url: 'main0_2', rangeStart: 0, rangeEnd: 0 },
    {}, { onSuccess: () => successes++ });
  await tick();
  assert.equal(loader.stats.aborted, false);
  assert.equal(successes, 1);
  // destroy() also cancels an in-flight taken fragment and its load timeout.
  const destroyed = new Loader();
  assert.equal(pending.has('main0_3'), true);
  destroyed.load({ frag: lists.main[3], url: 'main0_3', rangeStart: 0, rangeEnd: 0 },
    { loadPolicy: { maxLoadTimeMs: 50 } }, { onSuccess: () => successes++ });
  destroyed.destroy();
  assert.equal(pending.has('main0_3'), false);
  t.mock.timers.tick(100);
  await tick();
  assert.equal(destroyed.calls.length, 0);
  assert.equal(successes, 1);
});

// The download settles first and hls.js destroys the loader before the callbacks
// run. An error thrown there is an unhandled rejection, which fails the test.
for (const [ending, settle] of [['arrives', download => download.resolve()], ['fails', download => download.reject(new Error('HTTP 500'))]]) {
  test(`a loader destroyed as its pending fragment ${ending} stays silent`, async () => {
    const { reserve, lists, pending } = setup();
    const Loader = reserveLoader(StockLoader, reserve);
    reserve.take(lists.main[0]); reserve.refill();
    const loader = new Loader(), called = [];
    const callbacks = Object.fromEntries(['onSuccess', 'onError', 'onTimeout', 'onAbort'].map(name => [name, () => called.push(name)]));
    loader.load({ frag: lists.main[1], url: 'main0_1', rangeStart: 0, rangeEnd: 0 }, {}, callbacks);
    settle(pending.get('main0_1'));
    loader.destroy();
    await tick();
    assert.equal(loader.stats, null);
    assert.deepEqual(called, []);
    assert.equal(loader.calls.length, 0);
  });
}

test('a pending fragment is waited for as long as it moves, then goes back to the network once it is silent', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  const saved = globalThis.XMLHttpRequest;
  globalThis.XMLHttpRequest = class {
    constructor() { requests.push(this); }
    open(method, url) { this.url = url; } send() {} abort() { this.aborted = true; this.onabort?.(); }
  };
  t.after(() => { globalThis.XMLHttpRequest = saved; });
  const list = track('main', 0, 20);
  const reserve = new Reserve({ budget: 100 * MB, parallel: 1, fetch: fetchBytes, fragments: () => list });
  created.push(reserve);
  const Loader = reserveLoader(StockLoader, reserve);
  reserve.take(list[0]); reserve.refill();
  const loader = new Loader();
  loader.load({ frag: list[1], url: 'main0_1', rangeStart: 0, rangeEnd: 0 }, { loadPolicy: { maxLoadTimeMs: 5 } }, { onSuccess() {} });
  // A 35 MB segment on a slow link: two minutes long, never silent.
  for (let i = 0; i < 12; i++) { t.mock.timers.tick(10_000); requests[0].onprogress(); }
  await tick();
  assert.equal(loader.calls.length, 0);
  t.mock.timers.tick(INACTIVITY_MS);
  await tick();
  assert.equal(requests[0].aborted, true);
  assert.equal(loader.calls.length, 1);
  assert.equal(reserve.urgent, 1);
});

test('byte-range loads bypass the reserve and leave its anchor alone', () => {
  const { reserve, lists } = setup();
  const loader = new (reserveLoader(StockLoader, reserve))();
  loader.load({ frag: lists.main[4], url: 'main0_4', rangeStart: 0, rangeEnd: 1000 }, {}, { onSuccess() {} });
  assert.equal(loader.calls.length, 1);
  assert.deepEqual(reserve.anchors, {});
  assert.equal(reserve.urgent, 0);
});
