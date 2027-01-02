import { describe, expect, measure, playing, sleep, test, total } from '../helpers/bench.js';

// Lot 6b: the server stops and starts again during the film.
for (const [name, orderly] of [['déploiement', true], ['plantage', false]]) {
  test(`[F29] ${name} of 3 s with a slow download under way: the film again, without a code, a reload or a click`, async ({ evening }) => {
    // One viewer's link is hardly faster than the film: it is in the middle of a segment all along.
    const bench = await evening({ names: ['A'], play: false }), { server, viewers: [a] } = bench, b = await bench.join('B', { link: { rtt: 100, mbit: 5 } });
    for (const viewer of bench.viewers) await viewer.page.waitForFunction(() => window.player?.activated && window.player.state, null, { timeout: 60_000 });
    await a.command('play');
    const ids = [(await a.state()).memberId, (await b.state()).memberId];
    for (const viewer of bench.viewers) await viewer.page.evaluate(() => { window.sameDocument = true; });
    expect(await playing(bench.viewers, { timeout: 60_000 })).not.toBeNull();
    await sleep(15_000);
    expect(b.loading.size, 'a segment on its way').toBeGreaterThan(0);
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
