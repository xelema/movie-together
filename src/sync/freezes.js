// What a séance lived through, read from its phase moves alone: how long the film
// ran, each stop nobody asked for, and the pauses somebody did ask for. The hub
// feeds it live, scripts/telemetry-report.js replays a journal through it, so both
// count the same freezes.
//
// A freeze runs from `playing` to the picture moving again. Moving the film or
// pausing it is somebody's choice: it opens no freeze, and it closes the one under way.
// A viewer who leaves pauses the film too, but nobody chose that: it is counted apart.
const ASKED = new Set(['play', 'pause', 'seek', 'load', 'end', 'leave']);
const PAUSES = { pause: 'pauses', leave: 'departures' };
const seconds = ms => Math.round(ms / 100) / 10;

export function createFreezeMeter() {
  let playingSince = null, played = 0, freeze = null, pause = null, tables = { causes: {}, members: {}, pauses: {}, departures: {} };
  const add = (table, key, ms) => { const row = tables[table][key] ??= { n: 0, ms: 0 }; row.n++; row.ms += Math.max(0, ms); };
  const closeFreeze = at => {
    if (!freeze) return;
    add('causes', freeze.cause, at - freeze.at);
    for (const id of freeze.members) add('members', id, at - freeze.at);
    freeze = null;
  };
  const closePause = at => { if (pause) add(PAUSES[pause.cause], pause.cause, at - pause.at); pause = null; };
  const rows = table => Object.fromEntries(Object.entries(tables[table]).map(([key, { n, ms }]) => [key, { n, s: seconds(ms) }]));
  return {
    // `lead`: how long after the move the common start falls, in milliseconds.
    phase({ at, from, to, cause, lead = 0, members: stuck = [] }) {
      if (to === 'playing') {
        closeFreeze(at + lead); closePause(at + lead);
        playingSince = at + lead;
        return;
      }
      if (playingSince !== null) { played += Math.max(0, at - playingSince); playingSince = null; }
      if (to === 'paused') { closeFreeze(at); if (['playing', 'buffering'].includes(from) && PAUSES[cause]) pause ??= { at, cause }; }
      // Asking a frozen film to play changes nothing to its freeze.
      else if (ASKED.has(cause)) { if (cause !== 'play') closeFreeze(at); }
      else if (from === 'playing') freeze = { at, cause, members: stuck.map(member => member.id) };
    },
    // What is still open counts up to `at`, and stays open.
    summary(at) {
      const open = { freeze, pause }, saved = structuredClone(tables);
      closeFreeze(at); closePause(at);
      const ms = played + (playingSince === null ? 0 : Math.max(0, at - playingSince));
      const stops = Object.values(tables.causes);
      const result = { played: seconds(ms), freezes: stops.reduce((sum, { n }) => sum + n, 0),
        frozen: seconds(stops.reduce((sum, row) => sum + row.ms, 0)),
        causes: rows('causes'), members: rows('members'),
        pauses: rows('pauses'), departures: rows('departures') };
      ({ freeze, pause } = open); tables = saved;
      return result;
    },
  };
}
