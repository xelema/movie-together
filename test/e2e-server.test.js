import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SERVER = fileURLToPath(new URL('../e2e/server.js', import.meta.url));

async function freePort() {
  const probe = net.createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address();
  probe.close();
  await once(probe, 'close');
  return port;
}

async function healthy(port, child) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`e2e server exited with code ${child.exitCode}`);
    try { if ((await fetch(`http://127.0.0.1:${port}/healthz`)).ok) return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('e2e server never became healthy');
}

// Playwright hard-kills its web server, so what the previous run left on disk is
// only ever removed by the next start on the same port.
test('the e2e server reuses the data folder of its port and leaves the others alone', async t => {
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'movie-night-e2e-'));
  t.after(() => rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const root = path.join(cwd, 'data', 'e2e');
  const port = await freePort();
  const own = `run-${port}`;
  const others = ['0b0f5a3e-6d53-4b7e-9f0e-2f4f1f3c9a11', `run-${port}0`];
  for (const folder of [own, ...others]) {
    await mkdir(path.join(root, folder, 'movies'), { recursive: true });
    await writeFile(path.join(root, folder, 'movies', 'leftover'), folder);
  }

  const child = spawn(process.execPath, [SERVER], { cwd, env: { ...process.env, E2E_PORT: String(port) }, stdio: 'ignore' });
  try { await healthy(port, child); }
  finally { if (child.exitCode === null) { child.kill('SIGKILL'); await once(child, 'exit'); } }

  assert.deepEqual((await readdir(root)).sort(), [own, ...others, 'fixture.mp4'].sort());
  await assert.rejects(access(path.join(root, own, 'movies', 'leftover')), { code: 'ENOENT' });
  for (const folder of others) assert.equal(await readFile(path.join(root, folder, 'movies', 'leftover'), 'utf8'), folder);
});
