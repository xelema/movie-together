// Says whether a film is on, from inside the running container:
//   docker exec -i movie-together-app-1 node --input-type=module - < deploy/guard.mjs
// Prints `busy` when a restart would cut somebody's evening, `free` otherwise, and nothing
// more: the logs of the workflows are public. A server that does not answer, or is too old to
// know, has nothing to protect: deploying repairs it.
const url = process.env.ACTIVITY_URL ?? `http://127.0.0.1:${process.env.PORT || 3000}/api/activity`;
const busy = await fetch(url, { signal: AbortSignal.timeout(5000) })
  .then(response => response.ok ? response.json() : {}).then(activity => activity.busy === true, () => false);
console.log(busy ? 'busy' : 'free');
