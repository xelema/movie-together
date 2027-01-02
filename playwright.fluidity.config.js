import { defineConfig } from '@playwright/test';

// The fluidity bench (`npm run check:fluidity`). It is apart from `npm run test:e2e` because
// it waits through real outages: a full run lasts over an hour and must have the machine to itself.
// A test runs under Chromium, and under Firefox too when its title says @both. No retry: a
// result that needs one is a failure.
process.env.MOZ_DISABLE_GPU_SANDBOX ??= '1';
export default defineConfig({
  testDir: './e2e/fluidity', outputDir: './test-results/fluidity', timeout: 300_000, workers: 1, fullyParallel: false, retries: 0,
  use: { headless: true, locale: 'fr-FR', timezoneId: 'Europe/Paris', trace: 'off' },
  projects: [
    { name: 'chromium', use: { browserName: 'chromium', launchOptions: { args: ['--mute-audio', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'] } } },
    { name: 'firefox', grep: /@both/, use: { browserName: 'firefox', launchOptions: { firefoxUserPrefs: { 'media.volume_scale': '0.0', 'webgl.forbid-software': false } } } },
  ],
});
