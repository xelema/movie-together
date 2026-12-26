import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const read = async name => (await readFile(new URL(`../${name}`, import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
const step = (await read('.github/workflows/deploy.yml')).split('id: relevance\n')[1].split('\n\n')[0];
const script = step.split('run: |\n')[1].replace(/^ {10}/gm, '');
const compared = script.match(/git diff --quiet "\$running" HEAD -- (.+?) \\\n/)[1].split(' ');

test('the deploy comparison covers everything the Dockerfile copies', async () => {
  const copied = [...(await read('Dockerfile')).matchAll(/^COPY (?!--from)(.+) \S+$/gm)].flatMap(([, sources]) => sources.split(' '));
  assert.ok(copied.length);
  assert.deepEqual(copied.filter(source => !compared.includes(source)), []);
  for (const file of ['Dockerfile', '.dockerignore', 'compose.yaml']) assert.ok(compared.includes(file), file);
});

test('a manual run or a manual re-run always deploys', () => {
  assert.match(step, /^ +if: github\.event_name == 'workflow_run' && github\.run_attempt == '1'$/m);
});

// The step runs on the Linux VM, and `bash` on a Windows PATH can be the WSL launcher.
test('production is kept only when the running commit has the same image and container', { skip: process.platform === 'win32' }, async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'deploy-skip-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { encoding: 'utf8' }).trim();
  const commit = async (file, content) => {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
    git('add', '--all'); git('commit', '-qm', file);
    return git('rev-parse', '--short=7', 'HEAD');
  };
  await mkdir(path.join(dir, 'bin'));
  await writeFile(path.join(dir, 'bin/docker'), '#!/bin/sh\n[ -n "$STATE" ] && echo "$STATE"\n', { mode: 0o755 });
  const decide = async state => {
    const output = path.join(dir, 'output');
    await writeFile(output, '');
    execFileSync('bash', ['-e', '-c', script], { cwd: dir, stdio: 'pipe',
      env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, IMAGE: 'movie-together-app', GITHUB_OUTPUT: output, STATE: state } });
    return readFile(output, 'utf8');
  };
  const healthy = short => `running healthy movie-together-app:main-${short}`;

  git('init', '-q');
  const first = await commit('src/app.js', '1');
  await commit('test/app.test.js', '1');
  assert.equal(await decide(healthy(first)), `skip=true\nimage=movie-together-app:main-${first}\n`);

  // Only the running commit counts: the parent of this one differs by a test alone.
  const changed = await commit('src/app.js', '2');
  await commit('test/app.test.js', '2');
  assert.equal(await decide(healthy(first)), '');
  assert.match(await decide(healthy(changed)), /^skip=true$/m);

  for (const doubt of ['', `exited unhealthy movie-together-app:main-${changed}`, `running starting movie-together-app:main-${changed}`,
    'running healthy movie-together-app:rollback', 'running healthy movie-together-app:latest', healthy('0000000'), healthy('HEAD'), healthy('')]) {
    assert.equal(await decide(doubt), '', doubt);
  }

  await commit('compose.yaml', 'services: {}');
  assert.equal(await decide(healthy(changed)), '');
});
