import test from 'node:test';
import assert from 'node:assert/strict';
import { DiskStore } from '../public/disk-store.js';

// A worker that answers when the test says so.
const setup = t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const posted = [], worker = { postMessage: message => posted.push(message), terminate: () => { worker.ended = true; } }, broken = [];
  const disk = new DiskStore(worker, { onBroken: reason => broken.push(reason) });
  const answer = (fields = {}) => worker.onmessage({ data: { id: posted.at(-1).id, ...fields } });
  return { disk, posted, worker, broken, answer, after: async ms => { t.mock.timers.tick(ms); await new Promise(setImmediate); }, settle: () => new Promise(setImmediate) };
};

test('a read behind a slow write is late, not broken', async t => {
  const { disk, posted, broken, answer, after, settle } = setup(t);
  const put = disk.put('a', new ArrayBuffer(8)), other = disk.put('b', new ArrayBuffer(8)), get = disk.get('c');
  await after(10_000);
  assert.deepEqual(posted.map(({ op, file }) => [op, file]), [['put', 'a']]);
  answer(); await put; await settle();
  // The read passes before the write that was waiting, and has all its time.
  assert.deepEqual(posted.at(-1).file, 'c');
  await after(3000); answer({ result: 'data' });
  assert.equal(await get, 'data');
  answer(); await other;
  assert.deepEqual(broken, []);
});

test('a call that never ends is given up, and the next ones still go through', async t => {
  const { disk, posted, broken, answer, after, worker } = setup(t);
  const get = disk.get('a').catch(error => error.name);
  disk.remove('b');
  await after(4000);
  assert.equal(await get, 'TimeoutError');
  assert.deepEqual(broken, ['TimeoutError']); assert.equal(disk.broken, true);
  assert.equal(posted.at(-1).op, 'remove');
  // Its answer, at last, is nobody's.
  worker.onmessage({ data: { id: posted[0].id, result: 'late' } });
  answer();
  const again = disk.get('c'); answer({ result: 'fine' });
  assert.equal(await again, 'fine');
});

test('leaving erases the folder before the worker goes', async t => {
  const { disk, posted, worker, answer, settle } = setup(t);
  disk.close();
  assert.equal(posted.at(-1).op, 'erase'); assert.ok(!worker.ended);
  answer(); await settle();
  assert.equal(worker.ended, true);
});
