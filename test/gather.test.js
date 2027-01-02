import test from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../src/sync/room.js';

// After a shortage, a page may ask for some film ahead before the room starts again (lot 8).
const setup = () => {
  let time = 0;
  const room = new Room({ now: () => time, minBuffer: 8, lowBuffer: 3 }), sequence = { a: 0, b: 0 };
  for (const id of ['a', 'b']) room.join(id, { v2: true });
  room.load(1000);
  const report = (id, fields = {}) => { const position = room.positionAt(); return room.report(id, { epoch: room.epoch, sequence: sequence[id]++, position, bufferedUntil: position + 20, ready: true, rtt: 10, ...fields }); };
  const run = (seconds, fields = {}) => { for (let i = 0; i < seconds * 5; i++) { time += 200; for (const id of ['a', 'b']) report(id, fields[id]); } };
  room.command('a', { epoch: room.epoch, type: 'play' }); run(2);
  assert.equal(room.phase, 'playing');
  report('b', { bufferedUntil: room.positionAt() + 1 });
  assert.deepEqual([room.phase, room.cause], ['buffering', 'low-buffer']);
  return { room, report, run };
};
const ahead = { b: { ready: false, blockers: ['ahead'], bufferedUntil: 40 } };

test('the room waits for the one that gathers film, and starts once it has enough', () => {
  const { room, run } = setup();
  run(30, ahead);
  assert.equal(room.phase, 'buffering');
  assert.deepEqual(room.memberStatus('b').blockers, ['ahead']);
  assert.equal(room.memberStatus('b').gathering, true); assert.equal(room.memberStatus('a').gathering, undefined);
  run(1);
  assert.equal(room.phase, 'playing');
});

test('anybody can start at once, and the next shortage asks again', () => {
  const { room, report, run } = setup();
  run(5, ahead);
  assert.equal(room.command('a', { epoch: room.epoch, type: 'go' }).changed, true);
  assert.equal(room.phase, 'playing');
  run(1, ahead); run(3);
  assert.equal(room.phase, 'playing');
  report('b', { bufferedUntil: room.positionAt() + 1 });
  assert.equal(room.phase, 'buffering');
  run(5, ahead);
  assert.equal(room.phase, 'buffering');
});

test('starting at once forgives nothing but the film ahead', () => {
  for (const fields of [{ ready: false, blockers: ['ahead', 'data'] }, { ready: false, blockers: ['data'] }, { ready: false, blockers: ['ahead'], bufferedUntil: null }]) {
    const { room, run } = setup();
    const b = { ...fields, bufferedUntil: fields.bufferedUntil === null ? room.positionAt() + 2 : 40 };
    run(2, { b });
    room.command('a', { epoch: room.epoch, type: 'go' });
    run(2, { b });
    assert.equal(room.phase, 'buffering', JSON.stringify(fields));
  }
  const { room, run } = setup();
  run(2);
  assert.equal(room.phase, 'playing');
  assert.equal(room.command('a', { epoch: room.epoch, type: 'go' }).changed, false);
});

test('what a member expects of its link is shown to the others, and checked', () => {
  const { room, report } = setup();
  report('b', { outlook: { state: 'risk', minutes: 72, extra: 'x' } });
  assert.deepEqual(room.memberStatus('b').outlook, { state: 'risk', minutes: 72 });
  assert.equal(room.memberStatus('a').outlook, undefined);
  for (const outlook of [{ state: 'x', minutes: 1 }, { state: 'risk' }, { state: 'risk', minutes: -1 }, { state: 'wait', minutes: 1.5 }, 'risk'])
    assert.throws(() => report('b', { outlook }), RangeError, JSON.stringify(outlook));
});
