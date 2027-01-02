// The languages nobody listens to or reads, kept next to the one that plays. Changing language needs the
// playlist of the new track, its init segment, then its first segment: three round trips, and
// a silence on a distant link. A whole track weighs about one percent of the picture, so the
// next minutes of each are downloaded ahead, one file at a time, once the film itself is safe.
import { fetchBytes } from './reserve.js';

// Film kept behind and ahead of the picture, in seconds: the window of the reserve.
const BEHIND = 120, AHEAD = 480;
const EVERY_MS = 500, RETRY_MS = 5000;
const absolute = url => new URL(url, globalThis.location?.href).href;

export function parsePlaylist(text, base) {
  const segments = [];
  let init = null, duration = 0, at = 0;
  for (const line of text.split('\n').map(value => value.trim())) {
    if (line.startsWith('#EXT-X-MAP')) init = new URL(/URI="([^"]+)"/.exec(line)[1], base).href;
    else if (line.startsWith('#EXTINF:')) duration = parseFloat(line.slice(8));
    else if (line && !line.startsWith('#')) { segments.push({ url: new URL(line, base).href, start: at, duration }); at += duration; }
  }
  return { init, segments };
}

export class SideTracks {
  // `tracks` lists the playlists worth keeping, `position` is where the picture is in media
  // time, `idle` says whether the link has nothing better to do, `most` how many bytes they may take.
  constructor({ tracks, position, idle, ahead = AHEAD, most = Infinity, fetch = fetchBytes, now = () => performance.now() }) {
    Object.assign(this, { tracks, position, idle, ahead, most, fetch, now });
    this.files = new Map(); this.known = new Map(); this.spared = new Map();
    this.pausedUntil = 0; this.loading = null;
    this.timer = setInterval(() => this.tick(), EVERY_MS);
    this.timer.unref?.();
  }
  get bytes() { let total = 0; for (const data of this.files.values()) total += data.byteLength; return total; }

  wanted(tracks = this.tracks().map(absolute)) {
    const position = this.position();
    return tracks.flatMap(url => {
      const list = this.known.get(url);
      if (!list) return [{ url }];
      return [...list.init ? [{ url: list.init }] : [], ...list.segments.filter(({ start, duration }) =>
        start + duration > position - BEHIND && start < position + this.ahead)];
    });
  }

  async tick() {
    const wanted = this.wanted();
    // The language just chosen has left `tracks`: what is held of it stays until the reserve took it.
    const keep = new Set([...this.wanted([...this.known.keys()]).map(({ url }) => url), ...wanted.map(({ url }) => url), ...this.known.keys()]);
    const position = this.position();
    for (const [url, { start, duration }] of this.spared) if (this.files.has(url) && start + duration > position - BEHIND && start < position + this.ahead) keep.add(url); else this.spared.delete(url);
    for (const url of this.files.keys()) if (!keep.has(url)) this.files.delete(url);
    // What is behind goes whatever the link does: it takes the place of the film itself.
    if (this.loading || this.now() < this.pausedUntil || !this.idle() || this.bytes >= this.most) return;
    // The nearest film first, across the tracks.
    const next = wanted.filter(({ url }) => !this.files.has(url)).sort((a, b) => (a.start ?? -1) - (b.start ?? -1))[0];
    if (!next) return;
    const controller = this.loading = new AbortController();
    try {
      const data = await this.fetch(next.url, controller.signal);
      if (this.destroyed) return;
      this.files.set(next.url, data);
      if (!this.known.has(next.url) && next.start === undefined && /\.m3u8$/.test(next.url)) this.known.set(next.url, parsePlaylist(new TextDecoder().decode(data), next.url));
    } catch { this.pausedUntil = this.now() + RETRY_MS; }
    finally { this.loading = null; }
    if (!this.destroyed) this.tick();
  }

  // For the reserve, which keeps what it takes: no copy stays here.
  take(url) { const key = absolute(url), data = this.files.get(key) ?? null; this.files.delete(key); return data; }
  give({ url, start, duration }, data) { const key = absolute(url); if (!this.files.has(key) && this.bytes + data.byteLength <= this.most) { this.files.set(key, data); this.spared.set(key, { start, duration }); } }
  // A copy: hls.js empties the buffer it is given.
  read(url) { return this.files.get(absolute(url))?.slice(0) ?? null; }
  destroy() { this.destroyed = true; clearInterval(this.timer); this.loading?.abort(); this.files.clear(); }
}

// A loader that answers from there when it can.
export const sideLoader = (Base, side) => class SideLoader extends Base {
  load(context, config, callbacks) {
    const data = context.rangeEnd ? null : side()?.read(context.url);
    if (!data) return super.load(context, config, callbacks);
    const { stats } = this, now = performance.now();
    this.pending = callbacks;
    Promise.resolve().then(() => {
      if (this.pending !== callbacks || !this.stats) return;
      this.pending = null;
      Object.assign(stats.loading, { start: now, first: now, end: now });
      stats.loaded = stats.total = data.byteLength;
      callbacks.onSuccess({ url: context.url, data: context.responseType === 'arraybuffer' ? data : new TextDecoder().decode(data), code: 200 }, stats, context, null);
    });
  }
  abort() { this.pending = null; super.abort(); }
  destroy() { this.pending = null; super.destroy(); }
};
