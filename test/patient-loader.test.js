import test from 'node:test';
import assert from 'node:assert/strict';
import { HlsJsBackend, LoadWatch, hideSubtitleTracks, patientLoader } from '../public/backends.js';
import { INACTIVITY_MS } from '../public/reserve.js';
import { loadHls } from './helpers/hls.js';

// The real loader of hls.js over a scripted XMLHttpRequest.
const bench = t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests = [];
  class XMLHttpRequest {
    constructor() { this.readyState = 0; this.status = 0; requests.push(this); }
    open() { this.readyState = 1; } setRequestHeader() {} send() {}
    abort() { this.aborted = true; }
    headers() { this.status = 200; this.readyState = 2; this.onreadystatechange?.(); }
    progress(loaded) { this.readyState = 3; this.onreadystatechange?.(); this.onprogress?.({ loaded, total: 100, lengthComputable: true }); }
    end(status, bytes = 0) { this.status = status; this.response = bytes ? new ArrayBuffer(bytes) : null; this.readyState = 4; this.onreadystatechange?.(); }
  }
  const Hls = loadHls({ XMLHttpRequest });
  const retries = [], called = [];
  const watch = new LoadWatch((context, tries) => retries.push([context.url, tries]));
  const Loader = patientLoader(Hls.DefaultConfig.loader, watch);
  const callbacks = Object.fromEntries(['onSuccess', 'onError', 'onTimeout', 'onAbort'].map(name => [name, first => called.push([name, first])]));
  const load = url => {
    const loader = new Loader({});
    loader.load({ url, responseType: 'arraybuffer' }, { loadPolicy: { maxTimeToFirstByteMs: 10_000, maxLoadTimeMs: 600_000,
      errorRetry: { maxNumRetry: 1, retryDelayMs: 1000, maxRetryDelayMs: 8000 }, timeoutRetry: null } }, callbacks);
    return loader;
  };
  return { requests, called, retries, watch, load, tick: ms => t.mock.timers.tick(ms), last: () => requests[requests.length - 1] };
};

test('a server that cannot be reached is tried for ever, four seconds apart at most', t => {
  const { requests, called, load, tick, last, watch } = bench(t);
  load('segment');
  for (let i = 0; i < 60; i++) { last().end(i % 2 ? 502 : 0); tick(4000); }
  assert.equal(requests.length, 61);
  assert.deepEqual(called, []);
  assert.equal(watch.trouble, 'retrying');
  last().headers(); last().end(200, 100);
  assert.deepEqual(called.map(([name]) => name), ['onSuccess']);
  assert.equal(watch.trouble, null);
});

test('a big segment on a slow link is waited for, a silent one is asked for again', t => {
  const { requests, called, load, tick, last } = bench(t);
  load('segment');
  last().headers();
  for (let i = 1; i <= 20; i++) { tick(INACTIVITY_MS - 1); last().progress(i); }
  assert.equal(requests.length, 1);
  tick(INACTIVITY_MS); tick(0);
  assert.equal(requests.length, 2);
  assert.equal(requests[0].aborted, true);
  // Silent before the headers, then right after them.
  tick(10_000); tick(0);
  assert.equal(requests.length, 3);
  last().headers(); tick(INACTIVITY_MS); tick(0);
  assert.equal(requests.length, 4);
  assert.deepEqual(called, []);
});

test('an answer that says no goes through at once, and nothing is left running', t => {
  const { requests, called, load, tick, last, watch } = bench(t);
  load('gone');
  last().end(404);
  assert.equal(called[0][0], 'onError');
  assert.equal(called[0][1].code, 404);
  const aborted = load('slow');
  last().end(0);
  aborted.abort();
  const destroyed = load('slower');
  last().end(0);
  destroyed.destroy();
  assert.equal(watch.trouble, null);
  const sent = requests.length;
  tick(3600_000);
  assert.equal(requests.length, sent);
});

test('one file that keeps failing while others arrive is told from a lost network', t => {
  const { requests, load, tick, watch } = bench(t);
  load('broken');
  const mine = () => requests.filter(request => request !== other)[requests.length - 1 - (other ? 1 : 0)];
  let other = null;
  for (let i = 0; i < 12; i++) { mine().end(0); tick(4000); }
  assert.equal(watch.trouble, 'retrying');
  load('fine'); other = requests[requests.length - 1];
  other.headers(); other.end(200, 10);
  assert.equal(watch.trouble, 'stuck');
});

test('a file the server answers with an error, or that fails while the reserve fills, is told apart too', t => {
  const answered = bench(t);
  answered.load('broken');
  for (let i = 0; i < 9; i++) { answered.last().end(500); answered.tick(4000); }
  assert.equal(answered.watch.trouble, 'retrying');
  answered.last().end(500);
  assert.equal(answered.watch.trouble, 'stuck');
  const watch = new LoadWatch(), loader = {};
  for (let i = 1; i <= 12; i++) watch.retry(loader, { url: 'x' }, i);
  assert.equal(watch.trouble, 'retrying');
  watch.arrived();
  assert.equal(watch.trouble, 'stuck');
});

// The real hls.js again, with its subtitle controller: what the adapter replaces must hold.
test('no subtitle is loaded unless chosen, and a lost one leaves the film alone', t => {
  const Hls = loadHls();
  const saved = { window: globalThis.window, MutationObserver: globalThis.MutationObserver };
  let observed;
  globalThis.window = { Hls: class extends Hls { loadSource() {} attachMedia() {} } };
  globalThis.MutationObserver = class { constructor(callback) { observed = callback; } observe() {} disconnect() {} };
  t.after(() => { for (const key of Object.keys(saved)) saved[key] === undefined ? delete globalThis[key] : globalThis[key] = saved[key]; });
  const nodes = [{ src: 'x', track: { mode: 'disabled' } }, { src: 'x', track: { mode: 'showing' } }];
  const fatal = []; let lost = 0;
  const video = { currentTime: 30, readyState: 4, querySelectorAll: () => nodes };
  const backend = new HlsJsBackend(video, 'u', {}, { onFatal: message => fatal.push(message), onSubtitlesLost: () => lost++ });
  t.after(() => backend.destroy());
  observed();
  assert.deepEqual(nodes.map(node => node.track.mode), ['hidden', 'showing']);
  const controller = backend.hls.subtitleTrackController;
  controller.subtitlePollingInterval = setInterval(() => assert.fail('the polling timer was left running'), 1);
  let chosen = 0;
  controller.setSubtitleTrack = () => chosen++;
  controller.onTextTracksChanged();
  assert.equal(chosen, 0);
  const started = [];
  backend.hls.startLoad = at => started.push(at);
  for (const error of [{ details: 'subtitleTrackLoadError' }, { details: 'fragLoadError', frag: { type: 'subtitle' } }])
    backend.hls.trigger(Hls.Events.ERROR, { type: Hls.ErrorTypes.NETWORK_ERROR, fatal: true, error: new Error('404'), response: { code: 404 }, ...error });
  assert.deepEqual([started, fatal, lost], [[30, 30], [], 2]);
});

test('tracks already chosen keep their mode when the others are hidden', () => {
  const nodes = [{ track: { mode: 'disabled' } }, { track: { mode: 'showing' } }, {}];
  hideSubtitleTracks(nodes);
  assert.deepEqual(nodes.map(node => node.track?.mode), ['hidden', 'showing', undefined]);
});
