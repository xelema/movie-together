import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { createApplication } from '../src/app.js';
import { Room } from '../src/sync/room.js';

const ORIGIN = 'http://localhost:3000', PASSWORD = 'restart-test-password', MOVIE = '00000000-0000-4000-8000-000000000001';

// One data folder, and as many runs of the server on it as the test wants.
async function bench(t, { movie = {} } = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'restart-'));
  await mkdir(path.join(dataDir, 'movies', MOVIE), { recursive: true });
  await writeFile(path.join(dataDir, 'movies', MOVIE, 'movie.json'), JSON.stringify({ id: MOVIE, title: 'Film', status: 'ready', duration: 3600, generation: 'g', audio: [], subtitles: [], renditions: [], ...movie }));
  const runs = [];
  t.after(async () => { for (const run of runs) await run.stop().catch(() => {}); await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); });
  const start = async (options = {}) => {
    const application = createApplication({ dataDir, password: PASSWORD, origin: ORIGIN, env: {}, ...options });
    await new Promise(resolve => application.server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${application.server.address().port}`;
    const sockets = [];
    const run = { application, hub: application.hub,
      call: (url, { cookie, method = 'GET', body } = {}) => fetch(base + url, { method, headers: { Origin: ORIGIN, ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) }, body: body && JSON.stringify(body) }),
      login: async (password = PASSWORD) => (await run.call('/api/login', { method: 'POST', body: { password } })).headers.get('set-cookie')?.split(';')[0],
      join: async code => { const response = await run.call('/api/join', { method: 'POST', body: { code } }); return { id: (await response.json()).id, cookie: response.headers.get('set-cookie').split(';')[0] }; },
      connect: (room, cookie, seat) => new Promise((resolve, reject) => {
        const socket = new WebSocket(`${base.replace('http', 'ws')}/ws?room=${room}&v=2&seat=${seat.repeat(32)}`, { headers: { Origin: ORIGIN, Cookie: cookie } });
        socket.states = []; let sequence = 0; sockets.push(socket);
        socket.on('error', reject);
        socket.on('message', data => { const message = JSON.parse(data); if (message.type === 'state') socket.states.push(message); if (message.type === 'welcome') { socket.welcome = message; resolve(socket); } });
        socket.live = () => { socket.timer = setInterval(() => {
          const engine = run.hub.get(room)?.engine; if (!engine || socket.readyState !== WebSocket.OPEN) return;
          const position = engine.positionAt();
          socket.send(JSON.stringify({ type: 'report', epoch: engine.epoch, sequence: sequence++, position, bufferedUntil: position + 50, coverUntil: position + 200, ready: true, rtt: 1, ackStartsAt: null }));
        }, 40); return socket; };
      }),
      stopped: false,
      stop: async () => { if (run.stopped) return; run.stopped = true; for (const socket of sockets) clearInterval(socket.timer); await application.close(); for (const socket of sockets) socket.terminate(); } };
    runs.push(run);
    return run;
  };
  return { dataDir, start, state: async () => JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8')), file: path.join(dataDir, 'state.json') };
}
const until = async (condition, label) => { const deadline = Date.now() + 5000; while (!await condition()) { if (Date.now() > deadline) throw new Error(`${label}: timed out`); await new Promise(resolve => setTimeout(resolve, 20)); } };
async function evening(bed) {
  const run = await bed.start(), admin = await run.login();
  const room = await (await run.call('/api/rooms', { cookie: admin, method: 'POST', body: { movieId: MOVIE, code: 'film-night', voice: true, webcam: true } })).json();
  const guests = [await run.join('film-night'), await run.join('film-night')];
  const a = (await run.connect(room.id, guests[0].cookie, 'a')).live(), b = (await run.connect(room.id, guests[1].cookie, 'b')).live();
  a.send(JSON.stringify({ type: 'identify', name: 'Alex' }));
  const { engine } = run.hub.get(room.id);
  a.send(JSON.stringify({ type: 'command', command: 'seek', position: 1200, epoch: engine.epoch }));
  await until(() => engine.position === 1200, 'seek');
  a.send(JSON.stringify({ type: 'command', command: 'play', epoch: engine.epoch }));
  await until(() => engine.phase === 'playing' && performance.now() > engine.startsAt + 200, 'start');
  return { run, admin, room, guests, a, b, engine };
}

test('a restart during the film: same people, same room, and the film where it would be', async t => {
  const bed = await bench(t), { run, room, guests, a, engine } = await evening(bed);
  const before = { epoch: engine.epoch, position: engine.positionAt(), at: Date.now(), bootId: a.welcome.bootId };
  await run.stop();
  await new Promise(resolve => setTimeout(resolve, 700));
  const next = await bed.start(), after = next.hub.get(room.id).engine;
  assert.deepEqual([after.epoch, after.phase, after.wantsPlay], [before.epoch, 'playing', true]);
  const expected = before.position + (Date.now() - before.at) / 1000;
  assert.ok(Math.abs(after.positionAt() - expected) < 0.15, `${after.positionAt()} against ${expected}`);
  const back = await next.connect(room.id, guests[0].cookie, 'a');
  assert.deepEqual([back.welcome.id, back.welcome.resumed], [a.welcome.id, true]);
  assert.notEqual(back.welcome.bootId, before.bootId);
  assert.equal(back.welcome.webcam.enabled, true); assert.equal(back.welcome.voice.enabled, true);
  await until(() => back.states.length, 'state');
  assert.ok(back.states[0].members.some(member => member.name === 'Alex'));
  assert.equal(after.epoch, before.epoch);
  // The journal of a page that was there before the restart is still accepted.
  const telemetry = await next.call(`/api/rooms/${room.id}/telemetry`, { cookie: guests[0].cookie, method: 'POST', body: { memberId: a.welcome.id, events: [{ t: 1, type: 'tick' }] } });
  assert.equal(telemetry.status, 204);
});

test('a crash loses nothing but the last seconds', async t => {
  const bed = await bench(t), { room, engine } = await evening(bed);
  // Nobody closes anything: the next run reads what the last one had written on its own.
  await until(async () => (await bed.state()).rooms[0].engine.phase === 'playing', 'written by itself');
  const next = await bed.start(), after = next.hub.get(room.id).engine;
  assert.equal(after.phase, 'playing');
  assert.ok(Math.abs(after.positionAt() - engine.positionAt()) < 0.3);
});

test('after a long stop, the film waits for its viewers where it stopped, fifteen seconds at most', () => {
  let time = 1_000_000;
  const saved = { epoch: 7, phase: 'playing', position: 500, wantsPlay: true, duration: 3600, members: ['a', 'b'].map(id => ({ id, catching: false, lastPosition: 499,
    report: { ready: true, position: 499, bufferedUntil: 550, coverUntil: 700, rtt: 5, age: 200 } })) };
  const room = new Room({ now: () => time });
  room.restore(saved, { downtime: 90_000 });
  assert.deepEqual([room.phase, room.position, room.wantsPlay], ['buffering', 500, true]);
  let sequence = 0;
  const report = id => room.report(id, { epoch: room.epoch, sequence: sequence++, position: room.positionAt(), bufferedUntil: 560, ready: true, rtt: 5 });
  room.resume('a', 500);
  for (let i = 0; i < 70; i++) { time += 200; report('a'); }
  assert.equal(room.phase, 'buffering');
  for (let i = 0; i < 10; i++) { time += 200; report('a'); }
  assert.equal(room.phase, 'playing');
  assert.equal(!!room.memberStatus('b').catching, true);
});

test('a paused room comes back paused, one whose film is gone does not, nor an expired one', async t => {
  const bed = await bench(t), run = await bed.start(), admin = await run.login();
  for (const code of ['kept-room', 'late-room']) await run.call('/api/rooms', { cookie: admin, method: 'POST', body: { movieId: MOVIE, code } });
  await run.stop();
  const state = await bed.state(); state.rooms.find(room => room.code === 'late-room').expires = Date.now() - 1;
  state.rooms.push({ ...state.rooms[0], id: 'x', code: 'orphan', movieId: '00000000-0000-4000-8000-000000000009' });
  await writeFile(bed.file, JSON.stringify(state));
  const next = await bed.start();
  assert.deepEqual(next.hub.list().map(room => room.code), ['kept-room']);
  assert.equal(next.hub.list()[0].id, state.rooms.find(room => room.code === 'kept-room').id);
});

test('[F30] no token is ever on disk, and the file is for the server alone', async t => {
  const bed = await bench(t), { run, admin, guests } = await evening(bed);
  const text = async () => readFile(bed.file, 'utf8');
  for (const when of ['running', 'stopped']) {
    for (const cookie of [admin, ...guests.map(guest => guest.cookie)]) {
      const token = cookie.split('=')[1];
      assert.match(token, /^[a-f0-9]{64}$/);
      assert.ok(!(await text()).includes(token), `a token is readable while ${when}`);
    }
    assert.ok(!(await text()).includes(PASSWORD));
    if (when === 'running') await run.stop();
  }
  if (process.platform !== 'win32') assert.equal((await stat(bed.file)).mode & 0o777, 0o600);
  // What is on disk opens nothing: a fingerprint is no cookie.
  const next = await bed.start(), [{ key }] = (await bed.state()).sessions;
  assert.equal((await next.call('/api/rooms', { cookie: `sid=${key}` })).status, 401);
  assert.equal((await next.call('/api/rooms', { cookie: admin })).status, 200);
});

test('[F30] changing the password still signs every administrator out, and nobody else', async t => {
  const bed = await bench(t), { run, admin, guests, room } = await evening(bed);
  await run.stop();
  const next = await bed.start({ password: 'another-long-password' });
  assert.equal((await next.call('/api/rooms', { cookie: admin })).status, 401);
  assert.equal((await next.call(`/api/rooms/${room.id}`, { cookie: guests[0].cookie })).status, 200);
  await next.stop();
  // Back to the old password: a session signed out stays so.
  const last = await bed.start();
  assert.equal((await last.call('/api/rooms', { cookie: admin })).status, 401);
});

test('a sign-out is not undone by a restart, and a broken file is started without', async t => {
  const bed = await bench(t), run = await bed.start(), admin = await run.login();
  await run.call('/api/logout', { cookie: admin, method: 'POST', body: {} });
  await run.stop();
  assert.equal((await (await bed.start()).call('/api/rooms', { cookie: admin })).status, 401);
  const broken = await bench(t);
  await writeFile(broken.file, '{"version":1,"savedAt":');
  assert.equal((await (await broken.start()).call('/healthz')).status, 200);
});

test('the probe rooms of the old file move to the new one, and stay readable by an older server', async t => {
  const bed = await bench(t), old = path.join(bed.dataDir, 'rooms.json');
  await writeFile(old, JSON.stringify([{ code: 'probe-room', movieId: MOVIE, probe: true, webcam: true, languages: ['fr', 'vi'] }]));
  const run = await bed.start();
  assert.deepEqual(run.hub.list().map(({ code, probe, languages }) => [code, probe, languages]), [['probe-room', true, ['fr', 'vi']]]);
  const kept = async () => JSON.parse(await readFile(old, 'utf8')).map(({ code, movieId, probe, webcam, languages }) => [code, movieId, probe, webcam, languages]);
  assert.deepEqual(await kept(), [['probe-room', MOVIE, true, true, ['fr', 'vi']]]);
  await run.stop();
  const next = await bed.start();
  assert.deepEqual(next.hub.list().map(room => room.code), ['probe-room']);
  // Closed, it comes back from neither.
  next.hub.remove(next.hub.list()[0].id);
  await next.stop();
  assert.deepEqual(await kept(), []);
  assert.deepEqual((await bed.start()).hub.list(), []);
});

test('[F37] the server itself gives an old film its segment map when it starts', { timeout: 60_000 }, async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'boot-')), generation = '11111111-2222-4333-8444-555555555555', folder = path.join(dataDir, 'movies', MOVIE, generation);
  await mkdir(folder, { recursive: true });
  for (const [stream, count] of [[0, 3], [1, 2]]) {
    await writeFile(path.join(folder, `stream_${stream}.m3u8`), `#EXTM3U\n${Array.from({ length: count }, (_, i) => `#EXTINF:4.000,\nsegment_${stream}_00000${i}.m4s`).join('\n')}\n#EXT-X-ENDLIST\n`);
    for (let i = 0; i < count; i++) await writeFile(path.join(folder, `segment_${stream}_00000${i}.m4s`), Buffer.alloc(100 * (stream + 1) + i));
  }
  await writeFile(path.join(dataDir, 'movies', MOVIE, 'movie.json'), JSON.stringify({ id: MOVIE, title: 'Old', status: 'ready', duration: 12, durationMeasured: true, generation, audio: [{ index: 1 }], subtitles: [], renditions: [{ id: 'original', streamIndex: 0 }] }));
  const server = spawn(process.execPath, [fileURLToPath(new URL('../src/server.js', import.meta.url))], { env: { ...process.env, DATA_DIR: dataDir, PORT: '0', ADMIN_PASSWORD: PASSWORD, APP_ORIGIN: '' }, stdio: 'ignore' });
  t.after(async () => { const gone = new Promise(resolve => server.once('exit', resolve)); server.kill(); await gone; await rm(dataDir, { recursive: true, force: true, maxRetries: 5 }); });
  const file = path.join(folder, 'segments.json'), deadline = Date.now() + 30_000;
  let map = null;
  while (!map && Date.now() < deadline) { map = await readFile(file, 'utf8').then(JSON.parse, () => null); await new Promise(resolve => setTimeout(resolve, 100)); }
  assert.deepEqual(map?.tracks, [{ stream: 0, type: 'video', durations: [4, 4, 4], bytes: [100, 101, 102] }, { stream: 1, type: 'audio', durations: [4, 4], bytes: [200, 201] }]);
});

test('a slow download does not hold the stop until its end', async t => {
  const bed = await bench(t), generation = '11111111-2222-4333-8444-555555555555';
  await mkdir(path.join(bed.dataDir, 'movies', MOVIE, generation), { recursive: true });
  await writeFile(path.join(bed.dataDir, 'movies', MOVIE, generation, 'segment_0_000000.m4s'), Buffer.alloc(64 * 1024 * 1024));
  await writeFile(path.join(bed.dataDir, 'movies', MOVIE, 'movie.json'), JSON.stringify({ id: MOVIE, title: 'Film', status: 'ready', duration: 3600, generation, audio: [], subtitles: [], renditions: [] }));
  const run = await bed.start(), admin = await run.login();
  // A reader that takes its first bytes and then nothing.
  const response = await run.call(`/media/${MOVIE}/segment_0_000000.m4s`, { cookie: admin }), reader = response.body.getReader();
  await reader.read();
  const at = Date.now(); await run.stop();
  assert.ok(Date.now() - at < 3500, `stopped in ${Date.now() - at} ms`);
  await reader.cancel().catch(() => {});
});

// A room of two restored after a short stop, both playing on at 2400 s, with what each page last said.
const restored = (fields = {}, options = { downtime: 3000 }) => {
  const clock = { time: 1_000_000 }, room = new Room({ now: () => clock.time });
  room.restore({ epoch: 7, phase: 'playing', position: 2400, wantsPlay: true, duration: 3600, members: ['a', 'b'].map(id => ({ id, catching: false, lastPosition: 2400,
    report: { ready: true, position: 2400, bufferedUntil: 2450, coverUntil: 2600, rtt: 5, age: 200 }, ...fields[id] })) }, options);
  const sequence = { a: 0, b: 0 };
  return { clock, room, report: (id, more = {}) => { const position = room.positionAt(); return room.report(id, { epoch: room.epoch, sequence: sequence[id]++, position, bufferedUntil: position + 50, coverUntil: position + 200, ready: true, rtt: 5, ackStartsAt: null, ...more }); } };
};

test('the first page back does not move the film when it was not where the film is', () => {
  // Its film was broken, or its sound never allowed: its picture stands at 600 s.
  const broken = restored({ b: { catching: true, astray: true, failed: true } });
  broken.room.resume('b', 600);
  assert.deepEqual([broken.room.phase, Math.round(broken.room.positionAt())], ['playing', 2403]);
  // In step until then but short of film during the stop, while the other one plays on.
  const late = restored();
  late.clock.time += 20_000; late.room.resume('b', 2405);
  assert.deepEqual([late.room.phase, Math.round(late.room.positionAt())], ['playing', 2423]);
  // Alone, its picture is the film.
  const alone = restored({ a: { catching: true, astray: true } });
  alone.clock.time += 20_000; alone.room.resume('b', 2405);
  assert.equal(alone.room.position, 2405);
});

test('what makes a page a poor witness is kept through a restart, and ends once it is in step', () => {
  const { room, report } = restored();
  for (const id of ['a', 'b']) { room.resume(id, room.positionAt()); report(id); }
  report('b', { ready: false, failure: 'Lecture impossible', position: 600, bufferedUntil: 600, coverUntil: 600 });
  const kept = () => { const { astray, failed } = room.save().members.find(member => member.id === 'b'); return [astray, failed]; };
  assert.deepEqual(kept(), [true, true]);
  report('b');
  assert.deepEqual(kept(), [false, false]);
});

test('a room whose viewers did not come through the restart does not play to nobody', () => {
  const room = new Room();
  room.restore({ epoch: 3, phase: 'playing', position: 900, wantsPlay: true, duration: 3600, members: [] }, { downtime: 2000 });
  assert.deepEqual([room.phase, room.position, room.wantsPlay], ['paused', 900, false]);
});

test('the patience of a restart does not run out during a later wait', () => {
  const { clock, room, report } = restored({}, { downtime: 60_000 });
  for (const id of ['a', 'b']) room.resume(id, 2400);
  const run = (seconds, ids, more) => { for (let i = 0; i < seconds * 5; i++) { clock.time += 200; for (const id of ids) report(id, more?.[id]); room.tick(); } };
  run(8, ['a', 'b']);
  assert.equal(room.phase, 'playing');
  // B runs dry, and is then lost: it is waited for, whatever the restart had planned.
  report('b', { bufferedUntil: room.positionAt() + 1, coverUntil: room.positionAt() + 1 });
  room.absent('b'); run(12, ['a']);
  assert.equal(room.phase, 'buffering');
});

test('probe rooms stay in their old file until the new one is written', async t => {
  const bed = await bench(t), old = path.join(bed.dataDir, 'rooms.json');
  await writeFile(old, JSON.stringify([{ code: 'probe-room', movieId: MOVIE, probe: true, languages: ['fr', 'ko'] }]));
  await assert.rejects(bed.start({ password: 'short' }));
  await stat(old);
  // A disk that takes nothing.
  await mkdir(`${bed.file}.tmp`);
  t.mock.method(console, 'warn', () => {});
  const run = await bed.start();
  assert.deepEqual(run.hub.list().map(room => room.code), ['probe-room']);
  await stat(old);
});

test('once the last state is written, nothing more is accepted', async t => {
  const bed = await bench(t), run = await bed.start(), admin = await run.login();
  const closing = run.stop();
  const answer = await run.call('/api/logout', { cookie: admin, method: 'POST', body: {} }).then(response => response.status, () => 'refused');
  await closing;
  assert.ok([503, 'refused'].includes(answer), `${answer}`);
  assert.equal((await (await bed.start()).call('/api/rooms', { cookie: admin })).status, 200);
});
