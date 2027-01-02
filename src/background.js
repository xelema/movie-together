import { setPriority } from 'node:os';

// ffmpeg and ffprobe work for later, a film plays now: they only get the processor nobody else wants.
const NICENESS = 15;
export function inBackground(child) {
  try { if (child.pid) setPriority(child.pid, NICENESS); } catch { }
  return child;
}
