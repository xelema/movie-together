import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { createApplication } from '../src/app.js';
import { run } from '../src/media.js';

const root = path.resolve('data/e2e');
await mkdir(root, { recursive: true });
await run(process.env.FFMPEG_PATH || 'ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=960x540:rate=10',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000', '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000',
  '-t', '50', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-c:v', 'libx264', '-preset', 'ultrafast', '-threads', '2', '-pix_fmt', 'yuv420p', '-g', '40',
  '-x264-params', 'colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc',
  '-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc',
  '-c:a', 'aac', '-ac', '2', '-metadata:s:a:0', 'language=fra', '-metadata:s:a:1', 'language=eng', path.join(root, 'fixture.mp4')]);
// Playwright tue ce serveur sans lui laisser le temps de nettoyer : chaque port
// garde donc un seul dossier, vidé au démarrage, au lieu d'en laisser un par run.
// Une seule reprise si un autre programme tient encore un fichier : Node la rejoue
// à chaque niveau de dossier, et avec dix un fichier bloqué dépasserait les 60 s
// que Playwright laisse au démarrage.
const port = Number(process.env.E2E_PORT) || 3100;
const dataDir = path.join(root, `run-${port}`);
await rm(dataDir, { recursive: true, force: true, maxRetries: 1, retryDelay: 500 });
// Fournisseur factice au niveau de la couture serveur : aucune donnée réseau ni
// micro réel. Le garde-fou silence/bruit est local au serveur (#45). La session
// Live factice émet un fragment puis complète au flush, dans le sens figé (#44).
const voiceService = {
  // Un léger délai rend les partiels et l'état 'processing' observables côté
  // client : sans lui tout arriverait avant que le navigateur n'affiche.
  openSession({ source }) {
    const session = { onText: null, onSource: null, onEnd: null, closed: false };
    const heard = source === 'ko' ? '엔딩 크레딧에서 만나요.' : 'On se retrouve au générique.';
    const [first, rest] = source === 'ko' ? ['On se retrouve ', 'au générique.'] : ['엔딩 ', '크레딧에서 만나요.'];
    const timers = [
      setTimeout(() => session.onText?.(first), 200),
      setTimeout(() => session.onSource?.(heard), 300),
    ];
    session.send = () => {};
    session.flush = () => {
      timers.push(
        setTimeout(() => session.onText?.(rest), 200),
        setTimeout(() => session.onEnd?.(), 400),
      );
    };
    session.close = () => { session.closed = true; timers.forEach(clearTimeout); };
    return session;
  },
};
// Quota haut et cooldown court : une prise que le plafond de 20 s referme est
// rouverte dans le test, et chaque réouverture consomme le quota de la session.
// Plafonds de connexion et d'invitation hors d'atteinte : la suite se connecte
// plus de dix fois par quart d'heure depuis la meme adresse, et se faisait
// elle-meme repondre 429, ce qui faisait tomber la preparation et huit tests
// qui en dependent. Le limiteur reste arme pour de vrai, il ne s'applique
// simplement pas au serveur de test.
const instance = createApplication({ dataDir, origin: `http://localhost:${port}`, password: 'browser-test-password', voiceService,
  env: { ...process.env, VOICE_QUOTA: '10', VOICE_COOLDOWN: '1', LOGIN_LIMIT: '1000', INVITE_LIMIT: '1000' } });
instance.server.listen(port, '127.0.0.1');
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => {
  await instance.close(); await rm(dataDir, { recursive: true, force: true }); process.exit(0);
});
