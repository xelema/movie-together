import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os, { getPriority } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { once } from 'node:events';
import { createApplication } from '../src/app.js';
import { inBackground } from '../src/background.js';

const guardFile = fileURLToPath(new URL('../deploy/guard.mjs', import.meta.url));
const guard = url => new Promise((resolve, reject) => execFile(process.execPath, [guardFile], { env: { ...process.env, ACTIVITY_URL: url } },
  (error, stdout) => error ? reject(error) : resolve(stdout.trim())));

test('[F31] the guard holds a deployment back during a film, and lets it through otherwise', async t => {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'guard-'));
  const application = createApplication({ dataDir, password: 'guard-test-password', env: {} });
  await new Promise(resolve => application.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await application.close(); await rm(dataDir, { recursive: true, force: true }); });
  const url = `http://127.0.0.1:${application.server.address().port}/api/activity`;
  assert.equal(await guard(url), 'free');
  // Created and never opened, as a probe room after each restart.
  const room = application.hub.create({ movieId: 'm', duration: 7200, code: 'film-night' });
  assert.equal(await guard(url), 'free');
  const at = (phase, minutes, played = true) => { room.engine.phase = phase; Object.assign(room, { played, phaseAt: Date.now() - minutes * 60_000 }); };
  at('playing', 130);
  assert.equal(await guard(url), 'busy');
  at('paused', 29); assert.equal(await guard(url), 'busy');
  at('buffering', 2); assert.equal(await guard(url), 'busy');
  // Forgotten on pause, or stuck behind a tab left open: not a film any more.
  at('paused', 31); assert.equal(await guard(url), 'free');
  at('buffering', 31); assert.equal(await guard(url), 'free');
  // A server that is down or too old to answer must stay deployable.
  assert.equal(await guard(url.replace('activity', 'nothing')), 'free');
  assert.equal(await guard('http://127.0.0.1:9/'), 'free');
  // The outside world learns nothing, not even through the proxy.
  assert.equal((await fetch(url, { headers: { 'X-Forwarded-For': '203.0.113.5' } })).status, 404);
});

test('[F31] both workflows ask the guard before they build or switch, and a manual run can force', async () => {
  const workflow = async name => (await readFile(new URL(`../.github/workflows/${name}.yml`, import.meta.url), 'utf8')).replaceAll('\r\n', '\n')
    .split('\n      - ').map(step => ({ name: /^name: (.*)/.exec(step)?.[1], condition: /\n {8}if: (.*(?:\n {10}.*)*)/.exec(step)?.[1] ?? '', text: step }));
  const deploy = await workflow('deploy'), order = name => deploy.findIndex(step => step.name === name);
  assert.ok(order('Un film est-il en cours ?') < order("Construire l'image du commit"));
  assert.ok(order('Toujours aucun film ?') < order('Basculer le service app') && order('Toujours aucun film ?') > order("Construire l'image du commit"));
  for (const name of ["Construire l'image du commit", 'Basculer le service app']) assert.match(deploy[order(name)].condition, /steps\.guard\.outputs\.busy != 'true'/, name);
  assert.match(deploy[order('Basculer le service app')].condition, /steps\.switch\.outputs\.busy != 'true'/);
  for (const name of ['Un film est-il en cours ?', 'Toujours aucun film ?']) {
    assert.match(deploy[order(name)].text, /FORCE: \$\{\{ github\.event_name == 'workflow_dispatch' && github\.event\.inputs\.force != 'false' \}\}/);
    assert.match(deploy[order(name)].text, /guard\.sh ask deploy/);
  }
  // A skipped run clears what waited, or a commit reverted during the film would still go out after it.
  assert.equal(deploy[order('Un film est-il en cours ?')].condition, '');
  // Nothing was switched for a film: going back would be what cuts it.
  assert.match(deploy[order("Revenir a l'image precedente")].condition, /steps\.switch\.outputs\.busy != 'true'/);
  const preview = await workflow('preview'), build = preview.findIndex(step => step.name === "Construire l'image de la PR");
  assert.ok(preview.findIndex(step => step.text.includes('deploy/guard.sh ask "preview-')) < build);
  assert.match(preview[build].condition, /steps\.guard\.outputs\.busy != 'true'/);
});

test('work for later leaves the processor to the film', async () => {
  const child = inBackground(spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)']));
  try { assert.ok(getPriority(child.pid) > 0, `priority ${getPriority(child.pid)}`); }
  finally { child.kill(); await once(child, 'exit'); }
  assert.doesNotThrow(() => inBackground({ pid: undefined }));
});
