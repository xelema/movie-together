// The seam between SyncPlayer and the engine that feeds the video element.
// Two real adapters: hls.js over MSE, and the browser's native HLS (Safari).
// Each owns track enumeration, track selection, fatal-error recovery and the
// media-PTS anchor (timelineOffset) that maps séance positions onto media time.
import { HLS_EVENTS, hlsErrorPayload, hlsEventPayload } from './hls-events.js';
import { AHEAD_SECONDS, INACTIVITY_MS, Reserve, fetchBytes, reserveBudget, reserveLoader } from './reserve.js';
import { isTv } from './device.js';
import { SideTracks, sideLoader } from './side-tracks.js';
import { openDisk } from './disk-store.js';
import { LinkMeter } from './forecast.js';

// Native HLS lists chapters and metadata alongside subtitles in textTracks.
const subtitleTracks = video => Array.from(video.textTracks ?? []).filter(track => ['subtitles', 'captions'].includes(track.kind));

// Preflight so an undecodable codec fails with a clear message instead of
// hls.js burning its recovery attempts on a stream MSE could never accept.
// The probe strings use the most permissive profile each codec offers.
const CODEC_PROBES = { h264: 'avc1.42E01E', hevc: 'hvc1.1.6.L93.B0', av1: 'av01.0.08M.08', vp9: 'vp09.00.10.08' };
export function codecPlayable(rendition, supports) {
  const codecs = rendition.codecs || CODEC_PROBES[rendition.codec];
  return !codecs || supports(`video/mp4; codecs="${codecs}"`);
}

// Prefer native HLS on Safari; its media policies and audio track API differ from MSE.
export function nativeHls(video) {
  return video.canPlayType('application/vnd.apple.mpegurl') !== '' &&
    (/Apple/.test(navigator.vendor) || !window.Hls?.isSupported());
}

// Codec probes must ask the engine that will decode: MediaSource for hls.js,
// canPlayType for native HLS. Chrome's canPlayType accepts codecs MSE refuses
// on the first segment.
export function supportsMime(video) {
  return nativeHls(video)
    ? mime => video.canPlayType(mime) !== ''
    : mime => Boolean(window.MediaSource?.isTypeSupported(mime));
}

export function createBackend(video, url, options, handlers) {
  if (nativeHls(video)) return new NativeHlsBackend(video, url, handlers);
  if (window.Hls?.isSupported()) return new HlsJsBackend(video, url, options, handlers);
  return null;
}

// Everything hls.js loads goes through this loader, which never gives up on a server it cannot
// reach: hls.js sees neither the failure nor its error counters, so nothing stops or ends the
// film. An answer that says no (4xx) still goes through to it.
const keepTrying = (config, count, timeout, response, retry) => retry || timeout || !response?.code;
// Four seconds at most between two tries, so a link that comes back is used at once.
const errorRetry = { maxNumRetry: Infinity, retryDelayMs: 1000, maxRetryDelayMs: 4000, shouldRetry: keepTrying };
// A timeout has already cost its wait.
const timeoutRetry = { maxNumRetry: Infinity, retryDelayMs: 0, maxRetryDelayMs: 0, shouldRetry: keepTrying };
export const patientLoader = (Base, watch = {}, meter = null) => class PatientLoader extends Base {
  load(context, config, callbacks) {
    const settled = name => callbacks[name] && ((...args) => { meter?.stop(context.url); watch.settle?.(this, name === 'onSuccess'); return callbacks[name](...args); });
    meter?.start(context.url);
    super.load(context, { ...config, loadPolicy: { ...config.loadPolicy, errorRetry, timeoutRetry } },
      { ...callbacks, onSuccess: settled('onSuccess'), onError: settled('onError') });
  }
  retry(config) {
    const status = this.loader?.status;
    super.retry(config);
    meter?.start(this.context.url);
    watch.retry?.(this, this.context, this.stats.retry, status);
  }
  // A 35 MB segment on a slow link is long, not stuck: only silence counts.
  arm() { clearTimeout(this.requestTimeout); this.requestTimeout = setTimeout(() => this.loadtimeout(), INACTIVITY_MS); }
  loadprogress(event) { super.loadprogress(event); this.arm(); meter?.progress(this.context.url, event.loaded); }
  // hls.js arms its limit on the whole load when the headers arrive: replaced there too.
  readystatechange() { super.readystatechange(); if ([2, 3].includes(this.loader?.readyState)) this.arm(); }
  forget() { watch.settle?.(this, false); if (this.context) meter?.stop(this.context.url); }
  abort() { this.forget(); super.abort(); }
  destroy() { this.forget(); super.destroy(); }
};

// What the patient loads still wait for. A file that keeps failing while others arrive, or
// that the server answers with an error, is not a lost network, and is worth a plainer message.
const STUCK_TRIES = 10;
// The proxy answers these for a server that is down or restarting.
const GATEWAY_ERRORS = [502, 503, 504];
export class LoadWatch {
  constructor(onRetry) { this.failing = new Map(); this.onRetry = onRetry; }
  retry(loader, context, tries, status = 0) {
    const entry = this.failing.get(loader) ?? { reachable: false };
    this.failing.set(loader, Object.assign(entry, { tries, reachable: entry.reachable || (status > 0 && !GATEWAY_ERRORS.includes(status)) }));
    this.onRetry?.(context, tries);
  }
  settle(loader, success) {
    this.failing.delete(loader);
    if (success) this.arrived();
  }
  // Another file came through, by this loader or by the reserve.
  arrived() { for (const entry of this.failing.values()) entry.reachable = true; }
  get trouble() {
    if (!this.failing.size) return null;
    return [...this.failing.values()].some(entry => entry.reachable && entry.tries >= STUCK_TRIES) ? 'stuck' : 'retrying';
  }
}

// First byte in 10 s, whole load in ten minutes: the patient loader cuts a silent one long
// before. hls.js applies these counts itself to a 4xx, so they must stay finite.
const LOAD_POLICY = { default: { maxTimeToFirstByteMs: 10_000, maxLoadTimeMs: 600_000,
  timeoutRetry: { maxNumRetry: 4, retryDelayMs: 0, maxRetryDelayMs: 0 },
  errorRetry: { maxNumRetry: 4, retryDelayMs: 1000, maxRetryDelayMs: 8000 } } };

const subtitleError = data => data.frag?.type === 'subtitle' || data.context?.type === 'subtitleTrack' || /^subtitle/.test(data.details ?? '');

// The byte cap must hold the buffer goal of this stream: on a high-bitrate
// uncompressed film, a tight cap stalls the player far before the buffer goal.
export const bufferBytes = (bufferGoal, bitrate) =>
  Math.max(128 * 1024 ** 2, Math.ceil((bufferGoal ?? 60) * (bitrate ?? 25_000_000) / 8 * 1.5));

// hls.js attaches one `<track>` node per subtitle rendition of the manifest and
// gives it a placeholder src — `data:,WEBVTT`, hardcoded in its own createTrackNode
// (utils/texttrack-utils) — so Chrome's captions menu lists the track and WebKit
// keeps its cues. Our CSP (`media-src 'self' blob: mediastream:`) refuses data:,
// so the moment hls.js raises the node's mode out of 'disabled' the browser blocks
// the fetch: one `resource-error {tag: TRACK, src: data:,WEBVTT}` and one CSP
// violation per subtitle rendition, and the element is left in the failed state.
// Cues are unaffected either way (hls.js appends them to `track.track`, it never
// reads the file), so the swap below is about the node loading for real: an empty
// WebVTT blob is allowed by media-src and keeps the element a valid track.
export const SUBTITLE_PLACEHOLDER = 'data:,WEBVTT';

// hls.js raises the current track's mode in the same task it appends the node, so
// the adoption has to happen between the append and that first fetch attempt.
export function releaseSubtitlePlaceholders(nodes, src) {
  for (const node of nodes) if (node.src === SUBTITLE_PLACEHOLDER) node.src = src;
}

// A track leaves 'disabled' before the film starts. Firefox stops the picture for an instant
// when a track does so during playback, which froze the room at the first choice of subtitles.
export function hideSubtitleTracks(nodes) {
  for (const { track } of nodes) if (track?.mode === 'disabled') track.mode = 'hidden';
}

// hls.js parks unselected subtitle tracks in 'disabled', and a WebVTT fragment
// that finishes parsing there loses its cues for good: _appendCues bails on
// 'disabled' and the cached fragment is never fetched again, so a fast
// re-selection can leave the track showing with an empty cue list. Same dance
// as the stock toggleTrackModes, but 'hidden' is the floor: it renders
// identically and late cues still land.
export function pinSubtitleModes(controller) {
  if (!controller.media || !controller.hls.config.renderTextTracksNatively) return;
  const current = controller.currentTrack;
  for (const track of controller.tracksInGroup) {
    const textTrack = track.trackNode?.track;
    const mode = track === current && controller.subtitleDisplay ? 'showing' : 'hidden';
    if (textTrack && textTrack.mode !== mode) textTrack.mode = mode;
  }
}

// hls.js answers each QuotaExceededError by cutting config.maxMaxBufferLength for
// the rest of the session (reduceMaxBufferLength): 25 -> 12.6 -> 6.3 s after three
// refusals on a 2 GB TV whose MSE budget holds two 35 MB AV1 fragments. Under the
// room's start reserve it stops fetching while the room waits for that reserve,
// and both wait for good. The cut keeps its say above the floor, where it does
// relieve the quota: a floor just over the reserve asks for no more than the
// current fragment and the next one.
export const RESERVE_MARGIN = 1;
// The segment reserve of a newcomer the room is waiting for, or about to: one segment
// ahead keeps a distant link busy, more would delay the one that is needed first.
const SPARING_RESERVE = { ahead: 5, parallel: 1 };
const bufferLengths = (seconds, sparing) => ({ maxBufferLength: seconds, maxMaxBufferLength: sparing ? seconds : seconds * 2 });
// Film in reserve before the other languages are worth a download.
const SIDE_AFTER_SECONDS = 20;
// Healthy playback needed after a fatal-error recovery before the budget refills.
const HEALTHY_AFTER_RECOVERY_MS = 60_000;
export function floorForwardBuffer(config, floor) {
  let value = config.maxMaxBufferLength;
  Object.defineProperty(config, 'maxMaxBufferLength', { configurable: true, enumerable: true,
    get: () => value, set: next => { value = Math.max(Number(next) || 0, floor()); } });
  config.maxMaxBufferLength = value;
}

// Phones and TVs without navigator.deviceMemory (Firefox, Safari) still need a
// tighter in-memory reserve cap to avoid OOM kills alongside MSE and WebGL.
export function isMobileDevice() {
  if (globalThis.navigator?.userAgentData?.mobile) return true;
  const mq = globalThis.window?.matchMedia ?? globalThis.matchMedia;
  if (mq?.('(pointer: coarse)')?.matches) return true;
  const scr = globalThis.window?.screen ?? globalThis.screen;
  const minSide = Number.isFinite(scr?.width) && Number.isFinite(scr?.height) ? Math.min(scr.width, scr.height) : 0;
  return minSide > 0 && minSide < 768;
}

export class HlsJsBackend {
  // Bounded recovery happens inside the adapter; the media element's own error
  // event must not short-circuit it.
  recoversErrors = true;
  clock = () => performance.now();

  constructor(video, url, { timelineOffset = 0, bufferSeconds = 30, minBuffer = 8, sparing = false, bitrate, segmentBytes, startPosition = -1 } = {},
    { onTracksChanged, onBuffered, onStalled, onFatal, onSubtitlesLost, onEvent } = {}) {
    this.video = video; this.timelineOffset = timelineOffset; this.bitrate = bitrate; this.minBuffer = minBuffer;
    this.mediaRecoveries = 0; this.recoveredAt = -Infinity;
    const emit = (type, fields) => { try { onEvent?.(type, fields); } catch { } };
    this.loads = new LoadWatch((context, tries) => emit('retrying', { file: String(context?.url ?? '').split('/').pop().slice(0, 80), n: tries }));
    this.meter = new LinkMeter();
    const Loader = window.Hls.DefaultConfig?.loader && sideLoader(patientLoader(window.Hls.DefaultConfig.loader, this.loads, this.meter), () => this.side);
    const off = (() => { try { return localStorage.movieReserve === 'off'; } catch { return false; } })();
    const memory = globalThis.navigator?.deviceMemory, tv = isTv();
    const budget = off ? 0 : reserveBudget(memory, isMobileDevice(), tv);
    const maxParallel = tv || memory < 2 ? 1 : 2;
    // Another language may have been downloaded already: no network is needed for it.
    const fetch = (url, signal) => { const held = this.side?.take(url); return held ? Promise.resolve(held) : fetchBytes(url, signal, this.meter); };
    this.reserve = Loader && budget ? new Reserve({ budget, fetch, spare: (frag, data) => this.side?.give(frag, data), position: () => video.currentTime, segmentBytes: segmentBytes ?? 0, spent: () => this.side?.bytes ?? 0, current: type => type === 'audio' && this.hls.audioTrack >= 0 ? this.hls.audioTrack : null, parallel: maxParallel, maxParallel, onArrival: () => this.loads.arrived(), ...(sparing && SPARING_RESERVE), fragments: (type, level) =>
      (type === 'main' ? this.hls.levels : this.hls.audioTracks)?.[level]?.details?.fragments }) : null;
    const fLoader = this.reserve && reserveLoader(Loader, this.reserve, (frag, entry) => {
      if (frag.type === 'main') emit('reserve', { sn: frag.sn, hit: entry ? (entry.data ? 'ready' : 'pending') : 'miss',
        s: Math.round(this.reserve.seconds), mb: Math.round(this.reserve.bytes / 1024 ** 2) });
    });
    // A computer or a phone can hold eight minutes of any film on disk. A TV's storage is too
    // small and too fragile for it, until its self-test says otherwise (`movieDisk = 'on'`).
    const wish = (() => { try { return localStorage.movieDisk; } catch { return null; } })();
    if (this.reserve && wish !== 'off' && (!tv || wish === 'on')) openDisk(reason => emit('disk', { broken: reason })).then(disk => {
      emit('disk', disk ? { kind: disk.kind, mbPerS: disk.speed } : { kind: 'memory' });
      if (disk) this.reserve.useDisk(disk);
    });
    // startPosition lets a late joiner fetch the segment at the room position first, instead of the
    // opening minutes it would throw away after its first seek.
    this.hls = new window.Hls({ ...(Loader && { loader: Loader }), ...(fLoader && { fLoader }), startPosition, ...bufferLengths(bufferSeconds, sparing),
      maxBufferSize: bufferBytes(bufferSeconds, bitrate), backBufferLength: 60,
      startFragPrefetch: true, enableWorker: true,
      maxBufferHole: 0.5, highBufferWatchdogPeriod: 2, nudgeMaxRetry: 5, nudgeOffset: 0.1,
      // progressive fetch splits each 10 s fMP4 into chunks and aborts them on
      // refill; the server logs those as HTTP/2 stream resets. Plain XHR fetches.
      progressive: false,
      fragLoadPolicy: LOAD_POLICY, playlistLoadPolicy: LOAD_POLICY, manifestLoadPolicy: LOAD_POLICY });

    floorForwardBuffer(this.hls.config, () => this.minBuffer + RESERVE_MARGIN);
    // Not before the film itself is safe: what it needs next goes first on the link.
    this.sparing = sparing;
    // Subtitles too, once the viewer reads some: with none chosen, none is ever loaded.
    if (this.reserve) this.side = new SideTracks({ fetch: (url, signal) => fetchBytes(url, signal, this.meter), position: () => video.currentTime, ahead: tv ? 120 : undefined, most: budget / 4,
      tracks: () => [...this.hls.audioTracks.filter((track, index) => index !== this.hls.audioTrack),
        ...this.hls.subtitleTrack < 0 ? [] : this.hls.subtitleTracks.filter((track, index) => index !== this.hls.subtitleTrack)].map(track => track.url),
      idle: () => !this.sparing && !this.reserve.urgent && this.reserve.seconds > SIDE_AFTER_SECONDS });

    const trackController = this.hls.subtitleTrackController;
    if (trackController) {
      trackController.toggleTrackModes = () => pinSubtitleModes(trackController);
      // hls.js reads the track modes back and takes the first hidden one for a choice of the
      // viewer: it loaded subtitles nobody asked for. The choice only comes from applyChoices.
      // An empty function would leave its polling timer running for the whole film.
      trackController.onTextTracksChanged = () => clearInterval(trackController.subtitlePollingInterval);
    }
    // The subtitle nodes land after the manifest is parsed, and hls.js may raise the
    // current one in the same task it appends it: adopt them as they arrive, before
    // the fetch the CSP would refuse (see releaseSubtitlePlaceholders).
    this.subtitleVtt = URL.createObjectURL(new Blob(['WEBVTT\n\n'], { type: 'text/vtt' }));
    this.trackNodes = new MutationObserver(() => {
      const nodes = video.querySelectorAll('track');
      releaseSubtitlePlaceholders(nodes, this.subtitleVtt); hideSubtitleTracks(nodes);
    });
    this.trackNodes.observe(video, { childList: true });
    this.hls.loadSource(url); this.hls.attachMedia(video);
    // The recovery budget bounds a burst of fatal errors, not the life of the
    // film: a fragment buffered well after the last recovery proves the stream
    // healthy again, so a second outage an hour later gets the same recovery as
    // the first one. A fragment buffered right after a recovery proves nothing:
    // a deterministic decode error would replay the same recovery forever.
    this.hls.on(window.Hls.Events.FRAG_BUFFERED, () => {
      if (this.clock() - this.recoveredAt >= HEALTHY_AFTER_RECOVERY_MS) this.mediaRecoveries = 0;
      onBuffered?.();
    });
    for (const name of ['MANIFEST_PARSED', 'AUDIO_TRACKS_UPDATED', 'SUBTITLE_TRACKS_UPDATED']) {
      this.hls.on(window.Hls.Events[name], () => onTracksChanged?.());
    }
    // Journal de la chaîne MSE : les événements du cycle de vie passent par le
    // traducteur pur de hls-events.js ; une erreur de lecture ne peut pas
    // remonter dans le moteur.
    for (const name of HLS_EVENTS) {
      this.hls.on(window.Hls.Events[name], (event, data) => {
        try { const fields = hlsEventPayload(name, data, this.hls); if (fields) emit('hls', fields); } catch { }
      });
    }
    this.hls.on(window.Hls.Events.ERROR, (event, data) => {
      try { emit('mediaError', hlsErrorPayload(data, this.hls)); } catch { }
      if (!data.fatal) return;
      // Subtitles the server no longer has: hls.js has stopped every load by now, the film goes on without them.
      if (subtitleError(data)) { this.hls.subtitleTrack = -1; this.hls.startLoad(video.currentTime); onSubtitlesLost?.(); return; }
      onStalled?.();
      // The loader outlasts any outage, so a fatal network error is an answer that says no. Only
      // decoding is worth a second try, bounded.
      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && this.mediaRecoveries++ < 1) { this.recoveredAt = this.clock(); this.hls.recoverMediaError(); }
      else onFatal?.('Chargement interrompu. Rechargez la page pour réessayer.', data.response?.code);
    });
  }

  // The room's thresholds can change at runtime; hls.js reads its config live.
  setBufferGoal(minBuffer, bufferSeconds, sparing = false) {
    this.minBuffer = minBuffer; this.sparing = sparing;
    this.reserve?.pace(sparing ? SPARING_RESERVE : {});
    Object.assign(this.hls.config, { ...bufferLengths(bufferSeconds, sparing),
      maxBufferSize: bufferBytes(bufferSeconds, this.bitrate) });
  }

  audioTracks() {
    return this.hls.audioTracks.map((track, index) => ({ index, label: track.name || track.lang }));
  }
  subtitleTracks() {
    return this.hls.subtitleTracks.map((track, index) => ({ index, label: track.name || track.lang }));
  }
  // How far the film can play without the network from `end`, where the decodable buffer stops:
  // what the reserve holds right after it, for the track that runs out first.
  coverage(end) { return this.reserve?.coverage(end) ?? end; }
  // What a simulation of the film needs (see forecast.js): every segment still to play on the
  // tracks chosen, with the bytes that have yet to come. `end`: where the decodable buffer stops.
  outlook(map, end) {
    const { rate } = this.meter, { hls, reserve } = this, position = this.video.currentTime;
    if (!map || !rate) return null;
    const segments = [];
    for (const track of [hls.levels[Math.max(0, hls.loadLevel)], hls.audioTracks[hls.audioTrack]]) {
      const list = track?.details?.fragments;
      if (!track) continue;
      const stream = Number(/stream_(\d+)\.m3u8/.exec(track.uri ?? track.url)?.[1]), weights = map.tracks.find(other => other.stream === stream)?.bytes;
      if (!list?.length || !weights) return null;
      for (const { url, sn, start, duration } of list) {
        const bytes = weights[sn - list[0].sn] ?? 0, until = start + duration;
        if (until > position) segments.push({ start, end: until, bytes, left: until <= end + 0.1 || reserve?.has(url) ? 0 : Math.max(0, bytes - this.meter.partial(url)) });
      }
    }
    segments.sort((a, b) => a.start - b.start);
    return { segments, position, rate, ...(reserve ? { room: reserve.room, ahead: AHEAD_SECONDS, lanes: reserve.maxParallel } : { room: hls.config.maxBufferSize, ahead: hls.config.maxBufferLength }) };
  }
  // Nothing more is being loaded: what is held is all that will be.
  get full() { return this.meter.idleMs > 1000 && !this.reserve?.resting; }
  // Null when every load goes through, 'retrying' while some wait for the network, 'stuck' when
  // one file keeps failing although others arrive.
  get trouble() { return this.loads.trouble; }
  applyChoices(audio, subtitles) {
    // `audioTrack` empties the sound at once. `nextAudioTrack` keeps the segment being heard and
    // drops what follows it, which leaves the new language the time to arrive.
    if (this.hls.audioTracks[audio] && this.hls.audioTrack !== audio) this.hls[this.video.readyState >= 2 ? 'nextAudioTrack' : 'audioTrack'] = audio;
    if (subtitles < 0 || this.hls.subtitleTracks[subtitles]) {
      if (this.hls.subtitleTrack !== subtitles) this.hls.subtitleTrack = subtitles;
      this.hls.subtitleDisplay = subtitles >= 0;
    }
  }
  destroy() { this.trackNodes.disconnect(); URL.revokeObjectURL(this.subtitleVtt); this.reserve?.destroy(); this.side?.destroy(); this.hls.destroy(); }
}

export class NativeHlsBackend {
  // The system player shows its own controls in fullscreen: its seeks are the viewer's.
  relaysSeeks = true;

  constructor(video, url, { onTracksChanged } = {}) {
    this.video = video;
    // Native HLS presents a zero-based playlist timeline; MSE retains media PTS.
    this.timelineOffset = 0;
    this.abort = new AbortController();
    const signal = this.abort.signal;
    video.src = url;
    if (video.audioTracks) video.audioTracks.addEventListener('addtrack', () => onTracksChanged?.(), { signal });
    video.textTracks.addEventListener('addtrack', () => onTracksChanged?.(), { signal });
  }

  audioTracks() {
    return Array.from(this.video.audioTracks ?? [])
      .map((track, index) => ({ index, label: track.label || track.language || `Audio ${index + 1}` }));
  }
  subtitleTracks() {
    return subtitleTracks(this.video)
      .map((track, index) => ({ index, label: track.label || track.language || `Subtitles ${index + 1}` }));
  }
  applyChoices(audio, subtitles) {
    Array.from(this.video.audioTracks ?? []).forEach((track, i) => { track.enabled = i === audio; });
    // 'hidden' rather than 'disabled': WebKit can shed a disabled track's cues.
    subtitleTracks(this.video).forEach((track, i) => { track.mode = i === subtitles ? 'showing' : 'hidden'; });
  }
  destroy() { this.abort.abort(); }
}
