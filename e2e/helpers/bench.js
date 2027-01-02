// Two or three viewers in real browsers, each behind its own relay, and a probe that
// samples every picture clock ten times a second. A freeze is what the probe saw stop,
// whatever the application says of itself.
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, test as base } from '@playwright/test';
import { film } from './films.js';
import { startRelay } from './relay.js';
import { startServer } from './server.js';

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
export const SAMPLE_MS = 100;
// A stop shorter than this is not seen as one.
export const FREEZE_S = 0.3;
// A picture that moves for less than this between two stops makes them one.
const SPLIT_MS = 500;

const probe = sampleMs => {
  window.bench = { samples: [], events: [] };
  const log = (kind, fields) => window.bench.events.push({ at: Date.now(), kind, ...fields });
  for (const type of ['waiting', 'playing', 'pause', 'play', 'seeking', 'seeked', 'error', 'emptied'])
    document.addEventListener(type, event => { if (event.target.id === 'video') log(type, { time: event.target.currentTime }); }, true);
  let hooked;
  setInterval(() => {
    const video = document.querySelector('#video'), player = window.player;
    if (!video) return;
    if (player && player !== hooked) {
      hooked = player;
      player.observe((type, fields) => {
        if (['ws', 'mediaError', 'retrying', 'reserve', 'speed', 'link', 'catch-up'].includes(type)) log(type, fields);
        if (type === 'report' && !fields.ready) log('unready', { blockers: fields.blockers, ahead: fields.ahead });
      });
    }
    let end = video.currentTime;
    for (let i = 0; i < video.buffered.length; i++)
      if (video.buffered.start(i) <= end + 0.3 && video.buffered.end(i) > end) end = video.buffered.end(i);
    window.bench.samples.push({ at: Date.now(), time: video.currentTime, paused: video.paused, phase: player?.state?.phase ?? null,
      cause: player?.state?.cause, epoch: player?.state?.epoch, ahead: end - video.currentTime, reserve: player?.backend?.reserve?.seconds ?? 0,
      failure: player?.failure ?? null, blocked: !!player?.activationBlocked,
      label: document.querySelector('#buffering-overlay')?.hidden === false ? document.querySelector('#buffering-label')?.textContent : '' });
  }, sampleMs);
};

// How long the picture stood still, run by run: of each interval, the part the film did not
// advance. A page too busy to be sampled is not a freeze when its film moved meanwhile.
export function freezesOf(samples, from = -Infinity, to = Infinity) {
  const freezes = [];
  let run = null, movingSince = null;
  for (let i = 1; i < samples.length; i++) {
    const before = samples[i - 1], now = samples[i];
    if (now.at <= from || now.at > to) continue;
    const wall = (now.at - before.at) / 1000, moved = now.time - before.time;
    // A jump, either way, is the picture changing place: it neither plays nor makes up for a stop.
    const still = Math.max(0, wall - (moved > 0 && moved < wall * 3 + 0.5 ? moved : 0));
    // Most of the interval, or enough to be a freeze by itself when the page was too busy to be sampled.
    if (still > wall / 2 || still > FREEZE_S) {
      run ??= { at: before.at, seconds: 0, causes: new Set(), ahead: before.ahead };
      run.seconds += still; movingSince = null;
      if (now.phase && now.phase !== 'playing') run.causes.add(`${now.phase}:${now.cause}`);
    } else if (run) {
      movingSince ??= before.at;
      if (now.at - movingSince >= SPLIT_MS) { freezes.push(run); run = null; movingSince = null; }
    }
  }
  if (run) freezes.push({ ...run, open: movingSince === null });
  return freezes.filter(freeze => Math.round(freeze.seconds * 100) / 100 > FREEZE_S)
    .map(freeze => ({ ...freeze, seconds: Math.round(freeze.seconds * 10) / 10, causes: [...freeze.causes] }));
}
export const total = freezes => Math.round(freezes.reduce((sum, freeze) => sum + freeze.seconds, 0) * 10) / 10;

async function openViewer(browser, { relay, room, cookie, name, init, arrive = true, context: contextOptions, onDisk = false }) {
  // A private window keeps its storage in memory: a real disk needs a real profile.
  const profile = onDisk && await mkdtemp(path.join(os.tmpdir(), 'fluidity-profile-'));
  const options = { locale: 'fr-FR', ...contextOptions };
  const context = profile ? await browser.browserType().launchPersistentContext(profile, { ...base.info().project.use.launchOptions, headless: base.info().project.use.headless, ...options }) : await browser.newContext(options);
  const close = async () => { await context.close(); if (profile) await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }); };
  const [key, value] = cookie.split('=');
  await context.addCookies([{ name: key, value, domain: '127.0.0.1', path: '/' }]);
  await context.addInitScript(probe, SAMPLE_MS);
  if (init) await context.addInitScript(init);
  const page = await context.newPage();
  const viewer = { name, context, page, relay, close, errors: [], requests: [], loading: new Set() };
  page.on('pageerror', error => viewer.errors.push(error.message));
  page.on('request', request => { const file = /\/media\/[^/]+\/([^?]+)/.exec(request.url())?.[1]; if (file) viewer.requests.push({ at: Date.now(), file }); });
  // What is on its way right now.
  page.on('request', request => { if (/\/media\/[^/]+\/segment_/.test(request.url())) viewer.loading.add(request); });
  for (const end of ['requestfinished', 'requestfailed']) page.on(end, request => viewer.loading.delete(request));
  const inPage = (fn, arg) => page.evaluate(fn, arg);
  Object.assign(viewer, {
    enter: async () => {
      await page.goto(`${relay.origin}/#room=${room.id}`);
      await page.locator('#room-name').fill(name);
      viewer.arrivedAt = Date.now();
      await page.locator('#name-dialog button').click();
    },
    last: () => inPage(() => window.bench.samples[window.bench.samples.length - 1]),
    samples: from => inPage(since => window.bench.samples.filter(sample => sample.at >= since - 300), from),
    events: (from, ...kinds) => inPage(([since, wanted]) => window.bench.events.filter(event => event.at >= since && (!wanted.length || wanted.includes(event.kind))), [from, kinds]),
    freezes: async (from, to) => freezesOf(await viewer.samples(from), from, to),
    state: () => inPage(() => ({ ...window.player?.state, failure: window.player?.failure, memberId: window.player?.memberId })),
    command: (command, position) => inPage(([type, to]) => window.player.command(type, to), [command, position]),
    pick: (id, choice) => inPage(([select, next]) => { const node = document.getElementById(select); node.value = next; node.dispatchEvent(new Event('change', { bubbles: true })); }, [id, String(choice)]),
  });
  if (arrive) await viewer.enter();
  return viewer;
}

// Every viewer's picture advancing, for `seconds` in a row. Returns when that run began.
export async function playing(viewers, { seconds = 1, timeout = 30_000 } = {}) {
  const deadline = Date.now() + timeout;
  let since = null;
  while (Date.now() < deadline) {
    const now = Date.now();
    const moving = await Promise.all(viewers.map(viewer => viewer.page.evaluate(() => {
      const samples = window.bench.samples.slice(-4);
      return samples.length > 3 && samples.every((sample, i) => !sample.paused && (!i || sample.time > samples[i - 1].time));
    }).catch(() => false)));
    if (!moving.every(Boolean)) since = null;
    else if ((since ??= now) && now - since >= seconds * 1000) return since;
    await sleep(50);
  }
  return null;
}

// What these viewers hold, in seconds: the decodable buffer alone.
export const held = (viewers, seconds, timeout = 60_000) => expect.poll(
  async () => Math.min(...await Promise.all(viewers.map(async viewer => (await viewer.last()).ahead))), { timeout }).toBeGreaterThan(seconds);

// A measure to show next to the criterion, pass or fail (see scripts/check-fluidity.js).
export const measure = text => test.info().annotations.push({ type: 'mesure', description: text });
export const describe = freezes => freezes.length
  ? freezes.map(freeze => `${freeze.seconds} s${freeze.open ? '+' : ''} (${freeze.causes.join(', ') || 'local'})`).join(' puis ') : 'aucun gel';

export const test = base.extend({
  // `evening({ film, names, play })`: a server, a room and its viewers, playing.
  evening: async ({ browser }, use) => {
    const open = [], everybody = [];
    await use(async ({ film: name = 'long', names = ['A', 'B'], room: options, server: serverOptions, play = true, position = 0, ahead = 20, init, onDisk } = {}) => {
      const movie = await film(name);
      const server = await startServer(serverOptions);
      open.push(() => server.stop());
      const room = await server.room(movie.id, options);
      const bench = { movie, server, room, viewers: [] };
      bench.join = async (viewerName, more = {}) => {
        const relay = await startRelay(server.port);
        open.push(() => relay.close());
        if (more.link) relay.link(more.link);
        const viewer = await openViewer(browser, { relay, room: bench.room, name: viewerName, cookie: await server.guest(bench.room.code), init, onDisk, ...more });
        open.push(() => viewer.close());
        bench.viewers.push(viewer); everybody.push(viewer);
        return viewer;
      };
      for (const viewerName of names) await bench.join(viewerName);
      if (play) {
        const [first] = bench.viewers;
        for (const viewer of bench.viewers) await viewer.page.waitForFunction(() => window.player?.activated && window.player.state, null, { timeout: 30_000 });
        if (position) { await first.command('seek', position); await sleep(500); }
        await first.command('play');
        expect(await playing(bench.viewers), 'the film starts').not.toBeNull();
        await held(bench.viewers, ahead);
      }
      return bench;
    });
    for (const close of open.reverse()) await close().catch(() => {});
    // A page that threw somewhere proves nothing, whatever it showed.
    expect(everybody.flatMap(({ name, errors }) => errors.map(error => `${name}: ${error}`)), 'errors in the pages').toEqual([]);
  },
});
export { expect };
