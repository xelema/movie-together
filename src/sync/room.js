// All timestamps use one server-side monotonic clock, in milliseconds.
export const validThresholds = ({ minBuffer, lowBuffer }) => minBuffer > lowBuffer && lowBuffer > 0;

// Control and bidi characters let a participant forge log lines. Nicknames and
// report diagnostics share this filter.
export const cleanText = value => String(value).replace(/[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/g, '');

// Whether a member is in step with the room's own position, or parked on a head
// it cannot get behind: a remuxed film's first decodable frame can sit a few
// frames after zero, a fragment seam can lose a few pictures, and no seek puts a
// viewer inside such a gap (the member reports where its playable span begins). Without that exception
// the start gate waits for an alignment the file cannot produce and the séance
// stays in buffering forever. The gap is capped at a few frames, so a member that
// is genuinely elsewhere is still reported as misaligned.
const ALIGNMENT = 0.1;
const HEAD_GAP = 0.25;

// A browser rounds the end of what it holds: a film buffered whole can read a few
// microseconds short of its duration, and the room would wait for them forever.
const END_SLACK = 0.05;

// A common start is announced this long ahead at the very least, in milliseconds,
// and this much later than the slowest round trip of the room.
const MIN_LEAD = 250;
const LEAD_MARGIN = 120;

// A member that catches up counts again after this long in step with the film, in
// milliseconds. In step means what its own page leaves alone: it corrects a drift over 1.2 s.
const SETTLED_MS = 2000;
const IN_STEP = 1.5;
// Longest a change of language may leave a member short of sound without stopping the room.
const SWITCHING_MS = 5000;

export class Room {
  constructor({ now = () => performance.now(), minBuffer = 8, lowBuffer = 3,
    reportTimeout = 3000, startDelay = 1000, outageMax = 120_000 } = {}) {
    if (!(validThresholds({ minBuffer, lowBuffer }) && reportTimeout > startDelay && startDelay > 0)) {
      throw new RangeError('Invalid synchronization thresholds');
    }
    Object.assign(this, { now, minBuffer, lowBuffer, reportTimeout, startDelay, outageMax });
    this.members = new Map();
    this.epoch = 0;
    this.phase = 'paused';
    this.position = 0;
    this.duration = null;
    this.startsAt = null;
    this.ackBy = null;
    this.wantsPlay = false;
    // Why the last freeze happened — carried into snapshots and the journal.
    this.cause = 'unknown';
    // Who caused it, with the status that did: the freeze itself wipes their reports.
    this.stuck = [];
    // The film stopped with nobody connected: it starts again where its next viewer left it.
    this.abandoned = false;
    // Every seat expired with nobody watching: how far the film had gone on for nobody, and where
    // the last of its viewers was seen.
    this.deserted = null; this.lastSeen = null;
    // Until when the viewers of a room restored after a restart are waited for.
    this.patientUntil = null;
    // Somebody asked to start without waiting for more film in hand.
    this.rushed = false;
  }

  // Everything another run of the server needs to go on with this film. Times on the server's
  // clock mean nothing to it: what is kept is how long ago.
  save() {
    const time = this.now();
    return { epoch: this.epoch, phase: this.phase, position: this.positionAt(time), wantsPlay: this.wantsPlay, duration: this.duration,
      members: [...this.members].filter(([, member]) => member.v2).map(([id, { catching, astray, failed, lastPosition, report }]) => ({ id, catching, astray, failed, lastPosition,
        report: report && { ready: report.ready, position: report.position, bufferedUntil: report.bufferedUntil, coverUntil: report.coverUntil, rtt: report.rtt, age: time - report.receivedAt } })) };
  }

  // `downtime`: how long the server was away, in milliseconds. Its viewers played on with what
  // they held, so the film is where it would be. Everybody is away for now, covered by what they
  // last said: coming back to a room that never stopped is no event. After a longer absence, or
  // for a room that was waiting, they are waited for, `patience` at most.
  restore(saved, { downtime, patience = 15_000, playOn = 30_000 }) {
    const time = this.now();
    Object.assign(this, { epoch: saved.epoch, duration: saved.duration, wantsPlay: saved.wantsPlay, cause: 'restart' });
    // All of them first: each arrival would send those already away to catch up.
    for (const { id } of saved.members) this.join(id, { v2: true });
    for (const { id, catching, astray, failed, lastPosition, report } of saved.members) {
      Object.assign(this.members.get(id), { connected: false, catching: !!catching, astray: !!astray, failed: !!failed, lastPosition,
        report: report && { bufferedStart: null, ackStartsAt: null, blockers: null, failure: null, ...report, receivedAt: time - report.age - downtime } });
    }
    this.epoch = saved.epoch;
    // Nobody it can wait for came through (signed out, or on an older page): it is as if they had all left.
    if (!this.counted().length) { Object.assign(this, { wantsPlay: false, phase: 'paused', position: saved.position, startsAt: null }); return; }
    const went = saved.phase === 'playing' && downtime < playOn;
    this.position = Math.min(this.duration ?? Infinity, saved.position + (went ? downtime / 1000 : 0));
    if (went) { this.phase = 'playing'; this.startsAt = time; this.ackBy = Infinity; return; }
    for (const member of this.members.values()) member.report = null;
    this.phase = this.wantsPlay ? 'buffering' : 'paused';
    this.startsAt = null;
    this.stuck = [...this.members.keys()].map(id => ({ id }));
    this.patientUntil = time + patience;
  }

  snapshot() {
    return { epoch: this.epoch, phase: this.phase, position: this.position,
      startsAt: this.startsAt, duration: this.duration, cause: this.cause };
  }

  positionAt(time = this.now()) {
    const elapsed = this.phase === 'playing' ? Math.max(0, time - this.startsAt) / 1000 : 0;
    return Math.min(this.duration ?? Infinity, this.position + elapsed);
  }

  // How far a member must be buffered: the reserve, or the end of the film.
  required(position, reserve) { return Math.min((this.duration ?? Infinity) - END_SLACK, position + reserve); }

  fresh(member, time) { return !!member.report && time - member.report.receivedAt < this.reportTimeout; }
  // Not a word for a while, whatever its socket looks like from here.
  silent(member, time) { return !member.connected || time - member.heardAt >= this.reportTimeout; }

  // A member is healthy when its report is fresh, self-declared ready, and buffered past
  // the reserve the current phase requires. One definition, shared by tick() and memberStatus().
  healthy(member, reserve, position, time) {
    const { report } = member;
    if (!report?.ready && !(this.rushed && report?.gathering)) return false;
    if (!this.fresh(member, time)) return this.coasting(member, position, time);
    return report.bufferedUntil >= this.required(position, reserve) ||
      (this.phase === 'playing' && member.switchingAt !== null && time - member.switchingAt < SWITCHING_MS);
  }

  // Nobody hears from this member, and its page plays on with what it holds: that was true when
  // it last spoke, and stays so until the film it said it could play without the network runs
  // out, a second early. An older page stops by itself as soon as it is cut off.
  coasting(member, position, time) {
    const { report } = member;
    return member.v2 && this.phase === 'playing' && !!(report?.ready || report?.gathering) && time - report.receivedAt < this.outageMax &&
      (report.coverUntil ?? report.bufferedUntil) >= this.required(position, 1);
  }

  // Who the room waits for, and who it does not: a member that catches up by itself.
  counted() { return [...this.members].filter(([, member]) => !member.catching); }

  // Somebody catching up counts again once it has been in step for a while. In a room that
  // stands still, being where the film is with the film in hand is enough. And when nobody else
  // connected counts any more, it does at once: a room is never played to nobody.
  settle(position, time) {
    for (const [, member] of this.members) {
      if (!member.catching) continue;
      const { report } = member;
      const held = report?.ready && this.fresh(member, time) && report.bufferedUntil >= this.required(position, this.minBuffer);
      if (this.phase !== 'playing') { if (held && this.aligned(report, position)) member.catching = false; continue; }
      const expected = this.positionAt(report ? report.receivedAt - (report.rtt ?? 0) / 2 : time);
      if (!held || time < this.startsAt || Math.abs(report.position - expected) > IN_STEP) { member.steadyAt = null; continue; }
      member.steadyAt ??= time;
      if (time - member.steadyAt >= SETTLED_MS) member.catching = false;
    }
    // Somebody whose place is kept and whose film goes on still stands for the room.
    const stands = member => !member.catching && (member.connected || this.phase !== 'playing' || this.coasting(member, position, time));
    const all = [...this.members.values()];
    if (!all.some(stands)) for (const member of all) if (member.connected) member.catching = false;
  }
  letCatchUp(member) { Object.assign(member, { catching: true, steadyAt: null }); }

  // Shared by the start gate in tick() and by the display in memberStatus(): one
  // definition of "in step", so a stuck séance never blames an alignment it
  // already accepts.
  aligned(report, position) {
    if (!report) return false;
    if (Math.abs(report.position - position) <= ALIGNMENT) return true;
    const head = report.bufferedStart;
    return Number.isFinite(head) && head > position && head - position <= HEAD_GAP &&
      Math.abs(report.position - head) <= ALIGNMENT;
  }

  // What the séance knows of a participant, for display. `waiting` mirrors the
  // phase gates: a member out of alignment blocks a start while wantsPlay is set.
  // `reason` names the first failing gate so a stuck séance explains itself, and
  // `blockers` carries the member's own readiness detail when it is not ready.
  memberStatus(id) {
    const member = this.requireMember(id);
    const time = this.now();
    const position = this.positionAt(time);
    const report = member.report;
    const reserve = this.phase === 'playing' ? this.lowBuffer : this.minBuffer;
    const aligned = this.aligned(report, position);
    const waiting = !member.catching && (!this.healthy(member, reserve, position, time) ||
      (this.wantsPlay && this.phase !== 'playing' && !aligned));
    const fresh = this.fresh(member, time);
    const buffered = report && report.bufferedUntil >= this.required(position, reserve);
    const reason = !waiting ? null : !report ? 'no-report' : !fresh ? 'stale-report'
      : !report.ready ? 'not-ready' : !buffered ? 'low-buffer' : 'misaligned';
    // Seconds of buffer ahead of the shared position vs what the room requires.
    return { waiting, ...(member.catching ? { catching: true } : {}), ...(member.failed ? { failed: true } : {}), reason, blockers: report?.blockers ?? [], failure: report?.failure ?? null, ...(member.outlook ? { outlook: member.outlook } : {}), ...(waiting && report?.gathering ? { gathering: true } : {}),
      buffered: report ? report.bufferedUntil - position : 0,
      needed: this.required(position, reserve) - position };
  }

  // How long before a common start it is announced: every member must have received
  // it and armed its timer. `startDelay` is the ceiling, and all of it applies as
  // long as one member reports no round trip, which is what an older client does.
  lead() {
    const slowest = Math.max(...this.counted().map(([, member]) => member.report?.rtt ?? Infinity));
    return Math.min(this.startDelay, Math.max(MIN_LEAD, slowest + LEAD_MARGIN));
  }

  freeze(cause = 'unknown', stuck = []) {
    this.cause = cause;
    this.rushed = false;
    this.stuck = stuck;
    this.patientUntil = null;
    this.position = this.positionAt();
    this.startsAt = null;
    this.phase = this.wantsPlay ? 'buffering' : 'paused';
    this.epoch++;
    // Somebody cut off is waited for when the film stopped for want of theirs, never when
    // somebody else asked for something or got stuck: they will catch up.
    const time = this.now();
    for (const [id, member] of this.members) {
      if (member.v2 && this.silent(member, time) && !stuck.some(other => other.id === id)) this.letCatchUp(member);
      // Readiness from before a pause/seek cannot authorize a new start.
      member.report = null; member.steadyAt = null;
    }
  }

  // `changed` marks an epoch or phase move: worth broadcasting right away
  // rather than waiting for the next tick.
  outcome(mark) {
    return { snapshot: this.snapshot(), changed: this.epoch !== mark.epoch || this.phase !== mark.phase };
  }

  // `v2`: a page that knows how to come back to its seat and to catch up by itself.
  // `from`: where the page it replaces had left the film, for a viewer that was alone.
  // `at`: where its picture is, for a page whose seat expired with everybody gone.
  join(id, { v2 = false, from = null, at = null } = {}) {
    const alone = from !== null && !this.watched();
    // A page that catches up by itself stops nobody by arriving: it counts once it is in step.
    // Before the film, or in a room nobody watches, it is waited for like anybody.
    const late = v2 && this.phase !== 'paused' && this.watched();
    if (this.members.has(id)) throw new Error('Participant already joined');
    this.members.set(id, { sequence: -1, report: null, v2, connected: true, catching: late, steadyAt: null, switchingAt: null, lastPosition: null, heardAt: this.now(), returning: false, astray: late });
    if (late) return { snapshot: this.snapshot(), changed: true };
    const reached = this.deserted;
    this.deserted = this.lastSeen = null;
    this.abandoned = false;
    this.freeze('join', [{ id, waiting: true, reason: 'join', blockers: [], failure: null }]);
    // It can only say that the film went on with it: one that stopped long before the others, or
    // never was in step, takes nobody back.
    if (reached !== null && Number.isFinite(at)) this.position = Math.max(this.position, Math.min(reached, at));
    else if (alone) this.position = Math.min(this.position, from);
    return { snapshot: this.snapshot(), changed: true };
  }

  // The same member on a new connection: nothing of it changes for the others. Its page counts
  // its reports from zero again.
  // `at`: where its picture is now. It only matters when the film had nobody left to watch it.
  resume(id, at) {
    const member = this.requireMember(id), alone = !this.watched();
    Object.assign(member, { sequence: -1, connected: true, heardAt: this.now(), returning: true });
    // Nobody was watching: the film did not go on for anybody, whether the room has stopped
    // since or still believed in what this member said it held.
    // A page that never was in step (still arriving, film broken, sound not allowed) says nothing of
    // where the film is. Nor does the first one back when another still plays on what it holds.
    const time = this.now(), others = this.phase === 'playing' && this.counted().some(([other, seat]) => other !== id && this.coasting(seat, this.positionAt(time), time));
    const position = member.astray || others ? null : Number.isFinite(at) ? at : this.abandoned ? member.lastPosition : null;
    if (position !== null && (this.abandoned || (alone && this.phase === 'playing' && this.positionAt() - position > IN_STEP))) {
      this.freeze('resume');
      this.position = Math.max(0, Math.min(this.deserted ?? this.position, position));
      member.returning = false;
    }
    this.abandoned = false;
    this.deserted = this.lastSeen = null;
  }
  watched() { return [...this.members.values()].some(member => member.connected); }

  // Its connection is gone, its seat is kept.
  // `aside`: the same person still watches in another tab, nobody waits for this one.
  absent(id, { aside = false } = {}) {
    const member = this.requireMember(id);
    member.connected = false;
    if (aside) this.letCatchUp(member);
    return this.tick();
  }

  // The room goes on without somebody it was waiting for, who catches up later. Only if
  // somebody else is there and ready: it would otherwise play to nobody.
  skip(target) {
    const member = this.requireMember(target), time = this.now();
    const others = this.counted().filter(([id, other]) => id !== target && other.connected &&
      this.healthy(other, this.minBuffer, this.position, time) && this.aligned(other.report, this.position));
    if (this.phase !== 'buffering' || !member.v2 || member.catching || !others.length) return { snapshot: this.snapshot(), changed: false };
    this.letCatchUp(member);
    this.tick();
    return { snapshot: this.snapshot(), changed: true };
  }

  // After a shortage a page asks to gather some film before the room starts again. Anybody in
  // the room may find the wait too long.
  rush() {
    if (this.phase !== 'buffering') return { snapshot: this.snapshot(), changed: false };
    this.rushed = true;
    this.tick();
    return { snapshot: this.snapshot(), changed: true };
  }

  // `superseded`: the person is still here behind another socket of the same
  // session (a reconnect whose predecessor never closed, a second tab). Only
  // their old member goes: playback is not theirs to stop, and the readiness of
  // the others still holds, so no freeze either; a start it was holding back
  // can go ahead.
  leave(id, { superseded = false } = {}) {
    const { connected, astray, lastPosition } = this.requireMember(id);
    this.members.delete(id);
    if (superseded) { this.tick(); return { snapshot: this.snapshot(), changed: true }; }
    // A disconnect always stops playback; resuming is an explicit group action.
    this.wantsPlay = false;
    this.freeze('leave');
    // Gone without a word, and nobody left: the film went on for nobody since it was last heard.
    // It waits where the furthest of its viewers was.
    if (connected && !this.watched()) this.lastSeen = Math.max(this.lastSeen ?? 0, this.position);
    if (!connected && !this.watched()) {
      const seen = [...this.members.values(), { astray, lastPosition }].filter(member => !member.astray && Number.isFinite(member.lastPosition)).map(member => member.lastPosition);
      if (Number.isFinite(this.lastSeen)) seen.push(this.lastSeen);
      if (!astray && Number.isFinite(lastPosition)) this.lastSeen = Math.max(this.lastSeen ?? 0, lastPosition);
      this.deserted ??= this.position;
      if (seen.length) this.position = Math.min(this.position, Math.max(...seen));
    }
    return { snapshot: this.snapshot(), changed: true };
  }

  requireMember(id) {
    const member = this.members.get(id);
    if (!member) throw new Error('Unknown participant');
    return member;
  }

  load(duration) {
    if (!Number.isFinite(duration) || duration <= 0) throw new RangeError('Invalid duration');
    this.wantsPlay = false;
    this.freeze('load');
    for (const member of this.members.values()) member.failed = false;
    this.abandoned = false;
    this.deserted = this.lastSeen = null;
    this.duration = duration;
    this.position = 0;
    return { snapshot: this.snapshot(), changed: true };
  }

  command(id, { epoch, type, position, member }) {
    this.requireMember(id);
    if (type === 'skip') return this.skip(member);
    if (type === 'go') return this.rush();
    this.abandoned = false;
    // Pause remains effective even if the sender has not received the latest epoch.
    if (epoch !== this.epoch && type !== 'pause') return { snapshot: this.snapshot(), changed: false };
    if (this.duration === null) throw new Error('No movie selected');
    if (!['play', 'pause', 'seek'].includes(type)) throw new Error('Unknown command');
    if (type === 'seek' && (!Number.isFinite(position) || position < 0 || position > this.duration)) {
      throw new RangeError('Invalid seek position');
    }
    // Nothing has moved since the room paused, so what the members reported there
    // still holds and asking again would only cost a round trip. The start gate
    // judges those reports like any other: fresh, buffered and aligned.
    if (type === 'play' && this.phase === 'paused') {
      const time = this.now();
      for (const other of this.members.values()) if (other.v2 && this.silent(other, time)) this.letCatchUp(other);
      this.stuck = [];
      Object.assign(this, { wantsPlay: true, cause: type, phase: 'buffering' });
      this.epoch++;
      this.tick();
      return { snapshot: this.snapshot(), changed: true };
    }
    if (type === 'play') this.wantsPlay = true;
    if (type === 'pause') this.wantsPlay = false;
    this.freeze(type);
    if (type === 'seek') this.position = position;
    return { snapshot: this.snapshot(), changed: true };
  }

  report(id, { epoch, sequence, position, bufferedUntil, bufferedStart = null, coverUntil = null, switching = false, ready, ackStartsAt = null, blockers = null, failure = null, rtt = null, outlook = null }) {
    const member = this.requireMember(id);
    if (this.silent(member, this.now())) member.returning = true;
    member.heardAt = this.now();
    if (epoch !== this.epoch || !Number.isSafeInteger(sequence) || sequence <= member.sequence) {
      return { snapshot: this.snapshot(), changed: false,
        rejected: epoch !== this.epoch ? 'stale-epoch' : 'stale-sequence' };
    }
    // Positions are bounded to the film (+1 s of decode overshoot): a report the room can
    // never satisfy is invalid input, not a member to wait on. The head of the buffered
    // range rides along so a start position it precedes is read as unreachable rather
    // than as misalignment. Same for an acknowledgement that is not the current start:
    // storing it would freeze every future start.
    const bound = (this.duration ?? Infinity) + 1;
    if (!Number.isFinite(position) || position < 0 || position > bound ||
      (bufferedStart !== null && (!Number.isFinite(bufferedStart) || bufferedStart < 0 || bufferedStart > bound)) ||
      (coverUntil !== null && !Number.isFinite(coverUntil)) || !(typeof switching === 'boolean' || Number.isSafeInteger(switching)) ||
      !Number.isFinite(bufferedUntil) || bufferedUntil < position || bufferedUntil > bound || typeof ready !== 'boolean' ||
      (ackStartsAt !== null && ackStartsAt !== this.startsAt) ||
      (blockers !== null && (!Array.isArray(blockers) || blockers.length > 12 || blockers.some(name => typeof name !== 'string' || name.length > 40))) ||
      (outlook !== null && !(['ready', 'wait', 'risk'].includes(outlook?.state) && Number.isSafeInteger(outlook.minutes) && outlook.minutes >= 0 && outlook.minutes < 100_000)) ||
      (failure !== null && (typeof failure !== 'string' || failure.length > 200))) {
      throw new RangeError('Invalid playback report');
    }
    member.sequence = sequence;
    member.lastPosition = position;
    member.outlook = outlook && { state: outlook.state, minutes: outlook.minutes };
    // Outlives the report: a pause wipes those, and mends no film.
    member.failed = failure !== null;
    // A number per change: each one has its own five seconds.
    if (!switching) member.switchingAt = null;
    else if (member.switching !== switching || member.switchingAt === null) member.switchingAt = this.now();
    member.switching = switching;
    member.report = { position, bufferedUntil, bufferedStart, coverUntil, ready, ackStartsAt, receivedAt: this.now(),
      gathering: !ready && blockers?.length === 1 && blockers[0] === 'ahead',
      rtt: Number.isFinite(rtt) && rtt >= 0 ? rtt : null,
      blockers: blockers?.map(cleanText) ?? null, failure: failure === null ? null : cleanText(failure) };
    if (ready && Math.abs(position - this.positionAt()) <= IN_STEP) member.astray = false;
    // What no wait will mend: a film this member can no longer play, or a sound its viewer has
    // not allowed yet. Nobody stays stopped for that.
    if (failure !== null || blockers?.includes('sound')) { this.letCatchUp(member); member.astray = true; }
    // An older page does not catch up by itself: mended, it counts at once.
    else if (!member.v2) member.catching = false;
    // Back from a silence and not in step yet (a phone that was locked, a film moved meanwhile):
    // it catches up, as long as somebody else is there to watch.
    if (member.returning && member.v2 && !member.catching && this.phase === 'playing' && !ready &&
      [...this.members].some(([other, { connected, catching }]) => other !== id && connected && !catching)) this.letCatchUp(member);
    member.returning = false;
    return this.tick();
  }

  // `cause` overrides the health-derived reason only when a caller (a retune)
  // is itself the reason reports no longer hold.
  tick(cause = null) {
    const mark = { epoch: this.epoch, phase: this.phase };
    const time = this.now();
    const position = this.positionAt(time);
    if (this.phase === 'playing' && this.duration !== null && position >= this.duration) {
      this.wantsPlay = false;
      this.freeze('end');
      return this.outcome(mark);
    }
    if (this.patientUntil !== null && time >= this.patientUntil) { this.patientUntil = null; this.stuck = []; }
    // Somebody gone silent while the room waits holds nobody back, unless it was waiting for them.
    if (this.phase !== 'playing') {
      for (const [id, member] of this.members) if (member.v2 && !member.catching && this.silent(member, time) && !this.stuck.some(other => other.id === id)) this.letCatchUp(member);
    }
    this.settle(position, time);
    const counted = this.counted();
    if (this.phase === 'playing') {
      const stuck = counted.map(([id]) => ({ id, ...this.memberStatus(id) })).filter(member => member.waiting);
      if (stuck.length) {
        this.abandoned = !counted.some(([, member]) => member.connected);
        this.freeze(cause ?? stuck[0].reason ?? 'unknown', stuck);
      }
      // The ack only proves a member armed its start timer. A slow link (Seoul on 4G) can land it after the start
      // itself, which is harmless: the member still starts on time or catches up through drift correction. Waiting
      // until after the start keeps one slow member from restarting the room in a loop. The deadline counts from the
      // announcement: a link that slowed down since it was measured gets the same time however short the lead was.
      // Only for an older page: the others catch a late start up by themselves.
      else if (time >= this.ackBy) {
        const late = counted.filter(([, { v2, report }]) => !v2 && report.ackStartsAt !== this.startsAt);
        if (late.length) this.freeze('no-ack', late.map(([id]) => ({ id, ...this.memberStatus(id), reason: 'no-ack' })));
      }
    } else if (this.wantsPlay && this.duration !== null && counted.length &&
      counted.every(([, member]) => this.healthy(member, this.minBuffer, position, time) && this.aligned(member.report, position))) {
      this.phase = 'playing';
      this.patientUntil = null;
      this.startsAt = time + this.lead();
      this.ackBy = time + this.startDelay + 500;
    }
    return this.outcome(mark);
  }
}
