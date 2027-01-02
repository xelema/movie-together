import { describe, expect, measure, playing, sleep, test } from '../helpers/bench.js';

// Lot 3: what a television must never be asked for, and what it can do measured on the spot.
const WEB0S = 'Mozilla/5.0 (Web0S; Linux/SmartTV) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/108.0.5359.211 Safari/537.36 WebAppManager';

test('[F15] an LG TV announcing a standard screen plays an HDR film on its own pipeline, one video, its own sound', async ({ evening }) => {
  const bench = await evening({ film: 'hdr', names: [], play: false, room: { webcam: true } });
  const pc = await bench.join('PC'), tv = await bench.join('TV', { context: { userAgent: WEB0S } });
  for (const viewer of bench.viewers) await viewer.page.waitForFunction(() => window.player?.activated && window.player.state);
  await pc.command('play');
  expect(await playing(bench.viewers)).not.toBeNull();
  // The other viewer turns a camera on, and the remote is used: both used to cost the TV.
  await pc.page.evaluate(() => document.querySelector('#webcam-toggle').click());
  await tv.page.locator('#screen').press('ArrowUp');
  await expect(tv.page.locator('#webcam-placeholder')).toHaveText('PC', { timeout: 10_000 });
  await sleep(8000);
  // The subtitle timing tool of the administrator keeps an empty tag in the page: what counts is
  // what asks for a decoder.
  const seen = viewer => viewer.page.evaluate(() => ({ canvases: document.querySelectorAll('canvas').length, graph: window.audioBoost.armed,
    videos: [...document.querySelectorAll('video')].filter(video => video.currentSrc || video.srcObject).length, screen: matchMedia('(dynamic-range: high)').matches ? 'high' : 'standard', camera: !document.querySelector('#webcam-toggle').hidden }));
  const on = { tv: await seen(tv), pc: await seen(pc) };
  measure(`écran annoncé ${on.tv.screen} : TV ${on.tv.canvases} canvas, graphe audio ${on.tv.graph ? 'oui' : 'non'}, ${on.tv.videos} vidéo (PC : ${on.pc.canvases} canvas, ${on.pc.videos} vidéos)`);
  expect(on.tv).toEqual({ canvases: 0, graph: false, videos: 1, screen: 'standard', camera: false });
  // The same film on the same kind of screen does go through the shader elsewhere: the test sees what it says.
  expect(on.pc.canvases).toBeGreaterThan(0);
  expect(await playing(bench.viewers, { seconds: 3 })).not.toBeNull();
});

test('[F16] @both the device test runs to its end and fills the journal of the séance', async ({ evening, browserName }) => {
  test.setTimeout(420_000);
  const { viewers: [viewer], room } = await evening({ film: 'heavy', names: ['A'], play: false });
  await viewer.page.waitForFunction(() => window.player?.memberId);
  const memberId = (await viewer.state()).memberId, posted = [];
  viewer.page.on('request', request => { if (request.url().endsWith('/telemetry') && request.method() === 'POST') posted.push(...request.postDataJSON().events); });
  await viewer.page.goto(`${viewer.relay.origin}/device-test.html#room=${room.id}&member=${memberId}`);
  await expect(viewer.page.locator('#run')).toBeFocused();
  // The OK button of a remote is Enter.
  await viewer.page.keyboard.press('Enter');
  await expect(viewer.page.locator('body')).toHaveAttribute('data-done', 'run', { timeout: 300_000 });
  await expect.poll(() => posted.find(event => event.type === 'device-test')).toBeTruthy();
  const result = posted.find(event => event.type === 'device-test');
  measure(`quota ${Math.round(result.quota?.bytes / 1e6)} Mo${result.quota?.refused ? '' : ' au moins'}, vitesse 1,04 → ${result.speed?.['1.04']}, déplacement ${result.seekMs?.join('/')} ms, lien ${result.link?.mbit} Mbit/s`);
  for (const key of Object.keys(result)) expect(key, String(result[key])).not.toMatch(/^error/);
  expect(result.identity.codec).toMatch(/^avc1/);
  expect(result.quota.bytes).toBeGreaterThan(30e6);
  expect(result.speed['1.04']).toBeGreaterThan(1.02);
  expect(result.seekMs).toHaveLength(5); expect(result.playMs).toHaveLength(5);
  expect(result.link.mbit).toBeGreaterThan(1);
  if (browserName !== 'chromium') return;
  // The optional steps, and what is left behind when the page is killed by one of them.
  await viewer.page.locator('#run-risky').click();
  await expect(viewer.page.locator('body')).toHaveAttribute('data-done', 'run-risky', { timeout: 120_000 });
  await viewer.page.evaluate(() => localStorage.setItem('deviceTestStep', 'mémoire 320 MB'));
  await viewer.page.reload();
  await expect(viewer.page.locator('#results')).toContainText('mémoire 320 MB');
});

test('[F17] a device deaf to playback speed is found out, and corrected without it', async ({ evening }) => {
  // The setter answers like LG's documentation says its TVs do: accepted, without effect.
  const { viewers: [a, b] } = await evening({ names: ['A'], ahead: 30 }).then(async bench => {
    await bench.join('B', { init: () => {
      let asked = 1;
      Object.defineProperty(HTMLMediaElement.prototype, 'playbackRate', { get: () => asked, set: value => { asked = value; } });
    } });
    expect(await playing(bench.viewers)).not.toBeNull();
    await sleep(3000);
    return bench;
  });
  const epoch = async () => (await a.state()).epoch, before = await epoch(), from = Date.now();
  const drift = () => b.page.evaluate(() => window.player.position() - window.player.target());
  const shift = seconds => b.page.evaluate(by => { document.querySelector('#video').currentTime += by; }, seconds);
  await shift(1.7);
  // The first correction asks for a speed, sees it does nothing, and waits for the room instead.
  await expect.poll(async () => Math.abs(await drift()), { timeout: 20_000 }).toBeLessThan(0.5);
  const verdict = (await b.events(from, 'speed')).at(-1);
  await sleep(1000);
  await shift(-1.7);
  await expect.poll(async () => Math.abs(await drift()), { timeout: 5000 }).toBeLessThan(0.5);
  const asked = await b.page.evaluate(() => document.querySelector('#video').playbackRate);
  measure(`1,7 s d'avance puis de retard rattrapées, vitesse demandée ${verdict?.asked}, obtenue ${verdict?.got}, A ${describe(await a.freezes(from))}`);
  expect(verdict.works).toBe(false);
  expect(asked).toBe(1);
  expect(await epoch()).toBe(before);
  expect(await a.freezes(from)).toEqual([]);
});
