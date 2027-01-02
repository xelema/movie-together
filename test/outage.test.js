import test from 'node:test';
import assert from 'node:assert/strict';
import { Room } from '../src/sync/room.js';

// Members of protocol 2, lot 4b: the room plays on without hearing from somebody, as long as
// what they said they hold covers them. Time is driven by hand, in milliseconds.
const setup = (names = ['a', 'b'], options = {}) => {
  let time = 0;
  const room = new Room({ now: () => time, lowBuffer: 5, outageMax: 120_000, ...options });
  const people = {};
  for (const id of names) people[id] = { sequence: 0, live: true, fields: {} };
  for (const id of names) room.join(id, { v2: true });
  room.load(1000);
  const report = (id, fields = {}) => {
    const person = people[id], position = person.at?.() ?? room.positionAt();
    return room.report(id, { epoch: room.epoch, sequence: person.sequence++, position, bufferedUntil: position + 50, coverUntil: position + 300, ready: true, rtt: 10,
      ackStartsAt: room.startsAt, ...person.fields, ...fields });
  };
  const command = (id, type, more = {}) => room.command(id, { epoch: room.epoch, type, ...more });
  // Everybody live reports five times a second, and the room ticks.
  const run = seconds => { for (let i = 0; i < seconds * 5; i++) { time += 200; for (const id of names) if (people[id].live && room.members.has(id)) report(id); room.tick(); } };
  const cut = id => { people[id].live = false; }, lose = id => { cut(id); room.absent(id); };
  const back = (id, at) => { people[id].live = true; people[id].sequence = 0; return room.resume(id, at); };
  const play = () => { command(names[0], 'play'); run(2); assert.equal(room.phase, 'playing'); };
  return { room, people, report, command, run, cut, lose, back, play, get time() { return time; } };
};

test('a member nobody hears from is played with as long as its film covers it', () => {
  for (const how of ['cut', 'lose']) {
    const bed = setup(); bed.play();
    const { epoch } = bed.room;
    bed[how]('b'); bed.run(60);
    assert.equal(bed.room.phase, 'playing', how);
    assert.equal(bed.room.memberStatus('b').waiting, false);
    bed.back('b'); bed.run(5);
    assert.deepEqual([bed.room.phase, bed.room.epoch], ['playing', epoch], how);
  }
});

test('its cover spent, the room stops for it and waits, then starts again by itself', () => {
  const bed = setup(); bed.people.b.fields = { coverUntil: undefined }; bed.people.b.at = undefined;
  bed.play();
  // 8 s of film in hand and no reserve: the room stops about a second before it runs out.
  bed.report('b', { bufferedUntil: bed.room.positionAt() + 8 });
  const from = bed.room.positionAt();
  bed.lose('b');
  let stopped = null;
  for (let i = 0; i < 100 && stopped === null; i++) { bed.run(0.2); if (bed.room.phase !== 'playing') stopped = bed.room.position - from; }
  assert.ok(stopped > 6.5 && stopped < 7.6, `stopped after ${stopped}`);
  assert.equal(bed.room.wantsPlay, true);
  bed.run(12);
  // D1: its own shortage is waited for.
  assert.equal(bed.room.phase, 'buffering');
  bed.back('b'); bed.run(2);
  assert.equal(bed.room.phase, 'playing');
});

test('a silence longer than a seat is kept is no longer covered', () => {
  const bed = setup(); bed.play(); bed.cut('b');
  bed.run(118); assert.equal(bed.room.phase, 'playing');
  bed.run(4); assert.equal(bed.room.phase, 'buffering');
});

test('of two people cut off, the shorter cover decides', () => {
  const bed = setup(['a', 'b', 'c']); bed.play();
  const at = bed.room.positionAt();
  bed.report('b', { coverUntil: at + 40 }); bed.report('c', { coverUntil: at + 20 });
  bed.lose('b'); bed.lose('c');
  bed.run(17); assert.equal(bed.room.phase, 'playing');
  bed.run(4); assert.equal(bed.room.phase, 'buffering');
  assert.deepEqual(bed.room.stuck.map(({ id }) => id), ['c']);
});

test('somebody cut off holds no start that another asks for, and counts again once in step', () => {
  for (const how of ['cut', 'lose']) for (const ask of [bed => { bed.command('a', 'pause'); bed.run(3); bed.command('a', 'play'); }, bed => bed.command('a', 'seek', { position: 400 })]) {
    const bed = setup(); bed.play(); bed[how]('b'); bed.run(5);
    ask(bed); bed.run(2);
    assert.equal(bed.room.phase, 'playing');
    const status = bed.room.memberStatus('b');
    assert.deepEqual([status.waiting, !!status.catching], [false, true]);
    // Back, but far behind: it catches up by itself, the room hears of it and goes on.
    bed.back('b'); bed.people.b.at = () => 20; bed.people.b.fields = { ready: false, blockers: ['seeking'] };
    const { epoch } = bed.room;
    bed.run(5); assert.deepEqual([bed.room.phase, bed.room.epoch], ['playing', epoch]);
    bed.people.b.at = undefined; bed.people.b.fields = {};
    bed.run(1.6); assert.equal(!!bed.room.memberStatus('b').catching, true);
    bed.run(1); assert.equal(!!bed.room.memberStatus('b').catching, false);
    // And from then on its shortage stops everybody again.
    bed.people.b.fields = { bufferedUntil: bed.room.positionAt() + 1, coverUntil: undefined };
    bed.run(0.4); assert.equal(bed.room.phase, 'buffering');
  }
});

test('somebody who goes silent while the room waits for a start no longer holds it', () => {
  // The seek comes a second after the cut: nobody can tell yet that b is gone.
  const mute = setup(); mute.play(); mute.cut('b'); mute.run(1);
  mute.command('a', 'seek', { position: 300 }); mute.run(5);
  assert.equal(mute.room.phase, 'playing');
  // Or b is cut off while it loads the new place.
  const dropped = setup(); dropped.play(); dropped.people.b.fields = { ready: false, blockers: ['seeking'] };
  dropped.command('a', 'seek', { position: 300 }); dropped.run(0.6);
  assert.equal(dropped.room.phase, 'buffering');
  dropped.lose('b'); dropped.run(1);
  assert.equal(dropped.room.phase, 'playing');
});

test('somebody back from a silence and out of step catches up, and stops nobody', () => {
  const bed = setup(); bed.play(); const { epoch } = bed.room;
  bed.cut('b'); bed.run(60);
  // A phone unlocked after a minute: its picture stood still all that time.
  bed.people.b.live = true; bed.people.b.at = () => 30; bed.people.b.fields = { ready: false, blockers: ['drift'] };
  bed.run(5);
  assert.deepEqual([bed.room.phase, bed.room.epoch, !!bed.room.memberStatus('b').catching], ['playing', epoch, true]);
  // Alone, there is nobody to spare: the room waits.
  const alone = setup(['a']); alone.play(); alone.cut('a'); alone.run(10);
  alone.people.a.live = true; alone.people.a.fields = { ready: false, blockers: ['data'] }; alone.run(1);
  assert.equal(alone.room.phase, 'buffering');
});

test('a blip of the last one watching does not bring back who was left behind', () => {
  const bed = setup(); bed.play(); bed.people.b.fields = { ready: false, blockers: ['data'] };
  bed.run(1); bed.command('a', 'skip', { member: 'b' }); bed.run(2);
  const { epoch } = bed.room;
  bed.lose('a'); bed.run(1); bed.back('a'); bed.run(3);
  assert.deepEqual([bed.room.phase, bed.room.epoch], ['playing', epoch]);
});

test('a start held by somebody else does not wait for the one who was cut off', () => {
  const bed = setup(['a', 'b', 'c']); bed.play(); bed.lose('b'); bed.run(4);
  bed.people.c.fields = { bufferedUntil: bed.room.positionAt() + 2, coverUntil: undefined };
  bed.run(1); assert.equal(bed.room.phase, 'buffering');
  bed.people.c.fields = {}; bed.run(1);
  assert.equal(bed.room.phase, 'playing');
});

test('changing language is not a shortage, for five seconds', () => {
  const bed = setup(); bed.play();
  bed.people.b.fields = { bufferedUntil: bed.room.positionAt() + 1, switching: true };
  bed.people.b.at = undefined;
  const dry = () => { bed.people.b.fields.bufferedUntil = bed.room.positionAt() + 1; };
  for (let i = 0; i < 24; i++) { dry(); bed.run(0.2); }
  assert.equal(bed.room.phase, 'playing');
  for (let i = 0; i < 10; i++) { dry(); bed.run(0.2); }
  assert.equal(bed.room.phase, 'buffering');
  // Going through the languages: each change has its own five seconds.
  const quick = setup(); quick.play();
  for (let change = 1; change <= 4; change++) for (let i = 0; i < 15; i++) {
    quick.people.b.fields = { bufferedUntil: quick.room.positionAt() + 1, switching: change }; quick.run(0.2);
  }
  assert.equal(quick.room.phase, 'playing');
});

test('the room goes on without somebody on request, if anybody is left to watch', () => {
  const bed = setup(['a', 'b']); bed.play();
  bed.people.b.fields = { ready: false, blockers: ['data'] };
  bed.run(1); assert.equal(bed.room.phase, 'buffering');
  bed.command('a', 'skip', { member: 'b' });
  bed.run(1.5);
  assert.equal(bed.room.phase, 'playing');
  assert.equal(bed.room.memberStatus('b').catching, true);
  // Nobody ready: skipping would play to an empty room.
  const alone = setup(['a', 'b']); alone.play();
  for (const id of ['a', 'b']) alone.people[id].fields = { ready: false, blockers: ['data'] };
  alone.run(1);
  assert.equal(alone.command('a', 'skip', { member: 'b' }).changed, false);
  assert.throws(() => alone.command('a', 'skip', { member: 'nobody' }));
});

test('the last one who counts leaves the others to count at once', () => {
  const bed = setup(['a', 'b']); bed.play();
  bed.people.b.fields = { ready: false, blockers: ['data'] };
  bed.run(1); bed.command('a', 'skip', { member: 'b' }); bed.run(1.5);
  bed.room.leave('a'); bed.command('b', 'play'); bed.run(1);
  assert.equal(bed.room.phase, 'buffering');
  assert.equal(!!bed.room.memberStatus('b').catching, false);
});

test('a film nobody is left to watch stops, and comes back where its viewer stopped', () => {
  const bed = setup(['a']); bed.play(); bed.run(20);
  const left = bed.room.positionAt();
  bed.report('a', { coverUntil: left + 30 });
  // A laptop closed for a while: its picture stopped when it did, the room only learns later.
  bed.lose('a'); bed.run(60);
  assert.equal(bed.room.phase, 'buffering');
  assert.ok(bed.room.position > left + 25);
  bed.back('a', left + 0.4);
  assert.ok(Math.abs(bed.room.position - left - 0.4) < 0.01, `back at ${bed.room.position}`);
  bed.run(1); assert.equal(bed.room.phase, 'playing');
  // The room had not stopped yet: it was still playing to nobody.
  const lid = setup(['a']); lid.play(); lid.run(20);
  const closed = lid.room.positionAt(); lid.report('a', { coverUntil: closed + 300 });
  lid.lose('a'); lid.run(60); assert.equal(lid.room.phase, 'playing');
  lid.back('a', closed + 0.4);
  assert.ok(Math.abs(lid.room.positionAt() - closed - 0.4) < 0.01, `lid: back at ${lid.room.positionAt()}`);
  // A short cut its page played through moves nothing.
  const played = setup(['a']); played.play(); played.lose('a'); played.run(20);
  const { epoch } = played.room; played.back('a', played.room.positionAt() - 0.3);
  assert.equal(played.room.epoch, epoch);
  // Somebody else took the room over meanwhile: where it is now is theirs.
  const taken = setup(['a']); taken.play(); taken.report('a', { coverUntil: taken.room.positionAt() + 5 });
  taken.lose('a'); taken.run(20);
  taken.room.join('c', { v2: true }); taken.room.command('c', { epoch: taken.room.epoch, type: 'seek', position: 600 });
  taken.back('a', 3); assert.equal(taken.room.position, 600);
  // Without a word about where it is, the last report will do.
  const other = setup(['a']); other.play(); other.run(20);
  const last = other.room.positionAt(); other.report('a', { coverUntil: last + 10 });
  other.lose('a'); other.run(30); other.back('a');
  assert.ok(Math.abs(other.room.position - last) < 0.3);
});

test('once the seats have expired too, the film waits where its viewers were, not where the clock went', () => {
  const evening = () => {
    const bed = setup(); bed.play(); bed.run(20);
    const left = bed.room.positionAt();
    for (const id of ['a', 'b']) bed.report(id, { coverUntil: left + 300 });
    for (const id of ['a', 'b']) bed.lose(id);
    bed.run(110); bed.room.leave('b'); bed.room.leave('a');
    return { bed, left };
  };
  const { bed, left } = evening();
  assert.deepEqual([bed.room.phase, bed.room.wantsPlay], ['paused', false]);
  assert.ok(Math.abs(bed.room.position - left) < 0.3, `${bed.room.position} against ${left}`);
  // A page that watched on with what it had says where it is.
  const on = evening(); on.bed.room.join('a2', { v2: true, at: on.left + 60 });
  assert.ok(Math.abs(on.bed.room.position - on.left - 60) < 0.01);
  // Never beyond where the film can have gone, and only for the first one back.
  const far = evening(); far.bed.room.join('a2', { v2: true, at: 900 });
  assert.ok(far.bed.room.position < far.left + 111);
  const { position } = far.bed.room; far.bed.room.join('b2', { v2: true, at: 3 });
  assert.equal(far.bed.room.position, position);
  // A phone locked long before, or a picture that never moved: it does not take the others back.
  const early = evening(); early.bed.room.join('a2', { v2: true, at: 5 });
  assert.ok(Math.abs(early.bed.room.position - early.left) < 0.3);
  // The last one left with a goodbye, further on: a seat that expires later changes nothing.
  const bye = setup(); bye.play(); bye.lose('b'); bye.run(5); bye.command('a', 'seek', { position: 700 }); bye.run(20);
  bye.room.leave('a'); const end = bye.room.position; bye.room.leave('b');
  assert.ok(end > 700); assert.equal(bye.room.position, end);
  // Somebody was still there: the film is where they left it.
  const stayed = setup(); stayed.play(); stayed.lose('b'); stayed.run(30); stayed.room.leave('b'); stayed.room.leave('a');
  const there = stayed.room.position; stayed.room.join('b2', { v2: true, at: 3 });
  assert.equal(stayed.room.position, there);
});

test('a start that reached a member late is caught up by it, not asked again', () => {
  const bed = setup(); bed.command('a', 'play');
  bed.people.b.fields = { ackStartsAt: null }; bed.run(3);
  assert.equal(bed.room.phase, 'playing');
  const { epoch } = bed.room; bed.run(5);
  assert.equal(bed.room.epoch, epoch);
});

test('an older page in the same room keeps its rules', () => {
  const bed = setup(['a', 'b']); bed.room.leave('b', { superseded: true });
  bed.room.join('old'); bed.people.old = { sequence: 0 };
  const old = () => bed.room.report('old', { epoch: bed.room.epoch, sequence: bed.people.old.sequence++, position: bed.room.positionAt(), bufferedUntil: bed.room.positionAt() + 50, ready: true, ackStartsAt: bed.room.startsAt });
  bed.command('a', 'play');
  for (let i = 0; i < 20; i++) { bed.run(0.2); old(); }
  assert.equal(bed.room.phase, 'playing');
  bed.run(4);
  assert.equal(bed.room.phase, 'buffering'); assert.equal(bed.room.cause, 'stale-report');
});

test('somebody arriving during the film stops nobody, and counts once in step', () => {
  const bed = setup(['a']); bed.play(); const { epoch } = bed.room;
  bed.people.c = { sequence: 0, live: true, fields: { ready: false, blockers: ['activation', 'data'] }, at: () => 0 };
  const names = ['c'], step = seconds => { for (let i = 0; i < seconds * 5; i++) { bed.run(0.2); for (const id of names) bed.report(id); } };
  bed.room.join('c', { v2: true });
  step(8);
  assert.deepEqual([bed.room.phase, bed.room.epoch, !!bed.room.memberStatus('c').catching], ['playing', epoch, true]);
  Object.assign(bed.people.c, { at: undefined, fields: {} });
  step(3);
  assert.equal(!!bed.room.memberStatus('c').catching, false);
  // Before the film, everybody is waited for.
  const early = setup(['a']); early.room.join('c', { v2: true }); early.people.c = { sequence: 0, fields: { ready: false, blockers: ['data'] } };
  early.command('a', 'play');
  for (let i = 0; i < 15; i++) { early.run(0.2); early.report('c'); }
  assert.equal(early.room.phase, 'buffering');
});

test('a film that cannot be played, or a sound not allowed, holds nobody', () => {
  for (const fields of [{ ready: false, failure: 'Lecture impossible sur cet appareil.', blockers: ['failure'] }, { ready: false, blockers: ['activation', 'sound'] }]) {
    const during = setup(); during.play(); const { epoch } = during.room;
    during.people.b.fields = fields; during.run(5);
    assert.deepEqual([during.room.phase, during.room.epoch], ['playing', epoch]);
    // A pause mends nothing: said broken again after each one, the others were told of it each time.
    during.command('a', 'pause');
    assert.equal(!!during.room.memberStatus('b').failed, fields.failure !== undefined);
    // At the start of the evening too.
    const before = setup(); before.people.b.fields = fields; before.run(1);
    before.command('a', 'play'); before.run(2);
    assert.equal(before.room.phase, 'playing');
    assert.equal(!!before.room.memberStatus('b').failed, fields.failure !== undefined);
    // Mended, it catches up and counts again.
    before.people.b.fields = {}; before.run(3);
    assert.equal(!!before.room.memberStatus('b').catching, false);
    // With nobody else to watch, the room does wait.
    const alone = setup(['b']); alone.people.b.fields = fields; alone.command('b', 'play'); alone.run(2);
    assert.equal(alone.room.phase, 'buffering');
  }
});
