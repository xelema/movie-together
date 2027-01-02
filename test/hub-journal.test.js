import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { WebSocket } from 'ws';
import { createRoomHub } from '../src/sync/hub.js';
import { createSettings } from '../src/settings.js';

const ORIGIN = 'http://localhost';

// A hub over a real websocket server, with a journal sink capturing every
// record() call as flat { file, ...entry } lines.
const boot = (t, { session = null, voiceService = null, voiceTiming = {} } = {}) => {
  const lines = [];
  const journal = { write: (name, entries) => lines.push(...entries.map(entry => ({ file: name, ...entry }))) };
  const hub = createRoomHub({ origin: ORIGIN, settings: createSettings({ env: {} }),
    sessionFor: () => session, sessionActive: () => true,
    canAccess: (s, room) => !!room && !!s?.rooms.has(room.id),
    movieFor: () => null, moviePlayable: () => true, voiceService, voiceTiming, journal });
  const server = createServer();
  hub.attach(server);
  t.after(async () => { await hub.close(); server.close(); });
  return { hub, server, lines };
};

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', function () { resolve(`ws://127.0.0.1:${this.address().port}`); }));

const connect = (base, roomId) => new Promise((resolve, reject) => {
  const socket = new WebSocket(`${base}/ws?room=${roomId}`, { headers: { Origin: ORIGIN } });
  const client = { socket, messages: [] };
  socket.on('error', reject);
  socket.on('close', (code, reason) => reject(Object.assign(new Error('closed'), { code, reason: String(reason) })));
  socket.on('message', data => {
    const message = JSON.parse(data);
    client.messages.push(message);
    if (message.type === 'welcome') resolve(client);
  });
});

// The pong answers after every earlier message was processed by the room.
const settle = client => new Promise(resolve => {
  const sentAt = Math.random();
  const onMessage = data => {
    const message = JSON.parse(data);
    if (message.type === 'pong' && message.sentAt === sentAt) { client.socket.off('message', onMessage); resolve(); }
  };
  client.socket.on('message', onMessage);
  client.socket.send(JSON.stringify({ type: 'ping', sentAt }));
});

test('a rejected upgrade records the failing condition', async t => {
  const session = { admin: false, rooms: new Set(), expires: Date.now() + 3600_000 };
  const { hub, server, lines } = boot(t, { session });
  const room = hub.create({ movieId: 'movie', duration: 100, code: 'refuse-room' });
  const base = await listen(server);
  // No access to the room: the refusal must be named, not silent.
  await assert.rejects(connect(base, room.id), /403/);
  const refused = lines.find(line => line.type === 'refused');
  assert.equal(refused.reason, 'access');
  assert.equal(refused.file, 'refuse-room-server');
  assert.equal(refused.path, `/ws?room=${room.id}`);
});

test('connect, commands and phase moves are journaled with their cause', async t => {
  const session = { admin: true, rooms: new Set(), expires: Date.now() + 3600_000 };
  const { hub, server, lines } = boot(t, { session });
  const room = hub.create({ movieId: 'movie', duration: 100, code: 'causal-room' });
  session.rooms.add(room.id);
  const base = await listen(server);
  const client = await connect(base, room.id);
  const memberId = client.messages.find(message => message.type === 'welcome').id;

  const connected = lines.find(line => line.type === 'connect');
  assert.equal(connected.file, 'causal-room-server');
  assert.equal(connected.member, memberId);
  assert.equal(connected.admin, true);
  assert.ok(hub.memberSeen(room.id, memberId));
  assert.equal(hub.memberSeen(room.id, 'ffffffff-ffff-ffff-ffff-ffffffffffff'), false);

  const epoch = client.messages.find(message => message.type === 'state').state.epoch;
  client.socket.send(JSON.stringify({ type: 'command', command: 'play', epoch }));
  await settle(client);
  assert.equal(lines.find(line => line.type === 'command' && line.result === 'applied')?.cmd, 'play');
  assert.equal(lines.find(line => line.type === 'phase' && line.to === 'buffering')?.cause, 'play');

  client.socket.send(JSON.stringify({ type: 'command', command: 'seek', position: 5, epoch: epoch + 99 }));
  await settle(client);
  assert.equal(lines.find(line => line.type === 'command' && line.result === 'stale-epoch')?.cmd, 'seek');

  client.socket.close();
  await new Promise(resolve => client.socket.on('close', resolve));
  // Wait for the server-side close handler to flush the disconnect journal entry.
  const deadline = Date.now() + 2000;
  while (!lines.some(line => line.type === 'disconnect') && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const disconnect = lines.find(line => line.type === 'disconnect');
  assert.equal(disconnect.member, memberId);
  assert.equal(disconnect.reason, 'client');
});

test('voice events never carry transcript or translation text', async t => {
  const session = { admin: true, rooms: new Set(), expires: Date.now() + 3600_000 };
  const live = { sent: [], onText: null, onSource: null, onEnd: null,
    send(chunk) { this.sent.push(chunk); },
    flush() { queueMicrotask(() => { this.onSource?.('transcription secrète'); this.onText?.('비밀 번역'); }); },
    close() {} };
  const { hub, server, lines } = boot(t, {
    session, voiceService: { openSession: () => live }, voiceTiming: { idleMs: 40 } });
  const room = hub.create({ movieId: 'movie', duration: 100, code: 'voix-log', voice: true });
  session.rooms.add(room.id);
  const base = await listen(server);
  const client = await connect(base, room.id);
  client.socket.send(JSON.stringify({ type: 'voice', action: 'start', lang: 'fr' }));
  // A 300 Hz tone trips the speech gate and opens the upstream session.
  const pcm = Buffer.alloc(960 * 4);
  for (let i = 0; i < pcm.length / 2; i++) pcm.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 300 * i / 16000) * 0.3 * 32767), i * 2);
  client.socket.send(pcm);
  await settle(client);
  client.socket.send(JSON.stringify({ type: 'voice', action: 'stop' }));
  await new Promise(resolve => {
    const onMessage = data => {
      const message = JSON.parse(data);
      if (message.type === 'voice' && message.state === 'result') { client.socket.off('message', onMessage); resolve(); }
    };
    client.socket.on('message', onMessage);
  });
  const voice = lines.filter(line => line.type === 'voice');
  assert.ok(voice.some(line => line.kind === 'started') && voice.some(line => line.kind === 'session'));
  assert.ok(voice.some(line => line.kind === 'completed'));
  for (const line of voice) {
    assert.ok(!JSON.stringify(line).includes('secrète') && !JSON.stringify(line).includes('비밀'));
  }
});

// Reports like a browser's, every 50 ms, until `stop()`. `fields` overrides them.
const report = (client, fields = {}) => {
  const overrides = { ...fields };
  let sequence = 0;
  const latest = () => client.messages.filter(message => message.type === 'state').at(-1)?.state;
  const timer = setInterval(() => {
    const state = latest();
    if (!state || client.socket.readyState !== WebSocket.OPEN) return;
    const elapsed = state.phase === 'playing' ? Math.max(0, performance.now() - state.startsAt) / 1000 : 0;
    client.socket.send(JSON.stringify({ type: 'report', epoch: state.epoch, sequence: sequence++, position: state.position + elapsed,
      bufferedUntil: 100, bufferedStart: 0, ready: true, rtt: 1, ackStartsAt: state.startsAt, ...overrides }));
  }, 50);
  return { overrides, latest, stop: () => clearInterval(timer) };
};
const until = async (condition, label) => {
  const deadline = Date.now() + 5000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`${label}: timed out`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};

test('[F02] the journal says who stopped the film and why, how sockets closed, and sums the séance up', async t => {
  const session = { admin: true, rooms: new Set(), expires: Date.now() + 3600_000 };
  const { hub, server, lines } = boot(t, { session });
  const room = hub.create({ movieId: 'movie', duration: 100, code: 'resume-room' });
  session.rooms.add(room.id);
  const base = await listen(server);
  const client = await connect(base, room.id);
  const memberId = client.messages.find(message => message.type === 'welcome').id;
  const reports = report(client);
  t.after(reports.stop);
  await until(() => reports.latest(), 'first state');
  client.socket.send(JSON.stringify({ type: 'command', command: 'play', epoch: reports.latest().epoch }));
  await until(() => lines.some(line => line.type === 'phase' && line.to === 'playing'), 'start');
  assert.ok(lines.find(line => line.type === 'phase' && line.to === 'playing').lead >= 0);
  await new Promise(resolve => setTimeout(resolve, 700));

  // The member stalls: the freeze names it, with what it said of itself.
  Object.assign(reports.overrides, { ready: false, blockers: ['data'], failure: 'Lecture impossible' });
  const frozen = () => lines.find(line => line.type === 'phase' && line.from === 'playing' && line.to === 'buffering');
  await until(frozen, 'freeze');
  assert.equal(frozen().cause, 'not-ready');
  assert.deepEqual(frozen().members.map(({ id, reason, blockers, failure }) => ({ id, reason, blockers, failure })),
    [{ id: memberId, reason: 'not-ready', blockers: ['data'], failure: 'Lecture impossible' }]);
  await new Promise(resolve => setTimeout(resolve, 300));
  Object.assign(reports.overrides, { ready: true, blockers: null, failure: null });
  await until(() => lines.filter(line => line.type === 'phase' && line.to === 'playing').length === 2, 'restart');

  reports.stop();
  client.socket.removeAllListeners('close');
  client.socket.close(4321, 'test');
  await until(() => lines.some(line => line.type === 'disconnect'), 'disconnect');
  assert.equal(lines.find(line => line.type === 'disconnect').code, 4321);

  hub.remove(room.id);
  const summary = lines.find(line => line.type === 'summary');
  assert.equal(summary.reason, 'remove');
  assert.equal(summary.freezes, 1);
  assert.equal(summary.causes['not-ready'].n, 1);
  assert.ok(summary.frozen >= 0.3 && summary.frozen < 3, `frozen ${summary.frozen}`);
  assert.equal(summary.members[memberId].n, 1);
  assert.equal(summary.departures.leave.n, 1);
});

test('a séance still open when the server stops is summed up too', async t => {
  const { hub, lines } = boot(t);
  hub.create({ movieId: 'movie', duration: 100, code: 'stop-room' });
  await hub.close();
  assert.deepEqual(lines.filter(line => line.type === 'summary').map(line => [line.file, line.reason]), [['stop-room-server', 'stop']]);
});
