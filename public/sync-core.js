// Member-side synchronization policy, pure of DOM and media elements so it is
// directly testable. SyncPlayer gathers the observables each tick or event,
// asks these functions what to do, and applies the returned actions.

// Events the player caused itself must not echo back as room commands: pause
// and seek mark this window before touching the media element.
export const INTERNAL_EVENT_MS = 500;
export const selfCaused = (now, internalUntil) => now <= internalUntil;
// Quiet time after the last input of a progress-bar gesture before its seek
// leaves for the room.
export const SEEK_SETTLE_MS = 150;

// A picture that stops for less than this, with film in hand, is this member's own business: its
// drift stays under what reconcile() corrects, so the hiccup leaves no trace. Firefox has one
// at the first choice of subtitles, hls.js when it steps over a hole.
export const STALL_GRACE_MS = 1000;

// A remuxed film can start a few frames after zero, and nothing plays before that
// first decodable frame: a start position behind it is unreachable, so the member
// aims at the head instead. The room applies the same allowance to accept such a
// start as aligned (see src/sync/room.js).
export const HEAD_GAP = 0.25;

// The buffered span playback can run through from `time`: the range holding it,
// or one starting at most HEAD_GAP after it, extended across seams no wider.
// A playhead can sit inside such a gap — a few pictures missing at a fragment
// seam, or the film's first decodable frame — and the element will not move by
// itself while paused: the span's start is where it must go, and its end is the
// buffer it really has. `ranges` is a list of [start, end], in order.
export function playableSpan(ranges, time) {
  for (let i = 0; i < ranges.length; i++) {
    const start = ranges[i][0];
    let end = ranges[i][1];
    if (end < time) continue;
    if (start > time + HEAD_GAP) return null;
    while (i + 1 < ranges.length && ranges[i + 1][0] - end <= HEAD_GAP) end = ranges[++i][1];
    return { start, end };
  }
  return null;
}

// Where the room's film is now, in room time.
export function roomTarget(state, serverNow) {
  if (!state) return 0;
  return Math.min(state.duration, state.position +
    (state.phase === 'playing' ? Math.max(0, serverNow - state.startsAt) / 1000 : 0));
}

// One reconcile tick: which local actions keep this member aligned.
//   pause          freeze the element and mark its events self-caused
//   seekTo         realign to this media-element position
//   scheduleStart  arm the start timer, firing in startIn ms (0 when the start is already due)
//   reportUnready  send a forced not-ready report (drift too large)
//   rate           catch up or fall back by stretching playback briefly
//   hold           stand still for this many seconds, then go on: this member alone is ahead
//   catchUp        go to where the room is and play on, without asking anybody to wait
//   normalizeRate  restore playbackRate to 1
//
// `coasting`: the room cannot be heard, and was playing when it last could be. The film goes on,
// on the last clock known. `selfReliant`: the room counts on its members to catch up by
// themselves (protocol 2). `asked`: this viewer has just asked for something, the answer decides.
export function decide({ activating, state, clockReady, hidden, online, silent, coasting = false, selfReliant = false, asked = false, ended = false,
  decoded, seeking, paused, currentTime, bufferedStart, target, serverNow,
  activated, scheduled, rate, rateWorks = true, bufferedUntil = 0, holding = false }) {
  if (activating) return {};
  if (!state || !clockReady || ((!online || silent) && !coasting)) return { pause: true };
  if (state.phase !== 'playing' || serverNow < state.startsAt) {
    const action = { pause: true };
    // B-frame reordering can leave a few frames of gap after lossless remuxing, and
    // a fragment seam can lose a few pictures: `bufferedStart` is where the playable
    // span around the target begins. Seeking into the gap cannot succeed, so that
    // start is the target; the seek below then stays quiet instead of re-firing.
    const seekTarget = bufferedStart > target && bufferedStart - target <= HEAD_GAP ? bufferedStart + 0.00001 : target;
    // A seek issued before the first decoded frame never completes on WebKit and
    // would wedge the player in seeking, blocking the whole room.
    if (decoded && !seeking &&
      (Math.abs(currentTime - seekTarget) > 0.1 || (Math.abs(bufferedStart - seekTarget) <= 0.1 && currentTime < bufferedStart)))
      action.seekTo = seekTarget;
    if (state.phase === 'playing' && activated && scheduled !== state.startsAt)
      Object.assign(action, { scheduleStart: true, startIn: Math.max(0, state.startsAt - serverNow) });
    return action;
  }
  // Its film is over a moment before the room's: playing again would start it from the beginning.
  if (ended && target >= state.duration - 1) return {};
  // The start reached this member after it was due, because its link has just slowed
  // down. It begins at once rather than wait for the room to stop for it.
  if (paused) {
    if (!activated || seeking || asked || holding) return {};
    // Left standing while the room plays: cut off when it started, or stopped by something else
    // than its viewer. Close to the film it just plays, otherwise it goes there first.
    if (selfReliant && Math.abs(target - currentTime) > 1.2) return { catchUp: true };
    return selfReliant || scheduled !== state.startsAt ? { scheduleStart: true, startIn: 0 } : {};
  }
  // Pour préserver la qualité du film (audio natif sans étirement WSOLA et
  // vidéo à 24 fps sans judder), les petits écarts restent à 1.0x : une
  // dérive sous 1.2 s (1.5 s au démarrage pendant le calage du décodeur)
  // ne touche à rien. Au-delà, un micro-ajustement doux (±4%) résorbe le retard
  // sans déformation audible jusqu'à revenir sous 0.5 s. Seul un vrai
  // décrochage (> 2.5 s) déclenche une pause et un recalage de la salle.
  if (holding) return {};
  const drift = target - currentTime;
  if (Math.abs(drift) > 2.5) return selfReliant ? (seeking ? {} : { catchUp: true }) : { pause: true, reportUnready: true };
  const starting = serverNow - state.startsAt < 500;
  const correcting = rate !== undefined && rate !== 1;
  const threshold = correcting ? 0.5 : (starting ? 1.5 : 1.2);
  if (Math.abs(drift) > threshold) {
    if (rateWorks) return { rate: drift > 0 ? 1.04 : 0.96 };
    // The device plays at its own speed whatever it is asked. Ahead, it waits; behind, it jumps
    // to the room, as long as that is film it already holds.
    if (drift < 0) return { hold: -drift };
    if (!seeking && bufferedUntil > target + 1) return { seekTo: target };
  }
  return { normalizeRate: true };
}

// Whether the device really plays at the speed it was asked for. LG documents that its TVs only
// know 1.0, users say their browser obeys: measured over this long, and no rule by brand.
export const SPEED_CHECK_MS = 5000;
export const speedObeyed = (rate, progress) => rate > 1 ? progress >= 1 + (rate - 1) / 2 : progress <= 1 - (1 - rate) / 2;

// The single readiness bit a member reports: activation, clock, liveness,
// decode progress and alignment all folded in. `readyBlockers` names each
// failing gate; the names ride the report so a stuck séance can say why.
export function readyBlockers({ state, failure, rendererReady, recovering, activated, refused = false,
  clockReady, hidden, online, silent, coasting = false, seeking, readyState, stalled = false, stalledFor = Infinity,
  ahead = 0, lowBuffer = Infinity, switching = false, paused, position, target, serverNow }) {
  const running = state.phase === 'playing' && serverNow > state.startsAt + 700;
  // Only while the film runs: before a start, it would let the room go before a seek has landed.
  // And only with film in hand: a real shortage stops the room at once.
  // A change of language is short of sound by nature: the room knows, for as long as it lasts.
  const graced = state.phase === 'playing' && serverNow > state.startsAt && (switching || (ahead > lowBuffer && stalledFor < STALL_GRACE_MS));
  const blockers = [];
  if (failure) blockers.push('failure');
  if (!rendererReady) blockers.push('renderer');
  if (recovering) blockers.push('recovering');
  if (!activated) blockers.push('activation');
  // Not loading: a click is missing, and it may never come.
  if (refused) blockers.push('sound');
  if (!clockReady) blockers.push('clock');
  if (!online && !coasting) blockers.push('offline');
  if (silent && !coasting) blockers.push('silent');
  if (seeking && !graced) blockers.push('seeking');
  if (readyState < 3 && !graced) blockers.push('data');
  if (stalled && !graced) blockers.push('stalled');
  if (running && (paused || Math.abs(position - target) > 2.5)) blockers.push('drift');
  return blockers;
}
export const memberReady = observables => readyBlockers(observables).length === 0;

// Where a member that is behind aims when the room's position is not in what it holds: ahead of
// it, by the time its first segments need to arrive. Each new aim throws away what was on its
// way, so each one takes twice as long as the last.
export const aimLead = (lead, tries) => Math.min(60, Math.max(3, lead) * 2 ** tries);

// Whether an armed scheduled start may fire now.
export function canBegin({ state, scheduled, activated, failure, hidden, silent }) {
  return state?.phase === 'playing' && state.startsAt === scheduled && activated && !failure && !silent;
}

// Subtitle glyphs scale with the rendered picture, not the window: the old
// 2.4vw rule produced 30.72 px on a 720 px tall picture, and a 25% bump makes
// 38.4 px the reference ratio. The floor keeps a tiny render readable.
export const subtitleFontSize = pictureHeight => Math.max(14, pictureHeight * (38.4 / 720));

// Only one text track may paint at once; WebKit can expose the same HLS
// subtitle as duplicate TextTracks all in showing mode. The viewer's pick
// (index among subtitle/caption tracks) survives while it is showing, so a
// duplicate with earlier cues cannot demote it; otherwise keep the showing
// track with live cues, else the first showing one. The caller demotes the rest.
export function shownSubtitleTrack(tracks, selected = -1) {
  const subtitles = tracks.filter(track => ['subtitles', 'captions'].includes(track.kind));
  const showing = subtitles.filter(track => track.mode === 'showing');
  if (showing.includes(subtitles[selected])) return subtitles[selected];
  return showing.find(track => track.activeCues?.length) ?? showing[0] ?? null;
}

// Blink unschedules a track's cues when its mode passes through 'disabled' and
// never revives them on 'showing': a re-selected track can stay visible with
// cues that never enter activeCues. The transition strands the whole list, so
// re-register every cue once per stranding. The flag clears as soon as the
// track reads healthy again, and the snapshot keeps the live cue list stable
// while it is rebuilt.
export function reviveSubtitleCues(track, time) {
  const list = track.cues;
  if (!list?.length) { track.revived = false; return; }
  // La liste est triée par startTime et activeCues ne compte que quelques cues
  // : un scan indexé qui coupe à la première cue stale ou à la première cue
  // future évite Array.from/Set à chaque tick sur des milliers d'entrées.
  let stale = false;
  for (let i = 0; i < list.length; i++) {
    const cue = list[i];
    if (cue.startTime > time) break;
    if (cue.endTime <= time) continue;
    const active = track.activeCues ?? [];
    let live = false;
    for (let j = 0; j < active.length; j++) if (active[j] === cue) { live = true; break; }
    if (!live) { stale = true; break; }
  }
  if (!stale) { track.revived = false; return; }
  if (track.revived) return;
  track.revived = true;
  // removeCue mutates the live list: the re-registration replays a snapshot.
  const cues = Array.from(list);
  for (const cue of cues) { track.removeCue(cue); track.addCue(cue); }
}
