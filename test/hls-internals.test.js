import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { loadHls } from './helpers/hls.js';

// The application replaces or reads these private parts of hls.js. Renamed by an upgrade, they
// would fail without a word: subtitles lost, timers left running, or loads given up again.
test('[F10] every private part of hls.js the application relies on is still there', () => {
  const Hls = loadHls(), { prototype } = Hls.DefaultConfig.loader;
  for (const method of ['loadprogress', 'readystatechange', 'loadtimeout', 'retry', 'abortInternal', 'load', 'abort', 'destroy']) {
    assert.equal(typeof prototype[method], 'function', `loader.${method}`);
  }
  const loader = new Hls.DefaultConfig.loader({});
  for (const field of ['requestTimeout', 'retryTimeout', 'loader', 'stats']) assert.ok(field in loader, `loader.${field}`);
  const hls = new Hls({}), subtitles = hls.subtitleTrackController;
  try {
    assert.equal(typeof subtitles.toggleTrackModes, 'function');
    assert.equal(typeof subtitles.onTextTracksChanged, 'function');
    for (const field of ['subtitlePollingInterval', 'tracksInGroup', 'currentTrack', 'subtitleDisplay', 'media', 'hls']) assert.ok(field in subtitles, `subtitles.${field}`);
    assert.ok('maxMaxBufferLength' in hls.config);
    assert.ok('nextAudioTrack' in hls);
  } finally { hls.destroy(); }
});

test('[F10] the page asks for the installed version of hls.js, so a cached older one is never used', async () => {
  const { version } = JSON.parse(await readFile(new URL('../node_modules/hls.js/package.json', import.meta.url), 'utf8'));
  for (const page of ['index.html', 'device-test.html']) {
    const html = await readFile(new URL(`../public/${page}`, import.meta.url), 'utf8');
    assert.deepEqual([...html.matchAll(/\/vendor\/hls\.js[^"]*/g)].map(match => match[0]), [`/vendor/hls.js?v=${version}`], page);
  }
  assert.equal(loadHls().version, version);
});
