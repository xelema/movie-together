import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { gzipSync } from 'node:zlib';
import { WebSocket } from 'ws';
import { createApplication } from '../src/app.js';

const ORIGIN = 'http://localhost:3000';
const PASSWORD = 'test-password-long-enough';

// One application on a scratch data directory, its movies written as stored
// metadata, closed with every handle once the test ends.
async function boot(t, { movies = [], settings, maxSessions } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'movie-night-robust-'));
  for (const movie of movies) {
    await mkdir(path.join(dataDir, 'movies', movie.id), { recursive: true });
    await writeFile(path.join(dataDir, 'movies', movie.id, 'movie.json'), JSON.stringify(movie));
  }
  if (settings) await writeFile(path.join(dataDir, 'settings.json'), JSON.stringify(settings));
  const instance = createApplication({ dataDir, password: PASSWORD, origin: ORIGIN, env: {}, ...(maxSessions ? { maxSessions } : {}) });
  await new Promise(resolve => instance.server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${instance.server.address().port}`;
  t.after(async () => { await instance.close(); await rm(dataDir, { recursive: true, force: true }); });
  const request = (url, { cookie, method = 'GET', body, raw, headers = {} } = {}) => fetch(base + url, {
    method, headers: { Origin: ORIGIN, ...(cookie ? { Cookie: cookie } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  const login = await request('/api/login', { method: 'POST', body: { password: PASSWORD } });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return { instance, dataDir, base, request, cookie };
}

// A guest of a fresh room on a ready movie, connected once so the room knows
// its member id: what a viewer's page holds before it sends telemetry.
async function guestOf(t, { request, cookie, base }, movie, code) {
  const room = await (await request('/api/rooms', { cookie, method: 'POST', body: { movieId: movie, code } })).json();
  const joined = await request('/api/join', { method: 'POST', body: { code: room.code } });
  const guest = joined.headers.get('set-cookie').split(';')[0];
  const socket = new WebSocket(`${base.replace('http', 'ws')}/ws?room=${room.id}`, { headers: { Cookie: guest, Origin: ORIGIN } });
  t.after(() => socket.terminate());
  const memberId = await new Promise((resolve, reject) => {
    socket.on('error', reject);
    socket.on('message', data => { const message = JSON.parse(data); if (message.type === 'welcome') resolve(message.id); });
  });
  return { room, guest, memberId, socket };
}

const ready = n => ({ id: movieId(n), title: `Film ${n}`, status: 'ready', duration: 120 });
const movieId = n => `00000000-0000-4000-8000-00000000000${n}`;
const uploaded = n => ({ id: movieId(n), title: `Film ${n}`, status: 'uploaded' });

// A background job answers 202 first: wait until the movie leaves its status.
const settled = async (request, cookie, id, busy) => {
  for (let attempt = 0; attempt < 200; attempt++) {
    const movie = (await (await request('/api/movies', { cookie })).json()).find(item => item.id === id);
    if (movie.status !== busy) return movie;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`${id} stayed ${busy}`);
};

test('a failing metadata save never leaks the heavy job lock', async t => {
  const { instance, request, cookie } = await boot(t, { movies: [uploaded(1), uploaded(2), uploaded(3)] });
  const errors = [];
  const error = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => { console.error = error; });
  const save = instance.store.save;
  const full = () => { throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }); };

  // The save that opens the job fails: the request errors, nothing stays claimed
  // and the movie keeps its status.
  instance.store.save = full;
  assert.equal((await request(`/api/movies/${movieId(1)}/probe`, { cookie, method: 'POST', body: {} })).status, 500);
  instance.store.save = save;
  assert.equal((await (await request('/api/movies', { cookie })).json()).find(item => item.id === movieId(1)).status, 'uploaded');
  assert.equal((await request(`/api/movies/${movieId(2)}/probe`, { cookie, method: 'POST', body: {} })).status, 202);
  await settled(request, cookie, movieId(2), 'probing');

  // The save that closes the job fails: the job still releases its claim.
  let calls = 0;
  instance.store.save = movie => (++calls === 1 ? save(movie) : full());
  assert.equal((await request(`/api/movies/${movieId(3)}/probe`, { cookie, method: 'POST', body: {} })).status, 202);
  await settled(request, cookie, movieId(3), 'probing');
  instance.store.save = save;
  assert.ok(calls >= 2, 'the closing save ran');
  assert.ok(errors.some(line => line.includes('ENOSPC')), 'the lost save is logged');
  assert.equal((await request(`/api/movies/${movieId(1)}/probe`, { cookie, method: 'POST', body: {} })).status, 202);
  await settled(request, cookie, movieId(1), 'probing');

  // Same guard on the preparation: a failing opening save frees the pipeline.
  instance.store.save = full;
  assert.equal((await request(`/api/movies/${movieId(2)}/prepare`, { cookie, method: 'POST', body: { audio: [], subtitles: [] } })).status, 500);
  instance.store.save = save;
  assert.notEqual((await (await request('/api/movies', { cookie })).json()).find(item => item.id === movieId(2)).status, 'processing');
  assert.equal((await request(`/api/movies/${movieId(3)}/probe`, { cookie, method: 'POST', body: {} })).status, 202);
  await settled(request, cookie, movieId(3), 'probing');
});

test('a restart during a new preparation keeps the previous version playable', async t => {
  const generation = '11111111-2222-4333-8444-555555555555';
  const interrupted = n => ({ ...ready(n), status: 'processing', generation, progress: { stage: 'packaging', percent: 40 } });
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'movie-night-restart-'));
  await mkdir(path.join(dataDir, 'movies', movieId(1), generation), { recursive: true });
  await mkdir(path.join(dataDir, 'movies', movieId(2)), { recursive: true });
  for (const n of [1, 2]) await writeFile(path.join(dataDir, 'movies', movieId(n), 'movie.json'), JSON.stringify(interrupted(n)));
  await writeFile(path.join(dataDir, 'rooms.json'), JSON.stringify([{ code: 'probe-room', movieId: movieId(1), probe: true }]));
  const next = createApplication({ dataDir, password: PASSWORD, origin: ORIGIN, env: {} });
  t.after(async () => { await next.close(); await rm(dataDir, { recursive: true, force: true }); });
  const [kept, lost] = [1, 2].map(n => next.store.movies.get(movieId(n)));
  assert.equal(kept.status, 'ready'); assert.equal(kept.progress, undefined);
  assert.equal(kept.error, 'Import interrompu. Relancer la préparation.');
  assert.ok(next.hub.findByCode('probe-room'), 'its probe room comes back');
  // Nothing was ever prepared, or its files are gone: there is nothing to play.
  assert.equal(lost.status, 'failed'); assert.equal(lost.progress, undefined);
});

test('the large json parser only runs on its two routes, after their guard, and never inflates', async t => {
  const app = await boot(t, { movies: [ready(1)] });
  const { request, cookie } = app;
  const malformed = { raw: '{"a":', headers: { 'Content-Type': 'application/json' } };
  // Paths that merely end like a large route keep the small limit.
  const heavy = { raw: JSON.stringify(Array(40_000).fill(0)), headers: { 'Content-Type': 'application/json' } };
  assert.equal((await request('/nope/telemetry', { method: 'POST', ...heavy })).status, 413);
  assert.equal((await request('/x/cues', { method: 'PUT', ...heavy })).status, 413);
  // The real routes reject an anonymous caller before reading its body.
  assert.equal((await request(`/api/rooms/${movieId(9)}/telemetry`, { method: 'POST', ...malformed })).status, 401);
  assert.equal((await request(`/api/movies/${movieId(1)}/subtitles/x/cues`, { method: 'PUT', ...malformed })).status, 401);
  const { room, guest, memberId } = await guestOf(t, app, movieId(1), 'parseur');
  // A guest outside the room is refused before its body is read as well.
  assert.equal((await request(`/api/rooms/${movieId(9)}/telemetry`, { cookie: guest, method: 'POST', ...malformed })).status, 404);
  // A compressed body is refused: a few KiB on the wire must not become 4 MiB to parse.
  const batch = { memberId, events: Array.from({ length: 400 }, (_, i) => ({ t: i, type: 'tick', pad: 'x'.repeat(3700) })) };
  const json = JSON.stringify(batch);
  assert.ok(json.length > 1024 ** 2, 'a batch at the client bounds weighs over a MiB');
  assert.equal((await request(`/api/rooms/${room.id}/telemetry`, { cookie: guest, method: 'POST', raw: gzipSync(json),
    headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'gzip' } })).status, 415);
  // The client contract still holds: 400 events of 3800 characters pass whole.
  assert.equal((await request(`/api/rooms/${room.id}/telemetry`, { cookie: guest, method: 'POST', raw: json,
    headers: { 'Content-Type': 'application/json' } })).status, 204);
  // Every other route keeps the small limit.
  assert.equal((await request('/api/login', { method: 'POST', raw: JSON.stringify({ password: 'x'.repeat(40_000) }),
    headers: { 'Content-Type': 'application/json' } })).status, 413);
});

test('a guest cannot flood the telemetry journal', async t => {
  const app = await boot(t, { movies: [ready(1)] });
  const { room, guest, memberId } = await guestOf(t, app, movieId(1), 'deluge');
  const post = events => app.request(`/api/rooms/${room.id}/telemetry`, { cookie: guest, method: 'POST', body: { memberId, events } });
  // Three bodies near the 4 MiB route limit: the third goes over the session's byte budget.
  const heavy = Array.from({ length: 1000 }, (_, i) => ({ t: i, type: 'tick', pad: 'x'.repeat(3300) }));
  assert.equal((await post(heavy)).status, 204);
  assert.equal((await post(heavy)).status, 204);
  const refused = await post(heavy);
  assert.equal(refused.status, 429);
  assert.ok(Number(refused.headers.get('retry-after')) > 0);
  // The request count is bounded as well, whatever the body weighs.
  const app2 = await boot(t, { movies: [ready(2)] });
  const second = await guestOf(t, app2, movieId(2), 'rafale');
  const statuses = [];
  for (let n = 0; n < 61; n++) {
    statuses.push((await app2.request(`/api/rooms/${second.room.id}/telemetry`, { cookie: second.guest, method: 'POST',
      body: { memberId: second.memberId, events: [{ t: n, type: 'tick' }] } })).status);
  }
  assert.deepEqual([...new Set(statuses.slice(0, 60))], [204]);
  assert.equal(statuses[60], 429);
});

test('a participant only writes its own journal, under the server envelope', async t => {
  const app = await boot(t, { movies: [ready(1)] });
  const host = await guestOf(t, app, movieId(1), 'usurpation');
  // A second viewer joins the same room with its own session.
  const joined = await app.request('/api/join', { method: 'POST', body: { code: 'usurpation' } });
  const intruder = joined.headers.get('set-cookie').split(';')[0];
  const post = (cookie, memberId, events) => app.request(`/api/rooms/${host.room.id}/telemetry`, { cookie, method: 'POST', body: { memberId, events } });
  assert.equal((await post(intruder, host.memberId, [{ t: 1, type: 'error' }])).status, 404);
  assert.equal((await post(host.guest, host.memberId, [{ t: 2, type: 'tick', at: 0, member: 'x' },
    { t: 3, type: 'caps', room: { probe: false } }])).status, 204);
  await app.instance.journal.flush();
  const lines = (await readFile(path.join(app.dataDir, 'telemetry', `usurpation-${host.memberId}.ndjson`), 'utf8')).trim().split('\n').map(JSON.parse);
  assert.deepEqual(lines.map(line => line.type), ['tick', 'caps']);
  assert.ok(lines.every(line => line.at > 0 && line.member === host.memberId));
  assert.equal(lines[0].room, 'usurpation');
  // The caps event's own séance descriptor is part of the contract and stays.
  assert.deepEqual(lines[1].room, { probe: false });
});

test('CSP explicitly restricts font-src to self', async t => {
  const { request } = await boot(t);
  const res = await request('/healthz');
  const csp = res.headers.get('content-security-policy') || '';
  assert.match(csp, /font-src 'self'(?:;|$)/);
  assert.doesNotMatch(csp, /font-src[^;]*(?:https:|data:)/);
});

test('sessions are capped, evict oldest non-admin first, and logout is immediate', async t => {
  const { request, cookie } = await boot(t, { movies: [ready(1)], maxSessions: 3 });
  const room = await (await request('/api/rooms', { cookie, method: 'POST', body: { movieId: movieId(1), code: 'cap-sess' } })).json();
  const join = async () => (await request('/api/join', { method: 'POST', body: { code: room.code } }))
    .headers.get('set-cookie').split(';')[0];
  const sessionOf = async c => (await request('/api/session', { cookie: c })).json();

  // Admin + 2 guests reach the cap of 3 sessions.
  const guest1 = await join();
  const guest2 = await join();
  assert.equal((await sessionOf(cookie)).admin, true);
  assert.equal((await sessionOf(guest1)).authenticated, true);
  assert.equal((await sessionOf(guest2)).authenticated, true);

  // A third guest evicts the oldest non-admin session (guest1) while keeping admin.
  const guest3 = await join();
  assert.equal((await sessionOf(cookie)).admin, true);
  assert.equal((await sessionOf(guest1)).authenticated, false);
  assert.equal((await sessionOf(guest2)).authenticated, true);
  assert.equal((await sessionOf(guest3)).authenticated, true);

  // Logout removes the session immediately.
  assert.equal((await request('/api/logout', { cookie: guest2, method: 'POST', body: {} })).status, 200);
  assert.equal((await sessionOf(guest2)).authenticated, false);
});

test('concurrent upload creations cannot exceed maxPending', async t => {
  const { request, cookie } = await boot(t, { settings: { maxPending: 2 } });
  const responses = await Promise.all(Array.from({ length: 5 }, (_, index) =>
    request('/api/uploads', { cookie, method: 'POST', body: { name: `film-${index}.mkv`, size: 1024 } })));
  const statuses = responses.map(res => res.status).sort();
  assert.deepEqual(statuses, [201, 201, 409, 409, 409]);
  const pending = await (await request('/api/uploads', { cookie })).json();
  assert.equal(pending.length, 2);
});

test('client disconnect during /media sendFile does not log a 500 server error', async t => {
  const generation = '11111111-2222-4333-8444-555555555555';
  const movie = { id: movieId(1), title: 'Big Seg', status: 'ready', duration: 60, generation };
  const { dataDir, base, cookie } = await boot(t, { movies: [movie] });
  const dir = path.join(dataDir, 'movies', movie.id, generation);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'segment_0_000000.m4s'), Buffer.alloc(4 * 1024 * 1024, 0x41));

  const errors = [];
  const origError = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  t.after(() => { console.error = origError; });

  await new Promise(resolve => {
    const req = http.get(`${base}/media/${movie.id}/segment_0_000000.m4s`, { headers: { Cookie: cookie } }, res => {
      res.once('data', () => { req.destroy(); resolve(); });
    });
    req.on('error', () => resolve());
  });
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.deepEqual(errors, []);
});

// A hand-written upgrade: the client libraries refuse to send what these tests need.
const rawUpgrade = (t, base, target, cookie) => {
  const { hostname, port } = new URL(base), socket = net.connect(port, hostname);
  socket.on('error', () => {});
  t.after(() => socket.destroy());
  socket.write([`GET ${target} HTTP/1.1`, `Host: ${hostname}`, `Origin: ${ORIGIN}`, 'Connection: Upgrade', 'Upgrade: websocket',
    'Sec-WebSocket-Version: 13', 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==', ...(cookie ? [`Cookie: ${cookie}`] : []), '', ''].join('\r\n'));
  return socket;
};
const firstLine = socket => new Promise(resolve => socket.once('data', data => resolve(String(data).split('\r\n')[0])));

test('an upgrade whose path is not a URL is refused, not thrown', { timeout: 10_000 }, async t => {
  const { base, request } = await boot(t);
  for (const target of ['//', '//[', 'http://[']) assert.equal(await firstLine(rawUpgrade(t, base, target)), 'HTTP/1.1 400 Bad Request', target);
  assert.equal(await firstLine(rawUpgrade(t, base, '/other')), 'HTTP/1.1 403 Forbidden');
  assert.equal((await request('/healthz')).status, 200);
});

test('a broken frame from a guest refused for capacity leaves the server running', { timeout: 10_000 }, async t => {
  const { base, request, cookie } = await boot(t, { movies: [ready(1)] });
  const room = await (await request('/api/rooms', { cookie, method: 'POST', body: { movieId: movieId(1), code: 'full-room', webcam: true } })).json();
  // All three join before any connects: only the socket can refuse the third.
  const guests = [];
  for (let n = 0; n < 3; n++) guests.push((await request('/api/join', { method: 'POST', body: { code: room.code } })).headers.get('set-cookie').split(';')[0]);
  const target = `/ws?room=${room.id}`;
  for (const guest of guests.slice(0, 2)) assert.match(await firstLine(rawUpgrade(t, base, target, guest)), /101/);
  const refused = rawUpgrade(t, base, target, guests[2]);
  assert.match(await firstLine(refused), /101/);
  // Reserved bits set: invalid without a negotiated extension.
  refused.write(Buffer.from([0xf1, 0x80, 0, 0, 0, 0]));
  await new Promise(resolve => refused.once('close', resolve));
  assert.equal((await request(`/api/rooms/${room.id}`, { cookie })).status, 200);
});

test('a missing media file answers 404 without the path of the data directory', async t => {
  const generation = '11111111-2222-4333-8444-555555555555';
  const movie = { ...ready(1), generation };
  const { base, request, cookie, dataDir } = await boot(t, { movies: [movie] });
  const { guest } = await guestOf(t, { request, cookie, base }, movie.id, 'missing-file');
  await mkdir(path.join(dataDir, 'movies', movie.id, generation), { recursive: true });
  for (const file of ['segment_0_999999.m4s', 'master.m3u8']) {
    const response = await request(`/media/${movie.id}/${file}`, { cookie: guest });
    assert.equal(response.status, 404);
    assert.match(response.headers.get('content-type'), /json/);
    assert.deepEqual(await response.json(), { error: 'Média introuvable.' });
  }
});

test('deleting rooms purges telemetryFiles and deleting tracks or movies purges timingAnalyses', async t => {
  const generation = '22222222-3333-4444-8555-666666666666';
  const trackId = '33333333-4444-4555-8666-777777777777';
  const movie = {
    id: movieId(1), title: 'Purge Film', status: 'ready', duration: 60, generation,
    subtitles: [{ id: trackId, label: 'French', language: 'fr', filename: `sub_${trackId}.vtt`, external: true }],
    audio: [{ index: 0 }],
    renditions: [],
  };
  const app = await boot(t, { movies: [movie] });
  const dir = path.join(app.dataDir, 'movies', movie.id, generation);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, 'base.m3u8'), '#EXTM3U\n');
  await writeFile(path.join(dir, `sub_${trackId}.vtt`), 'WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHi\n');
  await writeFile(path.join(dir, `sub_${trackId}.m3u8`), '#EXTM3U\n');

  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  t.after(() => { console.log = origLog; });

  // First room writes telemetry and logs its journal path once.
  const first = await guestOf(t, app, movie.id, 'purge-code');
  assert.equal((await app.request(`/api/rooms/${first.room.id}/telemetry`, {
    cookie: first.guest, method: 'POST', body: { memberId: first.memberId, events: [{ t: 1, type: 'tick' }] },
  })).status, 204);
  first.socket.terminate();
  assert.equal((await app.request(`/api/rooms/${first.room.id}`, { cookie: app.cookie, method: 'DELETE' })).status, 200);

  // Recreating a room with the same code works cleanly without retaining stale telemetryFiles state.
  const second = await guestOf(t, app, movie.id, 'purge-code');
  assert.equal((await app.request(`/api/rooms/${second.room.id}/telemetry`, {
    cookie: second.guest, method: 'POST', body: { memberId: second.memberId, events: [{ t: 1, type: 'tick' }] },
  })).status, 204);
  second.socket.terminate();
  assert.equal((await app.request(`/api/rooms/${second.room.id}`, { cookie: app.cookie, method: 'DELETE' })).status, 200);
  const telemetryLogs = logs.filter(line => line.includes('data/telemetry/purge-code-'));
  assert.equal(telemetryLogs.length, 2);

  // Start an auto-timing job (missing source settles quickly into error), then delete the subtitle track.
  const start = await app.request(`/api/movies/${movie.id}/subtitles/${trackId}/auto-timing`, {
    cookie: app.cookie, method: 'POST', body: {},
  });
  assert.equal(start.status, 202);
  let state;
  for (let i = 0; i < 100; i++) {
    state = await (await app.request(`/api/movies/${movie.id}/subtitles/${trackId}/auto-timing`, { cookie: app.cookie })).json();
    if (state.state !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(state.state, 'error');

  // Deleting the subtitle track clears its timingAnalyses entry.
  assert.equal((await app.request(`/api/movies/${movie.id}/subtitles/${trackId}`, { cookie: app.cookie, method: 'DELETE' })).status, 200);
  // Re-attaching the same track id on the movie metadata sees state idle, not stale error.
  const stored = app.instance.store.movies.get(movie.id);
  stored.subtitles = [{ id: trackId, label: 'French', language: 'fr', filename: `sub_${trackId}.vtt`, external: true }];
  const afterTrackDelete = await (await app.request(`/api/movies/${movie.id}/subtitles/${trackId}/auto-timing`, { cookie: app.cookie })).json();
  assert.equal(afterTrackDelete.state, 'idle');

  // Run auto-timing once more, then delete the whole movie and verify its entry is gone too.
  assert.equal((await app.request(`/api/movies/${movie.id}/subtitles/${trackId}/auto-timing`, {
    cookie: app.cookie, method: 'POST', body: {},
  })).status, 202);
  for (let i = 0; i < 100; i++) {
    state = await (await app.request(`/api/movies/${movie.id}/subtitles/${trackId}/auto-timing`, { cookie: app.cookie })).json();
    if (state.state !== 'running') break;
    await new Promise(resolve => setTimeout(resolve, 30));
  }
  assert.equal(state.state, 'error');
  assert.equal((await app.request(`/api/movies/${movie.id}`, { cookie: app.cookie, method: 'DELETE' })).status, 200);
  app.instance.store.movies.set(movie.id, stored);
  const afterMovieDelete = await (await app.request(`/api/movies/${movie.id}/subtitles/${trackId}/auto-timing`, { cookie: app.cookie })).json();
  assert.equal(afterMovieDelete.state, 'idle');
});
