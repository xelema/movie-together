import { test, expect } from '@playwright/test';

// hls.js se charge en async : la page s'affiche sans lui et seule l'ouverture
// d'un film l'attend. La séance est simulée, seul ce chargement est jugé ici.
const ROOM = 'first-text';
const movie = { id: 'm', title: 'Film', duration: 60, audio: [], subtitles: [], renditions: [{ id: 'original', manifest: 'master.m3u8' }] };
const state = { phase: 'paused', epoch: 1, position: 0, startsAt: 0, duration: movie.duration };
const stubRoom = async page => {
  await page.route(`**/api/rooms/${ROOM}`, route => route.fulfill({ json: { id: ROOM, code: 'abcd', movie, state, members: [] } }));
  await page.route(`**/api/rooms/${ROOM}/telemetry`, route => route.fulfill({ json: { ok: true } }));
  await page.routeWebSocket(/\/ws\?/, ws => ws.onMessage(data => {
    if (JSON.parse(data).type === 'identify') ws.send(JSON.stringify({ type: 'state', state, movie, members: [], code: 'abcd' }));
  }));
};
const HLS = /\/vendor\/hls\.js(\?|$)/;
const visit = page => page.goto(`/#room=${ROOM}`, { waitUntil: 'commit' });
const enter = async page => {
  await expect(page.locator('#name-dialog')).toBeVisible();
  await expect(page.locator('#join-form h1')).toHaveText('Entrez le code de la séance');
  await page.locator('#room-name').fill('Alex'); await page.locator('#name-dialog button').click();
};

test('the page shows its text before hls.js, and entering a room waits for it', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(HLS, async route => { await held; await route.continue(); });
  await stubRoom(page);
  const session = page.waitForResponse(response => response.url().endsWith('/api/session') && response.request().method() === 'GET');
  await visit(page); await session;
  await enter(page);
  await page.waitForTimeout(500);
  await expect(page.locator('#watch')).toBeHidden();
  release();
  await expect(page.locator('#watch')).toBeVisible();
  expect(await page.evaluate(() => typeof window.Hls)).toBe('function');
});

test('a room still opens when hls.js failed before the app started', async ({ page }) => {
  await page.addInitScript(() => {
    document.addEventListener('error', event => { if (event.target.src?.includes('/vendor/hls.js')) console.info('hls.js failed'); }, true);
    const real = HTMLMediaElement.prototype.canPlayType;
    // Aucun moteur de secours : certains navigateurs lisent le HLS nativement.
    HTMLMediaElement.prototype.canPlayType = function (type) { return /mpegurl/i.test(type) ? '' : real.call(this, type); };
  });
  await page.route(HLS, route => route.abort());
  const failed = page.waitForEvent('console', message => message.text() === 'hls.js failed');
  // Borné : sur cette page, WebKit n'annonce la fin de hls.js qu'une fois app.js exécuté.
  await page.route(/\/app\.js$/, async route => {
    await Promise.race([failed, new Promise(resolve => setTimeout(resolve, 2_000))]); await route.continue();
  });
  await stubRoom(page); await visit(page); await enter(page);
  await expect(page.locator('#watch')).toBeVisible();
  await expect(page.locator('#buffering-label')).toHaveText('Ce navigateur ne peut pas lire ce film.');
});

test('a room still opens when hls.js never arrives', async ({ page }) => {
  await page.clock.install();
  await page.route(HLS, () => {});
  await stubRoom(page); await visit(page); await enter(page);
  await expect(page.locator('#name-dialog')).toBeHidden();
  await expect(async () => {
    await page.clock.fastForward(30_000);
    await expect(page.locator('#watch')).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 15_000 });
});

test('entering a room asks for the room and the session together', async ({ page }) => {
  await stubRoom(page); await visit(page);
  await expect(page.locator('#name-dialog')).toBeVisible();
  // La séance ne répond qu'une fois la session demandée : en série, l'entrée resterait bloquée.
  const session = page.waitForRequest(request => request.url().endsWith('/api/session'));
  await page.route(`**/api/rooms/${ROOM}`, async route => { await session; await route.fallback(); });
  await enter(page);
  await expect(page.locator('#watch')).toBeVisible();
});

test('the subtitle timing editor waits for hls.js too', async ({ page }) => {
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route(HLS, async route => { await held; await route.continue(); });
  const track = { id: 's', label: 'Français', language: 'fr', external: true };
  await page.route('**/api/movies', route => route.fulfill({ json: [{ ...movie, status: 'ready', subtitles: [track] }] }));
  await page.route('**/api/movies/m/subtitles/s/cues', route => route.fulfill({ json: { cues: [{ start: 1, end: 2, text: 'Bonjour' }], duration: 60 } }));
  await page.route('**/media/m/**', route => route.fulfill({ status: 404 }));
  await page.goto('/admin', { waitUntil: 'commit' });
  await page.locator('#login-form input').fill('browser-test-password'); await page.locator('#login-form button').click();
  await page.locator('#movies summary').click();
  const cues = page.waitForResponse('**/api/movies/m/subtitles/s/cues');
  await page.getByRole('button', { name: 'Éditer le timing' }).click(); await cues;
  await page.waitForTimeout(500);
  await expect(page.locator('#timing-dialog')).toBeHidden();
  release();
  await expect(page.locator('#timing-dialog')).toBeVisible();
});
