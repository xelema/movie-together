// Whether this link will hold the film, known before it starts: what every segment weighs, what
// the last downloads really did, and playback simulated segment by segment.

// Longest silence still counted as the link's own slowness. Beyond it is an outage, which says
// nothing of the speed.
const SILENCE_MS = 1000;
const SLOT_MS = 5000, WINDOW_MS = 180_000;
const PRUDENT = 0.2;
// What it takes to speak of a speed at all.
const ENOUGH_BYTES = 4_000_000, ENOUGH_MS = 5000;

// Bytes as they arrive, whoever asked for them: two downloads at once share one link. hls.js's
// own estimate only sees its loads, and takes what the reserve hands it for a very fast network.
export class LinkMeter {
  constructor(now = () => performance.now()) { this.now = now; this.slots = []; this.open = new Map(); this.at = null; this.idleAt = now(); }
  // `loaded`: what this download has received so far.
  progress(url, loaded) {
    const before = this.open.get(url) ?? 0, now = this.now();
    this.open.set(url, loaded);
    const gap = now - this.at;
    this.at = now;
    if (!(loaded > before) || gap > SILENCE_MS) return;
    const slot = this.slots[this.slots.length - 1];
    if (slot && now - slot.at < SLOT_MS) { slot.bytes += loaded - before; slot.ms += gap; }
    else this.slots.push({ at: now, bytes: loaded - before, ms: gap });
    while (now - this.slots[0].at > WINDOW_MS) this.slots.shift();
  }
  start(url) { if (!this.open.size) this.at = this.now(); this.open.set(url, 0); }
  stop(url) { if (this.open.delete(url) && !this.open.size) this.idleAt = this.now(); }
  get idleMs() { return this.open.size ? 0 : this.now() - this.idleAt; }
  // What a download under way has already brought.
  partial(url) { return this.open.get(url) ?? 0; }

  // Bytes per second the link did at least, four fifths of the time it was in use.
  get rate() {
    const now = this.now(), slots = this.slots.filter(slot => now - slot.at <= WINDOW_MS);
    const total = slots.reduce((sum, { bytes, ms }) => ({ bytes: sum.bytes + bytes, ms: sum.ms + ms }), { bytes: 0, ms: 0 });
    if (total.bytes < ENOUGH_BYTES && total.ms < ENOUGH_MS) return null;
    const sorted = slots.map(({ bytes, ms }) => ({ speed: bytes / Math.max(ms, 1) * 1000, ms: Math.max(ms, 1) })).sort((a, b) => a.speed - b.speed);
    let left = sorted.reduce((sum, { ms }) => sum + ms, 0) * PRUDENT;
    for (const { speed, ms } of sorted) { left -= ms; if (left <= 0) return speed; }
    return sorted[sorted.length - 1]?.speed ?? null;
  }
}

// Where the film would first run short, in film time, if it started in `wait` seconds from
// `position`. Null when it goes to the end. `segments` are in the order they are needed, with
// `left` bytes still to come. `room` and `ahead` bound what can be held: bytes, seconds.
export function firstStop({ segments, position, rate, low, room = Infinity, ahead = Infinity, wait = 0 }) {
  let clock = 0, first = 0, held = 0;
  for (let i = 0; i < segments.length; i++) {
    const { start, left, bytes } = segments[i];
    held += bytes;
    // The film played by then leaves its place. Two segments have theirs whatever they weigh.
    while (i - first >= 2 && held > room) held -= segments[first++].bytes;
    if (!left) continue;
    const gone = Math.max(start - ahead, first ? segments[first - 1].end : 0) - position;
    clock = Math.max(clock, gone > 0 ? wait + gone : 0) + left / rate;
    // The same sums in another order differ by a hair.
    if (clock > wait + Math.max(0, start - low - position) + 0.001) return Math.max(position, start - low);
  }
  return null;
}

// How long the room waits anyway before it starts, until `start` seconds are there.
const beforeStart = ({ segments, position, rate, start = 0 }) =>
  segments.reduce((sum, segment) => segment.start < position + start ? sum + segment.left : sum, 0) / rate;

// `ready`, `wait` with the seconds to wait before starting, or `risk` with the film time of the
// stop that no wait avoids. A film already playing does not wait.
const LONGEST_WAIT = 6 * 3600;
export function forecast(input, playing = false) {
  const least = playing ? 0 : beforeStart(input), at = firstStop({ ...input, wait: least });
  if (at === null) return { state: 'ready' };
  if (playing || firstStop({ ...input, wait: LONGEST_WAIT }) !== null) return { state: 'risk', at };
  let low = least, high = LONGEST_WAIT;
  while (high - low > 1) { const wait = (low + high) / 2; if (firstStop({ ...input, wait }) === null) high = wait; else low = wait; }
  return { state: 'wait', seconds: Math.ceil(high), at };
}

// After a shortage, the film waits for enough not to stop again at once, and never for more than
// this much film in hand.
export const RESUME_MAX = 90;
const RESUME_FOR = 300;
// `lead`: film in hand, in seconds. `full`: nothing more can be held, waiting brings nothing.
export function worthWaiting(input, { lead, full }) {
  if (full || lead >= RESUME_MAX) return false;
  const at = firstStop({ ...input, wait: beforeStart(input) });
  return at !== null && at - input.position < RESUME_FOR;
}
