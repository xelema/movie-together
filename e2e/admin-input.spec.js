import { test, expect } from '@playwright/test';
import { createSettings } from '../src/settings.js';

// The server is simulated and so is the clock: only what the page does with the
// answers, and with their absence, is judged here.
const probe = { compatible: true, audio: [], subtitles: [] };
const stubAdmin = async (page, movies) => {
  const settings = createSettings(), patches = [];
  const json = (url, body) => page.route(url, route => route.fulfill({ json: typeof body === 'function' ? body(route.request()) : body }));
  await page.clock.install();
  await json('**/api/session', { authenticated: true, admin: true, adminLanguages: ['fr', 'ko'] });
  await json('**/api/movies', movies);
  await json('**/api/rooms', []);
  await json('**/api/storage', { free: 1e12, total: 2e12 });
  await json('**/api/uploads', []);
  await json('**/api/settings', request => {
    if (request.method() === 'PATCH') { patches.push(request.postDataJSON()); settings.update(request.postDataJSON()); }
    return { fields: settings.describe() };
  });
  await page.goto('/admin');
  await expect(page.locator('#library')).toBeVisible();
  return patches;
};

test('polling a film in preparation leaves unsaved input alone', async ({ page }) => {
  let percent = 0;
  const patches = await stubAdmin(page, () => [
    { id: 'a', title: 'Film A', status: 'processing', probe, progress: { stage: 'packaging', percent: ++percent } },
    { id: 'b', title: 'Film B', status: 'uploaded', probe }]);
  const polled = async () => {
    const before = percent;
    await page.clock.fastForward(3000);
    // The card of the film in preparation is redrawn last thing before the settings.
    await expect(page.locator('#movies-pending')).toContainText(`${before + 1} %`);
  };
  await page.getByRole('button', { name: 'Préparer le film' }).click();
  const wizard = page.locator('#prepare-dialog');
  for (let step = 0; step < 2; step++) await wizard.getByRole('button', { name: 'Continuer' }).click();
  const file = wizard.locator('input[type=file]'), name = wizard.getByLabel('Nom affiché');
  await file.setInputFiles({ name: 'dialogue.srt', mimeType: 'text/plain', buffer: Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nBonjour.\n') });
  await wizard.locator('select').selectOption('en');
  await name.fill('Anglais');
  await polled(); await polled();
  expect(await file.evaluate(input => input.files[0]?.name)).toBe('dialogue.srt');
  await expect(wizard.locator('select')).toHaveValue('en');
  await expect(name).toHaveValue('Anglais');
  await expect(name).toBeFocused();
  await page.locator('#prepare-close').click();

  await page.getByRole('tab', { name: 'Réglages' }).click();
  await page.locator('#set-minBuffer').fill('12');
  await page.locator('#set-maxRooms').fill('25');
  await polled(); await polled();
  await expect(page.locator('#set-minBuffer')).toHaveValue('12');
  await expect(page.locator('#set-maxRooms')).toHaveValue('25');
  // Only what changed becomes an override: the rest keeps following its deployment default.
  await page.locator('#settings-save').click();
  await expect(page.locator('#notice')).toContainText('enregistrés');
  expect(patches).toEqual([{ minBuffer: 12, maxRooms: 25 }]);
});

test('an upload survives a network cut longer than one attempt', async ({ page }) => {
  await stubAdmin(page, []);
  const offsets = [];
  let cut = 0, stored = 0;
  await page.route('**/api/uploads', route => route.fulfill({ json: route.request().method() === 'POST' ? { id: 'u', offset: 0, chunkSize: 4 } : [] }));
  await page.route('**/api/uploads/u', async route => {
    const request = route.request();
    if (cut > 0) { cut--; return route.abort(); }
    if (request.method() !== 'PUT') return route.fulfill({ json: { id: 'u', offset: stored } });
    offsets.push(Number(request.headers()['upload-offset']));
    stored += 4;
    // The first block lands, then the network is gone for the next block and two questions.
    if (stored === 4) cut = 3;
    return route.fulfill({ json: { offset: stored } });
  });
  await page.route('**/api/uploads/u/complete', route => route.fulfill({ json: {} }));
  await page.locator('#upload-file').setInputFiles({ name: 'film.mkv', mimeType: 'video/x-matroska', buffer: Buffer.from('deadbeef') });
  await expect(async () => {
    await page.clock.fastForward(5000);
    await expect(page.locator('#upload-status')).toContainText('Fichier ajouté', { timeout: 300 });
  }).toPass({ timeout: 20_000 });
  expect(offsets).toEqual([0, 4]);
});
