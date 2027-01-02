import { describe, expect, measure, playing, sleep, test, total } from '../helpers/bench.js';

// Lot 4: a viewer whose link drops plays on what it holds, and comes back by itself.
const CUTS = {
  'réseau muet': { on: b => b.relay.fault('silent'), off: b => b.relay.ok() },
  'offline': { on: async b => { b.relay.fault('silent'); await b.context.setOffline(true); }, off: async b => { b.relay.ok(); await b.context.setOffline(false); } },
  'websocket': { on: b => b.relay.fault('refuse', 'ws'), off: b => b.relay.ok() },
};
async function outage(bench, name, seconds, { settle = 15 } = {}) {
  const [a, b] = bench.viewers, from = Date.now();
  await CUTS[name].on(b);
  await sleep(seconds * 1000);
  await CUTS[name].off(b);
  const restored = Date.now();
  await sleep(settle * 1000);
  const back = await playing(bench.viewers, { timeout: 15_000 });
  const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
  measure(`${name} ${seconds} s : coupé ${describe(freezes.b)}, autre ${describe(freezes.a)}${back === null ? ', jamais reparti' : ''}`);
  return { freezes, back, restored, from };
}

for (const name of Object.keys(CUTS)) for (const seconds of [2, 10, 30]) {
  test(`[F18] ${name} ${seconds} s: nobody freezes, nobody clicks`, async ({ evening }) => {
    const bench = await evening({ ahead: 45 });
    const { freezes, back } = await outage(bench, name, seconds);
    expect(back, 'both play after the outage').not.toBeNull();
    expect(freezes).toEqual({ a: [], b: [] });
  });
}

test('[F19] 60 s of silence: one freeze at most, and both start again by themselves', async ({ evening }) => {
  const bench = await evening({ ahead: 45 });
  const { freezes, back } = await outage(bench, 'réseau muet', 60, { settle: 10 });
  expect(back, 'both play after the outage').not.toBeNull();
  expect(freezes.a.length).toBeLessThanOrEqual(1);
  expect(freezes.b.length).toBeLessThanOrEqual(1);
  expect(total(freezes.a)).toBeLessThan(60);
});
