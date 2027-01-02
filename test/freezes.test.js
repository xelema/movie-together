import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createFreezeMeter } from '../src/sync/freezes.js';

const T = 1_760_000_000_000;
const phase = (s, from, to, cause, extra = {}) => ({ type: 'phase', at: T + s * 1000, from, to, cause, ...extra });
const ALICE = '11111111-aaaa', BOB = '22222222-bbbb';

// Two freezes (3 s then 1.5 s) and one pause somebody asked for (60 s), in a film
// that ran 30 + 20 + 40 s. The common start announced 0.5 s ahead belongs to the freeze.
const EVENING = [
  phase(0, null, 'paused', 'load'),
  phase(1, 'paused', 'buffering', 'play'),
  phase(2, 'buffering', 'playing', 'play', { lead: 0 }),
  phase(32, 'playing', 'buffering', 'stale-report', { members: [{ id: BOB, reason: 'stale-report' }] }),
  phase(34.5, 'buffering', 'playing', 'stale-report', { lead: 500 }),
  phase(55, 'playing', 'paused', 'pause'),
  phase(115, 'paused', 'buffering', 'play'),
  phase(115, 'buffering', 'playing', 'play', { lead: 0 }),
  phase(155, 'playing', 'buffering', 'low-buffer', { members: [{ id: ALICE, reason: 'low-buffer' }] }),
  phase(156, 'buffering', 'playing', 'low-buffer', { lead: 500 }),
  phase(156.5, 'playing', 'buffering', 'seek'),
  phase(160, 'buffering', 'playing', 'seek', { lead: 0 }),
  phase(160, 'playing', 'paused', 'end'),
];

test('[F01] a journal with two freezes and a pause counts two freezes and their exact length', () => {
  const meter = createFreezeMeter();
  for (const event of EVENING) meter.phase(event);
  const summary = meter.summary(T + 170_000);
  assert.equal(summary.freezes, 2);
  assert.equal(summary.frozen, 4.5);
  assert.equal(summary.played, 90);
  assert.deepEqual(summary.causes, { 'stale-report': { n: 1, s: 3 }, 'low-buffer': { n: 1, s: 1.5 } });
  assert.deepEqual(summary.members, { [BOB]: { n: 1, s: 3 }, [ALICE]: { n: 1, s: 1.5 } });
  assert.deepEqual(summary.pauses, { pause: { n: 1, s: 60 } });
  assert.deepEqual(summary.departures, {});
});

test('[F01] the telemetry report prints those two freezes, by cause, by member and per hour of film', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'freezes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'ABCD-server.ndjson');
  writeFileSync(file, [{ type: 'create', at: T, movie: 'm', probe: false, languages: ['fr', 'ko'] },
    { type: 'identify', at: T, member: BOB, from: 'Invité', to: 'Bob' }, ...EVENING].map(line => JSON.stringify(line)).join('\n') + '\n');
  const script = fileURLToPath(new URL('../scripts/telemetry-report.js', import.meta.url));
  const out = execFileSync(process.execPath, [script, file], { encoding: 'utf8' });
  assert.match(out, /gels subis : 2, 4\.5 s, soit 80 par heure de film \(1\.5 min jouées\)/);
  assert.match(out, /par cause : stale-report×1 \(3 s\) · low-buffer×1 \(1\.5 s\)/);
  assert.match(out, /par membre : Bob×1 \(3 s\) · 11111111×1 \(1\.5 s\)/);
  assert.match(out, /pauses : pause×1 \(60 s\)/);
});

test('the time the server was down is neither film nor freeze', t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'freezes-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'ABCD-server.ndjson');
  // It died during a freeze and came back a day later under the same code, in the same file.
  writeFileSync(file, [phase(0, null, 'paused', 'load'), phase(0, 'paused', 'playing', 'play'), phase(60, 'playing', 'buffering', 'not-ready'),
    { type: 'member', at: T + 62_000 }, phase(86_400, null, 'paused', 'load'), phase(86_400, 'paused', 'playing', 'play'),
    phase(86_460, 'playing', 'paused', 'leave'), { type: 'member', at: T + 86_470_000 }].map(line => JSON.stringify(line)).join('\n') + '\n');
  const out = execFileSync(process.execPath, [fileURLToPath(new URL('../scripts/telemetry-report.js', import.meta.url)), file], { encoding: 'utf8' });
  assert.match(out, /gels subis : 1, 2 s, soit 30 par heure de film \(2 min jouées\)/);
  assert.match(out, /arrêts par départ ou coupure : leave×1 \(10 s\)/);
});

test('a freeze ends where somebody moves the film or pauses it, and one still open is counted', () => {
  const meter = createFreezeMeter();
  for (const event of [
    phase(0, 'buffering', 'playing', 'play', { lead: 0 }),
    phase(10, 'playing', 'buffering', 'not-ready'),
    phase(12, 'buffering', 'buffering', 'seek'),
    phase(20, 'buffering', 'playing', 'seek', { lead: 0 }),
    phase(30, 'playing', 'buffering', 'join', { members: [{ id: ALICE, reason: 'join' }] }),
    phase(31, 'buffering', 'paused', 'pause'),
    phase(40, 'paused', 'playing', 'play', { lead: 0 }),
    phase(50, 'playing', 'buffering', 'low-buffer'),
    // Somebody else gets stuck meanwhile: the same stop, under the cause that opened it.
    phase(52, 'buffering', 'buffering', 'join'),
    phase(53, 'buffering', 'buffering', 'play'),
  ]) meter.phase(event);
  const summary = meter.summary(T + 55_000);
  assert.equal(summary.freezes, 3);
  assert.deepEqual(summary.causes, { 'not-ready': { n: 1, s: 2 }, join: { n: 1, s: 1 }, 'low-buffer': { n: 1, s: 5 } });
  assert.equal(summary.played, 30);
});
