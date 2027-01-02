import test from 'node:test';
import assert from 'node:assert/strict';
import { SideTracks, parsePlaylist, sideLoader } from '../public/side-tracks.js';

const bytes = text => new TextEncoder().encode(text).buffer;
const playlist = count => `#EXTM3U\n#EXT-X-MAP:URI="init_2.mp4"\n${Array.from({ length: count }, (_, i) => `#EXTINF:4.000,\nsegment_2_${i}.m4s`).join('\n')}\n#EXT-X-ENDLIST\n`;
const LIST = 'http://h/media/m/stream_2.m3u8';

test('a playlist gives its init segment and where each segment starts', () => {
  const { init, segments } = parsePlaylist(playlist(3).replaceAll('\n', '\r\n'), LIST);
  assert.equal(init, 'http://h/media/m/init_2.mp4');
  assert.deepEqual(segments[2], { url: 'http://h/media/m/segment_2_2.m4s', start: 8, duration: 4 });
});

test('the other languages are kept around the picture, one file at a time, when the link is free', async t => {
  const asked = [];
  let position = 0, idle = false, clock = 0, fail = false;
  const side = new SideTracks({ tracks: () => [LIST], position: () => position, ahead: 120, idle: () => idle, now: () => clock,
    fetch: async url => { asked.push(url.split('/').pop()); if (fail) throw new Error('down'); return bytes(url.endsWith('m3u8') ? playlist(200) : url); } });
  t.after(() => side.destroy());
  await side.tick(); assert.deepEqual(asked, []);
  idle = true; await side.tick(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(asked.slice(0, 4), ['stream_2.m3u8', 'init_2.mp4', 'segment_2_0.m4s', 'segment_2_1.m4s']);
  assert.equal(asked.length, 2 + 30);
  // The picture moved on: what is far behind goes, the playlist and the init segment stay.
  position = 400; asked.length = 0; await side.tick(); await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(side.read('http://h/media/m/segment_2_0.m4s'), null);
  assert.ok(side.read(LIST)); assert.ok(side.read('http://h/media/m/init_2.mp4')); assert.ok(side.read('http://h/media/m/segment_2_100.m4s'));
  // What is handed over can be emptied by the engine.
  assert.notEqual(side.read(LIST), side.read(LIST));
  position = 800 - 10; fail = true; await side.tick(); asked.length = 0;
  await side.tick(); assert.deepEqual(asked, []);
  clock = 5000; fail = false; await side.tick(); assert.ok(asked.length > 0);
});

test('what is behind is let go even when the link is busy, and the rest stays within its share', async t => {
  let position = 0, idle = true;
  const side = new SideTracks({ tracks: () => [LIST], position: () => position, idle: () => idle, now: () => 0, most: 10_000,
    fetch: async url => url.endsWith('m3u8') ? bytes(playlist(200)) : new ArrayBuffer(1000) });
  t.after(() => side.destroy());
  await side.tick(); await new Promise(resolve => setTimeout(resolve, 20));
  const full = side.bytes;
  assert.ok(full >= 10_000 && full < 11_000, `${full}`);
  idle = false; position = 400; await side.tick();
  assert.ok(side.bytes < full - 1000, `${side.bytes}`);
});

test('a loader answers from there, and goes to the network for the rest', async () => {
  const calls = [];
  class Stock { constructor() { this.stats = { loading: {}, loaded: 0, total: 0 }; } load(context) { calls.push(context.url); } abort() {} destroy() { this.stats = null; } }
  const Loader = sideLoader(Stock, () => ({ read: url => url === 'kept' ? bytes('#EXTM3U') : null }));
  const ask = (context, loader = new Loader()) => { const got = []; loader.load(context, {}, { onSuccess: response => got.push(response.data) }); return { loader, got }; };
  const text = ask({ url: 'kept', responseType: 'text' }), missing = ask({ url: 'other' }), binary = ask({ url: 'kept', responseType: 'arraybuffer' });
  const aborted = ask({ url: 'kept' }); aborted.loader.abort();
  const gone = ask({ url: 'kept' }); gone.loader.destroy();
  await Promise.resolve(); await Promise.resolve();
  assert.deepEqual(text.got, ['#EXTM3U']); assert.equal(binary.got[0].byteLength, 7);
  assert.deepEqual([missing.got, aborted.got, gone.got], [[], [], []]);
  assert.deepEqual(calls, ['other']);
});
