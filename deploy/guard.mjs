// Says whether a film is on, from inside the running container:
//   docker exec -i movie-together-app-1 node --input-type=module - < deploy/guard.mjs
// Prints `busy …` when a restart would cut somebody's evening, `free …` otherwise. A server
// that does not answer, or is too old to know, has nothing to protect: deploying repairs it.
const url = process.env.ACTIVITY_URL ?? `http://127.0.0.1:${process.env.PORT || 3000}/api/activity`;
try {
  const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
  if (!response.ok) console.log(`free (no activity route: ${response.status})`);
  else {
    const { playing, waiting, busy } = await response.json();
    console.log(`${busy ? 'busy' : 'free'} (${playing} playing, ${waiting} paused or waiting for less than 30 min)`);
  }
} catch (error) { console.log(`free (no answer: ${error.message})`); }
