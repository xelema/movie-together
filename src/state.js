// What a restart must not forget: who is signed in, which séances are open and where their
// film is. One file, replaced whole, readable by the server alone. It never holds a token: a
// session is known by the fingerprint of its cookie, useless to whoever reads the file.
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const VERSION = 1;
// A burst of changes is written once.
const SETTLE_MS = 200;
// How often the position of a film that plays is written, in milliseconds.
const PLAYING_MS = 5000;
export const fingerprint = text => createHash('sha256').update(text).digest('hex');

export function createState(root, { collect, playing, probes, now = Date.now } = {}) {
  const file = path.join(root, 'state.json'), old = path.join(root, 'rooms.json');
  // No file at all says the same as an empty one.
  let known = existsSync(old) ? null : '[]';
  let timer = null, sealed = false, warned = false, written = null;

  const write = () => {
    clearTimeout(timer); timer = null;
    if (sealed) return false;
    const body = JSON.stringify({ version: VERSION, savedAt: now(), ...collect() });
    try {
      writeFileSync(`${file}.tmp`, body, { mode: 0o600 });
      // The mode only applies to a file that is created: a leftover keeps its own.
      chmodSync(`${file}.tmp`, 0o600);
      renameSync(`${file}.tmp`, file);
      written = now(); warned = false;
      const rooms = probes && JSON.stringify(probes());
      if (rooms && rooms !== known) { writeFileSync(`${old}.tmp`, rooms, { mode: 0o600 }); renameSync(`${old}.tmp`, old); known = rooms; }
      return true;
    } catch (error) {
      // A full disk costs the memory of a restart, never the film under way.
      if (!warned) console.warn(`[state] enregistrement impossible : ${error.message}`);
      warned = true;
      return false;
    }
  };
  const ticker = setInterval(() => { if (playing?.() && now() - (written ?? 0) >= PLAYING_MS) write(); }, 1000);
  ticker.unref();
  return {
    // Something changed that a restart should find again.
    touch() { if (!sealed && !timer) { timer = setTimeout(write, SETTLE_MS); timer.unref(); } },
    write,
    // The last word before the sockets close: their departures are no change of anybody's.
    seal() { if (sealed) return; write(); sealed = true; clearInterval(ticker); },
  };
}

export function readState(root) {
  try {
    const state = JSON.parse(readFileSync(path.join(root, 'state.json'), 'utf8'));
    return state?.version === VERSION && Number.isFinite(state.savedAt) ? state : null;
  } catch { return null; }
}

// The probe rooms used to have a file of their own. It is kept up to date for a server that would
// be put back to an older version, which reads nothing else, and read here only without the new one.
export function oldProbeRooms(root) {
  const file = path.join(root, 'rooms.json');
  try { const rooms = JSON.parse(readFileSync(file, 'utf8')); return Array.isArray(rooms) ? rooms.filter(room => room?.probe) : []; }
  catch { return []; }
}
