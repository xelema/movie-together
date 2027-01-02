import { describe, expect, measure, playing, sleep, test, total } from '../helpers/bench.js';

// Lot 6b: the server stops and starts again during the film.
for (const [name, orderly] of [['déploiement', true], ['plantage', false]]) {
  test(`[F29] ${name} of 3 s with a slow download under way: the film again, without a code, a reload or a click`, async ({ evening }) => {
    const bench = await evening({ ahead: 40 }), { server, viewers: [a, b] } = bench;
    const ids = [(await a.state()).memberId, (await b.state()).memberId];
    for (const viewer of bench.viewers) await viewer.page.evaluate(() => { window.sameDocument = true; });
    // One viewer is in the middle of a segment when the server goes.
    b.relay.link({ rtt: 100, mbit: 2 });
    await b.command('seek', 200); await sleep(1500);
    b.relay.link({ rtt: 100, mbit: 6 });
    expect(await playing(bench.viewers, { timeout: 60_000 })).not.toBeNull();
    await sleep(6000);
    const from = Date.now(), film = (await a.last()).time;
    await server.stop({ orderly });
    const stopped = Date.now() - from;
    await sleep(3000);
    await server.start();
    const up = Date.now(), back = await playing(bench.viewers, { timeout: 30_000 });
    await expect.poll(async () => await a.page.evaluate(() => window.player.linked) && await b.page.evaluate(() => window.player.linked), { timeout: 20_000 }).toBe(true);
    const linked = Date.now();
    await sleep(10_000);
    const freezes = { a: await a.freezes(from), b: await b.freezes(from) };
    measure(`${name} (arrêt en ${(stopped / 1000).toFixed(1)} s) : les deux reliés ${((linked - up) / 1000).toFixed(1)} s après le redémarrage, A ${describe(freezes.a)}, B ${describe(freezes.b)}`);
    expect(back).not.toBeNull(); expect(back - up).toBeLessThan(10_000); expect(linked - up).toBeLessThan(10_000);
    expect(await playing(bench.viewers, { timeout: 10_000 })).not.toBeNull();
    expect(total(freezes.a)).toBeLessThan(10); expect(total(freezes.b)).toBeLessThan(10);
    // The film went on from where it was, for both.
    for (const viewer of bench.viewers) { const { at, time } = await viewer.last(); expect(Math.abs(time - film - (at - from) / 1000)).toBeLessThan(12); }
    for (const [i, viewer] of bench.viewers.entries()) {
      const state = await viewer.state();
      expect(state.failure).toBeNull(); expect(state.memberId).toBe(ids[i]);
      expect(await viewer.page.evaluate(() => window.sameDocument)).toBe(true);
    }
    expect(stopped).toBeLessThan(4000);
  });
}
