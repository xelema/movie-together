import { createApplication } from './app.js';
import { fileURLToPath } from 'node:url';
import { refreshStaleProbes, measureDurations, completeSegmentMaps } from './media.js';
import { createStore } from './storage.js';
import { createVoiceService } from './voice.js';

const port = Number(process.env.PORT || 3000);
let origin = process.env.APP_ORIGIN;
if (!origin || (process.env.PORT && origin.startsWith('http://localhost:'))) {
  origin = `http://localhost:${port}`;
}
// Before the application: it restores the séances, and its films must be known by then.
const store = createStore(process.env.DATA_DIR ?? fileURLToPath(new URL('../data', import.meta.url)));
await refreshStaleProbes(store);
await measureDurations(store);
const application = createApplication({
  store,
  // Deux comptes admin dédiés, chacun figé sur sa paire de langues. La clé
  // historique ADMIN_PASSWORD reste le repli du compte fr-ko.
  passwords: Object.fromEntries(Object.entries({
    'fr-ko': process.env.ADMIN_PASSWORD_FR_KO || process.env.ADMIN_PASSWORD,
    'fr-vi': process.env.ADMIN_PASSWORD_FR_VI,
  }).filter(([, value]) => value)),
  origin,
  secure: origin.startsWith('https://'),
  trustProxy: process.env.TRUST_PROXY === '1',
  // Sans GEMINI_API_KEY/GOOGLE_API_KEY le service est null : les séances voix
  // annoncent la traduction indisponible au lieu de la simuler (#44).
  voiceService: createVoiceService(),
});
application.server.listen(port, '0.0.0.0', () => console.log(`Movie Night écoute sur le port ${port}.`));
// Weighing every segment of every old film takes a while, and nobody waits for it.
completeSegmentMaps(store).catch(error => console.warn(`[movies] poids des segments : ${error.message}`));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  await application.close(); process.exit(0);
});
