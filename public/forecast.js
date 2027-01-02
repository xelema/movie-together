// Whether this link will hold the film, known before it starts: what every segment weighs, what
// the last downloads really did, and playback simulated segment by segment.

// Longest silence still counted as the link's own slowness. Beyond it is an outage, which says
// nothing of the speed.
const SILENCE_MS = 1000;
const SLOT_MS = 5000, WINDOW_MS = 180_000;
const PRUDENT = 0.2;
const RECENT_MS = 10_000;
// Below this, a download is mostly the wait for its first byte: the sound of a few seconds on a
// distant server. It says nothing of what the link does with a picture.
const SMALL_BYTES = 500_000;
// What it takes to speak of a speed at all.
const ENOUGH_BYTES = 4_000_000, ENOUGH_MS = 5000;

// Bytes as they arrive, whoever asked for them: two downloads at once share one link. hls.js's
// own estimate only sees its loads, and takes what the reserve hands it for a very fast network.
export class LinkMeter {
  constructor(now = () => performance.now()) { this.now = now; this.slots = []; this.open = new Map(); this.at = null; this.idleAt = now(); }
  // `loaded`: what this download has received so far.
  progress(url, loaded) {
    const now = this.now(), gap = now - this.at, item = this.open.get(url) ?? { loaded: 0, first: null }, bytes = loaded - item.loaded;
    this.open.set(url, item);
    this.at = now;
    if (!(bytes > 0)) return;
    if (!item.loaded) { item.first = { bytes, gap }; item.loaded = loaded; return; }
    item.loaded = loaded;
    if (gap <= SILENCE_MS) this.add(now, bytes, gap);
    // Big enough for its first wait to count.
    if (item.first && loaded >= SMALL_BYTES) { if (item.first.gap <= SILENCE_MS) this.add(now, item.first.bytes, item.first.gap); item.first = null; }
  }
  add(now, bytes, gap) {
    const slot = this.slots[this.slots.length - 1];
    if (slot && now - slot.at < SLOT_MS) { slot.bytes += bytes; slot.ms += gap; }
    else this.slots.push({ at: now, bytes, ms: gap });
    while (now - this.slots[0].at > WINDOW_MS) this.slots.shift();
  }
  start(url) { if (!this.open.size) this.at = this.now(); this.open.set(url, { loaded: 0, first: null }); }
  stop(url) { if (this.open.delete(url) && !this.open.size) this.idleAt = this.now(); }
  get idleMs() { return this.open.size ? 0 : this.now() - this.idleAt; }
  // What a download under way has already brought.
  partial(url) { return this.open.get(url)?.loaded ?? 0; }

  // What the link does now: over its last seconds of use, whatever it did before.
  get recent() {
    let bytes = 0, ms = 0;
    for (let i = this.slots.length - 1; i >= 0 && ms < RECENT_MS; i--) { bytes += this.slots[i].bytes; ms += this.slots[i].ms; }
    return ms ? bytes / ms * 1000 : null;
  }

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

// When each segment would have arrived, in seconds from now, if the film started in `wait`
// seconds from `position`. `segments` are in the order they are needed, with `left` bytes still to
// come. `lanes` downloads at once share the link: the one that is needed first then arrives later
// than alone. `room` and `ahead` bound what can be held, bytes and seconds. `seen` is called in
// film order and stops everything by returning true.
function play({ segments, position, rate, room = Infinity, ahead = Infinity, lanes = 1 }, wait, seen) {
  const arrived = new Array(segments.length), active = [];
  let clock = 0, first = 0, held = 0, told = 0;
  const advance = until => {
    while (active.length) {
      const share = rate / active.length, next = active.reduce((a, b) => b.left < a.left ? b : a), amount = next.left, end = clock + amount / share;
      if (end > until) { for (const item of active) item.left -= (until - clock) * share; break; }
      for (const item of active) item.left -= amount;
      // The same bytes, to a hair: gone with it.
      for (let k = active.length - 1; k >= 0; k--) if (active[k] === next || active[k].left <= 0) { arrived[active[k].i] = end; active.splice(k, 1); }
      clock = end;
      if (until === Infinity) return;
    }
    if (until !== Infinity) clock = Math.max(clock, until);
  };
  const tell = () => { for (; told < segments.length && arrived[told] !== undefined; told++) if (seen(segments[told], arrived[told])) return true; return false; };
  for (let i = 0; i < segments.length; i++) {
    const { start, left, bytes } = segments[i];
    held += bytes;
    // The film played by then leaves its place. Two segments have theirs whatever they weigh.
    while (i - first >= 2 && held > room) held -= segments[first++].bytes;
    if (!left) arrived[i] = 0;
    else {
      while (active.length >= lanes) advance(Infinity);
      const gone = Math.max(start - ahead, first ? segments[first - 1].end : 0) - position;
      if (gone > 0 && wait + gone > clock) advance(wait + gone);
      active.push({ i, left });
    }
    if (tell()) return;
  }
  while (active.length) { advance(Infinity); if (tell()) return; }
}

// Where the film would first run short, in film time. Null when it goes to the end.
export function firstStop({ wait = 0, ...input }) {
  const { position, low } = input;
  let stop = null;
  play(input, wait, ({ start }, at) => {
    // A hair of slack: the same sums in another order differ by less.
    if (at <= wait + Math.max(0, start - low - position) + 0.001) return false;
    stop = Math.max(position, start - low);
    return true;
  });
  return stop;
}

const LONGEST_WAIT = 6 * 3600;
// How long the room waits anyway before it starts, until `start` seconds are there.
function beforeStart(input) {
  let least = 0;
  play(input, LONGEST_WAIT, (segment, at) => { if (segment.start >= input.position + (input.start ?? 0)) return true; least = Math.max(least, at); return false; });
  return least;
}

// `ready`, `wait` with the seconds to wait before starting, or `risk` with the film time of the
// stop that no wait avoids. A film already playing does not wait.
export function forecast(input, playing = false) {
  const least = playing ? 0 : beforeStart(input), at = firstStop({ ...input, wait: least });
  if (at === null) return { state: 'ready' };
  if (playing || firstStop({ ...input, wait: LONGEST_WAIT }) !== null) return { state: 'risk', at };
  let low = least, high = LONGEST_WAIT;
  while (high - low > 5) { const wait = (low + high) / 2; if (firstStop({ ...input, wait }) === null) high = wait; else low = wait; }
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
