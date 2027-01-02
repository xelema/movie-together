// The films of the fluidity bench: long enough to outlive an outage, with two audio and two
// subtitle tracks, prepared by the application's own code and kept between runs.
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { mkdir, readFile, rename, rm, stat, statfs, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createStore } from '../../src/storage.js';
import { prepareMovie, reprobeMovie } from '../../src/media.js';

// A second checkout can measure while the first one is being edited: both share these films.
export const ROOT = path.resolve(process.env.FLUIDITY_DATA || 'data/fluidity');
export const STORE = path.join(ROOT, 'store');
const exec = promisify(execFile);
const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
// A bench never fills the disk of the workstation it runs on.
const KEEP_FREE = 10 * 1024 ** 3;

// Segment sizes are what matters here, not pictures: a constant bitrate padded with filler
// data weighs exactly what a real film weighs and encodes in seconds.
export const FILMS = {
  long: { seconds: 360, mbit: 3, gop: 4, tracks: 2 },
  // Ten-second segments of 35 MB, like the heaviest real film.
  heavy: { seconds: 50, mbit: 28, gop: 10, tracks: 1, segmentSeconds: 10 },
  // A real evening's bitrate on a real picture size, long enough to fill eight minutes and cut five.
  rich: { seconds: 840, mbit: 22, gop: 4, tracks: 2, size: '1920x1080' },
  // Says it is HDR10, which is what decides how the picture is presented.
  hdr: { seconds: 120, mbit: 3, gop: 4, tracks: 2, hdr: true },
};

const srt = (language, seconds) => Array.from({ length: Math.floor(seconds / 5) }, (_, i) => {
  const at = s => `00:${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')},000`;
  return `${i + 1}\n${at(i * 5)} --> ${at(i * 5 + 4)}\n${language} line ${i}\n`;
}).join('\n');

const LANGUAGES = ['fra', 'eng'];
async function encode({ seconds, mbit, gop, tracks, hdr, size = '640x360' }, file, folder) {
  // One minute is encoded, then repeated without touching it.
  const base = Math.min(seconds, 60), part = path.join(folder, 'part.mkv');
  const tones = LANGUAGES.slice(0, tracks);
  const audio = tones.flatMap((_, i) => ['-f', 'lavfi', '-i', `sine=frequency=${440 * (i + 1)}:sample_rate=48000`]);
  const rate = `${mbit * 1000}k`;
  await exec(FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', `testsrc2=size=${size}:rate=24`, ...audio, '-t', String(base),
    '-map', '0:v', ...tones.flatMap((_, i) => ['-map', `${i + 1}:a`]),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', String(gop * 24), '-keyint_min', String(gop * 24), '-sc_threshold', '0',
    '-b:v', rate, '-minrate', rate, '-maxrate', rate, '-bufsize', rate, '-x264-params', `nal-hrd=cbr:force-cfr=1${hdr ? ':colorprim=bt2020:transfer=smpte2084:colormatrix=bt2020nc' : ''}`,
    ...hdr ? ['-color_primaries', 'bt2020', '-color_trc', 'smpte2084', '-colorspace', 'bt2020nc'] : [],
    '-c:a', 'aac', '-ac', '2', part], { maxBuffer: 1 << 26 });
  const subtitles = [];
  for (const language of tones) {
    const name = path.join(folder, `${language}.srt`);
    await writeFile(name, srt(language, seconds));
    subtitles.push('-i', name);
  }
  await exec(FFMPEG, ['-y', '-v', 'error', '-stream_loop', '-1', '-i', part, ...subtitles, '-t', String(seconds),
    '-map', '0', ...tones.flatMap((_, i) => ['-map', String(i + 1)]), '-c', 'copy', '-c:s', 'srt',
    ...tones.flatMap((language, i) => [`-metadata:s:a:${i}`, `language=${language}`, `-metadata:s:s:${i}`, `language=${language}`]),
    '-f', 'matroska', file], { maxBuffer: 1 << 26 });
}

// The prepared film, made on first use. Its identifier follows the recipe and the preparation
// code, so a change to either makes a new one.
export async function film(name) {
  const recipe = FILMS[name];
  const code = await readFile(new URL('../../src/media.js', import.meta.url));
  const key = createHash('sha256').update(JSON.stringify(recipe)).update(code).update(encode.toString()).digest('hex');
  const id = `${key.slice(0, 8)}-${key.slice(8, 12)}-4${key.slice(13, 16)}-8${key.slice(17, 20)}-${key.slice(20, 32)}`;
  const pointer = path.join(ROOT, `${name}.json`);
  const known = await readFile(pointer, 'utf8').then(JSON.parse, () => null);
  const store = createStore(STORE);
  if (known?.id === id && store.movies.get(id)?.status === 'ready') return store.movies.get(id);
  if (known?.id) await rm(store.directory(known.id), { recursive: true, force: true });
  await rm(store.directory(id), { recursive: true, force: true });
  const disk = await statfs(ROOT), needed = recipe.seconds * recipe.mbit * 125_000 * 2.5;
  if (disk.bavail * disk.bsize < KEEP_FREE + needed) throw new Error(`Not enough disk space for the "${name}" film`);
  const work = path.join(ROOT, `work-${process.pid}`);
  await mkdir(work, { recursive: true });
  try {
    await encode(recipe, path.join(work, 'source'), work);
    const movie = { id, title: `Bench ${name}`, status: 'processing', originalBytes: (await stat(path.join(work, 'source'))).size };
    store.save(movie);
    await rename(path.join(work, 'source'), path.join(store.directory(id), 'source'));
    await reprobeMovie(store, movie);
    Object.assign(movie, await prepareMovie(store, movie, movie.probe.audio.map(track => track.index),
      movie.probe.subtitles.map(track => track.index), { segmentSeconds: recipe.segmentSeconds ?? 4 }), { status: 'ready' });
    store.save(movie);
    // The source weighs as much as the film and nothing reads it again.
    await writeFile(path.join(store.directory(id), 'source'), '');
    await writeFile(pointer, JSON.stringify({ id }));
    return movie;
  } finally { await rm(work, { recursive: true, force: true }); }
}
