// The seam between SyncPlayer and the engine that feeds the video element.
// Two real adapters: hls.js over MSE, and the browser's native HLS (Safari).
// Each owns track enumeration, track selection, fatal-error recovery and the
// media-PTS anchor (timelineOffset) that maps séance positions onto media time.
import { HLS_EVENTS, hlsErrorPayload, hlsEventPayload } from './hls-events.js';
import { Reserve, reserveBudget, reserveLoader } from './reserve.js';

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

  constructor(video, url, { timelineOffset = 0, bufferSeconds = 30, minBuffer = 8, sparing = false, bitrate, startPosition = -1 } = {},
    { onTracksChanged, onBuffered, onStalled, onFatal, onEvent } = {}) {
    this.video = video; this.timelineOffset = timelineOffset; this.bitrate = bitrate; this.minBuffer = minBuffer;
    this.mediaRecoveries = 0; this.networkRecoveries = 0; this.recoveredAt = -Infinity;
    const emit = (type, fields) => { try { onEvent?.(type, fields); } catch { } };
    const Loader = window.Hls.DefaultConfig?.loader;
    const off = (() => { try { return localStorage.movieReserve === 'off'; } catch { return false; } })();
    const budget = off ? 0 : reserveBudget(globalThis.navigator?.deviceMemory, isMobileDevice());
    this.reserve = Loader && budget ? new Reserve({ budget, ...(sparing && SPARING_RESERVE), fragments: (type, level) =>
      (type === 'main' ? this.hls.levels : this.hls.audioTracks)?.[level]?.details?.fragments }) : null;
    const fLoader = this.reserve && reserveLoader(Loader, this.reserve, (frag, entry) => {
      if (frag.type === 'main') emit('reserve', { sn: frag.sn, hit: entry ? (entry.data ? 'ready' : 'pending') : 'miss',
        s: Math.round(this.reserve.seconds), mb: Math.round(this.reserve.bytes / 1024 ** 2) });
    });
    // startPosition lets a late joiner fetch the segment at the room position first, instead of the
    // opening minutes it would throw away after its first seek.
    this.hls = new window.Hls({ ...(fLoader && { fLoader }), startPosition, ...bufferLengths(bufferSeconds, sparing),
      maxBufferSize: bufferBytes(bufferSeconds, bitrate), backBufferLength: 60,
      startFragPrefetch: true, enableWorker: true,
      maxBufferHole: 0.5, highBufferWatchdogPeriod: 2, nudgeMaxRetry: 5, nudgeOffset: 0.1,
      // progressive fetch splits each 10 s fMP4 into chunks and aborts them on
      // refill; the server logs those as HTTP/2 stream resets. Plain XHR fetches.
      progressive: false,
      fragLoadingTimeOut: 30_000, fragLoadingMaxRetry: 4, fragLoadingRetryDelay: 1000,
      fragLoadingMaxRetryDelay: 8000, manifestLoadingTimeOut: 15_000, levelLoadingTimeOut: 15_000 });

    floorForwardBuffer(this.hls.config, () => this.minBuffer + RESERVE_MARGIN);

    const trackController = this.hls.subtitleTrackController;
    if (trackController) trackController.toggleTrackModes = () => pinSubtitleModes(trackController);
    // The subtitle nodes land after the manifest is parsed, and hls.js may raise the
    // current one in the same task it appends it: adopt them as they arrive, before
    // the fetch the CSP would refuse (see releaseSubtitlePlaceholders).
    this.subtitleVtt = URL.createObjectURL(new Blob(['WEBVTT\n\n'], { type: 'text/vtt' }));
    this.trackNodes = new MutationObserver(() => releaseSubtitlePlaceholders(video.querySelectorAll('track'), this.subtitleVtt));
    this.trackNodes.observe(video, { childList: true });
    this.hls.loadSource(url); this.hls.attachMedia(video);
    // The recovery budget bounds a burst of fatal errors, not the life of the
    // film: a fragment buffered well after the last recovery proves the stream
    // healthy again, so a second outage an hour later gets the same recovery as
    // the first one. A fragment buffered right after a recovery proves nothing:
    // a deterministic decode error would replay the same recovery forever.
    this.hls.on(window.Hls.Events.FRAG_BUFFERED, () => {
      if (this.clock() - this.recoveredAt >= HEALTHY_AFTER_RECOVERY_MS) { this.mediaRecoveries = 0; this.networkRecoveries = 0; }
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
      onStalled?.();
      // Hls.js already retries transient requests. Bound recovery after a fatal error.
      if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR && this.mediaRecoveries++ < 1) { this.recoveredAt = this.clock(); this.hls.recoverMediaError(); }
      else if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR && this.networkRecoveries++ < 1) { this.recoveredAt = this.clock(); this.hls.startLoad(video.currentTime); }
      else onFatal?.('Chargement interrompu. Rechargez la page pour réessayer.');
    });
  }

  // The room's thresholds can change at runtime; hls.js reads its config live.
  setBufferGoal(minBuffer, bufferSeconds, sparing = false) {
    this.minBuffer = minBuffer;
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
  applyChoices(audio, subtitles) {
    if (this.hls.audioTracks[audio] && this.hls.audioTrack !== audio) this.hls.audioTrack = audio;
    if (subtitles < 0 || this.hls.subtitleTracks[subtitles]) {
      if (this.hls.subtitleTrack !== subtitles) this.hls.subtitleTrack = subtitles;
      this.hls.subtitleDisplay = subtitles >= 0;
    }
  }
  destroy() { this.trackNodes.disconnect(); URL.revokeObjectURL(this.subtitleVtt); this.reserve?.destroy(); this.hls.destroy(); }
}

export class NativeHlsBackend {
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
