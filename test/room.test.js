import test from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../src/sync/room.js';

function setup() {
  let time = 0;
  const room = new Room({ now: () => time });
  room.join('a'); room.join('b'); room.load(120);
  const command = (type, position) => room.command('a', { epoch: room.epoch, type, position });
  const report = (id, options = {}) => room.report(id, {
    epoch: room.epoch, sequence: (room.members.get(id).sequence ?? -1) + 1,
    position: room.positionAt(), bufferedUntil: 60, ready: true, ackStartsAt: room.startsAt, ...options,
  });
  const start = () => { command('play'); report('a'); report('b'); report('a'); report('b'); };
  return { room, command, report, start, advance: ms => { time += ms; } };
}

test('waits for every participant and schedules a shared future start', () => {
  const { room, command, report, advance } = setup();
  command('play'); report('a');
  assert.equal(room.phase, 'buffering');
  report('b');
  assert.equal(room.startsAt, 1000);
  report('a'); report('b');
  advance(500); assert.equal(room.positionAt(), 0);
  advance(1000); assert.equal(room.positionAt(), 0.5);
});

test('a start is announced as late as the slowest link of the room allows', () => {
  const lead = (...trips) => {
    const { room, command, report } = setup();
    command('play'); report('a', { rtt: trips[0] }); report('b', { rtt: trips[1] });
    assert.equal(room.phase, 'playing');
    return room.startsAt;
  };
  assert.equal(lead(30, 280), 400);
  assert.equal(lead(280, 30), 400);
  // Close to the server, the start still leaves the time to reach everyone.
  assert.equal(lead(0, 4), 250);
  // The configured delay is the ceiling, and the rule for whoever measures nothing: an older client.
  assert.equal(lead(30, 2400), 1000);
  assert.equal(lead(30, undefined), 1000);
  assert.equal(lead(30, 'fast'), 1000);
  assert.equal(lead(30, -500), 1000);
});

test('playing from a pause starts on what members reported during it', () => {
  const { room, command, report, advance } = setup();
  report('a', { rtt: 30 }); report('b', { rtt: 30 });
  const { epoch } = room;
  assert.equal(command('play').changed, true);
  assert.equal(room.phase, 'playing');
  assert.equal(room.startsAt, 250);
  assert.equal(room.epoch, epoch + 1);
  assert.equal(room.cause, 'play');
  // A report still in flight from the pause belongs to the epoch that just ended.
  assert.equal(report('a', { epoch, ready: false, ackStartsAt: null }).rejected, 'stale-epoch');
  report('a'); report('b'); advance(1250);
  // Those from before the pause describe a film that was running: they are void.
  command('pause'); command('play');
  assert.equal(room.phase, 'buffering');
  assert.equal(room.position, 1);
  report('a'); report('b');
  assert.equal(room.phase, 'playing');
});

test('playing from a pause still waits for a member that is silent, not ready or elsewhere', () => {
  for (const state of [{ ready: false }, { bufferedUntil: 5 }, { position: 30 }]) {
    const { room, command, report } = setup();
    report('a'); report('b', state); command('play');
    assert.equal(room.phase, 'buffering');
    report('b'); assert.equal(room.phase, 'playing');
  }
  const { room, command, report, advance } = setup();
  report('b'); advance(3000); report('a'); command('play');
  assert.equal(room.phase, 'buffering');
  assert.equal(room.memberStatus('b').reason, 'stale-report');
});

test('low buffer pauses everyone and invalidates old readiness', () => {
  const { room, report, start, advance } = setup();
  start(); advance(2000);
  report('b', { bufferedUntil: 2 });
  assert.equal(room.phase, 'buffering');
  assert.equal(room.position, 1);
  report('b'); assert.equal(room.phase, 'buffering');
  report('a'); assert.equal(room.phase, 'playing');
  assert.equal(room.startsAt, 3000);
});

test('either participant can pause and readiness does not undo an explicit pause', () => {
  const { room, report, start } = setup(); start();
  room.command('b', { epoch: room.epoch, type: 'pause' });
  report('a'); report('b'); assert.equal(room.phase, 'paused');
});

test('seek rejects stale reports and commands, and waits for both seeks to complete', () => {
  const { room, command, report, start } = setup(); start();
  const epoch = room.epoch;
  command('seek', 40);
  report('a', { epoch }); report('b', { position: 0 });
  assert.equal(room.phase, 'buffering');
  room.command('a', { epoch, type: 'seek', position: 10 });
  assert.equal(room.position, 40);
  report('a'); report('b'); assert.equal(room.phase, 'playing');
});

test('a start acknowledgement delayed by a slow link does not restart the room', () => {
  const { room, command, report, advance } = setup();
  command('play'); report('a', { ackStartsAt: null }); report('b', { ackStartsAt: null });
  assert.equal(room.startsAt, 1000);
  report('a');
  advance(1300); room.tick();
  assert.equal(room.phase, 'playing');
  report('b');
  advance(500); room.tick();
  assert.equal(room.phase, 'playing');
});

test('a member that never acknowledges the start still freezes the room', () => {
  const { room, command, report, advance } = setup();
  command('play'); report('a', { ackStartsAt: null }); report('b', { ackStartsAt: null });
  report('a');
  advance(1600); room.tick();
  assert.equal(room.phase, 'buffering');
  assert.equal(room.cause, 'no-ack');
});

test('a short lead does not shorten the time left to acknowledge the start', () => {
  const { room, command, report, advance } = setup();
  command('play'); report('a', { rtt: 30, ackStartsAt: null }); report('b', { rtt: 30, ackStartsAt: null });
  assert.equal(room.startsAt, 250);
  report('a');
  advance(1499); room.tick();
  assert.equal(room.phase, 'playing');
  advance(1); room.tick();
  assert.equal(room.phase, 'buffering');
  assert.equal(room.cause, 'no-ack');
});

test('missing heartbeats pause playback even without new network messages', () => {
  const { room, start, advance } = setup(); start();
  advance(3000); room.tick(); assert.equal(room.phase, 'buffering');
});

test('joining cancels a pending start, leaving requires explicit resumption', () => {
  const { room, start } = setup(); start();
  room.join('c'); assert.equal(room.phase, 'buffering');
  room.leave('c'); assert.equal(room.phase, 'paused');
});

test('a superseded member leaves without stopping playback or the start it held back', () => {
  const { room, command, report } = setup();
  room.join('ghost'); command('play'); report('a'); report('b');
  assert.equal(room.phase, 'buffering');
  room.leave('ghost', { superseded: true });
  assert.equal(room.wantsPlay, true);
  assert.equal(room.phase, 'playing');
  const epoch = room.epoch;
  room.join('c'); room.leave('c', { superseded: true });
  assert.equal(room.wantsPlay, true);
  assert.equal(room.epoch, epoch + 1);
});

test('rejects duplicate reports and invalid input', () => {
  const { room, command, report } = setup(); command('play'); report('a');
  report('a', { sequence: 0, ready: false }); report('b');
  assert.equal(room.phase, 'playing');
  assert.throws(() => command('seek', NaN));
  assert.throws(() => report('a', { bufferedUntil: Infinity }));
  assert.throws(() => room.command('unknown', { epoch: room.epoch, type: 'pause' }));
});

test('rejects acknowledgements and positions the room cannot satisfy', () => {
  const { room, command, report } = setup(); command('play'); report('a');
  // A stored acknowledgement that never equals startsAt would freeze every start.
  assert.throws(() => report('a', { ackStartsAt: 'soon' }), /Invalid playback report/);
  assert.throws(() => report('a', { ackStartsAt: 12345 }), /Invalid playback report/);
  // Out-of-range positions keep a member misaligned forever, so the report is invalid input.
  assert.throws(() => report('a', { position: 999 }), /Invalid playback report/);
  assert.throws(() => report('a', { position: 0, bufferedUntil: 9999 }), /Invalid playback report/);
  // Rejected reports must not consume the sequence slot.
  report('a'); assert.equal(room.members.get('a').report.position, 0);
});

test('near the end, readiness only requires the remaining movie', () => {
  const { room, command, report, advance } = setup();
  command('seek', 118); command('play');
  report('a', { bufferedUntil: 120 }); report('b', { bufferedUntil: 120 });
  assert.equal(room.phase, 'playing');
  report('a', { bufferedUntil: 120 }); report('b', { bufferedUntil: 120 });
  advance(3000); room.tick();
  assert.equal(room.position, 120); assert.equal(room.phase, 'paused');
});

test('a film buffered whole reaches its end when the browser rounds that end down', () => {
  const { room, command, report, advance } = setup();
  const all = { bufferedUntil: 119.999999 };
  command('seek', 118); command('play');
  report('a', all); report('b', all);
  assert.equal(room.phase, 'playing');
  report('a', all); report('b', all);
  advance(3000); room.tick();
  assert.equal(room.cause, 'end'); assert.equal(room.position, 120);
});

test('a pause from a slightly outdated participant still stops the group', () => {
  const { room, start } = setup(); start();
  room.command('b', { epoch: room.epoch - 1, type: 'pause' });
  assert.equal(room.phase, 'paused');
});

test('member status mirrors the phase gates: ready, fresh, aligned', () => {
  const { room, command, report, advance } = setup();
  report('a'); report('b');
  assert.equal(room.memberStatus('a').waiting, false);
  // A participant away from the shared position blocks the start and shows waiting.
  command('seek', 60); command('play');
  report('a', { position: 0, bufferedUntil: 120 });
  assert.equal(room.memberStatus('a').waiting, true);
  report('a', { position: 60, bufferedUntil: 120 });
  assert.equal(room.memberStatus('a').waiting, false);
  advance(4000);
  assert.equal(room.memberStatus('a').waiting, true);
});

test('a member parked on a head the room precedes still starts the séance', () => {
  const { room, command, report } = setup();
  // A remuxed film's first decodable frame can sit at 0.12 s. Nothing plays before
  // it, so waiting for the frozen 0 s position would deadlock the room in buffering.
  command('play'); report('a'); report('b', { position: 0.12, bufferedStart: 0.12 });
  assert.equal(room.phase, 'playing');
  assert.equal(room.startsAt, 1000);
  assert.equal(room.memberStatus('b').waiting, false);
});

test('a head further ahead than a few frames is not an alignment', () => {
  const { room, command, report } = setup();
  command('play'); report('a'); report('b', { position: 5, bufferedStart: 5 });
  assert.equal(room.phase, 'buffering');
  assert.equal(room.memberStatus('b').reason, 'misaligned');
});

test('a member away from its own head stays misaligned', () => {
  const { room, command, report } = setup();
  command('play'); report('a'); report('b', { position: 0.5, bufferedStart: 0.12 });
  assert.equal(room.phase, 'buffering');
  assert.equal(room.memberStatus('b').waiting, true);
});

test('a head of unknown length is still read as misalignment', () => {
  const { room, command, report } = setup();
  command('play'); report('a'); report('b', { position: 0.12 });
  assert.equal(room.phase, 'buffering');
});

test('waiting status names the gate that blocks the member', () => {
  const { room, command, report, advance } = setup();
  command('play');
  assert.equal(room.memberStatus('a').reason, 'no-report');
  report('a', { ready: false, blockers: ['activation', 'clock'] });
  assert.equal(room.memberStatus('a').reason, 'not-ready');
  assert.deepEqual(room.memberStatus('a').blockers, ['activation', 'clock']);
  report('a', { ready: false, failure: 'Lecture impossible sur cet appareil.' });
  assert.equal(room.memberStatus('a').failure, 'Lecture impossible sur cet appareil.');
  report('a', { bufferedUntil: 5 });
  assert.equal(room.memberStatus('a').reason, 'low-buffer');
  assert.equal(room.memberStatus('a').buffered, 5);
  assert.equal(room.memberStatus('a').needed, 8);
  report('a', { position: 30, bufferedUntil: 60 });
  assert.equal(room.memberStatus('a').reason, 'misaligned');
  report('a');
  assert.equal(room.memberStatus('a').waiting, false);
  assert.equal(room.memberStatus('a').reason, null);
  advance(4000);
  assert.equal(room.memberStatus('a').reason, 'stale-report');
});

test('report diagnostics are stripped of control characters like the nickname', () => {
  const { room, report } = setup();
  report('a', { ready: false, blockers: ['clock', 'net\u0007work'], failure: 'stalled\n\u2028[room fake] eve: ready) [\u001b[2J' });
  assert.deepEqual(room.memberStatus('a').blockers, ['clock', 'network']);
  assert.equal(room.memberStatus('a').failure, 'stalled[room fake] eve: ready) [[2J');
  // Clean values pass through unchanged. Wrong shapes stay rejected.
  report('a', { failure: 'Lecture impossible.' });
  assert.equal(room.memberStatus('a').failure, 'Lecture impossible.');
  assert.throws(() => report('a', { blockers: Array(13).fill('x') }), /Invalid playback report/);
  assert.throws(() => report('a', { failure: 42 }), /Invalid playback report/);
});

test('changed marks epoch or phase moves only', () => {
  const { room, command, report } = setup();
  assert.equal(command('play').changed, true);
  assert.equal(report('a').changed, false);
  assert.equal(report('a', { epoch: -1 }).changed, false);
  // The last aligned report starts playback: a transition.
  assert.equal(report('b').changed, true);
  assert.equal(room.phase, 'playing');
  assert.equal(report('a').changed, false);
});


test('every freeze names its cause and the snapshot carries it', () => {
  const { room, command, report, start, advance } = setup();
  assert.equal(room.snapshot().cause, 'load');
  command('play'); report('a'); report('b');
  assert.equal(room.snapshot().cause, 'play');
  room.leave('b');
  assert.equal(room.snapshot().cause, 'leave');
  room.join('b');
  assert.equal(room.snapshot().cause, 'join');
  start(); advance(2000);
  report('b', { bufferedUntil: 1 });
  assert.equal(room.snapshot().cause, 'low-buffer');
  start(); advance(4000); room.tick();
  assert.equal(room.snapshot().cause, 'stale-report');
  command('seek', 30);
  assert.equal(room.snapshot().cause, 'seek');
});
