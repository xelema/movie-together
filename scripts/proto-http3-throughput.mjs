// PROTOTYPE: mesure le debit d'un fetch de segment dans un vrai navigateur,
// en forcant HTTP/3 puis TCP. Jetable, pas de prod.
// Usage : node scripts/proto-http3-throughput.mjs <origine> <code> <chemin du segment> [h3|tcp]
import { chromium } from '@playwright/test';

const [base, code, segment, mode = 'h3'] = process.argv.slice(2);
if (!base || !code || !segment) { console.error('usage: proto-http3-throughput <origine> <code> <chemin du segment> [h3|tcp]'); process.exit(1); }
const { origin, hostname, port } = new URL(base);
const args = mode === 'h3'
  ? ['--enable-quic', `--origin-to-force-quic-on=${hostname}:${port || 443}`]
  : ['--disable-quic'];

const browser = await chromium.launch({ args });
const page = await browser.newPage();
await page.goto(origin + '/');
const result = await page.evaluate(async ({ code, url }) => {
  const join = await fetch('/api/join', { method: 'POST',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) });
  if (!join.ok) return { error: 'join ' + join.status };
  const t0 = performance.now();
  const buf = await (await fetch(url)).arrayBuffer();
  const dt = (performance.now() - t0) / 1000;
  const entry = performance.getEntriesByName(location.origin + url).at(-1);
  return { bytes: buf.byteLength, mbps: buf.byteLength * 8 / dt / 1e6,
    proto: entry?.nextHopProtocol, secs: dt };
}, { code, url: segment });
console.log(mode, JSON.stringify(result));
await browser.close();
