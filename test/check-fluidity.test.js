import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { readFile, readdir } from 'node:fs/promises';
import { CRITERIA, PROOFS, browserResults, judge, select, unexpectedSkips, unitResults } from '../scripts/check-fluidity.js';

test('the score covers the criteria of the roadmap, no more and no less', async () => {
  const roadmap = await readFile(new URL('../docs/fluidity-roadmap.md', import.meta.url), 'utf8');
  const wanted = [...roadmap.matchAll(/^\| (F\d\d) \| (\w+) \|.*$/gm)].map(([line, id, lot]) => [id, lot === 'tous' ? null : Number(lot), line.includes('--full')]);
  assert.equal(wanted.length, 41);
  assert.deepEqual(CRITERIA.map(({ id, lot, long }) => [id, lot, long]), wanted);
});

test('a mistyped selection is refused rather than scored', () => {
  for (const argv of [['--lot', '9'], ['--only', 'f18'], ['--only', 'F18,F99'], ['--lots', '4'], ['--only']]) assert.throws(() => select(argv), argv.join(' '));
  assert.deepEqual(select(['--lot=4']).chosen.map(({ id }) => id), select(['--lot', '4']).chosen.map(({ id }) => id));
  assert.equal(select([]).run.length, 39);
  assert.equal(select(['--full']).run.length, 41);
  assert.deepEqual(unexpectedSkips('ok 1 - fine\nok 2 - needs a codec # SKIP none here'), ['needs a codec']);
});

test('the number of unit tests a criterion asks for is the number there are', async () => {
  const folder = new URL('./', import.meta.url), counts = {};
  for (const name of await readdir(folder)) if (name.endsWith('.test.js'))
    for (const [, id] of (await readFile(new URL(name, folder), 'utf8')).matchAll(/^test\('\[(F\d+)\]/gm)) counts[id] = (counts[id] ?? 0) + 1;
  for (const { id, where } of CRITERIA) if (where?.length === 1 && where[0] === 'unit') assert.equal(counts[id], PROOFS[id] ?? 1, id);
});

test('absent, skipped, failed or flaky, a criterion does not count', () => {
  const criterion = { id: 'F05', where: ['chromium', 'firefox'] };
  const unit = unitResults('ok 1 - [F21] fine\n    not ok 2 - [F02] broken\nok 3 - [F10] later # SKIP reason\nok 4 - other');
  assert.deepEqual(unit.map(({ id, ok }) => [id, ok]), [['F21', true], ['F02', false], ['F10', false]]);
  assert.equal(judge({ id: 'F21', where: ['unit'] }, unit).ok, true);
  // Two tests prove this one: a single one left is not enough.
  const pair = { id: 'F30', where: ['unit'] }, one = unitResults('ok 1 - [F30] a token');
  assert.equal(judge(pair, one).ok, false); assert.equal(judge(pair, [...one, ...one]).ok, true);
  assert.equal(judge({ id: 'F03', where: ['unit'] }, unit).ok, false);
  const run = (projectName, status, result) => ({ projectName, status, results: [{ status: result }] });
  const report = (...tests) => browserResults({ suites: [{ suites: [{ specs: [{ title: '[F05] @both no request', tests }] }] }] });
  assert.equal(judge(criterion, report(run('chromium', 'expected', 'passed'), run('firefox', 'expected', 'passed'))).ok, true);
  assert.deepEqual(judge(criterion, report(run('chromium', 'expected', 'passed'))).missing, ['firefox']);
  for (const [status, result] of [['flaky', 'passed'], ['skipped', 'skipped'], ['unexpected', 'failed']]) {
    assert.equal(judge(criterion, report(run('chromium', 'expected', 'passed'), run('firefox', status, result))).ok, false, status);
  }
});
