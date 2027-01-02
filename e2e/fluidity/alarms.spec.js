import { describe, expect, measure, playing, sleep, test } from '../helpers/bench.js';

// Lot 2: what is not a real shortage does not stop the room.
const epoch = async viewer => (await viewer.state()).epoch;

test('[F11] a picture that stops for 0.7 s with film in hand leaves the room alone', async ({ evening }) => {
  const { viewers: [a, b] } = await evening({ ahead: 30 });
  const before = await epoch(a), from = Date.now();
  for (let i = 0; i < 5; i++) {
    await b.page.evaluate(() => new Promise(resolve => {
      const video = document.querySelector('#video');
      // What Firefox does at the first choice of subtitles: nothing to show, then everything.
      Object.defineProperty(video, 'readyState', { configurable: true, get: () => 2 });
      video.dispatchEvent(new Event('waiting'));
      setTimeout(() => { delete video.readyState; video.dispatchEvent(new Event('playing')); resolve(); }, 700);
    }));
    await sleep(800);
  }
  const after = await epoch(a);
  measure(`epoch ${before} puis ${after}, A ${describe(await a.freezes(from))}`);
  expect(after).toBe(before);
  expect(await a.freezes(from)).toEqual([]);
});

test('[F12] really running out of film stops the room at once', async ({ evening }) => {
  const { viewers: [a, b] } = await evening({ init: () => { localStorage.movieReserve = 'off'; } });
  const from = Date.now();
  b.relay.fault('refuse', 'media');
  await expect.poll(async () => (await a.state()).phase, { timeout: 90_000, intervals: [50] }).toBe('buffering');
  // The room can stop before the next look of the probe at B: let both write it down.
  await sleep(500);
  const samples = { a: await a.samples(from), b: await b.samples(from) };
  // 5 s is the threshold the room applies, the one production runs with. The room stops B as it
  // gets there, so B may never be seen below it: the moment is worked out from just above.
  const near = samples.b.find(sample => sample.ahead < 6), dry = { at: near.at + (near.ahead - 5) * 1000 }, stopped = samples.a.find(sample => sample.at > from && sample.phase === 'buffering');
  measure(`B sous 5 s d'avance, la salle s'arrête ${Math.round(stopped.at - dry.at)} ms après (${stopped.cause})`);
  expect(stopped.at - dry.at).toBeLessThan(700);
  // Nor before: B still had film. Two samples of the probe are the precision here.
  expect(stopped.at - dry.at).toBeGreaterThan(-200);
  b.relay.ok();
  expect(await playing([a, b], { timeout: 20_000 })).not.toBeNull();
});

test('[F13] hls.js stepping over a hole sends no command', async ({ evening }) => {
  const { viewers: [a, b] } = await evening({ ahead: 30 });
  const before = await epoch(a), from = Date.now();
  await b.page.evaluate(() => {
    const send = WebSocket.prototype.send;
    window.commands = [];
    WebSocket.prototype.send = function (data) { if (String(data).includes('"command"')) window.commands.push(data); return send.call(this, data); };
  });
  // A few pictures taken out of the buffer up to a key frame ahead, like at a bad fragment seam.
  const hole = await b.page.evaluate(() => new Promise(resolve => {
    const video = document.querySelector('#video'), { player } = window;
    const key = Math.ceil((video.currentTime - player.offset + 3) / 4) * 4 + player.offset;
    const [, buffer] = player.backend.hls.bufferController.sourceBuffers.find(([type]) => type === 'video');
    buffer.addEventListener('updateend', () => {
      const ranges = Array.from({ length: buffer.buffered.length }, (_, i) => [buffer.buffered.start(i), buffer.buffered.end(i)]);
      resolve([ranges[0][1], ranges[1]?.[0]]);
    }, { once: true });
    // The end stays short of the key frame: the browser removes up to the next one it finds.
    buffer.remove(key - 0.2, key - 0.05);
  }));
  expect(hole[1] - hole[0], 'the hole is there').toBeGreaterThan(0.1);
  await expect.poll(async () => (await b.last()).time, { timeout: 20_000 }).toBeGreaterThan(hole[1] + 3);
  const sent = await b.page.evaluate(() => window.commands), seeks = await b.events(from, 'seeking');
  measure(`trou de ${hole[0].toFixed(2)} à ${hole[1].toFixed(2)} s, ${seeks.length} saut du moteur, ${sent.length} commande, A ${describe(await a.freezes(from))}`);
  expect(seeks.length, 'the engine stepped over the hole').toBeGreaterThan(0);
  expect(sent).toEqual([]);
  expect(await epoch(a)).toBe(before);
});

// Chrome's intensive throttling, which a headless page never gets: timers once a minute.
const sleepyTab = () => {
  const real = { setInterval: window.setInterval.bind(window), setTimeout: window.setTimeout.bind(window) };
  window.sleepy = false;
  Object.defineProperty(document, 'hidden', { get: () => window.sleepy });
  Object.defineProperty(document, 'visibilityState', { get: () => window.sleepy ? 'hidden' : 'visible' });
  const MINUTE = 60_000;
  window.setInterval = (fn, ms, ...args) => { let last = 0;
    return real.setInterval(() => { const now = Date.now(); if (window.sleepy && now - last < MINUTE) return; last = now; fn(...args); }, ms); };
  window.setTimeout = (fn, ms = 0, ...args) => real.setTimeout(() => { if (!window.sleepy) return fn(...args); real.setTimeout(() => fn(...args), MINUTE); }, ms);
};
test('[F14] a hidden tab with sleeping timers does not hold the start back', async ({ evening }) => {
  const { viewers: [a, b] } = await evening({ play: false, init: sleepyTab });
  for (const viewer of [a, b]) await viewer.page.waitForFunction(() => window.player?.activated && window.player.state);
  await b.page.evaluate(() => { window.sleepy = true; document.dispatchEvent(new Event('visibilitychange')); });
  // Long enough for its clock samples to be too old to count.
  await sleep(25_000);
  const from = Date.now();
  await a.command('play');
  const started = await playing([a, b], { timeout: 20_000 });
  measure(started === null ? 'jamais parti' : `les deux jouent ${((started - from) / 1000).toFixed(1)} s après la commande`);
  expect(started).not.toBeNull();
  expect(started - from).toBeLessThan(5000);
  await sleep(10_000);
  expect(await a.freezes(started + 500)).toEqual([]);
});
