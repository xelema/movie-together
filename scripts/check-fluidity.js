// The fluidity score: every criterion of docs/fluidity-roadmap.md, section 10, proven by the
// tests that carry its identifier. Absent, skipped, failed or retried, a criterion does not count.
//   npm run check:fluidity                 everything but the long criteria
//   npm run check:fluidity -- --full       all 41
//   npm run check:fluidity -- --lot 1,2    the criteria of these lots alone
//   npm run check:fluidity -- --only F18   these criteria alone
import { spawn, execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const U = 'unit', C = 'chromium', F = 'firefox';
// [identifier, lot, what must hold, where it is proven, long]
export const CRITERIA = [
  ['F01', 0, 'Un journal avec deux gels et une pause donne deux gels et la bonne durée', [U]],
  ['F02', 0, 'Code de fermeture, blockers, summary, stall et wsGapMax au journal', [U]],
  ['F03', 1, 'Médias refusés 120 s : reprise en moins de 10 s, sans clic', [C]],
  ['F04', 1, 'Médias muets 60 s : reprise en moins de 15 s, sans clic', [C]],
  ['F05', 1, 'Sous-titres coupés : aucune requête sub_', [C, F]],
  ['F06', 1, 'Dix changements de sous-titres à 260 ms : aucun gel chez l’autre', [C, F]],
  ['F07', 1, 'Dix changements de langue : aucun waiting chez celui qui change', [C]],
  ['F08', 1, 'Un 404 affiche une erreur, sans boucle', [C]],
  ['F09', 1, 'À 8 Mbit/s, tous les segments de 35 Mo arrivent', [C]],
  ['F10', 1, 'Points internes de hls.js vérifiés, URL du fichier versionnée', [U]],
  ['F11', 2, 'waiting de moins d’une seconde avec 30 s d’avance : epoch inchangé', [C]],
  ['F12', 2, 'Un vrai manque de film arrête la salle sans délai', [C]],
  ['F13', 2, 'Un saut de trou par hls.js n’envoie aucune commande', [C]],
  ['F14', 2, 'Un onglet caché et ralenti n’empêche pas le départ', [C]],
  ['F15', 3, 'Web0S simulé, film HDR : pas de canvas, pas de graphe audio, une seule vidéo', [C]],
  ['F16', 3, 'La page d’autotest va au bout', [C, F]],
  ['F17', 3, 'Vitesse ignorée : plus de correction par la vitesse, aucun gel de salle', [C]],
  ['F18', 4, 'Coupures de 2, 10 et 30 s : zéro gel, zéro clic', [C]],
  ['F19', 4, 'Coupure de 60 s : un gel au plus, reprise seule', [C]],
  ['F20', 4, 'Couverture de 8 s, coupure de 20 s : un gel vers 7 s, reprise seule', [C]],
  ['F21', 4, 'Une websocket remplacée qui parle puis se ferme ne change rien', [U]],
  ['F22', 4, 'Dix changements de langue à 260 ms : aucun gel chez l’autre', [C]],
  ['F23', 4, 'Cas combinés du lot 4', [C]],
  ['F24', 4, '« Continuer sans X » apparaît après 10 s et relance la salle', [C]],
  ['F25', 4, 'Place expirée : pause. Retour avant : la caméra revient', [C]],
  ['F26', 5, 'Arrivée à 260 ms et 4 Mbit/s : moins de 0,5 s de gel pour les autres', [C]],
  ['F27', 5, 'Un membre en échec définitif ne retient pas la salle', [C]],
  ['F28', 5, 'Un son non autorisé ne retient pas la salle', [C]],
  ['F29', 6, 'Redémarrage de 3 s, téléchargement lent : reprise sans code, rechargement ni clic', [C]],
  ['F30', 6, 'Aucun jeton en clair sur disque, changer le mot de passe révoque les admins', [U]],
  ['F31', 6, 'Le garde de déploiement bloque pendant un film et laisse passer sinon', [U]],
  ['F32', 7, 'Médias coupés 5 min après 8 min de réserve à 22 Mbit/s : aucun waiting', [C, F], true],
  ['F33', 7, 'Retour de 100 s : aucune requête de segment', [C, F]],
  ['F34', 7, 'Disque plein ou en erreur : retour à la mémoire sans arrêt, orphelins effacés', [C, F]],
  ['F35', 7, 'Images perdues avec écriture disque : au plus 0,5 point de plus', [C]],
  ['F36', 8, 'À 0,9 fois le débit du film, premier arrêt annoncé à 15 % près', [C], true],
  ['F37', 8, 'Un ancien film reçoit son segments.json au démarrage', [U]],
  ['F38', null, 'npm test passe'],
  ['F39', null, 'npm run test:e2e passe sous Chromium'],
  ['F40', null, 'npm run test:e2e passe sous Firefox'],
  ['F41', null, 'npm run test:colors passe'],
].map(([id, lot, title, where, long = false]) => ({ id, lot, title, where, long }));

// The TAP stream of node:test, subtests included: every line naming a criterion.
export function unitResults(tap) {
  const results = [];
  for (const line of tap.split(/\r?\n/)) {
    const [, failed, name] = /^\s*(not )?ok \d+ - (.*)$/.exec(line) ?? [];
    const id = /\[(F\d\d)\]/.exec(name ?? '')?.[1];
    if (id) results.push({ id, where: U, name, ok: !failed && !/ # (SKIP|TODO)\b/i.test(name) });
  }
  return results;
}

// Playwright's JSON report. A test that passed on a second try is `flaky`, never `expected`.
export function browserResults(report) {
  const results = [];
  const walk = suite => {
    for (const spec of suite.specs ?? []) {
      const id = /\[(F\d\d)\]/.exec(spec.title)?.[1];
      if (!id) continue;
      for (const run of spec.tests) {
        const last = run.results.at(-1);
        results.push({ id, where: run.projectName, name: spec.title, ok: run.status === 'expected' && last?.status === 'passed',
          measures: (last?.annotations ?? run.annotations ?? []).filter(note => note.type === 'mesure').map(note => note.description),
          error: last?.errors?.[0]?.message?.replace(/\u001b\[[\d;]*m/g, '').split('\n').filter(Boolean).slice(0, 4).join(' / ') });
      }
    }
    for (const inner of suite.suites ?? []) walk(inner);
  };
  for (const suite of report.suites ?? []) walk(suite);
  return results;
}

// The one unit test that cannot run on Windows: CI runs it. Any other skip is a failure.
const WINDOWS_ONLY_SKIP = 'production is kept only when the running commit has the same image and container';
export const unexpectedSkips = tap => [...tap.matchAll(/^\s*ok \d+ - (.*?) # SKIP/gmi)].map(match => match[1])
  .filter(name => !(process.platform === 'win32' && name === WINDOWS_ONLY_SKIP));

export function select(argv) {
  const known = new Set(['--full', '--lot', '--only']);
  const args = argv.flatMap(arg => arg.startsWith('--') ? arg.split('=') : [arg]);
  const value = name => { const at = args.indexOf(name); return at < 0 ? null : (args[at + 1] ?? '').split(','); };
  const full = args.includes('--full'), lots = value('--lot')?.map(Number), only = value('--only');
  const chosen = CRITERIA.filter(criterion => (only ? only.includes(criterion.id) : lots ? lots.includes(criterion.lot) : true));
  const stray = args.filter(arg => arg.startsWith('--') && !known.has(arg));
  const unknown = (only ?? lots ?? []).filter(name => !CRITERIA.some(criterion => (only ? criterion.id : criterion.lot) === name));
  if (stray.length || unknown.length || !chosen.length) throw new Error(`critère, lot ou option inconnus : ${[...stray, ...unknown].join(', ') || argv.join(' ')}`);
  return { full, partial: Boolean(lots || only), chosen, run: chosen.filter(criterion => full || only || !criterion.long) };
}

// How many tests prove a criterion in each place, when it takes more than one: one that
// disappears is a proof less, not a green light.
export const PROOFS = { F01: 2, F02: 4, F03: 2, F10: 2, F18: 9, F23: 8, F26: 2, F29: 2, F30: 2, F31: 2, F34: 3, F37: 2 };
// A criterion holds when each place it must be proven in ran all of its tests, all green.
export function judge(criterion, results) {
  const mine = results.filter(result => result.id === criterion.id);
  const missing = (criterion.where ?? [null]).filter(where => mine.filter(result => where === null || result.where === where).length < (PROOFS[criterion.id] ?? 1));
  const failed = mine.filter(result => !result.ok);
  return { ok: !missing.length && !failed.length, missing, failed, measures: mine.flatMap(result => (result.measures ?? []).map(text => `${result.where} : ${text}`)) };
}

const ROOT = fileURLToPath(new URL('../', import.meta.url));
const start = (args, { env = {}, quiet = false } = {}) => new Promise(resolve => {
  const child = spawn(process.execPath, args, { cwd: ROOT, env: { ...process.env, FORCE_COLOR: '0', DEBUG_COLORS: '0', ...env }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { output += data; if (!quiet) process.stdout.write(data); });
  child.on('close', code => resolve({ code, output }));
});

async function main(argv) {
  const { partial, chosen, run } = select(argv);
  const folder = path.resolve(ROOT, process.env.FLUIDITY_REPORT || 'data/fluidity');
  await mkdir(folder, { recursive: true });
  const results = [], seconds = {};
  const timed = async (label, job) => { const at = Date.now(); console.log(`\n== ${label}`); const done = await job(); seconds[label] = Math.round((Date.now() - at) / 1000); return done; };
  const env = ['--env-file-if-exists=.env'], wants = id => run.some(criterion => criterion.id === id);

  // The whole unit suite carries the unit criteria too: it runs once.
  const unit = run.filter(criterion => criterion.where?.includes(U));
  if (wants('F38') || unit.length) {
    const filter = wants('F38') ? [] : [`--test-name-pattern=\\[(${unit.map(criterion => criterion.id).join('|')})\\]`];
    const { code, output } = await timed(wants('F38') ? 'npm test' : 'tests unitaires', () => start([...env, '--test', '--test-reporter=tap', ...filter, 'test/*.test.js'], { quiet: true }));
    results.push(...unitResults(output));
    const skips = unexpectedSkips(output), broken = [...output.matchAll(/^not ok \d+ - (.*)$/gm)].map(match => match[1]);
    if (wants('F38')) results.push({ id: 'F38', ok: code === 0 && !skips.length, name: 'npm test', measures: [`${/^# pass (\d+)/m.exec(output)?.[1]} tests, ${/^# skipped (\d+)/m.exec(output)?.[1]} sauté`],
      error: [...broken, ...skips.map(name => `sauté : ${name}`)].join(' / ') });
    // A file that no longer loads takes its criteria away without naming them.
    else if (code !== 0) for (const { id } of unit) results.push({ id, where: U, name: 'suite en erreur', ok: false, error: broken.join(' / ') || `code ${code}` });
  }
  const browser = run.filter(criterion => criterion.where?.some(where => where !== U));
  if (browser.length) {
    const report = path.join(folder, 'report.json');
    await rm(report, { force: true });
    await timed('banc navigateur', () => start(['node_modules/@playwright/test/cli.js', 'test', '--config=playwright.fluidity.config.js', '--reporter=list,json',
      '--grep', `\\[(${browser.map(criterion => criterion.id).join('|')})\\]`], { env: { PLAYWRIGHT_JSON_OUTPUT_NAME: report } }));
    results.push(...browserResults(JSON.parse(await readFile(report, 'utf8').catch(() => '{}'))));
  }
  for (const [id, name] of [['F39', C], ['F40', F]]) if (wants(id)) {
    const { code, output } = await timed(`npm run test:e2e (${name})`, () => start([...env, 'node_modules/@playwright/test/cli.js', 'test', `--project=${name}`, '--reporter=list'], { env: { MOZ_DISABLE_GPU_SANDBOX: '1' } }));
    const count = word => Number(new RegExp(`^\\s+(\\d+) ${word}`, 'm').exec(output)?.[1] ?? 0);
    results.push({ id, ok: code === 0 && count('passed') > 0 && !count('flaky') && !count('skipped'), name, measures: [`${count('passed')} tests, ${count('skipped')} sautés`], error: `${count('failed')} en échec, ${count('flaky')} instables, ${count('skipped')} sautés` });
  }
  if (wants('F41')) {
    const { code } = await timed('npm run test:colors', () => start([...env, 'scripts/check-colors.js'], { env: { MOZ_DISABLE_GPU_SANDBOX: '1', COLOR_TEST_STRICT: '1' } }));
    results.push({ id: 'F41', ok: code === 0, name: 'test:colors' });
  }

  console.log('');
  let score = 0;
  const lines = [];
  for (const criterion of chosen) {
    if (!run.includes(criterion)) { console.log(`${criterion.id}  non lancé  ${criterion.title}`); lines.push({ ...criterion, state: 'non lancé' }); continue; }
    const verdict = judge(criterion, results);
    if (verdict.ok) score++;
    console.log(`${criterion.id}  ${verdict.ok ? 'ok       ' : 'ÉCHEC    '}  ${criterion.title}`);
    for (const text of verdict.measures) console.log(`       ${text}`);
    if (verdict.missing.length && verdict.missing[0] !== null) console.log(`       test absent : ${verdict.missing.join(', ')}`);
    for (const failure of verdict.failed) console.log(`       ${failure.where ?? ''} ${failure.name} : ${failure.error || 'échec ou test sauté'}`);
    lines.push({ ...criterion, state: verdict.ok ? 'ok' : 'échec', measures: verdict.measures,
      errors: [...verdict.missing.filter(Boolean).map(where => `test absent : ${where}`), ...verdict.failed.map(failure => `${failure.where ?? ''} ${failure.name} : ${failure.error || 'sauté'}`)] });
  }
  const commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
  const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: ROOT, encoding: 'utf8' }).trim() ? ' avec des modifications en cours' : '';
  console.log(`\ncommit ${commit}${dirty} · ${Object.entries(seconds).map(([label, s]) => `${label} ${s} s`).join(' · ')}`);
  console.log(`FLUIDITE ${score}/${partial ? chosen.length : CRITERIA.length}${partial ? ' (partiel)' : ''}`);
  await writeFile(path.join(folder, 'last.json'), JSON.stringify({ commit, dirty: !!dirty, at: new Date().toISOString(), score, lines }, null, 2));
  return score === (partial ? run.length : CRITERIA.length) ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = await main(process.argv.slice(2)).catch(error => { console.error(error.message); return 2; });
