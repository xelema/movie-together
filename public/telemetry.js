// Journal de diagnostic côté navigateur. Voir docs/telemetry.md : chaque ligne
// est un événement horodaté envoyé au journal de la séance — opt-out
// (#telemetry=off ou localStorage.movieTelemetry='off'), lot de 400, purge à
// 2000, sendBeacon en sortie. Rien ici ne doit ralentir ou casser la lecture :
// chaque sonde est gardée, chaque échec est avalé et une mauvaise propriété ne
// peut pas interrompre un tick ni traverser un callback du lecteur.
import { bufferEnd } from './sync-player.js';
import { sourceBufferState } from './hls-events.js';
import { isTv, videoCodec } from './device.js';

const FLUSH_MS = 5000;      // cadence d'envoi des lots
const BATCH = 400;          // taille maximale d'un POST
const BATCH_BYTES = 256 * 1024; // budget d'octets d'un POST
// Les navigateurs refusent un sendBeacon au-delà de 64 Kio en vol : le lot de
// sortie est découpé sous ce plafond, sinon la fin de séance est perdue.
const BEACON_BYTES = 60 * 1024;
const QUEUE_MAX = 2000;     // purge FIFO hors quota côté serveur
const LONGTASK_MAX = 200;   // puis on ne garde que le compteur
const RETRY_MIN = 1000;     // premier délai après un lot refusé
const RETRY_MAX = 60_000;   // plafond du recul exponentiel
const RAF_EVERY = 60;       // un échantillon rAF toutes les 60 secondes…
const RAF_MS = 1000;        // …d'une seconde, jamais une boucle permanente
const HELD_TICKS = 120;     // battements gardés derrière la boîte du pseudo

// Les globaux sont lus au moment de l'appel, jamais capturés à l'import :
// la page comme un banc d'essai peuvent les fournir après coup.
const env = () => typeof window === 'object' ? window : undefined;
const doc = () => typeof document === 'object' ? document : undefined;
const nav = () => typeof navigator === 'object' ? navigator : undefined;

// Les sondes : une erreur de lecture devient "absent", jamais un plantage.
const g = fn => { try { const v = fn(); return v === null ? undefined : v; } catch { return undefined; } };
const ag = async fn => { try { const v = await fn(); return v === null ? undefined : v; } catch { return undefined; } };
const r2 = v => Number.isFinite(v) ? +v.toFixed(2) : undefined;
const now = () => g(() => performance.now()) ?? 0;
const median = values => values.length ? [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] : undefined;

// Période d'image du flux, estimée sur les écarts de mediaTime entre callbacks
// rVFC consécutifs. Le premier quartile plutôt que la médiane : les écarts
// doublés par une image sautée ne doivent pas gonfler la période qui sert à
// les compter. Trop peu d'échantillons : pas d'estimation, pas de comptage.
export function framePeriod(gaps) {
  const list = (gaps ?? []).filter(gap => Number.isFinite(gap) && gap > 0).sort((a, b) => a - b);
  return list.length >= 8 ? list[Math.floor(list.length / 4)] : undefined;
}

// Images manquantes entre deux callbacks rVFC consécutifs (`prev`, `cur` :
// {mediaTime, presentedFrames}). Deux causes que le décodeur ne voit pas
// (droppedVideoFrames reste à 0) et qu'il faut séparer :
// - `miss` : images présentées dont le callback n'a pas été appelé
//   (presentedFrames saute de plus d'une unité) — l'écran est juste, seul le
//   compteur rVFC sous-estime ;
// - `skip` : images que l'horloge média a franchies (écart de mediaTime
//   > 1,5 période) sans qu'aucune présentation les couvre — sautées à l'écran.
// Un mediaTime qui recule ou bondit de plus de `maxGap` secondes est une
// discontinuité (seek, changement d'époque), jamais un saut d'image.
export function frameSkips(prev, cur, period, maxGap = 1) {
  const dt = cur?.mediaTime - prev?.mediaTime;
  const dp = cur?.presentedFrames - prev?.presentedFrames;
  const counted = Number.isFinite(dp) && dp >= 0;
  if (Number.isFinite(dt) && (dt < 0 || dt > maxGap)) return { skip: 0, miss: counted ? 0 : undefined };
  const unseen = Number.isFinite(dt) && period > 0 && dt > 1.5 * period ? Math.round(dt / period) - 1 : 0;
  if (!counted) return { skip: unseen, miss: undefined };
  const miss = Math.max(0, dp - 1);
  return { skip: Math.max(0, unseen - miss), miss };
}

// Cadence requestAnimationFrame (Hz) d'un échantillon d'horodatages : le
// rafraîchissement réel de l'écran tel que la page le voit. Un trou de plus
// d'une demi-seconde (onglet caché pendant l'échantillon) le rend inexploitable.
export function rafRate(stamps) {
  const list = (stamps ?? []).filter(Number.isFinite);
  if (list.length < 2) return undefined;
  for (let i = 1; i < list.length; i++) if (list[i] - list[i - 1] > 500 || list[i] < list[i - 1]) return undefined;
  const span = list[list.length - 1] - list[0];
  return span > 0 ? Math.round((list.length - 1) * 10000 / span) / 10 : undefined;
}

// TimeRanges de l'élément <video> en paires [début, fin] arrondies.
const mediaRanges = ranges => g(() => {
  const out = [];
  for (let i = 0; i < (ranges?.length ?? 0); i++) out.push([r2(ranges.start(i)), r2(ranges.end(i))]);
  return out.length ? out : undefined;
});

// GPU réel via WebGL ; la chaîne GL_RENDERER est souvent masquée, d'où
// WEBGL_debug_renderer_info quand il existe. Deux essais : webgl2 puis webgl.
const gpuInfo = () => g(() => {
  const canvas = doc()?.createElement('canvas');
  let gl = g(() => canvas?.getContext('webgl2'));
  const webgl2 = !!gl;
  if (!gl) gl = g(() => canvas?.getContext('webgl'));
  if (!gl) return { webgl2: false };
  const info = g(() => gl.getExtension('WEBGL_debug_renderer_info'));
  const read = param => g(() => gl.getParameter(param));
  const found = {
    webgl2,
    vendor: read(info?.UNMASKED_VENDOR_WEBGL ?? gl?.VENDOR),
    renderer: read(info?.UNMASKED_RENDERER_WEBGL ?? gl?.RENDERER),
    version: read(gl?.VERSION),
    glsl: read(gl?.SHADING_LANGUAGE_VERSION),
    maxTexture: read(gl?.MAX_TEXTURE_SIZE),
  };
  // Le contexte est rendu tout de suite : un poste sans GPU en accorde très peu,
  // et une sonde de diagnostic ne doit pas priver le moteur de couleurs du sien
  // (sans contexte, le rendu des couleurs échoue et la séance ne joue plus).
  g(() => gl.getExtension('WEBGL_lose_context')?.loseContext());
  return found;
});

// Prise sécurisée sur un objet de capacité : support oui/non/vide.
const canPlay = (video, mime) => g(() => {
  const support = video.canPlayType(mime);
  return support || undefined;
});
const mse = mime => g(() => window.MediaSource?.isTypeSupported?.(mime)) ?? false;

// Profils testés au chargement : le serveur annonce ses segments en H.264
// mais le diagnostiqueur veut savoir ce que le poste sait faire au-delà.
// Deux cartes de booléens : lecture directe (`canPlay`) et ajout MSE (`mse`).
const codecProbes = video => {
  const formats = [
    ['h264', 'video/mp4; codecs="avc1.640029"'], ['hevc', 'video/mp4; codecs="hvc1.1.6.L93.B0"'],
    ['hevc10', 'video/mp4; codecs="hev1.2.4.L150.B0"'], ['av1', 'video/mp4; codecs="av01.0.08M.08"'],
    ['vp9', 'video/webm; codecs="vp9"'], ['aac', 'audio/mp4; codecs="mp4a.40.2"'],
    ['opus', 'audio/webm; codecs="opus"'], ['ec3', 'audio/mp4; codecs="ec-3"'],
    ['ac3', 'audio/mp4; codecs="ac-3"'], ['flac', 'audio/flac'], ['hls', 'application/vnd.apple.mpegurl'],
  ];
  const playable = {}, muxable = {};
  for (const [name, mime] of formats) {
    playable[name] = !!canPlay(video, mime);
    const added = mse(mime);
    if (added) muxable[name] = added;
  }
  return { canPlay: playable, mse: muxable };
};

// Sondage asynchrone de MediaCapabilities : la configuration du film d'abord
// (codec ffmpeg ramené à son paramètre codecs=), puis quatre codecs courants
// en 1080p pour confronter les listes de codecs.
const FFMPEG_TO_RFC = { h264: 'avc1.640029', avc1: 'avc1.640029', hevc: 'hvc1.1.6.L93.B0', hvc1: 'hvc1.1.6.L93.B0',
  hev1: 'hev1.2.4.L150.B0', av1: 'av01.0.08M.08', vp9: 'vp09.00.10.08', vp09: 'vp09.00.10.08' };
const mediaCaps = async (rendition, bitrate) => {
  const trim = info => info && { supported: !!info.supported, smooth: !!info.smooth, powerEfficient: !!info.powerEfficient };
  const probe = async video => trim(await ag(() => nav().mediaCapabilities?.decodingInfo({ type: 'file', video })));
  const out = {};
  const codecs = videoCodec(rendition?.codecs) || FFMPEG_TO_RFC[rendition?.codec];
  if (codecs) {
    const video = { contentType: `video/mp4; codecs="${codecs}"`, width: rendition.width, height: rendition.height,
      bitrate: bitrate ?? 4_000_000, framerate: 24 };
    const audio = { contentType: 'audio/mp4; codecs="mp4a.40.2"', channels: 2, bitrate: 128_000, samplerate: 48_000 };
    out.film = { codec: rendition.codec, w: rendition.width, h: rendition.height, bitrate: video.bitrate,
      ...trim(await ag(() => nav().mediaCapabilities?.decodingInfo({ type: 'media-source', video, audio }))) };
  }
  for (const [name, contentType] of [
    ['h264', 'video/mp4; codecs="avc1.640029"'], ['hevc', 'video/mp4; codecs="hvc1.1.6.L93.B0"'],
    ['av1', 'video/mp4; codecs="av01.0.08M.08"'], ['vp9', 'video/webm; codecs="vp9"'],
  ]) out[name] = await probe({ contentType, width: 1920, height: 1080, bitrate: 8_000_000, framerate: 24 });
  return out;
};

const mediaQueries = () => {
  const mq = query => g(() => matchMedia(query)?.matches);
  return {
    color: {
      gamut: mq('(color-gamut: rec2020)') ? 'rec2020' : mq('(color-gamut: p3)') ? 'p3' : mq('(color-gamut: srgb)') ? 'srgb' : undefined,
      range: mq('(dynamic-range: high)') ? 'high' : 'standard',
      videoRange: mq('(video-dynamic-range: high)') ? 'high' : 'standard',
      forcedColors: mq('(forced-colors: active)') || undefined,
      reducedMotion: mq('(prefers-reduced-motion: reduce)') || undefined,
    },
  };
};

const connection = () => {
  const c = g(() => nav()?.connection);
  return c ? { effectiveType: c.effectiveType, downlink: c.downlink, rtt: c.rtt, saveData: c.saveData || undefined, type: c.type } : undefined;
};

const heap = () => g(() => ({
  used: performance.memory?.usedJSHeapSize, total: performance.memory?.totalJSHeapSize, limit: performance.memory?.jsHeapSizeLimit,
}));

// attaches : le producteur unique du journal côté client. `player` et `video`
// ne sont que lus ; `context` porte ce que la séance sait déjà (drapeau probe,
// langues, film, réglages de synchronisation, origine d'entrée).
export function attachTelemetry(player, video, roomId, options = {}) {
  const url = `/api/rooms/${roomId}/telemetry`;
  const sid = g(() => Array.from(crypto.getRandomValues(new Uint8Array(8))).map(b => b.toString(16).padStart(2, '0')).join(''));
  const startedP = now();
  const context = { ...(options.context ?? {}) };
  const queue = [];
  let dropped = 0, sending = false, disposed = false, sessionEnded = false;
  // Recul après un lot refusé : délai courant, minuteur de relance, arrêt
  // définitif quand la séance a disparu (404/410) ou est terminée.
  let retryMs = 0, retryTimer, halted = false;
  let lastPos, lastHidden, lastWakeLock, longtasks = 0, longtaskTotal = 0, tickCount = 0;
  let lastOverlay, lastShaderState, lastOvl;
  // Profil « film » des MediaCapabilities : tant qu'il manque faute de rendition
  // connue, tick() le redemande — borné pour ne jamais boucler.
  let capsFilm = false, capsRetries = 0;
  // Arrêt de l'image en cours, dernière action de l'interface, silence de la websocket
  // et dérive du battement : ce qui dit d'un gel combien il a duré et d'où il vient.
  let stall, lastAction, messageAt, wsGap = 0, tickAt = now(), tickHidden = false;
  const timers = [], removers = [], observers = [];
  // `ever` : au moins un callback rVFC a tiré — sans lui (TV à plan vidéo
  // matériel) le fps est inconnu, pas nul. `skip`/`miss` : voir frameSkips.
  const frames = { count: 0, since: now(), delays: [], ever: false, skip: 0, miss: 0, counted: false, prev: undefined, gaps: [] };
  const rafProbe = { running: false, id: undefined, result: undefined };

  // Désactivation : l'opt-out URL / localStorage / option coupe l'envoi sans
  // empêcher l'attache — le handle reste rendu pour un code appelant stable.
  const stored = g(() => localStorage.getItem('movieTelemetry'));
  const hash = g(() => new URLSearchParams(location.hash.slice(1)).get('telemetry'));
  let enabled = options.enabled !== false && stored !== 'off' && hash !== 'off';
  if (stored === 'on') enabled = options.enabled !== false && hash !== 'off';

  const listen = (target, type, handler, opts) => {
    if (!target?.addEventListener) return;
    try {
      target.addEventListener(type, handler, opts);
      removers.push(() => { try { target.removeEventListener(type, handler, opts); } catch {} });
    } catch {}
  };

  // Insertion unique : enveloppe horodatée, champs non définis retirés par la
  // sérialisation, quota FIFO et comptage des lignes non sérialisables.
  const push = (type, fields) => {
    if (!enabled || disposed || halted) return;
    try {
      const event = { ...(fields && typeof fields === 'object' ? fields : {}),
        t: Date.now(), p: Math.round(now() * 10) / 10, sid, type: String(type).slice(0, 40) };
      // Une ligne qui dépasse la limite serveur ferait refuser tout le lot :
      // elle est comptée puis sautée, jamais fatale.
      if (JSON.stringify(event).length > 3800) { dropped++; return; }
      if (queue.length >= QUEUE_MAX) { queue.shift(); dropped++; }
      queue.push(event);
    } catch { dropped++; }
  };

  // Un lot est borné en nombre et en octets : un pic d'événements (capacités,
  // segments, longtasks) ne doit pas fabriquer un corps que le serveur refuse.
  // Le premier événement part toujours, quel que soit son poids.
  const take = (budget = BATCH_BYTES) => {
    const events = [];
    let bytes = 0;
    while (queue.length && events.length < BATCH) {
      let size;
      try { size = JSON.stringify(queue[0]).length + 1; } catch { dropped++; queue.shift(); continue; }
      if (events.length && bytes + size > budget) break;
      bytes += size;
      events.push(queue.shift());
    }
    return events;
  };

  // Dernier envoi : sendBeacon à la place du fetch, en plusieurs appels quand
  // la file dépasse un lot ; les lots refusés remontent pour une nouvelle
  // tentative au prochain flush.
  const beacon = () => {
    const memberId = g(() => player.memberId);
    if (halted || !queue.length || !memberId || !nav()?.sendBeacon) return;
    while (queue.length) {
      const events = take(BEACON_BYTES);
      let ok = false;
      try { ok = nav().sendBeacon(url, new Blob([JSON.stringify({ memberId, events })], { type: 'application/json' })) === true; } catch {}
      if (!ok) { queue.unshift(...events); break; }
    }
  };

  // Arrêt définitif : plus d'envoi, plus d'accumulation. La file est rendue
  // à la mémoire, rien ne la videra plus.
  const halt = () => {
    halted = true; queue.length = 0;
    clearTimeout(retryTimer); retryTimer = undefined;
  };

  // Un lot refusé est remis en file et repart au vidage suivant, mais jamais
  // aussitôt : la relance attend un recul exponentiel (1 s → 60 s) pendant
  // lequel les vidages périodiques passent leur tour. Seul un lot accepté
  // enchaîne immédiatement le suivant pour vider la file.
  const flush = () => {
    if (sending || disposed || halted || retryTimer !== undefined) return;
    const memberId = g(() => player.memberId);
    if (!queue.length || !memberId || typeof fetch !== 'function') return;
    sending = true;
    const events = take();
    const body = g(() => JSON.stringify({ memberId, events })) ?? '{}';
    let accepted = false;
    Promise.resolve()
      .then(() => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body }))
      .then(response => {
        if (response && response.ok === false) throw Object.assign(new Error(`http ${response.status}`), { status: response.status });
        accepted = true; retryMs = 0;
        if (dropped) { const n = dropped; dropped = 0; push('queue', { dropped: n, size: queue.length }); }
      })
      .catch(error => {
        // Séance disparue (404/410) ou terminée : réessayer ne peut que
        // marteler le serveur, la séance ne reviendra pas.
        if (error?.status === 404 || error?.status === 410 || sessionEnded || g(() => player.disposed)) { halt(); return; }
        queue.unshift(...events);
        const over = queue.length - QUEUE_MAX;
        if (over > 0) { queue.splice(0, over); dropped += over; }
        if (disposed) return;
        retryMs = Math.min(RETRY_MAX, retryMs ? retryMs * 2 : RETRY_MIN);
        retryTimer = setTimeout(() => { retryTimer = undefined; flush(); }, retryMs);
        retryTimer?.unref?.();
      })
      .finally(() => { sending = false; if (accepted && queue.length) flush(); });
  };

  // Échantillon de rafraîchissement : une seconde de requestAnimationFrame,
  // relancée par tick() une fois par minute. Onglet caché : rien, rAF y dort.
  const sampleRaf = () => {
    const raf = g(() => env()?.requestAnimationFrame?.bind(env()));
    if (!raf || rafProbe.running || disposed || g(() => doc()?.hidden)) return;
    rafProbe.running = true;
    const stamps = [];
    const step = stamp => {
      rafProbe.id = undefined;
      if (disposed) { rafProbe.running = false; return; }
      stamps.push(stamp);
      if (stamp - stamps[0] < RAF_MS) { rafProbe.id = g(() => raf(step)); if (rafProbe.id === undefined) rafProbe.running = false; return; }
      rafProbe.running = false;
      rafProbe.result = rafRate(stamps);
    };
    rafProbe.id = g(() => raf(step));
    if (rafProbe.id === undefined) rafProbe.running = false;
  };

  // Déclaration des événements du contrat.

  // De `waiting` à `playing`. L'action qui précède de peu l'arrêt en est souvent la cause.
  const endStall = open => {
    if (!stall) return;
    const { at, ...fields } = stall;
    stall = undefined;
    push('stall', { ms: Math.round(now() - at), ...fields, open });
  };

  const sessionEnd = reason => {
    if (sessionEnded) return;
    sessionEnded = true;
    push('session-end', { reason, ms: Math.round(now() - startedP) });
  };

  const gatherCaps = async () => {
    const movie = g(() => player.movie) ?? context.movie;
    const permission = name => ag(() => nav().permissions?.query({ name }).then(p => p.state)).then(v => v ?? 'unsupported');
    const perms = { camera: await permission('camera'), microphone: await permission('microphone'), 'wake-lock': await permission('wake-lock') };
    push('perms', perms);
    const battery = await ag(async () => { const b = await nav().getBattery?.(); return b && { level: b.level, charging: b.charging }; });
    const estimate = await ag(() => nav().storage?.estimate?.());
    const gpu = gpuInfo();
    const sync = { ...(context.sync ?? {}), ...(g(() => player.sync) ?? {}) };
    const mediaCap = await mediaCaps(movie?.renditions?.[0] ?? g(() => player.rendition), movie?.bitrate);
    // Le film n'est pas toujours chargé à l'attache : sans rendition le profil
    // « film » manquerait pour toute la séance, d'où la relance depuis tick().
    if (mediaCap?.film) capsFilm = true;
    push('caps', {
      ua: g(() => nav().userAgent), uaBrands: g(() => nav().userAgentData?.brands),
      tv: isTv(nav()) || undefined,
      platform: g(() => nav().userAgentData?.platform) ?? g(() => nav().platform), mobile: g(() => nav().userAgentData?.mobile),
      lang: g(() => nav().language), langs: g(() => [...(nav().languages ?? [nav().language])]),
      tz: g(() => Intl.DateTimeFormat().resolvedOptions().timeZone), tzOffset: g(() => new Date().getTimezoneOffset()),
      screen: g(() => ({ w: screen.width, h: screen.height, aw: screen.availWidth, ah: screen.availHeight,
        depth: screen.colorDepth, orientation: screen.orientation?.type })),
      dpr: g(() => devicePixelRatio), viewport: g(() => ({ w: innerWidth, h: innerHeight })),
      cores: g(() => nav().hardwareConcurrency), mem: g(() => nav().deviceMemory), touch: g(() => nav().maxTouchPoints),
      battery, jsHeap: heap(), storage: estimate && { quota: estimate.quota, usage: estimate.usage },
      gpu, webgl2: gpu?.webgl2,
      ...codecProbes(video),
      mediaCap,
      nativeHls: canPlay(video, 'application/vnd.apple.mpegurl') !== undefined,
      hlsjs: g(() => env() ? { version: env().Hls?.version, supported: g(() => env().Hls.isSupported()), mse: 'MediaSource' in env() } : undefined),
      features: {
        wakeLock: g(() => 'wakeLock' in (nav() ?? {})), pip: g(() => doc()?.pictureInPictureEnabled),
        fullscreen: g(() => doc()?.fullscreenEnabled), rvfc: g(() => typeof video.requestVideoFrameCallback === 'function'),
        playbackQuality: g(() => typeof video.getVideoPlaybackQuality === 'function'),
        worklet: g(() => typeof AudioWorkletNode === 'function'), sab: g(() => typeof SharedArrayBuffer === 'function'),
        webgpu: g(() => 'gpu' in (nav() ?? {})), mediaSession: g(() => 'mediaSession' in (nav() ?? {})),
      },
      ...mediaQueries(),
      conn: connection(),
      room: { probe: context.probe, languages: context.languages,
        minBuffer: sync.minBuffer, lowBuffer: sync.lowBuffer, tickMs: sync.tickMs,
        startDelay: sync.startDelay, reportTimeout: sync.reportTimeout,
        mode: g(() => player.backend ? (player.backend.hls ? 'hlsjs' : 'native') : undefined) },
      movie: movie && { id: movie.id, title: movie.title, duration: movie.duration, bitrate: movie.bitrate,
        maxSegmentSeconds: movie.maxSegmentSeconds, maxSegmentBytes: movie.maxSegmentBytes,
        bufferRisk: movie.bufferRisk, generation: movie.generation,
        audio: movie.audio?.length, subtitles: movie.subtitles?.length,
        renditions: movie.renditions?.slice(0, 8).map(r => ({ id: r.id, codec: r.codec, w: r.width, h: r.height, videoRange: r.videoRange })) },
      session: { admin: context.admin, enter: context.enter, forceShader: context.forceShader, hdr: context.hdr },
    });
  };

  const tick = () => {
    tickCount++;
    // Rien ne part avant l'inscription : une boîte du pseudo oubliée une demi-heure
    // remplirait la file, et la purge emporterait `session-start` et `caps`.
    if (tickCount > HELD_TICKS && g(() => player.held)) return;
    // Firefox n'expose pas `longtask` : un battement en retard dit la même chose. Un
    // onglet caché a des minuteurs ralentis, son retard ne prouve rien.
    const drift = now() - tickAt - 1000, tabHidden = !!g(() => doc()?.hidden);
    tickAt = now();
    const lag = drift > 50 && !tabHidden && !tickHidden ? Math.round(drift) : undefined;
    tickHidden = tabHidden;
    let wsGapMax;
    if (tickCount % 10 === 0 && messageAt !== undefined) { wsGapMax = Math.round(Math.max(wsGap, now() - messageAt)); wsGap = 0; }
    const pos = g(() => player.position());
    const target = g(() => player.target());
    const offset = g(() => player.offset);
    const quality = g(() => video.getVideoPlaybackQuality?.());
    const clock = g(() => player.clock);
    const hls = g(() => player.backend?.hls);
    const renderer = g(() => player.colorRenderer);
    const state = g(() => player.state);
    // Le fps est celui de l'intervalle écoulé, pas une moyenne depuis l'attache :
    // une image figée doit faire tomber la valeur, pas la diluer.
    const drawn = frames.count;
    const elapsed = (now() - frames.since) / 1000;
    frames.since = now(); frames.count = 0;
    const skip = frames.ever ? frames.skip : undefined;
    const miss = frames.counted ? frames.miss : undefined;
    frames.skip = 0; frames.miss = 0;
    const raf = rafProbe.result;
    rafProbe.result = undefined;
    if (tickCount % RAF_EVERY === 2) sampleRaf();
    // L'overlay Gecko ne change de visibilite que quand data-shader bascule
    // sur .video-stage, inutile de relire getComputedStyle chaque seconde.
    const overlay = g(() => doc()?.getElementById?.('gecko-overlay-fix'));
    let ovl;
    if (overlay) {
      const stage = g(() => overlay.closest?.('.video-stage') ?? overlay.parentElement);
      const shader = stage?.hasAttribute ? g(() => stage.hasAttribute('data-shader')) : undefined;
      if (shader !== undefined && overlay === lastOverlay && shader === lastShaderState) {
        ovl = lastOvl;
      } else {
        ovl = g(() => env().getComputedStyle(overlay).display !== 'none');
        lastOverlay = overlay;
        lastShaderState = shader;
        lastOvl = ovl;
      }
    } else {
      lastOverlay = undefined; lastShaderState = undefined; lastOvl = undefined;
    }
    const wakeLock = g(() => player.wakeLock && !player.wakeLock.released);
    if (lastWakeLock !== undefined && wakeLock !== lastWakeLock) push('wakeLock', { on: !!wakeLock });
    lastWakeLock = wakeLock;
    const hidden = renderer && g(() => renderer.canvas.style.visibility === 'hidden');
    if (hidden !== undefined && lastHidden !== undefined && hidden !== lastHidden) push('renderer-hidden', { uniform: hidden });
    lastHidden = hidden;
    lastPos = pos ?? lastPos;
    // Un nouveau film dans la même séance : le profil de capacités est
    // renvoyé pour que le journal porte le risque du film courant.
    const currentMovie = g(() => player.movie);
    if (currentMovie && currentMovie.id !== context.movie?.id) {
      context.movie = currentMovie;
      gatherCaps();
    } else if (!capsFilm && capsRetries < 3 && currentMovie && g(() => player.rendition)) {
      // Second essai une fois le film chargé, puis on renonce : un poste sans
      // rendition ne doit pas relancer le sondage à chaque seconde.
      capsRetries++;
      gatherCaps();
    }
    push('tick', {
      pos: r2(pos), target: r2(target),
      ahead: r2(Math.max(0, (g(() => bufferEnd(video)) ?? g(() => video.currentTime) ?? 0) - (offset ?? 0) - (pos ?? 0))),
      drift: r2(Number.isFinite(target) && Number.isFinite(pos) ? target - pos : undefined),
      phase: state?.phase, epoch: state?.epoch,
      wantsPlay: state ? state.phase === 'playing' || state.phase === 'buffering' : undefined,
      rs: g(() => video.readyState), ns: g(() => video.networkState), paused: g(() => video.paused),
      rate: g(() => video.playbackRate), seeking: g(() => video.seeking) || undefined, dur: r2(g(() => video.duration)),
      vw: g(() => video.videoWidth), vh: g(() => video.videoHeight),
      ranges: mediaRanges(g(() => video.buffered)), se: mediaRanges(g(() => video.seekable)),
      buf: hls ? sourceBufferState(hls) : undefined,
      frames: quality?.totalVideoFrames, dropped: quality?.droppedVideoFrames, corrupted: quality?.corruptedVideoFrames,
      // Sans aucun callback rVFC depuis l'attache, 0 serait un mensonge : la
      // vidéo peut défiler sur un plan matériel que rVFC ne voit pas.
      fps: elapsed > 0.5 && frames.ever ? Math.round(drawn / elapsed) : undefined,
      skip, miss, raf, ovl,
      pdelay: median(frames.delays.filter(d => Number.isFinite(d)).map(d => +(d * 1000).toFixed(1))),
      rtt: clock?.best ? Math.round(clock.best.rtt) : undefined, off: clock?.best ? Math.round(clock.offset) : undefined,
      cok: clock?.ready, samples: clock?.samples?.length,
      off2: clock?.samples?.length ? Math.round(clock.samples[clock.samples.length - 1].offset) : undefined,
      act: g(() => player.activated), blk: g(() => player.activationBlocked), rec: g(() => player.recovering), fail: g(() => player.failure),
      back: g(() => player.backend?.constructor?.name), bw: g(() => Math.round(hls?.bandwidthEstimate ?? NaN)) || undefined,
      ws: g(() => player.ws?.readyState), hid: g(() => doc()?.hidden) || undefined,
      on: g(() => nav()?.onLine) === false ? false : undefined, focused: g(() => doc()?.hasFocus?.()),
      vol: r2(g(() => video.volume)), muted: g(() => video.muted),
      track: g(() => ({ audio: player.audioChoice, subs: player.subtitleChoice })),
      ttracks: g(() => Array.from(video.textTracks ?? []).map(t => t.mode).join(',')) || undefined,
      rend: renderer && {
        ok: !!renderer.ready, bad: !!renderer.failed, uni: hidden || undefined,
        w: g(() => renderer.canvas.width), h: g(() => renderer.canvas.height),
      },
      mem: g(() => performance.memory?.usedJSHeapSize), queue: queue.length, lag, wsGapMax,
    });
    // Compteurs du moteur de rendu couleur, lus toutes les cinq secondes.
    if (renderer && tickCount % 5 === 0) push('renderer', {
      ready: !!renderer.ready, failed: !!renderer.failed, visible: !hidden,
      w: g(() => renderer.canvas.width), h: g(() => renderer.canvas.height),
      drawn: g(() => renderer.drawn), errors: g(() => renderer.errors), importVerified: g(() => renderer.importVerified),
      resumeGrace: g(() => Number.isFinite(renderer.resumeGraceUntil) && renderer.resumeGraceUntil > now()) || undefined,
      ctx: 'webgl2',
    });
  };

  // Les sondages document, fenêtre, réseau et erreurs.
  const onVisibility = () => { if (g(() => doc()?.hidden)) beacon(); };
  const onPageHide = () => { push('lifecycle', { ev: 'pagehide' }); endStall(true); sessionEnd('pagehide'); beacon(); };
  const onFreeze = ev => push('lifecycle', { ev: ev?.type ?? 'freeze' });
  const onOnline = online => push('net', { online, conn: connection() });

  let envTimer;
  const envProbe = () => {
    clearTimeout(envTimer);
    envTimer = setTimeout(() => push('env', {
      vw: g(() => innerWidth), vh: g(() => innerHeight),
      screen: g(() => ({ w: screen.width, h: screen.height, orientation: screen.orientation?.type })),
      dpr: g(() => devicePixelRatio), conn: connection(),
    }), 1000);
  };
  // Le zoom change le devicePixelRatio : un matchMedia a usage unique suit le
  // seuil courant puis se re-arme sur la nouvelle valeur jusqu'au dispose.
  let stopDpr;
  removers.push(() => { stopDpr?.(); stopDpr = undefined; });
  const watchDpr = () => {
    stopDpr?.(); stopDpr = undefined;
    if (disposed) return;
    const mq = g(() => matchMedia(`(resolution: ${devicePixelRatio}dppx)`));
    if (mq?.addEventListener) {
      const once = () => {
        stopDpr = undefined;
        if (disposed) return;
        envProbe();
        watchDpr();
      };
      try {
        mq.addEventListener('change', once, { once: true });
        stopDpr = () => { try { mq.removeEventListener('change', once); } catch {} };
      } catch {}
    }
  };

  // Charge initiale : session, capacités (asynchrones), état initial.
  push('session-start', { code: context.code ?? roomId, probe: context.probe, languages: context.languages,
    movie: g(() => player.movie?.id) ?? context.movie?.id, href: g(() => location.pathname) });
  gatherCaps();
  push('net', { online: g(() => nav()?.onLine) !== false, conn: connection() });
  push('visibility', { state: g(() => doc()?.visibilityState) });
  push('focus', { focused: g(() => doc()?.hasFocus?.()) ?? undefined });
  envProbe();
  listen(g(() => nav()?.serviceWorker), 'controllerchange', () => push('lifecycle', { ev: 'controllerchange' }));

  // Minuteurs et télémétrie périodique.
  const ticker = setInterval(tick, 1000);
  const flusher = setInterval(flush, FLUSH_MS);
  // Sous Node un minuteur oublié retiendrait le process ; unref est absent
  // des navigateurs où la page vit de toute façon jusqu'à son déchargement.
  ticker.unref?.(); flusher.unref?.();
  timers.push(ticker, flusher);

  // Rendu réel : le compteur de trames affichées donne le fps observé, pas le
  // fps nominal de la piste. Les délais de traitement sont médianisés au tick.
  if (g(() => typeof video.requestVideoFrameCallback === 'function')) {
    // Une discontinuité de l'horloge média (seek, changement d'époque, onglet
    // caché) n'est pas une image sautée : la paire suivante repart de zéro.
    const forget = () => { frames.prev = undefined; };
    for (const name of ['seeking', 'seeked', 'emptied']) listen(video, name, forget);
    listen(doc(), 'visibilitychange', forget);
    const loop = (t, meta) => {
      if (disposed) return;
      frames.count++;
      frames.ever = true;
      g(() => {
        const cur = { mediaTime: meta?.mediaTime, presentedFrames: meta?.presentedFrames, epoch: g(() => player.state?.epoch) };
        const prev = frames.prev;
        frames.prev = g(() => video.seeking) ? undefined : cur;
        if (!prev || !frames.prev || prev.epoch !== cur.epoch) return;
        const { skip, miss } = frameSkips(prev, cur, framePeriod(frames.gaps));
        frames.skip += skip;
        if (miss !== undefined) { frames.miss += miss; frames.counted = true; }
        const gap = cur.mediaTime - prev.mediaTime;
        if (gap > 0 && gap < 0.25) { frames.gaps.push(gap); if (frames.gaps.length > 48) frames.gaps.shift(); }
      });
      if (Number.isFinite(meta?.processingDuration)) {
        frames.delays.push(meta.processingDuration);
        if (frames.delays.length > 600) frames.delays.splice(0, frames.delays.length - 600);
      }
      g(() => { frames.id = video.requestVideoFrameCallback(loop); });
    };
    g(() => { frames.id = video.requestVideoFrameCallback(loop); });
  }

  // Événements de l'élément : la charge utile lit la position en temps de
  // séance et le tampon pour corréler seeking/stalled avec le journal serveur.
  const videoFields = () => ({
    pos: r2(g(() => player.position())), rs: g(() => video.readyState), ns: g(() => video.networkState),
    ranges: mediaRanges(g(() => video.buffered)), ahead: r2((g(() => bufferEnd(video)) ?? 0) - (g(() => player.offset) ?? 0) - (g(() => player.position()) ?? 0)),
    vw: g(() => video.videoWidth), vh: g(() => video.videoHeight), dur: r2(g(() => video.duration)),
  });
  for (const name of ['loadedmetadata', 'loadeddata', 'canplay', 'playing', 'play', 'pause', 'waiting',
    'stalled', 'seeked', 'emptied', 'ratechange', 'durationchange', 'volumechange', 'ended'])
    listen(video, name, () => push(`video-${name}`, videoFields()));
  listen(video, 'waiting', () => {
    const { pos, ahead } = videoFields();
    stall ??= { at: now(), pos, ahead, phase: g(() => player.state?.phase), act: lastAction?.act,
      actMs: lastAction && Math.round(now() - lastAction.at) };
  });
  listen(video, 'pause', () => { if (stall) stall.paused = true; });
  listen(video, 'playing', () => endStall());
  listen(video, 'emptied', () => endStall(true));
  listen(video, 'seeking', () => {
    const to = g(() => player.position());
    push('video-seeking', { from: r2(lastPos), to: r2(to), delta: r2(Number.isFinite(to) && Number.isFinite(lastPos) ? to - lastPos : undefined), ...videoFields() });
    lastPos = to;
  });
  listen(video, 'error', () => push('video-error', {
    code: g(() => video.error?.code), name: g(() => video.error?.name), msg: g(() => video.error?.message),
    rs: g(() => video.readyState), ns: g(() => video.networkState),
  }));

  // Segments vus par le navigateur : nom, taille, temps de chargement, protocole
  // et un indice cache quand le timing le permet (transferSize nul). Les noms
  // de fichiers suivent le paquetage ffmpeg : master*.m3u8, stream_<v>.m3u8,
  // init_<v>.mp4, segment_<v>_<n>.m4s, sub_<id>.{m3u8,vtt}.
  const videoStreams = () => new Set(g(() => player.movie?.renditions?.map(r => r.streamIndex))
    ?? g(() => context.movie?.renditions?.map(r => r.streamIndex)) ?? []);
  const segFromEntry = entry => {
    const name = g(() => new URL(entry.name, location.href)) ?? { pathname: entry.name };
    const file = String(g(() => name.pathname.split('/').pop()) ?? '');
    let kind = 'media', level, sn, match;
    if ((match = file.match(/^segment_(\d+)_(\d+)\.m4s$/))) {
      level = +match[1]; sn = +match[2];
      kind = videoStreams().has(level) ? 'video' : 'audio';
    } else if ((match = file.match(/^init_(\d+)\.mp4$/))) { kind = 'init'; level = +match[1]; }
    else if ((match = file.match(/^stream_(\d+)\.m3u8$/))) { kind = 'level'; level = +match[1]; }
    else if (/^master.*\.m3u8$/.test(file)) kind = 'master';
    else if (/^sub_/.test(file)) kind = 'subtitle';
    return {
      n: file, kind, level, sn,
      d: Math.round(entry.duration ?? 0), start: Math.round(entry.startTime ?? 0),
      b: entry.transferSize || entry.decodedBodySize || entry.encodedBodySize,
      enc: entry.encodedBodySize, dec: entry.decodedBodySize,
      ttfb: Number.isFinite(entry.responseStart) ? Math.round(entry.responseStart - entry.startTime) : undefined,
      proto: entry.nextHopProtocol, status: entry.responseStatus,
      cached: entry.transferSize === 0 || undefined,
    };
  };
  try {
    const resourceObserver = new PerformanceObserver(list => {
      for (const entry of list.getEntries())
        if (/\/media\//.test(entry.name ?? '')) push('seg', segFromEntry(entry));
    });
    resourceObserver.observe({ type: 'resource', buffered: true });
    observers.push(resourceObserver);
  } catch {}

  try {
    if (PerformanceObserver.supportedEntryTypes?.includes('longtask')) {
      const longtaskObserver = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          longtaskTotal++;
          if (longtasks < LONGTASK_MAX) { longtasks++; push('longtask', { ms: Math.round(entry.duration), start: Math.round(entry.startTime) }); }
          else if (longtasks === LONGTASK_MAX) { longtasks++; push('longtask', { capped: true, total: longtaskTotal }); }
        }
      });
      longtaskObserver.observe({ type: 'longtask', buffered: true });
      observers.push(longtaskObserver);
    }
  } catch {}

  // Erreurs hors cadre : erreur JS avec position, ressource non chargée.
  listen(env(), 'error', event => {
    if (event?.target && event.target !== env()) push('resource-error', { tag: g(() => event.target.tagName), src: g(() => String(event.target.src ?? event.target.href ?? '')).slice(0, 300) });
    else push('js-error', {
      msg: g(() => String(event.message ?? '')).slice(0, 300), name: g(() => event.error?.name),
      src: g(() => event.filename)?.slice(0, 300),
      line: event?.lineno, col: event?.colno, stack: g(() => String(event.error?.stack ?? '')).slice(0, 2000),
    });
  }, true);
  listen(env(), 'unhandledrejection', event => push('js-error', { msg: g(() => `unhandledrejection ${event.reason}`).slice(0, 300) }));

  // Événements document/fenêtre : visibilité, focus, plein écran, réseau, fin.
  listen(doc(), 'visibilitychange', () => { push('visibility', { state: g(() => doc()?.visibilityState) }); onVisibility(); });
  listen(env(), 'pagehide', onPageHide);
  listen(doc(), 'freeze', onFreeze);
  listen(doc(), 'resume', () => push('lifecycle', { ev: 'resume' }));
  listen(env(), 'online', () => onOnline(true));
  listen(env(), 'offline', () => onOnline(false));
  listen(env(), 'focus', () => push('focus', { focused: true }));
  listen(env(), 'blur', () => push('focus', { focused: false }));
  listen(doc(), 'fullscreenchange', () => push('fullscreen', { on: g(() => !!doc()?.fullscreenElement) }));
  listen(env(), 'resize', envProbe);
  listen(env(), 'orientationchange', envProbe);
  listen(g(() => nav()?.connection), 'change', envProbe);
  watchDpr();

  // Le lecteur de synchronisation est la source des états serveur : on observe
  // ses événements sans le toucher, et on déduplique l'état sur sa signature.
  let stateSig;
  const observer = (type, fields) => {
    if (type === 'message') {
      if (messageAt !== undefined) wsGap = Math.max(wsGap, now() - messageAt);
      messageAt = now();
      return;
    }
    if (type === 'state' && fields) {
      const sig = `${fields.phase}|${fields.epoch}|${(fields.members ?? []).map(m => `${m.id}:${m.waiting}:${m.reason}`).join(',')}`;
      if (sig === stateSig) return;
      stateSig = sig;
    }
    push(type, fields);
  };
  const unobserve = g(() => player.observe?.(observer));

  const event = (type, fields) => {
    if (type === 'action') lastAction = { act: fields?.act, at: now() };
    push(type, type === 'action'
      ? { pos: r2(g(() => player.position())), phase: g(() => player.state?.phase), epoch: g(() => player.state?.epoch), ...fields }
      : fields);
  };

  const dispose = () => {
    if (disposed) return;
    endStall(true);
    sessionEnd('dispose');
    disposed = true;
    for (const id of timers) clearInterval(id);
    clearTimeout(envTimer); clearTimeout(retryTimer); retryTimer = undefined;
    if (rafProbe.id !== undefined) g(() => env().cancelAnimationFrame?.(rafProbe.id));
    for (const remove of removers) remove();
    for (const obs of observers) { try { obs.disconnect(); } catch {} }
    try { unobserve?.(); } catch {}
    if (frames.id !== undefined) g(() => video.cancelVideoFrameCallback?.(frames.id));
    beacon();
  };

  return {
    event,
    dispose,
    context,
    get enabled() { return enabled; },
    set enabled(v) { enabled = !!v; },
  };
}
