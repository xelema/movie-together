// What this device can really do, measured on a film of the séance and shown in large type:
// a TV has no developer tools and little more than a remote. Opened from the settings of a
// séance, it also writes its results to that séance's journal (docs/telemetry.md).
import { isTv, videoCodec } from './device.js';
import { language } from './labels.js';

const $ = id => document.getElementById(id);
const t = (fr, ko, vi) => ({ ko, vi })[language()] ?? fr;
const MB = 1024 ** 2;
const hash = new URLSearchParams(location.hash.slice(1));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const round = (value, digits = 1) => Number.isFinite(value) ? Number(value.toFixed(digits)) : null;
const median = list => [...list].sort((a, b) => a - b)[list.length >> 1];
const once = (target, type, ms = 15_000) => new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`${type} : ${ms / 1000} s`)), ms);
  target.addEventListener(type, () => { clearTimeout(timer); resolve(); }, { once: true });
});
// The browser can kill the page for what the last steps ask of it: what was under way is
// written down first, and told at the next visit.
const MARK = 'deviceTestStep';
const mark = step => { try { step ? localStorage.setItem(MARK, step) : localStorage.removeItem(MARK); } catch { } };

const results = {};
function show(name, text, fields) {
  const row = document.createElement('li'), title = document.createElement('strong');
  title.textContent = name; row.append(title, document.createElement('br'), text);
  $('results').append(row);
  Object.assign(results, fields);
  return fields;
}
async function send(event) {
  const room = hash.get('room'), memberId = hash.get('member');
  if (!room || !memberId) return;
  await fetch(`/api/rooms/${room}/telemetry`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ memberId, events: [{ t: Date.now(), type: 'device-test', ...event }] }) }).catch(() => {});
}

// ------------------------------------------------------------- what it says of itself

async function identity(film) {
  const query = text => { const media = matchMedia(text); return media.media === 'not all' ? '?' : media.matches ? 'oui' : 'non'; };
  const rendition = film.renditions?.[0] ?? {}, codec = videoCodec(rendition.codecs);
  const decoding = await navigator.mediaCapabilities?.decodingInfo({ type: 'media-source', video: {
    contentType: `video/mp4; codecs="${codec}"`, width: rendition.width ?? 1920, height: rendition.height ?? 1080, bitrate: film.bitrate ?? 20e6, framerate: 24 } })
    .catch(error => ({ error: error.message }));
  const fields = { ua: navigator.userAgent, tv: isTv(), memory: navigator.deviceMemory ?? null, cores: navigator.hardwareConcurrency ?? null,
    dynamicRange: query('(dynamic-range: high)'), videoDynamicRange: query('(video-dynamic-range: high)'), codec,
    decoding: decoding && { supported: decoding.supported, smooth: decoding.smooth, powerEfficient: decoding.powerEfficient, error: decoding.error } };
  show(t('Appareil', '기기', 'Thiết bị'), `${fields.ua} · ${fields.memory ?? '?'} GB · ${fields.cores ?? '?'} cœurs · HDR ${fields.dynamicRange}/${fields.videoDynamicRange} · ${codec} ${decoding?.supported ? '✓' : '✗'}`, { identity: fields });
}

// ------------------------------------------------------ how much film the browser holds

// Real segments appended one after the other until the browser refuses, or well past what any
// browser is known to hold.
const QUOTA_STOP = 400 * MB;
async function quota(film, media) {
  const video = document.createElement('video'), source = new MediaSource(), url = URL.createObjectURL(source);
  video.muted = true; video.src = url;
  try {
    await once(source, 'sourceopen');
    const buffer = source.addSourceBuffer(`video/mp4; codecs="${videoCodec(film.renditions[0].codecs)}"`);
    const append = async data => {
      const at = performance.now(), done = once(buffer, 'updateend');
      // A full buffer refuses at once, and nobody waits for this any more.
      done.catch(() => {});
      buffer.appendBuffer(data); await done;
      return performance.now() - at;
    };
    await append(await media(`init_${film.renditions[0].streamIndex ?? 0}.mp4`));
    const segment = await media(`segment_${film.renditions[0].streamIndex ?? 0}_000000.m4s`);
    const times = [];
    let held = 0, refused = false, length = 0;
    while (held < QUOTA_STOP && !refused) {
      try {
        times.push(await append(segment.slice(0)));
        length ||= buffer.buffered.end(0);
        held += segment.byteLength;
        buffer.timestampOffset += length;
      } catch (error) { if (error.name !== 'QuotaExceededError') throw error; refused = true; }
    }
    show(t('Film tenu en mémoire', '메모리에 담기는 영상', 'Phim giữ trong bộ nhớ'), `${refused ? '' : '≥ '}${Math.round(held / MB)} MB · ${round(held / (film.bitrate / 8), 0)} s · +${round(median(times), 0)} ms`,
      { quota: { bytes: held, refused, segmentBytes: segment.byteLength, appendMs: round(median(times)), appendMaxMs: round(Math.max(...times)) } });
  } finally { URL.revokeObjectURL(url); video.removeAttribute('src'); video.load(); }
}

// ------------------------------------------------------------- how it plays the film

async function openFilm(film) {
  const video = $('test-video');
  if (!window.Hls?.isSupported()) { video.src = `/media/${film.id}/${film.renditions[0].manifest}`; await once(video, 'canplay', 30_000); return { video, close() { video.removeAttribute('src'); video.load(); } }; }
  const hls = new window.Hls({ startPosition: Math.min(30, film.duration / 4), maxBufferLength: 20, maxMaxBufferLength: 20 });
  hls.loadSource(`/media/${film.id}/${film.renditions[0].manifest}`); hls.attachMedia(video);
  await once(video, 'canplay', 30_000);
  return { video, close: () => hls.destroy() };
}
async function speed(video, rate) {
  video.playbackRate = rate;
  await sleep(1000);
  const at = performance.now(), from = video.currentTime;
  await sleep(6000);
  return round((video.currentTime - from) / ((performance.now() - at) / 1000), 3);
}
async function playback(film) {
  const { video, close } = await openFilm(film);
  try {
    await video.play();
    const got = { 1: await speed(video, 1), 1.04: await speed(video, 1.04), 0.96: await speed(video, 0.96) };
    video.playbackRate = 1;
    show(t('Vitesse de lecture', '재생 속도', 'Tốc độ phát'), `1 → ${got[1]} · 1,04 → ${got[1.04]} · 0,96 → ${got[0.96]}`, { speed: got });
    const seeks = [], plays = [];
    for (let i = 0; i < 5; i++) {
      const at = performance.now(), to = Math.max(1, Math.min(film.duration - 5, film.duration * (i + 1) / 7));
      const landed = once(video, 'seeked', 30_000); video.currentTime = to; await landed;
      seeks.push(performance.now() - at);
    }
    for (let i = 0; i < 5; i++) {
      video.pause(); await sleep(400);
      const at = performance.now(), moving = once(video, 'playing'); await video.play(); await moving;
      plays.push(performance.now() - at); await sleep(400);
    }
    show(t('Déplacement et départ', '이동과 시작', 'Tua và bắt đầu'), `${round(median(seeks), 0)} ms (max ${round(Math.max(...seeks), 0)}) · ${round(median(plays), 0)} ms (max ${round(Math.max(...plays), 0)})`,
      { seekMs: seeks.map(ms => round(ms, 0)), playMs: plays.map(ms => round(ms, 0)) });
  } finally { video.pause(); close(); }
}

// ------------------------------------------------------------------ what the link gives

const LINK_MS = 60_000;
async function link(film, media) {
  const count = Math.max(1, Math.floor(film.duration / (film.maxSegmentSeconds || 4)) - 1), started = performance.now();
  let bytes = 0, next = 0;
  const worker = async () => {
    while (performance.now() - started < LINK_MS) {
      const data = await media(`segment_${film.renditions[0].streamIndex ?? 0}_${String(next++ % count).padStart(6, '0')}.m4s`, { cache: 'no-store' });
      bytes += data.byteLength;
    }
  };
  await Promise.all([worker(), worker()]);
  const mbit = bytes * 8 / 1e6 / ((performance.now() - started) / 1000);
  show(t('Connexion pendant une minute', '1분간 연결 속도', 'Kết nối trong một phút'), `${round(mbit)} Mbit/s · film ${round(film.bitrate / 1e6)} Mbit/s`, { link: { mbit: round(mbit), filmMbit: round(film.bitrate / 1e6) } });
}

// --------------------------------------------------------- optional: what could kill it

const STORE_STOP = 1024 * MB, CHUNK = 16 * MB, MEMORY_STOP = 512 * MB;
const forgetStorage = () => globalThis.caches?.delete('device-test').catch(() => {});
async function storage() {
  const estimate = await navigator.storage?.estimate?.().catch(() => null), cache = await caches.open('device-test');
  const chunk = new Uint8Array(CHUNK).map((_, i) => i * 31), started = performance.now();
  let bytes = 0, error = null;
  try { for (; bytes < STORE_STOP; bytes += CHUNK) { mark(`stockage ${Math.round(bytes / MB)} MB`); await cache.put(`/device-test/${bytes}`, new Response(chunk)); } }
  catch (failure) { error = failure.name; }
  const speedMb = bytes / MB / ((performance.now() - started) / 1000);
  await forgetStorage();
  show(t('Stockage', '저장 공간', 'Lưu trữ'), `${Math.round(bytes / MB)} MB · ${round(speedMb, 0)} MB/s${error ? ` · ${error}` : ''}`,
    { storage: { bytes, mbPerS: round(speedMb), error, quota: estimate?.quota ?? null } });
}
async function memory() {
  const held = [];
  let bytes = 0, error = null;
  try { for (; bytes < MEMORY_STOP; bytes += CHUNK) { mark(`mémoire ${Math.round(bytes / MB)} MB`); held.push(new Uint8Array(CHUNK).fill(held.length + 1)); await sleep(50); } }
  catch (failure) { error = failure.name; }
  held.length = 0;
  show(t('Mémoire', '메모리', 'Bộ nhớ'), `${Math.round(bytes / MB)} MB${error ? ` · ${error}` : ''}`, { memory: { bytes, error } });
}

// -------------------------------------------------------------------------------- page

async function run(button, steps) {
  button.disabled = true;
  for (const [i, [name, step]] of steps.entries()) {
    $('step').textContent = `${i + 1}/${steps.length} · ${name}`;
    mark(name);
    // One step that fails still leaves the others to run.
    try { await step(); }
    catch (error) { show(name, `✗ ${error.name} : ${error.message}`, { [`error${i + 1}`]: `${name} : ${error.message}`.slice(0, 200) }); }
  }
  mark(null);
  await send(results);
  $('step').textContent = t('Test terminé. Prenez cet écran en photo.', '테스트 완료. 이 화면을 사진으로 찍어 주세요.', 'Đã xong. Hãy chụp ảnh màn hình này.');
  document.body.dataset.done = button.id;
}

// What a killed page left on the device.
forgetStorage();
for (const node of document.querySelectorAll('[data-fr]')) node.textContent = node.dataset[language()] ?? node.dataset.fr;
document.documentElement.lang = language();
try {
  const died = localStorage.getItem(MARK);
  if (died) { show(t('Dernier passage interrompu pendant', '지난번 중단된 단계', 'Lần trước dừng ở'), died, { died }); mark(null); send({ died }); }
} catch { }
$('run').addEventListener('click', async () => {
  const read = url => fetch(url).then(response => response.ok ? response.json() : null).catch(() => null);
  // The film of the séance this page was opened from, or any film this viewer may see.
  const room = hash.get('room') && await read(`/api/rooms/${hash.get('room')}`);
  const film = [room?.movie, ...await read('/api/movies') ?? []].find(movie => movie?.status === 'ready' && movie.renditions?.length);
  if (film) film.bitrate ??= film.probe?.bitrate ?? 8 * film.maxSegmentBytes / film.maxSegmentSeconds;
  if (!film) { $('step').textContent = t('Entrez d’abord dans une séance avec son code, puis rouvrez cette page.', '먼저 초대 코드로 시청방에 들어간 다음 이 페이지를 다시 여세요.', 'Hãy vào một buổi xem bằng mã trước, rồi mở lại trang này.'); return; }
  const media = (file, options) => fetch(`/media/${film.id}/${file}`, options).then(response => { if (!response.ok) throw new Error(`HTTP ${response.status}`); return response.arrayBuffer(); });
  await run($('run'), [
    [t('Appareil', '기기', 'Thiết bị'), () => identity(film)],
    [t('Film tenu en mémoire', '메모리에 담기는 영상', 'Phim giữ trong bộ nhớ'), () => quota(film, media)],
    [t('Lecture', '재생', 'Phát'), () => playback(film)],
    [t('Connexion', '연결', 'Kết nối'), () => link(film, media)],
  ]);
  $('run-risky').hidden = false;
});
$('run-risky').addEventListener('click', () => run($('run-risky'), [[t('Stockage', '저장 공간', 'Lưu trữ'), storage], [t('Mémoire', '메모리', 'Bộ nhớ'), memory]]));
$('run').focus();
