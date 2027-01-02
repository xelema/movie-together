import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';
import { WebSocket } from 'ws';
import { webglProbe } from '../scripts/color-capability.js';

// Joining used to freeze the séance for everyone, and must not any more. The film still loads
// behind the name dialog, and these tests watch the other member: a scripted one, always ready, whose
// socket says when the séance stops.
test.setTimeout(120_000);

let admin, films, room, member;
const errors = [];

const prepare = async headers => {
  const source = await readFile('data/e2e/fixture.mp4');
  const created = await (await admin.request.post('/api/uploads', { headers, data: { name: 'fixture.mp4', size: source.length } })).json();
  for (let offset = 0; offset < source.length; offset += created.chunkSize)
    await admin.request.put(`/api/uploads/${created.id}`, { headers: { ...headers, 'Content-Type': 'application/octet-stream', 'upload-offset': String(offset) },
      data: source.subarray(offset, offset + created.chunkSize) });
  const movie = await (await admin.request.post(`/api/uploads/${created.id}/complete`, { headers })).json();
  await admin.request.post(`/api/movies/${movie.id}/prepare`, { headers, data: { audio: movie.probe.audio.map(track => track.index) } });
  await expect.poll(async () => (await (await admin.request.get('/api/movies')).json()).find(entry => entry.id === movie.id)?.status, { timeout: 60_000 }).toBe('ready');
  return movie.id;
};

const connect = async (baseURL, id) => {
  const { cookies } = await admin.storageState();
  const socket = new WebSocket(`${baseURL.replace('http', 'ws')}/ws?room=${id}`, { headers: { Origin: baseURL, Cookie: cookies.map(({ name, value }) => `${name}=${value}`).join('; ') } });
  const seen = { state: null, members: [], phases: [], close: () => { clearInterval(timer); socket.close(); },
    command: (command, position) => socket.send(JSON.stringify({ type: 'command', command, position, epoch: seen.state.epoch })) };
  let sequence = 0, offset = 0;
  socket.on('message', data => {
    const message = JSON.parse(data);
    if (message.type === 'pong') offset = message.serverNow - performance.now();
    if (message.type !== 'state') return;
    if (message.state.phase !== seen.state?.phase) seen.phases.push(message.state.phase);
    Object.assign(seen, { state: message.state, members: message.members });
  });
  const timer = setInterval(() => {
    const { state } = seen;
    if (!state || socket.readyState !== WebSocket.OPEN) return;
    const position = Math.min(state.duration, state.position + (state.phase === 'playing' ? Math.max(0, performance.now() + offset - state.startsAt) / 1000 : 0));
    socket.send(JSON.stringify({ type: 'report', epoch: state.epoch, sequence: sequence++, position, bufferedUntil: state.duration, bufferedStart: 0, ready: true, rtt: 5, ackStartsAt: state.startsAt }));
  }, 100);
  await new Promise((resolve, reject) => { socket.on('open', resolve); socket.on('error', reject); });
  socket.send(JSON.stringify({ type: 'ping', sentAt: 0 }));
  return seen;
};

// The séance plays from `position`, and what happens next is counted from there.
const play = async position => {
  await expect.poll(() => member.state?.duration > 0).toBe(true);
  member.command('seek', position);
  await expect.poll(() => member.state.position).toBe(position);
  member.command('play');
  await expect.poll(() => member.state.phase, { timeout: 15_000 }).toBe('playing');
  member.phases.length = 0;
};

const arrive = async browser => {
  const context = await browser.newContext(), page = await context.newPage();
  page.setDefaultTimeout(15_000);
  page.on('pageerror', error => errors.push(error.message));
  const sockets = [], journal = [];
  page.on('websocket', socket => sockets.push(socket.url()));
  page.on('request', request => { if (request.url().endsWith('/telemetry') && request.method() === 'POST') journal.push(...request.postDataJSON().events.map(event => event.type)); });
  await page.goto('/');
  await page.locator('#join-form input').fill(room.code);
  return { context, page, sockets, journal };
};
const enterCode = async page => { await page.locator('#join-form button').click(); await expect(page.locator('#name-dialog')).toBeVisible(); };
const giveName = async page => { await page.locator('#room-name').fill('Alex'); await page.locator('#name-dialog button').click(); };
const buffered = page => page.evaluate(() => { const { buffered } = document.querySelector('#video'); return buffered.length ? buffered.end(buffered.length - 1) : 0; });
const moving = page => page.evaluate(() => new Promise(resolve => { const video = document.querySelector('#video'), from = video.currentTime; setTimeout(() => resolve(!video.paused && video.currentTime > from), 400); }));

test.beforeAll(async ({ browser, baseURL }) => {
  const name = browser.browserType().name();
  test.skip(process.platform === 'win32' && name === 'webkit', 'Playwright WebKit on Windows has neither HLS nor MSE decoding.');
  admin = await browser.newContext();
  const page = await admin.newPage();
  test.skip(!(await page.evaluate(webglProbe))?.webgl2, 'webgl-unavailable: the HDR fixture needs a WebGL2 high-float context.');
  const headers = { Origin: baseURL };
  await admin.request.post('/api/login', { headers, data: { password: 'browser-test-password' } });
  for (const old of await (await admin.request.get('/api/rooms')).json()) await admin.request.delete(`/api/rooms/${old.id}`, { headers });
  films = [await prepare(headers), await prepare(headers)];
});
test.beforeEach(async ({ baseURL }) => {
  room = await (await admin.request.post('/api/rooms', { headers: { Origin: baseURL }, data: { movieId: films[0], code: `Entree-${Math.random().toString(36).slice(2, 8)}`, voice: false, webcam: false } })).json();
  member = await connect(baseURL, room.id);
});
test.afterEach(async ({ baseURL }) => {
  member?.close();
  if (room) await admin.request.delete(`/api/rooms/${room.id}`, { headers: { Origin: baseURL } });
});
test.afterAll(async () => { await admin?.close(); });

test('the film loads behind the name dialog and cancelling it leaves the séance alone', async ({ browser }) => {
  await play(2);
  const { context, page, sockets, journal } = await arrive(browser);
  await enterCode(page);
  await expect.poll(() => buffered(page), { timeout: 15_000 }).toBeGreaterThan(5);
  expect(await page.evaluate(() => document.querySelector('#video').paused)).toBe(true);
  expect(await page.evaluate(() => window.player.activationBlocked)).toBeFalsy();
  await page.keyboard.press('Escape');
  await expect(page.locator('#name-dialog')).toBeHidden();
  await expect.poll(() => page.evaluate(() => { const video = document.querySelector('#video');
    // Never the player itself: read before it goes, Playwright would copy it whole, colour
    // tables included, and run out of memory one time in five.
    return [window.player && 'still there', video.networkState, video.buffered.length, document.querySelectorAll('.color-canvas').length]; })).toEqual([null, 0, 0, 0]);
  await expect(page.locator('#join-form')).toBeVisible();
  expect(sockets).toEqual([]);
  expect(journal).toEqual([]);
  expect(member.members).toHaveLength(1);
  expect(member.phases).toEqual([]);
  // The same viewer changes their mind and gets in.
  await enterCode(page); await giveName(page);
  await expect.poll(() => member.members.length, { timeout: 15_000 }).toBe(2);
  await expect.poll(() => moving(page), { timeout: 15_000 }).toBe(true);
  // The journal of that arrival tells how the film loaded before it joined.
  await expect.poll(() => journal.includes('entry'), { timeout: 15_000 }).toBe(true);
  expect(journal.indexOf('session-start')).toBe(0);
  expect(journal.slice(0, journal.indexOf('entry'))).toContain('video-loadedmetadata');
  await context.close();
});

test('a late arrival waits for its film, not the séance', async ({ browser }) => {
  await play(2);
  const { context, page, sockets } = await arrive(browser);
  let release = () => {};
  const gate = new Promise(resolve => { release = resolve; });
  await page.route('**/*.m4s', async route => { await gate; await route.continue().catch(() => {}); });
  await enterCode(page); await giveName(page);
  await expect(page.locator('#movie-title')).toHaveText('fixture');
  await expect(page.locator('#buffering-label')).toHaveText('Chargement du film…');
  await page.waitForTimeout(1500);
  await expect(page.locator('#buffering-label')).toHaveText('Chargement du film…');
  expect(sockets).toEqual([]);
  expect(member.phases).toEqual([]);
  release();
  await expect.poll(() => member.members.length, { timeout: 15_000 }).toBe(2);
  await expect.poll(() => moving(page), { timeout: 15_000 }).toBe(true);
  // The arrival catches up with the film: nobody stops for it.
  expect(member.phases).toEqual([]);
  expect(member.members.map(({ name }) => name)).toContain('Alex');
  await context.close();
});

test('a film changed behind the name dialog is the one that opens', async ({ browser, baseURL }) => {
  await play(2);
  const { context, page } = await arrive(browser);
  await enterCode(page);
  await expect.poll(() => page.evaluate(() => window.player?.movie?.id)).toBe(films[0]);
  await expect.poll(() => buffered(page), { timeout: 15_000 }).toBeGreaterThan(5);
  await admin.request.post(`/api/rooms/${room.id}/movie`, { headers: { Origin: baseURL }, data: { movieId: films[1] } });
  await expect.poll(() => member.state.phase).toBe('paused');
  await play(20);
  await giveName(page);
  await expect.poll(() => member.members.length, { timeout: 15_000 }).toBe(2);
  expect(await page.evaluate(() => window.player.movie.id)).toBe(films[1]);
  await expect.poll(() => moving(page), { timeout: 15_000 }).toBe(true);
  expect(await page.evaluate(() => document.querySelector('#video').currentTime)).toBeGreaterThan(19);
  await context.close();
});

test('a room opened again while it is being read gets one viewer', async ({ browser }) => {
  await expect.poll(() => member.state?.duration > 0).toBe(true);
  const { context, page, sockets } = await arrive(browser);
  const loading = () => expect.poll(() => page.evaluate(() => window.player?.movie?.id)).toBe(films[0]);
  await enterCode(page); await loading();
  let release = () => {}, reads = 0;
  const gate = new Promise(resolve => { release = resolve; });
  await page.route(`**/api/rooms/${room.id}`, async route => { if (!reads++) await gate; await route.continue(); });
  await giveName(page);
  await expect(page.locator('#name-dialog')).toBeHidden();
  // The page has not changed yet, so the viewer clicks again.
  await enterCode(page); await loading();
  const read = page.waitForResponse(response => response.url().endsWith(`/api/rooms/${room.id}`));
  release(); await read;
  await page.waitForTimeout(300);
  expect(sockets).toEqual([]);
  await giveName(page);
  await expect.poll(() => member.members.length, { timeout: 15_000 }).toBe(2);
  await expect.poll(() => sockets.length).toBe(1);
  await context.close();
});

test('a refused sound asks for its click before the séance stops', async ({ browser }) => {
  await play(2);
  const { context, page, sockets } = await arrive(browser);
  await page.evaluate(() => {
    const play = HTMLMediaElement.prototype.play;
    HTMLMediaElement.prototype.play = function () { return window.soundAllowed ? play.call(this) : Promise.reject(new DOMException('Sound permission', 'NotAllowedError')); };
    document.addEventListener('click', event => { if (event.target.closest('#allow-sound')) window.soundAllowed = true; }, true);
  });
  await enterCode(page);
  await expect.poll(() => buffered(page), { timeout: 15_000 }).toBeGreaterThan(12);
  await giveName(page);
  await expect(page.locator('#allow-sound')).toBeVisible();
  await expect(page.locator('#buffering-label')).toHaveText('Un clic pour activer le son');
  expect(sockets).toEqual([]);
  expect(member.phases).toEqual([]);
  await page.locator('#allow-sound').click();
  await expect.poll(() => member.members.length, { timeout: 15_000 }).toBe(2);
  await expect.poll(() => moving(page), { timeout: 15_000 }).toBe(true);
  expect(member.phases).toEqual([]);
  await context.close();
  expect(errors).toEqual([]);
});
