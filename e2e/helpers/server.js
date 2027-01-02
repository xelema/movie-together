// The application in a process of its own, so a test can stop it dead or restart it.
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { rm } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { STORE } from './films.js';

const SELF = fileURLToPath(import.meta.url);
export const PASSWORD = 'fluidity-test-password';
// What production runs with, read on 2 January 2027.
const SETTINGS = { MIN_BUFFER_SECONDS: '8', LOW_BUFFER_SECONDS: '5', LOGIN_LIMIT: '1000', INVITE_LIMIT: '1000' };

if (process.argv[1] === SELF) {
  const { createApplication } = await import('../../src/app.js');
  const port = Number(process.env.PORT);
  const application = createApplication({ dataDir: process.env.DATA_DIR, origin: `http://127.0.0.1:${port}`,
    password: process.env.BENCH_PASSWORD ?? PASSWORD });
  application.server.listen(port, '127.0.0.1');
  // Windows has no SIGTERM: the bench asks for the same orderly stop on the process channel.
  const stop = async () => { await application.close(); process.exit(0); };
  process.on('SIGTERM', stop); process.on('message', message => { if (message === 'stop') stop(); });
}

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close(); await once(probe, 'close');
  return port;
}

export async function startServer({ env = {}, keep = false, port } = {}) {
  port ??= await freePort();
  if (!keep) for (const leftover of ['rooms.json', 'state.json', 'settings.json', 'telemetry']) await rm(path.join(STORE, leftover), { recursive: true, force: true });
  const server = { port, origin: `http://127.0.0.1:${port}`, log: '' };
  const start = async (more = {}) => {
    const child = server.child = spawn(process.execPath, [SELF], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      env: { ...process.env, ...SETTINGS, ...env, ...more, PORT: String(port), DATA_DIR: STORE } });
    child.stdout.on('data', data => { server.log += data; }); child.stderr.on('data', data => { server.log += data; });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline && child.exitCode === null) {
      if (await fetch(`${server.origin}/healthz`).then(response => response.ok, () => false)) return server;
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    throw new Error(`the bench server did not start\n${server.log}`);
  };
  // `orderly` is a deployment, otherwise a crash.
  server.stop = async ({ orderly = false } = {}) => {
    const { child } = server;
    if (child.exitCode !== null || child.signalCode) return;
    const gone = once(child, 'exit');
    if (orderly) child.send('stop'); else child.kill('SIGKILL');
    await gone;
  };
  server.start = start;
  const call = async (cookie, method, url, body) => {
    const response = await fetch(server.origin + url, { method, body: body && JSON.stringify(body),
      headers: { Origin: server.origin, ...(cookie && { Cookie: cookie }), ...(body && { 'Content-Type': 'application/json' }) } });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${url} ${response.status} ${text}`);
    return { json: text ? JSON.parse(text) : null, cookie: response.headers.get('set-cookie')?.split(';')[0] };
  };
  server.call = call;
  server.login = async (password = PASSWORD) => { server.admin = (await call(null, 'POST', '/api/login', { password })).cookie; };
  server.room = async (movieId, options = {}) => (await call(server.admin, 'POST', '/api/rooms', { movieId, ...options })).json;
  server.guest = async code => (await call(null, 'POST', '/api/join', { code })).cookie;
  await start();
  await server.login();
  return server;
}
