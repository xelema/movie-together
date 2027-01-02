import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { WebSocket } from 'ws';
import { createRoomHub } from '../src/sync/hub.js';
import { createSettings } from '../src/settings.js';

// The seat of a viewer outlives the websocket it came on: protocol 2, lot 4a of the roadmap.
// Everything runs on a real server with real sockets.
export async function bench(t, { saved = {}, webcam = false } = {}) {
  const sessions = new Map(), lines = [];
  const sessionFor = request => {
    const name = /s=([\w-]+)/.exec(request.headers.cookie ?? '')?.[1];
    if (!name) return null;
    if (!sessions.has(name)) sessions.set(name, { name, admin: false, active: true, expires: Date.now() + 3600_000 });
    return sessions.get(name);
  };
  const hub = createRoomHub({ origin: 'http://localhost', settings: createSettings({ env: {}, saved: { outageMax: 1, sweepMs: 1000, ...saved } }), sessionFor,
    sessionActive: session => session.active, canAccess: () => true, movieFor: () => ({ id: 'movie' }), moviePlayable: () => true,
    journal: { write: (name, entries) => lines.push(...entries) } });
  const server = http.createServer();
  hub.attach(server);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const room = hub.create({ movieId: 'movie', duration: 1000, code: 'seat-room', webcam });
  const sockets = [];
  t.after(async () => { for (const socket of sockets) { clearInterval(socket.reporter); socket.terminate(); } await hub.close(); server.close(); });
  const open = (session, { seat, v = 2, at, refused = false } = {}) => new Promise((resolve, reject) => {
    const query = `room=${room.id}${v ? `&v=${v}` : ''}${seat ? `&seat=${seat.padStart(32, '0')}` : ''}${at === undefined ? '' : `&at=${at}`}`;
    const socket = new WebSocket(`ws://127.0.0.1:${server.address().port}/ws?${query}`, { headers: { Origin: 'http://localhost', Cookie: `s=${session}` } });
    sockets.push(socket);
    Object.assign(socket, { states: [], messages: [], sequence: 0, fields: {} });
    socket.closed = new Promise(done => socket.on('close', code => { done(code); if (refused) resolve(code); }));
    socket.on('message', data => {
      const message = JSON.parse(data);
      socket.messages.push(message);
      if (message.type === 'state') socket.states.push(message);
      if (message.type === 'welcome') { socket.welcome = message; socket.id = message.id; resolve(socket); }
    });
    socket.on('error', error => refused ? resolve(error) : reject(error));
    socket.say = message => socket.send(JSON.stringify(message));
    socket.command = (command, more = {}) => socket.say({ type: 'command', command, epoch: room.engine.epoch, ...more });
    // What a browser in step sends: `fields` changes it.
    socket.report = () => {
      const { engine } = room;
      if (socket.readyState !== WebSocket.OPEN) return;
      const position = socket.position?.() ?? engine.positionAt();
      socket.say({ type: 'report', epoch: engine.epoch, sequence: socket.sequence++, position, bufferedUntil: Math.min(1000, position + 60), bufferedStart: 0,
        ready: true, rtt: 1, ackStartsAt: engine.startsAt, ...socket.fields });
    };
    socket.live = () => { socket.reporter = setInterval(socket.report, 40); return socket; };
  });
  return { hub, room, lines, sessions, open, engine: room.engine };
}
export const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
export async function until(condition, label, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (!condition()) { if (Date.now() > deadline) throw new Error(`${label}: timed out`); await wait(10); }
}
const start = async ({ engine }, ...sockets) => {
  for (const socket of sockets) if (!socket.reporter) socket.live();
  sockets[0].command('play');
  await until(() => engine.phase === 'playing' && performance.now() > engine.startsAt, 'start');
};

test('welcome says the protocol, the server run and whether the seat was kept', async t => {
  const { open } = await bench(t);
  const a = await open('alice', { seat: 'a' });
  assert.equal(a.welcome.protocol, 2);
  assert.match(a.welcome.bootId, /^[a-f0-9-]{36}$/);
  assert.equal(a.welcome.resumed, false);
  assert.equal(a.welcome.sync.outageMax, 1000);
  const old = await open('bob', { v: 0 });
  assert.equal(old.welcome.bootId, a.welcome.bootId);
});

test('a socket lost for any reason but a goodbye leaves the seat, the epoch and the wish to play', async t => {
  const bed = await bench(t), { engine, open, room } = bed;
  const a = await open('alice', { seat: 'a' }), b = await open('bob', { seat: 'b' });
  await start(bed, a, b);
  const { epoch } = engine;
  for (const leave of [() => b.terminate(), socket => socket.close(1001), socket => socket.close(3000)]) {
    const current = bed.b ?? b;
    clearInterval(current.reporter); leave(current); await current.closed;
    await until(() => ![...room.clients].some(client => client.memberId === b.id), 'the socket is gone');
    assert.equal(engine.members.has(b.id), true);
    assert.equal(engine.wantsPlay, true);
    assert.ok(a.states.at(-1).members.some(member => member.id === b.id));
    bed.b = await open('bob', { seat: 'b' });
    assert.deepEqual([bed.b.id, bed.b.welcome.resumed], [b.id, true]);
    bed.b.live();
  }
  assert.equal(engine.epoch, epoch);
  assert.equal(engine.phase, 'playing');
});

test('saying goodbye, or a session that ended, pauses the room at once', async t => {
  const bed = await bench(t), { engine, open } = bed;
  const a = await open('alice', { seat: 'a' });
  let b = await open('bob', { seat: 'b' });
  await start(bed, a, b);
  clearInterval(b.reporter); b.close(1000);
  await until(() => !engine.members.has(b.id), 'bob left');
  assert.equal(engine.phase, 'paused'); assert.equal(engine.wantsPlay, false); assert.equal(engine.cause, 'leave');
  b = await open('bob', { seat: 'b2' });
  await start(bed, a, b);
  bed.sessions.get('bob').active = false;
  clearInterval(b.reporter); b.terminate();
  await until(() => !engine.members.has(b.id), 'the session ended');
  assert.equal(engine.wantsPlay, false);
});

test('[F25] a seat nobody came back to expires: the room pauses, like on any departure', async t => {
  const bed = await bench(t), { engine, open, lines } = bed;
  const a = await open('alice', { seat: 'a' }), b = await open('bob', { seat: 'b' });
  await start(bed, a, b);
  clearInterval(b.reporter); b.terminate();
  await wait(600);
  assert.equal(engine.members.has(b.id), true);
  await until(() => !engine.members.has(b.id), 'the seat expires');
  assert.equal(engine.phase, 'paused'); assert.equal(engine.cause, 'leave');
  assert.ok(lines.some(line => line.type === 'seat' && line.kind === 'expired' && line.member === b.id));
  const late = await open('bob', { seat: 'b' });
  assert.equal(late.welcome.resumed, false);
  assert.notEqual(late.id, b.id);
});

test('a reloaded page takes the seat its session left, without a second person in the room', async t => {
  const bed = await bench(t), { engine, open, hub, room } = bed;
  const a = await open('alice', { seat: 'a' }), b = await open('bob', { seat: 'b' });
  await start(bed, a, b);
  clearInterval(b.reporter); b.close(1001);
  await until(() => room.clients.size === 1, 'bob left the page');
  const again = await open('bob', { seat: 'b2' });
  assert.equal(again.welcome.resumed, false);
  assert.deepEqual([...engine.members.keys()].sort(), [a.id, again.id].sort());
  assert.equal(engine.wantsPlay, true);
  assert.equal(hub.countSessions(room), 2);
});

test('two live tabs of one person live side by side', async t => {
  const { engine, open, room } = await bench(t);
  const one = await open('bob', { seat: '1' }), two = await open('bob', { seat: '2' });
  assert.deepEqual([...engine.members.keys()].sort(), [one.id, two.id].sort());
  one.say({ type: 'ping', sentAt: 1 });
  await until(() => one.messages.some(message => message.type === 'pong'), 'the first tab still answers');
  assert.equal(room.clients.size, 2);
  // The limit counts seats: a third tab is refused, coming back on a taken seat is not.
  assert.ok(await open('bob', { seat: '3', refused: true }) instanceof Error);
  assert.equal((await open('bob', { seat: '2' })).id, two.id);
});

test('closing one of two tabs stops nobody, whatever the way', async t => {
  const bed = await bench(t), { engine, open } = bed;
  const a = await open('alice', { seat: 'a' }), one = await open('bob', { seat: '1' });
  let two = await open('bob', { seat: '2' });
  await start(bed, a, one, two);
  clearInterval(two.reporter); two.close(1000);
  await until(() => !engine.members.has(two.id), 'the tab said goodbye');
  assert.equal(engine.wantsPlay, true); assert.equal(engine.phase, 'playing');
  two = (await open('bob', { seat: '3' })).live();
  await until(() => engine.phase === 'playing' && performance.now() > engine.startsAt, 'start again');
  const { epoch } = engine;
  clearInterval(two.reporter); two.close(1001);
  // Its seat is kept for a second, then goes without a word.
  await until(() => !engine.members.has(two.id), 'the seat expires');
  assert.deepEqual([engine.phase, engine.epoch], ['playing', epoch]);
});

test('a seat that expires after the room went on without it pauses nobody', async t => {
  const bed = await bench(t), { engine, open } = bed;
  const a = await open('alice', { seat: 'a' }), b = await open('bob', { seat: 'b' });
  await start(bed, a, b);
  clearInterval(b.reporter); b.terminate();
  await until(() => engine.members.get(b.id)?.connected === false, 'bob is cut off');
  a.command('seek', { position: 300 });
  await until(() => engine.phase === 'playing' && engine.position === 300, 'alice goes on');
  await until(() => !engine.members.has(b.id), 'the seat expires');
  assert.equal(engine.phase, 'playing'); assert.equal(engine.wantsPlay, true);
});

test('a page that comes back after its seat expired, alone, finds the film where it was', async t => {
  const bed = await bench(t), { engine, open } = bed, a = await open('alice', { seat: 'a' });
  a.fields = { coverUntil: 900 };
  await start(bed, a);
  await wait(400);
  const left = engine.positionAt();
  clearInterval(a.reporter); a.terminate();
  await until(() => !engine.members.size, 'the seat expires');
  assert.ok(Math.abs(engine.position - left) < 0.3, `${engine.position} against ${left}`);
  const back = await open('alice', { seat: 'a', at: (left + 0.5).toFixed(2) });
  assert.equal(back.welcome.resumed, false);
  assert.ok(Math.abs(engine.position - left - 0.5) < 0.02, `${engine.position}`);
});

test('[F21] a replaced socket that talks and then closes changes nothing', async t => {
  const bed = await bench(t), { engine, open, lines } = bed;
  const a = await open('alice', { seat: 'a' }), b = await open('bob', { seat: 'b' });
  await start(bed, a, b);
  clearInterval(b.reporter);
  // The old socket is still open on the server, as after a change of network.
  const serverSide = [...bed.room.clients].find(client => client.memberId === b.id);
  const old = b, back = (await open('bob', { seat: 'b' })).live();
  assert.deepEqual([back.id, back.welcome.resumed], [old.id, true]);
  const { epoch } = engine, members = [...engine.members.keys()];
  // Whatever was still on its way: a report, a pause, a goodbye.
  const late = () => { try { old.say({ type: 'report', epoch, sequence: 999_999, position: 0, bufferedUntil: 0, ready: false }); old.command('pause'); old.say({ type: 'identify', name: 'Ghost' }); } catch { } };
  late(); old.close(1000);
  // The server ends the old one at once: what had already arrived by then is read all the same.
  serverSide.emit('message', Buffer.from(JSON.stringify({ type: 'command', command: 'pause', epoch })), false);
  serverSide.emit('message', Buffer.from(JSON.stringify({ type: 'identify', name: 'Ghost' })), false);
  await wait(300);
  assert.equal(engine.epoch, epoch); assert.equal(engine.phase, 'playing'); assert.equal(engine.wantsPlay, true);
  assert.deepEqual([...engine.members.keys()], members);
  assert.ok(!a.states.at(-1).members.some(member => member.name === 'Ghost'));
  assert.ok(!lines.some(line => line.type === 'error'));
  back.say({ type: 'ping', sentAt: 2 });
  await until(() => back.messages.some(message => message.type === 'pong'), 'the new socket still lives');
});

test('the seat of somebody cut off is not given away', async t => {
  const { open, hub, room } = await bench(t, { webcam: true });
  await open('alice', { seat: 'a' });
  const b = await open('bob', { seat: 'b' });
  await open('alice', { seat: 'a' });
  b.terminate();
  await until(() => ![...room.clients].some(client => client.memberId === b.id), 'bob is cut off');
  assert.equal(hub.countSessions(room), 2);
  // A full séance closes with a code the page can show.
  assert.equal(await open('carol', { seat: 'c', refused: true }), 4001);
  assert.equal((await open('bob', { seat: 'b' })).id, b.id);
});

test('[F25] a camera outlives a short cut, and its peer learns a departure only when it is one', async t => {
  const { open, room } = await bench(t, { webcam: true });
  const a = await open('alice', { seat: 'a' });
  let b = await open('bob', { seat: 'b' });
  const camera = socket => socket.messages.filter(message => message.type === 'webcam').map(({ action, from, active }) => active === undefined ? [action, from] : [action, from, active]);
  b.say({ type: 'webcam', action: 'status', active: true });
  await until(() => camera(a).length === 2, 'alice sees the camera');
  b.terminate();
  await until(() => room.clients.size === 1, 'bob is cut off');
  await wait(100);
  assert.deepEqual(camera(a).filter(([action]) => action === 'peer-left'), []);
  b = await open('bob', { seat: 'b' });
  // Both are told, so that whichever lost the connection asks for it again.
  await until(() => camera(a).some(([action, from]) => action === 'peer-resumed' && from === b.id), 'alice is told');
  a.say({ type: 'webcam', action: 'status', active: true });
  await until(() => camera(b).some(([action, from, active]) => action === 'status' && from === a.id && active), 'bob sees alice');
  b.terminate();
  await until(() => camera(a).some(([action]) => action === 'peer-left'), 'the seat expires', 4000);
});

test('an older page keeps its rules: its departure pauses, its second tab replaces the first', async t => {
  const bed = await bench(t), { engine, open } = bed;
  const a = await open('alice', { seat: 'a' }), old = await open('bob', { v: 0 });
  await start(bed, a, old);
  const second = await open('bob', { v: 0 });
  assert.deepEqual([...engine.members.keys()].sort(), [a.id, second.id].sort());
  clearInterval(old.reporter); old.terminate(); second.live();
  await wait(100);
  assert.equal(engine.wantsPlay, true);
  clearInterval(second.reporter); second.terminate();
  await until(() => !engine.members.has(second.id), 'gone at once');
  assert.equal(engine.wantsPlay, false);
});

test('a guest sees who gathers film and what each link promises, and can start without waiting', async t => {
  const bed = await bench(t), a = await bed.open('a', { seat: 'a' }), b = await bed.open('b', { seat: 'b' });
  await start(bed, a, b);
  b.fields = { outlook: { state: 'risk', minutes: 72 }, bufferedUntil: bed.engine.positionAt() + 1 };
  await until(() => bed.engine.phase === 'buffering', 'shortage');
  b.fields = { outlook: { state: 'risk', minutes: 72 }, ready: false, blockers: ['ahead'] };
  const seen = () => a.states.at(-1).members.find(member => member.id === b.id);
  await until(() => seen().gathering, 'gathering');
  assert.deepEqual(seen().outlook, { state: 'risk', minutes: 72 });
  assert.equal('blockers' in seen(), false);
  a.command('go');
  await until(() => bed.engine.phase === 'playing', 'start at once');
});
