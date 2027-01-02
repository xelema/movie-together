import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile, readdir, stat, statfs, rm, unlink, rename, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import jschardet from 'jschardet';
import { colorParameters, colorNeedsRenderer } from '../public/color-renderer.js';
import { defaultTrackNames } from '../public/track-names.js';
import { TEXT_SUBTITLE_CODECS, OCR_SUBTITLE_CODECS, SUBTITLE_DEMUXERS } from '../public/subtitle-formats.js';
import { parseVtt, serializeVtt } from '../public/subtitle-timing.js';
import { ocrSubtitleTrack } from './pgs-ocr.js';
import { scanSegment, segmentEnd, repairFile, repairSeams } from './hls-pts.js';
import { inBackground } from './background.js';

export function run(binary, args, { timeout = 48 * 3600_000, cwd, onProgress, includeStderr = false } = {}) {
  return new Promise((resolve, reject) => {
    const child = inBackground(spawn(binary, args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }));
    let stdout = '', stderr = '', expired = false, failure = null;
    const timer = setTimeout(() => { expired = true; child.kill('SIGKILL'); }, timeout);
    let progressBuffer = '', frames = 0;
    child.stdout.on('data', chunk => {
      stdout = (stdout + chunk).slice(-4_000_000);
      if (onProgress && !failure) {
        progressBuffer += chunk;
        const lines = progressBuffer.split('\n'); progressBuffer = lines.pop();
        for (const line of lines) {
          if (line.startsWith('frame=')) frames = Number(line.slice(6));
          if (!line.startsWith('out_time_us=')) continue;
          // The callback runs inside a stream listener: a throw here (a full disk
          // while saving progress) would escape every promise and kill the server.
          // It fails this run instead, once the process is gone.
          try { onProgress(Number(line.slice(12)) / 1_000_000, frames); }
          catch (error) { failure = error; child.kill('SIGKILL'); break; }
        }
      }
    });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-8000); });
    child.on('error', error => { clearTimeout(timer); reject(error); });
    child.on('close', code => {
      clearTimeout(timer);
      if (failure) reject(failure);
      else if (code === 0) resolve(includeStderr ? { stdout, stderr } : stdout);
      else reject(new Error(expired ? 'Traitement trop long.' : `${binary} : ${stderr.slice(-3000)}`));
    });
  });
}

// Bump whenever inspectProbe's output shape changes. Startup re-probes older movies.
export const PROBE_SCHEMA = 5;

// Format knowledge lives in public/subtitle-formats.js, shared with the client.

// Uploaded subtitle files come in any legacy charset: normalize to UTF-8 once, at ingest.
export function decodeSubtitleText(buffer) {
  if (buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) return new TextDecoder('utf-8').decode(buffer.subarray(3));
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return new TextDecoder('utf-16le').decode(buffer.subarray(2));
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return new TextDecoder('utf-16be').decode(buffer.subarray(2));
  // Detection reads the whole file on the main thread: near the 2 MB cap it stalled every room.
  // Escape (ISO-2022) and null (UTF-16 without a BOM) bytes are valid UTF-8 too, so those stay with the detector.
  if (!buffer.includes(0x1b) && !buffer.includes(0x00)) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buffer); } catch { }
  }
  const detected = jschardet.detect(buffer)?.encoding?.toLowerCase();
  const singleByte = !detected || /^(windows-125|iso-8859|ascii|tis-620|koi8|x-mac)/.test(detected);
  // A single-byte guess can silently mangle real EUC-KR text, while its strict decoder only accepts the genuine thing.
  const labels = [...new Set(singleByte ? ['utf-8', 'euc-kr', detected, 'windows-1252'] : [detected, 'utf-8', 'euc-kr', 'windows-1252'])];
  for (const label of labels) {
    try { return new TextDecoder(label, { fatal: true }).decode(buffer); } catch { }
  }
  return new TextDecoder('windows-1252').decode(buffer);
}

// Probing alone cannot name these formats (microdvd and lrc have no read_probe): validate by
// converting and checking the output holds at least one cue. `null` format lets ffmpeg detect.
export async function subtitleFileFormat(input, formats = []) {
  for (const format of [...formats, null]) {
    const args = ['-v', 'error', '-protocol_whitelist', 'file,pipe'];
    if (format) args.push('-f', format);
    args.push('-i', input, '-map', '0:s:0', '-c:s', 'webvtt', '-f', 'webvtt', '-');
    try { if (/-->/m.test(await run(process.env.FFMPEG_PATH || 'ffmpeg', args))) return { format }; }
    catch { }
  }
  return null;
}

export function inspectProbe(probe) {
  const streams = probe.streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video' && !stream.disposition?.attached_pic);
  // HEVC carries mastering and light level as SEI: they only show up on a decoded frame.
  const sideData = [...(video?.side_data_list ?? []),
    ...(probe.frames?.find(frame => frame.media_type === 'video')?.side_data_list ?? [])];
  const dovi = sideData.find(data => data.side_data_type === 'DOVI configuration record');
  const mastering = sideData.find(data => data.side_data_type === 'Mastering display metadata');
  const light = sideData.find(data => data.side_data_type === 'Content light level metadata');
  const color = key => !['unknown', 'unspecified', 'reserved'].includes(video?.[key]) ? video?.[key] : undefined;
  const transfer = color('color_transfer');
  const hdr = ['smpte2084', 'arib-std-b67'].includes(transfer) || !!dovi;
  const flags = stream => { const d = stream.disposition ?? {}; return { forced: !!d.forced,
    commentary: !!d.comment, hearingImpaired: !!d.hearing_impaired, visualImpaired: !!d.visual_impaired,
    defaultTrack: !!d.default }; };
  const audio = streams.filter(stream => stream.codec_type === 'audio').map(stream => ({
    index: stream.index, codec: stream.codec_name, channels: stream.channels,
    language: stream.tags?.language ?? 'und', label: stream.tags?.title ?? stream.tags?.language ?? `Audio ${stream.index}`,
    compatible: !!stream.codec_name && stream.codec_name !== 'unknown',
    channelLayout: stream.channel_layout, sampleRate: Number(stream.sample_rate),
    copy: stream.codec_name === 'aac' && stream.profile === 'LC' && stream.channels > 0 && stream.channels <= 2 &&
      [44100, 48000].includes(Number(stream.sample_rate)), ...flags(stream),
  }));
  const subtitles = streams.filter(stream => stream.codec_type === 'subtitle').map(stream => ({
    index: stream.index, codec: stream.codec_name, language: stream.tags?.language ?? 'und',
    label: stream.tags?.title ?? stream.tags?.language ?? `Subtitles ${stream.index}`,
    compatible: TEXT_SUBTITLE_CODECS.includes(stream.codec_name),
    // A bitmap track carries no text, but the preparation can read it back: the
    // two are separate facts, and only the second one decides selection.
    recognisable: OCR_SUBTITLE_CODECS.includes(stream.codec_name), ...flags(stream),
  }));
  const duration = Number(probe.format?.duration);
  const videoCompatible = ['h264', 'hevc', 'av1', 'vp9'].includes(video?.codec_name) && video.width > 0 && video.height > 0;
  const [num, den = 1] = (video?.avg_frame_rate || video?.r_frame_rate || '24/1').split('/').map(Number);
  return { schema: PROBE_SCHEMA, video: video ? { codec: video.codec_name, pixelFormat: video.pix_fmt,
    index: video.index, width: video.width, height: video.height, profile: video.profile, level: video.level,
    frameRate: Number.isFinite(num / den) && num / den > 0 ? num / den : 24,
    sampleAspectRatio: video.sample_aspect_ratio,
    rotation: Number(sideData.find(data => data.rotation !== undefined)?.rotation ?? video.tags?.rotate) || 0,
    colorPrimaries: color('color_primaries'), colorTransfer: transfer,
    colorSpace: color('color_space'), colorRange: color('color_range'),
    peakNits: (() => { const [n, d = 1] = String(mastering?.max_luminance ?? '').split('/').map(Number); return n / d || undefined; })() || Number(light?.max_content) || undefined,
    hdr, dolbyVision: dovi ? { profile: dovi.dv_profile, level: dovi.dv_level,
      compatibilityId: dovi.dv_bl_signal_compatibility_id } : null,
  } : null,
    videoCompatible, audio, subtitles, duration,
    bitrate: Number(probe.format?.bit_rate) || null,
    compatible: videoCompatible && Number.isFinite(duration) && duration > 0 };
}

export async function probeFile(file) {
  const probe = JSON.parse(await run(process.env.FFPROBE_PATH || 'ffprobe', [
    '-v', 'error', '-protocol_whitelist', 'file,pipe', '-show_streams', '-show_format',
    '-show_frames', '-read_intervals', '%+#1', '-of', 'json', file,
  ], { timeout: 120_000 }));
  return inspectProbe(probe);
}

// A failed probe marks the movie instead of throwing: the caller always saves the result.
export async function reprobeMovie(store, movie) {
  try {
    movie.probe = await probeFile(path.join(store.directory(movie.id), 'source'));
    movie.status = movie.probe.compatible ? 'uploaded' : 'incompatible'; movie.error = null;
  } catch (error) { movie.status = 'failed'; movie.error = error.message; }
}

// Upgrade stored metadata at boot without re-uploading or converting anything.
export async function refreshStaleProbes(store) {
  for (const movie of store.movies.values()) {
    if (movie.probe?.schema === PROBE_SCHEMA || movie.status === 'ready') continue;
    await reprobeMovie(store, movie);
    store.save(movie);
  }
}

function quote(value) { return String(value).replace(/["\r\n\\]/g, '').slice(0, 100); }
function language(value) { return /^[a-z]{2,3}(-[A-Za-z0-9]+)?$/.test(value) ? value : 'und'; }

// Only the container colour box changes. Rewriting the bitstream is not an option: any FFmpeg
// bitstream filter that touches the packets corrupts some real HEVC files. See docs/playback.md.
// The container repeats the source colour because a tagged stream VUI wins anyway: the decode
// matrix then always equals color.matrix, whether the decoder read it from the VUI or the box.
export function transportMetadata(video) {
  // 6 is the HDR10 base of an Ultra HD Blu-ray, the profile 7 of the remuxes.
  const doviBase = { 1: 'smpte2084', 2: 'bt709', 4: 'arib-std-b67', 6: 'smpte2084' }[video.dolbyVision?.compatibilityId];
  const args = video.codec === 'hevc' ? ['-tag:v:0', 'hvc1'] : [];
  // Dolby Vision without a standard base layer is not decodable as HDR10, HLG or SDR: leave it native.
  if (video.dolbyVision && !doviBase) return { args, color: undefined,
    videoRange: video.colorTransfer === 'smpte2084' ? 'PQ' : video.colorTransfer === 'arib-std-b67' ? 'HLG' : undefined };
  const transfer = video.colorTransfer || doviBase || 'bt709';
  const color = { version: 1, transfer,
    primaries: video.colorPrimaries || 'bt709', matrix: video.colorSpace || (video.height < 720 ? 'smpte170m' : 'bt709'),
    fullRange: video.colorRange === 'pc', bitDepth: Number(video.pixelFormat?.match(/(10|12)(?:le|be)?$/)?.[1]) || 8,
    // Nominal peak like libplacebo: max_lum, then MaxCLL, then the transfer's
    // own maximum (PQ 10000 nits, HLG 1000) when the stream says nothing.
    peakNits: video.peakNits || (transfer === 'smpte2084' ? 10000 : 1000) };
  args.push('-color_primaries', color.primaries, '-color_trc', color.transfer, '-colorspace', color.matrix,
    '-color_range', color.fullRange ? 'pc' : 'tv');
  return { args, videoRange: { smpte2084: 'PQ', 'arib-std-b67': 'HLG' }[color.transfer] ?? 'SDR', color };
}

// ffmpeg leaves CODECS off EXT-X-STREAM-INF for streams it copied without
// parsing, but the muxer still writes a codec configuration record into the
// init segment: recover the RFC 6381 string from it so clients can probe the
// real codec before MSE touches the data.
export function codecString(bytes) {
  const hex = (at, n) => bytes.subarray(at, at + n).toString('hex');
  try {
    // Only the movie box can hold a configuration record; scanning it avoids
    // matching the four letters inside unrelated payloads.
    let start = 0, end = bytes.length;
    for (let at = 0; at + 8 <= end;) {
      let size = bytes.readUInt32BE(at), head = 8;
      if (size === 1) { size = Number(bytes.readBigUInt64BE(at + 8)); head = 16; }
      if (!size) size = end - at;
      if (bytes.toString('latin1', at + 4, at + 8) === 'moov') { start = at + head; end = at + size; break; }
      at += size;
    }
    const found = tag => { const at = bytes.indexOf(tag, start); return at >= start && at + 4 < end ? at + 4 : -1; };
    const hvcC = found('hvcC');
    if (hvcC > 0 && bytes[hvcC] === 1) {
      const ptl = bytes[hvcC + 1];
      // RFC 6381 prints the compatibility flags bit-reversed, and the
      // constraint bytes as hex with trailing zero bytes dropped.
      let flags = bytes.readUInt32BE(hvcC + 2), compat = 0;
      for (let i = 0; i < 32; i++) { compat = compat * 2 + (flags & 1); flags >>>= 1; }
      const constraint = hex(hvcC + 6, 6).replace(/(00)+$/, '');
      return `hvc1.${['', 'A', 'B', 'C'][ptl >> 6]}${ptl & 31}.${compat.toString(16)}.${ptl & 32 ? 'H' : 'L'}${bytes[hvcC + 12]}${constraint ? '.' + constraint : ''}`;
    }
    const avcC = found('avcC');
    if (avcC > 0 && bytes[avcC] === 1) return `avc1.${hex(avcC + 1, 3).toUpperCase()}`;
    const vpcC = found('vpcC');
    // A full box: its version and flags take four bytes before the profile, the level and the depth.
    if (vpcC > 0) return `vp09.${[bytes[vpcC + 4], bytes[vpcC + 5], bytes[vpcC + 6] >> 4].map(value => String(value).padStart(2, '0')).join('.')}`;
    const av1C = found('av1C');
    if (av1C > 0 && bytes[av1C] & 0x80) {
      const depth = bytes[av1C + 2] & 0x40 ? (bytes[av1C + 2] & 0x20 ? 12 : 10) : 8;
      return `av01.${bytes[av1C + 1] >> 5}.${String(bytes[av1C + 1] & 31).padStart(2, '0')}${bytes[av1C + 2] & 0x80 ? 'H' : 'M'}.${String(depth).padStart(2, '0')}`;
    }
  } catch { }
  return '';
}

export async function writeMaster(directory, audio, subtitles, renditions) {
  const base = await readFile(path.join(directory, 'base.m3u8'), 'utf8');
  let audioIndex = 0;
  const lines = base.trim().split(/\r?\n/).map(line => {
    if (line.startsWith('#EXT-X-MEDIA:TYPE=AUDIO')) {
      const track = audio[audioIndex++];
      return line.replace(/NAME="[^"]*"/, `NAME="${quote(track.label)}"`).replace(/,CHANNELS="[^"]*"/, '') + `,CHANNELS="${track.channels || 2}"`;
    }
    if (line.startsWith('#EXT-X-STREAM-INF:') && subtitles.length) return `${line},SUBTITLES="subs"`;
    return line;
  });
  const entries = subtitles.map(track => `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${quote(track.label)}",LANGUAGE="${language(track.language)}",AUTOSELECT=NO,DEFAULT=NO,FORCED=NO,URI="sub_${track.id}.m3u8"`);
  lines.splice(1, 0, ...entries);
  // Atomic replacement keeps readers from seeing partially written manifests.
  await writeFile(path.join(directory, 'master.m3u8.tmp'), `${lines.join('\n')}\n`);
  await rename(path.join(directory, 'master.m3u8.tmp'), path.join(directory, 'master.m3u8'));
  if (renditions?.length) {
    const shared = lines.filter(line => !line.startsWith('#EXT-X-STREAM-INF:') && !/^stream_\d+\.m3u8$/.test(line) && !line.startsWith('#EXT-X-MEDIA:TYPE=SUBTITLES'));
    for (const rendition of renditions) {
      const index = lines.findIndex(line => line === `stream_${rendition.streamIndex}.m3u8`);
      if (index < 1) throw new Error('Manifeste vidéo incomplet.');
      let info = lines[index - 1];
      info = info.replace(/,VIDEO-RANGE=[^,]+/, '');
      if (rendition.videoRange) info += `,VIDEO-RANGE=${rendition.videoRange}`;
      rendition.codecs = info.match(/CODECS="([^"]+)"/)?.[1] ?? '';
      if (!rendition.codecs) {
        const video = codecString(await readFile(path.join(directory, `init_${rendition.streamIndex}.mp4`)));
        if (video) {
          rendition.codecs = audio.length ? `${video},mp4a.40.2` : video;
          info += `,CODECS="${rendition.codecs}"`;
        }
      }
      const subs = [];
      for (const track of subtitles) {
        const name = `sub_${track.id}_${rendition.id}`;
        // Le .vtt précède la playlist et le manifeste qui le référencent : un
        // client qui recharge pendant la réécriture ne tombe pas sur un 404.
        await writeRenditionVtt(directory, track, rendition, await readFile(path.join(directory, track.filename), 'utf8'));
        const playlist = (await readFile(path.join(directory, `sub_${track.id}.m3u8`), 'utf8')).replace(track.filename, `${name}.vtt`);
        await writeFile(path.join(directory, `${name}.m3u8`), playlist);
        subs.push(`#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${quote(track.label)}",LANGUAGE="${language(track.language)}",AUTOSELECT=NO,DEFAULT=NO,FORCED=NO,URI="${name}.m3u8"`);
      }
      await writeFile(path.join(directory, `${rendition.manifest}.tmp`), [...shared, ...subs, info, lines[index]].join('\n') + '\n');
      await rename(path.join(directory, `${rendition.manifest}.tmp`), path.join(directory, rendition.manifest));
    }
    // Both entry points reference the same video bytes.
    await writeFile(path.join(directory, 'master.m3u8.tmp'), await readFile(path.join(directory, renditions[0].manifest)));
    await rename(path.join(directory, 'master.m3u8.tmp'), path.join(directory, 'master.m3u8'));
  }
}

// Copie d'une piste pour une rendition : la base réécrite porte l'en-tête
// X-TIMESTAMP-MAP du décalage MPEGTS de sa variante. La copie reste textuelle
// (pas de relecture des cues) : la préparation ne doit jamais perdre une cue
// qu'elle n'a pas su relire — une base passée par l'éditeur est déjà normalisée.
export async function writeRenditionVtt(directory, track, rendition, text) {
  const mapped = text.replace(/^X-TIMESTAMP-MAP=.*\r?\n/gm, '')
    .replace(/^WEBVTT[^\r\n]*/, `WEBVTT\nX-TIMESTAMP-MAP=LOCAL:00:00:00.000,MPEGTS:${Math.round(rendition.timelineOffset * 90000)}`);
  const file = path.join(directory, `sub_${track.id}_${rendition.id}.vtt`);
  await writeFile(`${file}.tmp`, mapped);
  await rename(`${file}.tmp`, file);
}

// Édition du timing : la base est réécrite depuis les cues, puis chaque copie
// par rendition. Réécrire en place suffit, l'ETag /media porte taille+mtime et
// invalide le cache client sans nouvelle préparation.
export async function writeSubtitleCues(directory, track, renditions, cues) {
  await writeSubtitleText(directory, track, renditions, serializeVtt(cues));
}

// Restauration verbatim (retour à la copie d'origine) : le texte est déjà un
// .vtt valide, le re-sérialiser perdrait notes et identifiants de répliques.
export async function writeSubtitleText(directory, track, renditions, text) {
  const base = path.join(directory, track.filename);
  await writeFile(`${base}.tmp`, text);
  await rename(`${base}.tmp`, base);
  for (const rendition of renditions ?? []) await writeRenditionVtt(directory, track, rendition, text);
}

export async function readSubtitleCues(directory, track) {
  return parseVtt(await readFile(path.join(directory, track.filename), 'utf8'));
}

// La copie d'origine d'une piste ajoutée fige le timing tel qu'importé : c'est
// la référence du décalage affiché et de la réinitialisation. Les pistes
// importées avant le suivi n'en ont pas (null).
export async function readSubtitleOrigin(directory, track) {
  return readFile(path.join(directory, `sub_${track.id}.original.vtt`), 'utf8').then(parseVtt, () => null);
}

export async function addSubtitle(directory, input, { label, language: lang, index, duration, format }) {
  const id = randomUUID();
  const filename = `sub_${id}.vtt`;
  const args = ['-y', '-v', 'error', '-protocol_whitelist', 'file,pipe'];
  if (format) args.push('-f', format);
  args.push('-i', input);
  if (index !== undefined) args.push('-map', `0:${index}`);
  args.push('-c:s', 'webvtt', path.join(directory, filename));
  try {
    await run(process.env.FFMPEG_PATH || 'ffmpeg', args);
    // A forced demuxer accepts anything, so check a cue actually came out.
    if (format && !/-->/m.test(await readFile(path.join(directory, filename), 'utf8'))) throw new Error('Ce fichier ne contient aucune piste utilisable.');
  } catch (error) {
    await unlink(path.join(directory, filename)).catch(() => {});
    throw error;
  }
  return registerSubtitle(directory, id, { label, language: lang, duration });
}

// Completes a track whose sub_<id>.vtt is already written.
async function registerSubtitle(directory, id, { label, language: lang, duration }) {
  const filename = `sub_${id}.vtt`;
  // Référence intacte du timing tel qu'importé : l'éditeur mesure le décalage
  // courant contre elle et la réinitialisation l'y ramène. Sa perte dégrade
  // en « origine inconnue », jamais en échec d'import.
  try {
    await copyFile(path.join(directory, filename), path.join(directory, `sub_${id}.original.vtt`));
  } catch (error) {
    console.warn(`[media] piste ${id} : copie d'origine non écrite (${error.message})`);
  }
  await writeFile(path.join(directory, `sub_${id}.m3u8`),
    `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${Math.ceil(duration)}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n#EXTINF:${duration},\n${filename}\n#EXT-X-ENDLIST\n`);
  return { id, label: quote(label), language: language(lang), filename };
}

export function maxOf(values) {
  let max = -Infinity;
  for (const value of values) if (value > max) max = value;
  return max;
}

// Chrome's MSE quota (~40 MB on desktop) must hold two consecutive video
// segments: once they top ~13 MB the second append stalls the playback. Sizes
// are measured on the written segments — the average bitrate hides the big ones.
export function assessBufferRisk(segmentBytes, durations) {
  if (!segmentBytes?.length) return null;
  const sorted = [...segmentBytes].sort((a, b) => a - b);
  const mb = bytes => Math.round(bytes / 1024 ** 2 * 100) / 100;
  const gops = [...(durations ?? [])].sort((a, b) => a - b);
  const maxSegmentMb = mb(sorted[sorted.length - 1]);
  return { level: maxSegmentMb > 13 ? 'risk' : maxSegmentMb > 8 ? 'edge' : 'ok',
    maxSegmentMb, p90SegmentMb: mb(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.9) - 1)]),
    gopSeconds: gops.length ? Math.round(gops[Math.floor(gops.length / 2)] * 100) / 100 : null,
    segments: sorted.length };
}

// Where the film ends for every viewer, on the room's clock. The container's duration also counts
// subtitles and tracks left out, and a room stops for good when it waits for a buffer up to an end
// nobody can load. A viewer holds the video and one audio track: the shortest one decides, unless
// the video outlasts it.
export async function preparedDuration(directory, { audio = [], renditions: [video, ...others] }) {
  const files = (await readdir(directory)).sort();
  const end = async stream => {
    const last = files.findLast(file => file.startsWith(`segment_${stream}_`) && file.endsWith('.m4s'));
    if (!last) return 0;
    const { timescale } = scanSegment(await readFile(path.join(directory, `init_${stream}.mp4`)));
    return segmentEnd(await readFile(path.join(directory, last))) / timescale;
  };
  const tracks = await Promise.all(audio.map((track, index) => end(1 + others.length + index)));
  const duration = Math.max(await end(video.streamIndex), tracks.length ? Math.min(...tracks) : 0) - video.timelineOffset;
  if (!(duration > 0)) throw new Error('Version préparée illisible.');
  return duration;
}

// The weight and length of every segment, track by track, for a page that wants to know whether
// its link will hold the film. Written next to them, like the playlists.
export const SEGMENT_MAP = 'segments.json';
export async function writeSegmentMap(directory, { audio = [], renditions: [video, ...others] }) {
  const sizes = new Map();
  for (const file of await readdir(directory)) if (/^segment_\d+_\d+\.m4s$/.test(file)) sizes.set(file, (await stat(path.join(directory, file))).size);
  const track = async (stream, type) => {
    const playlist = await readFile(path.join(directory, `stream_${stream}.m3u8`), 'utf8');
    const entries = [...playlist.matchAll(/#EXTINF:([\d.]+)[^\n]*\n(?:#[^\n]*\n)*([^#\s]+)/g)].map(([, duration, file]) => [Number(duration), sizes.get(path.basename(file))]);
    if (!entries.length || entries.some(([, bytes]) => !bytes)) throw new Error(`piste ${stream} incomplète`);
    return { stream, type, durations: entries.map(([duration]) => duration), bytes: entries.map(([, bytes]) => bytes) };
  };
  const tracks = [await track(video.streamIndex, 'video'), ...await Promise.all(audio.map((_, index) => track(1 + others.length + index, 'audio')))];
  const file = path.join(directory, SEGMENT_MAP);
  await writeFile(`${file}.tmp`, JSON.stringify({ version: 1, tracks }));
  await rename(`${file}.tmp`, file);
}

// Films prepared before that map existed get theirs once, at boot.
export async function completeSegmentMaps(store) {
  for (const movie of store.movies.values()) {
    if (movie.status !== 'ready' || !movie.generation || !movie.renditions?.length) continue;
    const directory = path.join(store.directory(movie.id), movie.generation);
    if (await stat(path.join(directory, SEGMENT_MAP)).then(() => true, () => false)) continue;
    try { await writeSegmentMap(directory, movie); }
    catch (error) { console.warn(`[movie ${movie.id.slice(0, 8)}] poids des segments non mesurés : ${error.message}`); }
  }
}

// Films prepared before the end was measured keep the container's duration: correct it once, at boot.
export async function measureDurations(store) {
  for (const movie of store.movies.values()) {
    if (movie.status !== 'ready' || movie.durationMeasured || !movie.renditions?.length) continue;
    try {
      movie.duration = await preparedDuration(path.join(store.directory(movie.id), movie.generation), movie);
      movie.durationMeasured = true;
      store.save(movie);
    } catch (error) { console.warn(`[movie ${movie.id.slice(0, 8)}] durée non mesurée : ${error.message}`); }
  }
}

export async function prepareMovie(store, movie, audioIndices, subtitleIndices, options = {}) {
  const source = path.join(store.directory(movie.id), 'source');
  // Reprobe old uploads: compatibility must not depend on a previous application's filter.
  movie.probe = await probeFile(source);
  if (!movie.probe.compatible) throw new Error('Aucune vidéo exploitable ou durée invalide.');
  // Names shown to viewers come from the administrator; a bare language code lets the page translate it.
  const select = (tracks, indices, kind) => {
    if (!Array.isArray(indices) || indices.length > 24 || new Set(indices).size !== indices.length) throw new Error('Sélection invalide.');
    const fallbacks = defaultTrackNames(tracks, kind);
    return indices.map(index => {
      const track = tracks.find(item => item.index === index && (item.compatible || item.recognisable));
      if (!track) throw new Error('Piste incompatible.');
      const chosen = movie.trackNames?.[kind]?.[index];
      return { ...track, label: quote(chosen || fallbacks.get(index)) };
    });
  };
  const external = movie.externalTracks ?? [];
  const audio = select(movie.probe.audio, audioIndices, 'audio');
  const chosenSubs = select(movie.probe.subtitles, subtitleIndices, 'subtitles');
  // A text track of the same language, kept too, already carries these subtitles:
  // reading the bitmap beside it would cost minutes and yield a second, weaker track.
  const textLanguages = new Set(chosenSubs.filter(track => track.compatible).map(track => track.language));
  const embeddedSubs = chosenSubs.filter(track => !(track.recognisable && textLanguages.has(track.language)));
  if (movie.probe.audio.length && !audio.length) throw new Error('Choisir au moins une piste audio.');
  const video = movie.probe.video;
  const transport = transportMetadata(video);
  // Colour metadata the WebGL renderer cannot map would fail mid-playback: refuse earlier.
  if (transport.color && colorNeedsRenderer(transport.color)) colorParameters(transport.color);
  const renditions = [{ id: 'original', manifest: 'master_original.m3u8', streamIndex: 0,
    codec: video.codec, width: video.width, height: video.height,
    videoRange: transport.videoRange, color: transport.color }];
  const disk = await statfs(store.root);
  const estimated = (movie.originalBytes ?? (await stat(source)).size) + movie.probe.duration * audio.length * 256_000 / 8;
  if (disk.bavail * disk.bsize < estimated * 1.15 + 256 * 1024 ** 2) throw new Error('Espace disque insuffisant pour les versions préparées.');
  const generation = randomUUID();
  const directory = path.join(store.directory(movie.id), generation);
  await mkdir(directory, { recursive: true });
  const threads = Math.max(1, Math.min(8, Math.round(options.threads ?? (Number(process.env.ENCODE_THREADS) || 2))));
  const args = ['-y', '-v', 'error', '-progress', 'pipe:1', '-nostats', '-filter_threads', String(threads)];
  args.push('-threads', String(threads), '-protocol_whitelist', 'file,pipe', '-i', source);
  args.push('-map', `0:${video.index}`);
  for (const track of audio) args.push('-map', `0:${track.index}`);
  args.push('-c', 'copy', ...transport.args);
  // ffmpeg < 7 drops EXT-X-STREAM-INF entries whose bandwidth is unknown on
  // stream copies; the hint seeds codecpar bit_rate. Newer ffmpeg measures the
  // muxed bytes and ignores it, so the written BANDWIDTH stays accurate there.
  args.push('-b:v', String(Math.round(movie.probe.bitrate || 20_000_000)));
  for (const [index, track] of audio.entries()) {
    if (!track.copy) {
      args.push(`-filter:a:${index}`, 'aresample=48000:ochl=stereo:rematrix_maxval=1', `-c:a:${index}`, 'aac', `-profile:a:${index}`, 'aac_low',
        `-ac:a:${index}`, '2', `-ar:a:${index}`, '48000', `-b:a:${index}`, '256k');
    }
  }
  args.push('-f', 'hls', '-hls_time', String(options.segmentSeconds ?? 4), '-hls_playlist_type', 'vod',
    '-hls_flags', 'independent_segments',
    // FFmpeg only expands %v when the stream map holds more than one variant.
    '-hls_segment_type', 'fmp4', '-hls_fmp4_init_filename', audio.length ? 'init_%v.mp4' : 'init_0.mp4',
    '-hls_segment_filename', path.join(directory, 'segment_%v_%06d.m4s'),
    '-master_pl_name', 'base.m3u8', '-var_stream_map',
    [...renditions.map((track, index) => `v:${index}${audio.length ? ',agroup:audio' : ''}`), ...audio.map((track, index) => `a:${index},agroup:audio,language:${language(track.language)},default:${index === 0 ? 'yes' : 'no'}`)].join(' '),
    path.join(directory, 'stream_%v.m3u8'));
  // Embedded subtitles leave in the same read: a run per track would read the whole film again each time.
  const extracted = embeddedSubs.map(track => ({ ...track, id: randomUUID() }));
  for (const track of extracted) {
    args.push('-map', `0:${track.index}`, '-c:s', ...(track.recognisable
      ? ['copy', path.join(directory, `embedded_${track.index}.sup`)] : ['webvtt', path.join(directory, `sub_${track.id}.vtt`)]));
  }
  try {
  await run(process.env.FFMPEG_PATH || 'ffmpeg', args, { cwd: directory, onProgress: (seconds, frames) => {
    // FFmpeg 8 reports the time of its slowest output, or N/A before its first packet: a track with
    // few lines would hold the progress back. The pictures already written ignore the subtitles.
    const done = extracted.length ? frames / video.frameRate : seconds;
    if (Number.isFinite(done)) options.onProgress?.({ stage: 'packaging', percent: Math.min(95, Math.round(done / movie.probe.duration * 95)) });
  } });
  // ffmpeg clamps a fragment's first sample cto onto the fragment's smallest
  // PTS: on an open-GOP boundary the keyframe lands on a leading picture's
  // PTS and Chrome's MSE silently drops the whole append. Put the keyframe back
  // in the hole at its real slot (1 ms nudge as fallback), in place and
  // idempotent, no media bytes touched. docs/playback.md
  let scannedSegments = 0, repairedSegments = 0;
  for (const rendition of renditions) {
    const init = await readFile(path.join(directory, `init_${rendition.streamIndex}.mp4`)).catch(() => null);
    const timescale = init && scanSegment(init).timescale;
    for (const file of await readdir(directory)) {
      if (!file.startsWith(`segment_${rendition.streamIndex}_`) || !file.endsWith('.m4s')) continue;
      scannedSegments++;
      if ((await repairFile(path.join(directory, file), { timescale })).patches.length) repairedSegments++;
    }
  }
  if (repairedSegments) console.log(`[media] ${movie.id} : ${repairedSegments}/${scannedSegments} segments avec PTS dupliquées réparés`);
  // A fragment whose last picture ends past the next fragment's keyframe makes MSE
  // erase that keyframe — and the whole neighbour — whenever hls.js appends the
  // earlier fragment second (seek backwards). Trim each seam, audio included.
  const variants = new Map();
  for (const file of (await readdir(directory)).sort()) {
    const variant = file.match(/^segment_(\d+)_\d+\.m4s$/)?.[1];
    if (variant === undefined) continue;
    if (!variants.has(variant)) variants.set(variant, []);
    variants.get(variant).push(path.join(directory, file));
  }
  let trimmedSeams = 0;
  for (const files of variants.values()) trimmedSeams += (await repairSeams(files)).filter(seam => seam.patches.length).length;
  if (trimmedSeams) console.log(`[media] ${movie.id} : ${trimmedSeams} jointures de fragments recadrées`);
  for (const rendition of renditions) {
    const playlist = path.join(directory, `stream_${rendition.streamIndex}.m3u8`);
    const probe = JSON.parse(await run(process.env.FFPROBE_PATH || 'ffprobe', ['-v', 'error', '-i', playlist,
      '-select_streams', 'v:0', '-show_streams', '-show_frames', '-read_intervals', '%+#32', '-of', 'json'], { timeout: 120_000 }));
    const frame = probe.frames?.find(frame => Number.isFinite(Number(frame.best_effort_timestamp_time)));
    if (!frame) throw new Error('Version préparée illisible.');
    // A muxer accepts streams no decoder can read. Decode the opening seconds before serving them.
    const { stderr } = await run(process.env.FFMPEG_PATH || 'ffmpeg', ['-v', 'error', '-i', playlist,
      '-map', '0:v:0', '-t', '2', '-f', 'null', '-'], { includeStderr: true, timeout: 300_000 });
    if (stderr.trim()) throw new Error('Version préparée illisible.');
    rendition.timelineOffset = Number(frame.best_effort_timestamp_time);
    rendition.width = probe.streams[0].width; rendition.height = probe.streams[0].height;
  }
  const subtitles = [];
  for (const track of extracted) {
    // A bitmap track has no text to demux: it is read back by OCR, and the cues it
    // yields become a subtitle track like any other, timing included.
    if (track.recognisable) {
      const bitmaps = path.join(directory, `embedded_${track.index}.sup`);
      const recognised = path.join(directory, `sub_${track.index}_ocr.vtt`);
      const { cues } = await ocrSubtitleTrack(bitmaps, 0, { duration: movie.probe.duration,
        temporaryDirectory: directory,
        onProgress: (done, total) => options.onProgress?.({ stage: 'ocr', percent: 95 + Math.round(done / total * 4) }) });
      await unlink(bitmaps);
      await writeFile(recognised, serializeVtt(cues));
      // No source index here: the input is the recognised file, not the film.
      subtitles.push({ ...await addSubtitle(directory, recognised, { label: track.label, language: track.language,
        duration: movie.probe.duration, format: 'webvtt' }), index: track.index, recognised: true });
      await unlink(recognised).catch(() => {});
      continue;
    }
    // The source index is kept so a later preparation can repeat this selection.
    subtitles.push({ ...await registerSubtitle(directory, track.id, { ...track, duration: movie.probe.duration }), index: track.index });
  }
  const consumedExternal = external.filter(track => track.kind === 'subtitle');
  for (const track of consumedExternal) {
    subtitles.push({ ...await addSubtitle(directory, path.join(store.directory(movie.id), track.filename),
      { ...track, format: track.format ?? SUBTITLE_DEMUXERS[track.codec], duration: movie.probe.duration }), external: true });
  }
  options.onProgress?.({ stage: 'subtitles', percent: 99 });
  // Keep administrator-added subtitle files when rebuilding versions.
  for (const track of movie.subtitles ?? []) if (track.external && movie.generation) {
    await writeFile(path.join(directory, track.filename), await readFile(path.join(store.directory(movie.id), movie.generation, track.filename)));
    await writeFile(path.join(directory, `sub_${track.id}.m3u8`), await readFile(path.join(store.directory(movie.id), movie.generation, `sub_${track.id}.m3u8`)));
    // La copie d'origine voyage elle aussi ; les vieilles pistes n'en ont pas.
    await copyFile(path.join(store.directory(movie.id), movie.generation, `sub_${track.id}.original.vtt`),
      path.join(directory, `sub_${track.id}.original.vtt`)).catch(() => {});
    subtitles.push(track);
  }
  const preparedAudio = audio.map(track => ({ ...track, sourceCodec: track.codec, codec: 'aac', channels: track.copy ? track.channels : 2,
    sampleRate: track.copy ? track.sampleRate : 48000, channelLayout: track.copy ? track.channelLayout : 'stereo', converted: !track.copy }));
  await writeMaster(directory, preparedAudio, subtitles, renditions);
  // Only the forecast needs it: a film without is a film all the same.
  await writeSegmentMap(directory, { audio, renditions }).catch(error => console.warn(`[movie ${movie.id.slice(0, 8)}] poids des segments non mesurés : ${error.message}`));
  // Surface long GOPs: remuxing cannot create extra keyframes to shorten them.
  const playlist = await readFile(path.join(directory, 'stream_0.m3u8'), 'utf8');
  const durations = [...playlist.matchAll(/#EXTINF:([\d.]+)/g)].map(match => Number(match[1]));
  let bytes = 0;
  const videoSegments = [];
  for (const file of await readdir(directory)) {
    const size = (await stat(path.join(directory, file))).size;
    bytes += size;
    // stream_0 is the only video rendition; its fMP4 segments decide whether
    // two appends still fit a browser's MSE quota.
    if (file.startsWith('segment_0_')) videoSegments.push(size);
  }
  // Consumed external files become flagged prepared subtitles; the source files are no longer needed.
  for (const track of consumedExternal) await unlink(path.join(store.directory(movie.id), track.filename)).catch(() => {});
  return { generation, audio: preparedAudio, subtitles, renditions, duration: await preparedDuration(directory, { audio, renditions }), durationMeasured: true, preparedBytes: bytes,
    externalTracks: external.filter(track => track.kind !== 'subtitle'),
    maxSegmentSeconds: maxOf(durations),
    maxSegmentBytes: videoSegments.length ? maxOf(videoSegments) : null,
    bufferRisk: assessBufferRisk(videoSegments, durations) };
  } catch (error) {
    // A generation is never served before it is complete. Remove only this fresh UUID directory.
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
