// Réserve hors MSE : une fenêtre du film autour de l'image, deux minutes derrière et huit
// devant, téléchargée à l'avance et remise à hls.js sans réseau quand il la réclame. Le tampon
// MSE plafonne vers 150 Mo (bien moins sur une TV), soit 40 s d'un film à 30 Mbit/s : un creux
// plus long coupait le film. La réserve se remplit aussi pendant les pauses. Un segment manquant
// que hls.js réclame passe toujours devant : la réserve se tait et lui laisse le lien.
const MB = 1024 ** 2;
const KINDS = ['main', 'audio'];
const RETRY_AFTER_ERROR_MS = 5000;
// Film kept ahead of the picture and behind it, and how many segments load at once.
export const AHEAD_SECONDS = 480;
const BEHIND_SECONDS = 120, PARALLEL = 2;
const NEXT_SECONDS = 15;
// Whatever the budget, the next two segments have a place: with less, a small MSE buffer runs
// dry between two of them.
const KEEP_AT_LEAST = 2;
// A download that says nothing for this long is stuck. A big segment on a slow link is only
// long: no limit applies to the whole of it, here or in the loader of backends.js.
export const INACTIVITY_MS = 15_000;
// On disk, the window alone is the limit, up to this much. What a browser grants is found out by
// writing (see disk-worker.js).
const DISK_BYTES = 3072 * MB;
// Init segments carry sn 'initSegment' and subtitles are tiny: neither is reserved.
const reserved = frag => KINDS.includes(frag?.type) && Number.isInteger(frag.sn);

// A TV gets little whatever it says, and one download at a time: LG advises under 250 MB for a
// whole page. No device goes without: one segment ahead is what fills a small MSE buffer in time.
export const reserveBudget = (memoryGb, mobile = false, tv = false) => tv ? (memoryGb < 2 ? 32 : 96) * MB
  : memoryGb === undefined ? (mobile ? 128 : 384) * MB
  : memoryGb >= 16 ? 1843 * MB : memoryGb >= 8 ? 768 * MB : memoryGb >= 4 ? 384 * MB : memoryGb >= 2 ? 96 * MB : 32 * MB;

const ready = entry => Boolean(entry && (entry.data || entry.onDisk));
const fileName = ({ type, level, sn }) => `${type}-${level}-${sn}`;

// `meter` is told of the bytes as they come (see forecast.js).
export const fetchBytes = (url, signal, meter) => new Promise((resolve, reject) => {
  const request = new XMLHttpRequest();
  let timer;
  const fail = (message, name = 'Error') => { clearTimeout(timer); meter?.stop(url); reject(Object.assign(new Error(message), { name })); };
  const arm = () => { clearTimeout(timer); timer = setTimeout(() => { fail('silent download'); request.abort(); }, INACTIVITY_MS); };
  request.open('GET', url);
  request.responseType = 'arraybuffer';
  request.onprogress = event => { arm(); meter?.progress(url, event.loaded); };
  request.onerror = () => fail('network error');
  request.onabort = () => fail('aborted', 'AbortError');
  request.onload = () => { clearTimeout(timer); meter?.stop(url); request.status >= 200 && request.status < 300 ? resolve(request.response) : fail(`HTTP ${request.status}`); };
  signal?.addEventListener('abort', () => request.abort(), { once: true });
  arm(); meter?.start(url); request.send();
});

export class Reserve {
  // `position` is where the picture is, in media time. `segmentBytes` is what a video segment of
  // this film can weigh, until one has been seen. `spent` counts what else uses the same budget.
  constructor({ fragments, fetch = fetchBytes, budget, ahead = AHEAD_SECONDS, behind = BEHIND_SECONDS, parallel = PARALLEL, maxParallel = PARALLEL,
    now = () => performance.now(), onArrival, current = () => null, position = () => this.anchors.main?.start ?? this.anchors.audio?.start ?? 0,
    segmentBytes = 0, spent = () => 0, spare = () => {} }) {
    Object.assign(this, { fragments, fetch, budget, ahead, behind, parallel, maxParallel, now, onArrival, current, position, spent, spare });
    // The segments hls.js received, whoever downloaded them, for the track it plays now.
    this.delivered = { main: new Set(), audio: new Set() };
    this.entries = new Map();
    this.anchors = {};
    this.heaviest = { main: segmentBytes, audio: 0 };
    this.urgent = 0;
    this.pausedUntil = 0;
    this.retryTimer = null;
    this.hits = 0; this.misses = 0;
    // Once a disk is there, memory only holds what is about to be needed and what is on its way.
    this.disk = null; this.writing = null;
  }

  useDisk(disk) { if (this.destroyed) return disk.close(); this.disk = disk; this.refill(); }
  get diskBytes() { let total = 0; for (const entry of this.entries.values()) if (entry.onDisk) total += entry.bytes; return total; }

  // A download under way takes its place at once: counted only when it lands, two segments of
  // 35 MB used to come on top of the budget.
  get bytes() { let total = this.spent(); for (const entry of this.entries.values()) total += entry.data || entry.reading ? entry.bytes : entry.onDisk ? 0 : this.heaviest[entry.frag.type]; return total; }

  has(url) { return ready(this.entries.get(url)); }
  // Bytes the whole window may weigh. Segments too heavy to go through the memory never reach the disk.
  get room() { return this.disk && !this.disk.broken && this.budget >= 2 * this.heaviest.main ? DISK_BYTES : this.budget - this.spent(); }
  // Resting after a failure: nothing comes, and more will.
  get resting() { return this.now() < this.pausedUntil; }

  // Seconds ready in a row after what hls.js last asked for, on the video track.
  get seconds() {
    const anchor = this.anchors.main, list = anchor && this.fragments('main', anchor.level);
    let total = 0;
    for (let i = (anchor?.sn ?? 0) - (list?.[0]?.sn ?? 0) + 1; list && i < list.length; i++) {
      if (!ready(this.entries.get(list[i].url))) break;
      total += list[i].duration;
    }
    return total;
  }

  // Media time up to which every track goes on from `end` with ready segments alone. A missing
  // one stops it there, and so does the one hls.js is loading itself: it is in neither place yet.
  // Sound and picture are not cut at the same places: `end` often falls inside a segment of one of
  // them that hls.js has whole, and that may have left the reserve since.
  coverage(end) {
    let until = Infinity;
    for (const type of KINDS) {
      const anchor = this.anchors[type], list = anchor && this.fragments(type, anchor.level);
      if (!list?.length) continue;
      // Another language was just chosen: what is held of the last one covers nothing.
      if (![null, anchor.level].includes(this.current(type))) return end;
      let cursor = end;
      let i = list.findIndex(frag => frag.start + frag.duration > end + 0.1);
      for (; i >= 0 && i < list.length && list[i].start <= cursor + 0.1 && (ready(this.entries.get(list[i].url)) || this.handedOver(list[i], anchor)); i++) cursor = list[i].start + list[i].duration;
      until = Math.min(until, cursor);
    }
    return until === Infinity ? end : until;
  }

  handedOver({ url, sn }, anchor) { return sn <= anchor.sn && this.delivered[anchor.type].has(url); }

  // hls.js wants this fragment now: what the reserve holds of it (ready or still downloading),
  // or null when hls.js must fetch it itself. It stays in the window: the viewer may come back.
  take(frag) {
    if (!reserved(frag)) return null;
    // Another language: hls.js throws away what it had of the last one.
    if (this.anchors[frag.type]?.level !== frag.level) this.delivered[frag.type].clear();
    // It asks for it: it does not have it any more.
    this.delivered[frag.type].delete(frag.url);
    this.anchors[frag.type] = frag;
    const entry = this.entries.get(frag.url) ?? null;
    if (!entry) { this.misses++; this.trim(); return null; }
    this.hits++; entry.given = false;
    if (!entry.data && entry.onDisk && !entry.reading) this.recall(entry);
    this.refill();
    return entry;
  }

  // What hls.js fetched itself is part of the window too.
  keep(frag, data) {
    if (this.destroyed || !reserved(frag) || this.entries.has(frag.url)) return;
    const { url, sn, level, start, duration, type } = frag;
    const entry = { frag: { url, sn, level, start, duration, type }, bytes: data.byteLength, data, given: true, abort: null, timing: { start: this.now(), first: this.now(), end: this.now() } };
    entry.promise = Promise.resolve(entry);
    this.weigh(type, data.byteLength);
    this.entries.set(url, entry);
    this.trim();
  }

  pace({ ahead = AHEAD_SECONDS, parallel = this.maxParallel }) { Object.assign(this, { ahead, parallel }); this.refill(); }

  // Wraps a load hls.js runs itself: the reserve stays quiet until it lands, and gives the link
  // back at once. A few kilobytes of sound are not worth throwing away half a picture segment.
  urgentLoad(frag) {
    this.urgent++;
    if (frag?.type === 'main') for (const entry of [...this.entries.values()]) if (!ready(entry) && entry.frag.url !== frag.url) entry.abort?.();
    let done = false;
    return () => { if (done) return; done = true; this.urgent--; this.refill(); };
  }

  weigh(type, bytes) { if (bytes > this.heaviest[type]) this.heaviest[type] = bytes; }

  wanted(frag) {
    const anchor = this.anchors[frag.type];
    return Boolean(anchor) && frag.level === anchor.level && frag.start + frag.duration > this.position() - this.behind && frag.start < this.until(anchor);
  }
  // The end of the window. Never before the segment that follows what hls.js asked for: on a
  // distant link, it is the one that keeps it busy.
  until(anchor) { return Math.max(this.position() + this.ahead, anchor.start + Math.min(this.ahead, NEXT_SECONDS)); }

  // Out of the window, or over the budget: the past goes first, then what hls.js has already been
  // given, the oldest first, then the farthest film to come. `room` is what is about to be added.
  trim(room = 0) {
    for (const [url, entry] of this.entries) if (!this.wanted(entry.frag)) {
      // The language just left is worth keeping: its listener may come back to it.
      const { type, level } = entry.frag;
      if (type === 'audio' && entry.data && level !== this.anchors.audio?.level) this.spare(entry.frag, entry.data);
      this.drop(url, entry);
    }
    if (this.disk && !this.disk.broken) {
      // Memory empties by itself as the disk takes what it holds: nothing is thrown away for it.
      if (this.bytes + room > this.budget) return false;
      if (this.diskBytes + room <= DISK_BYTES) return true;
    } else if (this.bytes + room <= this.budget) return true;
    const fits = () => this.bytes + room <= this.budget && this.diskBytes + room <= DISK_BYTES;
    const position = this.position(), all = [...this.entries.values()].sort((a, b) => a.frag.start - b.frag.start);
    // Held twice, here and in the buffer of hls.js. One still on its way is what hls.js waits for.
    const past = all.filter(({ frag }) => frag.start + frag.duration <= position), given = all.filter(entry => !past.includes(entry) && entry.data && !this.after(entry.frag));
    for (const entry of [...past, ...given]) { this.drop(entry.frag.url, entry); if (fits()) return true; }
    if (room) return false;
    const coming = all.filter(({ frag }) => frag.type === 'main' && this.after(frag));
    while (coming.length > KEEP_AT_LEAST && this.bytes > this.budget) { const entry = coming.pop(); this.drop(entry.frag.url, entry); }
    return this.bytes <= this.budget;
  }
  drop(url, entry) { this.entries.delete(url); entry.abort?.(); if (entry.onDisk) this.disk?.remove(fileName(entry.frag)); }

  // The next two picture segments and what is on its way stay in memory: a write can take two
  // seconds on a busy disk, and hls.js must never wait for one. The rest goes to the disk, one
  // segment at a time, and what comes near is read back before it is asked for. With segments so
  // heavy that two of them fill the memory, one: nothing else could be downloaded. Sound
  // weighs next to nothing in most films and stays at hand for a change of language.
  get kept() { return this.budget < 4 * this.heaviest.main ? 1 : KEEP_AT_LEAST; }
  near({ frag, given }) { const sn = this.anchors[frag.type]?.sn ?? 0; return frag.sn > sn ? frag.sn <= sn + this.kept : frag.sn === sn && !given; }
  // hls.js has its copy: ours may go to the disk.
  handed(entry) { entry.given = true; this.settleDisk(); }
  settleDisk() {
    if (!this.disk) return;
    for (const entry of this.entries.values()) {
      if (entry.onDisk && !entry.data && !entry.reading && this.near(entry)) this.recall(entry).catch(() => {});
      else if (entry.onDisk && entry.data && !entry.reading && !this.near(entry)) entry.data = null;
    }
    if (this.writing || this.disk.broken) return;
    let sound = 0;
    for (const { data, bytes, frag } of this.entries.values()) if (data && frag.type === 'audio') sound += bytes;
    const loud = sound > this.budget / 8;
    const entry = [...this.entries.values()].find(entry => entry.data && !entry.onDisk && !this.near(entry) && (entry.frag.type === 'main' || loud));
    if (!entry) return;
    this.writing = this.disk.put(fileName(entry.frag), entry.data.slice(0)).then(() => {
      // Dropped meanwhile, its file has to go too.
      if (this.entries.get(entry.frag.url) !== entry) return this.disk.remove(fileName(entry.frag));
      entry.onDisk = true;
    }, () => {}).then(() => { this.writing = null; this.refill(); });
  }
  recall(entry) {
    entry.reading = true;
    entry.promise = this.disk.get(fileName(entry.frag)).then(data => { Object.assign(entry, { data, reading: false }); this.trim(); return entry; },
      error => {
        entry.reading = false;
        // One that cannot be read back says the same of all the others.
        for (const [url, other] of this.entries) if (other.onDisk && !other.data && !other.reading) this.entries.delete(url);
        this.refill();
        throw error;
      });
    entry.promise.catch(() => {});
    return entry.promise;
  }

  next(kinds = KINDS) {
    let best = null;
    const position = this.position();
    for (const type of kinds) {
      const anchor = this.anchors[type], list = anchor && this.fragments(type, anchor.level);
      if (!list?.length) continue;
      for (let i = anchor.sn - list[0].sn + 1; i < list.length; i++) {
        const frag = list[i];
        if (frag.start >= this.until(anchor)) break;
        // The past is kept when it goes by, never fetched.
        if (this.entries.has(frag.url) || frag.start + frag.duration <= position) continue;
        if (!best || frag.start < best.start) best = frag;
        break;
      }
    }
    return best;
  }

  // Beyond what hls.js last asked for.
  after({ type, sn }) { return sn > (this.anchors[type]?.sn ?? Infinity); }
  // How many segments of a track are held or on their way there.
  coming(type) { return [...this.entries.values()].filter(({ frag }) => frag.type === type && this.after(frag)).length; }

  refill() {
    if (this.destroyed) return;
    this.trim();
    this.settleDisk();
    if (this.urgent || this.now() < this.pausedUntil) return;
    let inflight = 0;
    for (const entry of this.entries.values()) if (!ready(entry)) inflight++;
    while (inflight < this.parallel) {
      let frag = this.next();
      if (!frag) return;
      if (!this.trim(this.heaviest[frag.type])) {
        // Two of each have their place. Sound that has them leaves the turn to the picture.
        if (frag.type !== 'main' && this.coming(frag.type) >= KEEP_AT_LEAST) frag = this.next(['main']);
        if (!frag || this.coming(frag.type) >= KEEP_AT_LEAST) return;
      }
      this.start(frag);
      inflight++;
    }
  }

  start(frag) {
    const { url, sn, level, start, duration, type } = frag;
    const controller = new AbortController();
    const entry = { frag: { url, sn, level, start, duration, type }, bytes: 0, data: null,
      timing: { start: this.now() }, abort: () => controller.abort() };
    entry.promise = this.fetch(url, controller.signal).then(data => {
      Object.assign(entry, { data, bytes: data.byteLength, abort: null });
      entry.timing.first = entry.timing.end = this.now();
      this.weigh(type, data.byteLength);
      this.onArrival?.();
      return entry;
    });
    entry.promise.catch(error => {
      if (this.entries.get(url) === entry) this.entries.delete(url);
      if (error?.name !== 'AbortError') {
        this.pausedUntil = this.now() + RETRY_AFTER_ERROR_MS;
        clearTimeout(this.retryTimer);
        if (!this.destroyed) {
          this.retryTimer = setTimeout(() => { this.retryTimer = null; this.pausedUntil = 0; this.refill(); }, RETRY_AFTER_ERROR_MS);
          this.retryTimer.unref?.();
        }
      }
    }).finally(() => this.refill());
    this.entries.set(url, entry);
  }

  destroy() {
    this.destroyed = true;
    clearTimeout(this.retryTimer); this.retryTimer = null;
    for (const entry of this.entries.values()) entry.abort?.();
    this.entries.clear();
    this.disk?.close();
  }
}

// hls.js fragment loader backed by the reserve. Fragments the reserve does not
// hold go to the stock loader, flagged urgent.
export function reserveLoader(Base, reserve, onTake) {
  return class ReserveLoader extends Base {
    load(context, config, callbacks) {
      if (this.stats) this.stats.aborted = false;
      this.activeEntry = null; this.served = null; this.release = null;
      const frag = context.frag;
      const whole = !context.rangeEnd;
      const entry = whole && reserved(frag) ? reserve.take(frag) : null;
      if (whole && reserved(frag)) onTake?.(frag, entry);
      if (!entry) return this.direct(context, config, callbacks);
      this.context = context; this.served = callbacks; this.activeEntry = entry;
      // A download still on its way is waited for. It fails by itself if it goes silent, and
      // the loader underneath then takes over.
      entry.promise.then(ready => {
        if (this.activeEntry === entry) this.activeEntry = null;
        if (this.served !== callbacks || this.stats.aborted) return;
        this.served = null;
        Object.assign(this.stats.loading, ready.timing);
        this.stats.loaded = this.stats.total = ready.bytes;
        reserve.delivered[frag.type].add(frag.url);
        // A copy: hls.js empties the buffer it is given.
        const data = ready.data.slice(0);
        reserve.handed(ready);
        callbacks.onSuccess({ url: context.url, data, code: 200 }, this.stats, context, null);
      }, () => {
        if (this.activeEntry === entry) this.activeEntry = null;
        if (this.served !== callbacks || this.stats.aborted) return;
        this.served = null;
        this.direct(context, config, callbacks);
      });
    }

    direct(context, config, callbacks) {
      if (context.rangeEnd || !reserved(context.frag)) return super.load(context, config, callbacks);
      const done = reserve.urgentLoad(context.frag);
      const wrap = name => callbacks[name] && ((...args) => { done(); return callbacks[name](...args); });
      this.release = done;
      super.load(context, config, { ...callbacks, onSuccess: (response, ...rest) => {
        if (response?.data?.byteLength) reserve.keep(context.frag, response.data.slice(0));
        reserve.delivered[context.frag.type].add(context.frag.url);
        done(); return callbacks.onSuccess?.(response, ...rest);
      }, onError: wrap('onError'), onTimeout: wrap('onTimeout'), onAbort: wrap('onAbort') });
    }

    abort() {
      this.release?.(); this.release = null;
      const entry = this.activeEntry; this.activeEntry = null;
      if (!this.served) {
        entry?.abort?.();
        return super.abort();
      }
      const callbacks = this.served; this.served = null;
      this.stats.aborted = true;
      entry?.abort?.();
      callbacks.onAbort?.(this.stats, this.context, null);
    }

    destroy() {
      this.release?.(); this.release = null;
      const entry = this.activeEntry; this.activeEntry = null;
      this.served = null;
      if (this.stats) this.stats.aborted = true;
      entry?.abort?.();
      super.destroy();
    }
  };
}
