// A TCP relay per viewer, between the browser and the real server: it can go silent, refuse
// or cut, for everything, for the websocket alone or for the film alone, and hold a link to
// a given delay and rate. Nothing in the page knows it is there.
import net from 'node:net';

const TICK_MS = 5;
// What waits in the relay. Beyond it the server is held back, like on a real link.
const QUEUE_BYTES = 256 * 1024;

export async function startRelay(targetPort) {
  const pairs = new Set();
  const relay = { delay: 0, rate: 0, mode: 'ok', scope: 'all', down: 0 };
  let linkFree = 0;
  const hit = pair => relay.mode !== 'ok' && (relay.scope === 'all' || relay.scope === pair.kind);
  const kill = pair => { pairs.delete(pair); pair.client.destroy(); pair.upstream.destroy(); };
  const server = net.createServer(client => {
    if (relay.mode === 'refuse' && relay.scope === 'all') return client.destroy();
    const upstream = net.connect(targetPort, '127.0.0.1');
    // Both ways: [to the server, to the browser].
    const pair = { client, upstream, kind: 'page', queues: [[], []], waiting: 0, gone: [false, false] };
    pairs.add(pair);
    client.setNoDelay(true); upstream.setNoDelay(true);
    // One side hanging up reaches the other after what it had already sent, and not at all
    // while the link is silent: that is what makes a dead Wi-Fi worse than a cut.
    client.on('close', () => { pair.gone[0] = true; }); upstream.on('close', () => { pair.gone[1] = true; });
    for (const socket of [client, upstream]) socket.on('error', () => {});
    client.on('data', data => {
      // A browser reuses its connections: what one carries is known from its latest request.
      const line = data.subarray(0, 64).toString('latin1');
      if (line.startsWith('GET /ws?')) pair.kind = 'ws';
      else if (pair.kind !== 'ws' && /^(GET|POST|PUT|PATCH|DELETE) /.test(line)) pair.kind = line.startsWith('GET /media/') ? 'media' : 'page';
      if (relay.mode === 'refuse' && hit(pair)) return kill(pair);
      pair.queues[0].push({ data, at: performance.now() + relay.delay });
    });
    upstream.on('data', data => {
      let at = performance.now();
      if (relay.rate) at = linkFree = Math.max(linkFree, at) + data.length / relay.rate * 1000;
      pair.queues[1].push({ data, at: at + relay.delay });
      pair.waiting += data.length;
      if (pair.waiting > QUEUE_BYTES) upstream.pause();
    });
  });
  const pump = setInterval(() => {
    const now = performance.now();
    for (const pair of pairs) {
      if (hit(pair)) continue;
      [pair.upstream, pair.client].forEach((to, way) => {
        const queue = pair.queues[way];
        while (queue.length && queue[0].at <= now) {
          const { data } = queue.shift();
          if (!to.destroyed) to.write(data);
          if (way) { pair.waiting -= data.length; relay.down += data.length; }
        }
        if (pair.gone[way] && !queue.length) { pairs.delete(pair); way ? to.end() : to.destroy(); }
      });
      if (pair.waiting <= QUEUE_BYTES / 2 && pair.upstream.isPaused()) pair.upstream.resume();
    }
  }, TICK_MS);
  // `silent`: bytes stay in the relay and nothing closes, like a dead Wi-Fi.
  // `refuse`: what is open breaks and every new connection is turned away.
  // `cut`: what is open breaks once, and a new connection works.
  relay.fault = (mode, scope = 'all') => {
    if (mode !== 'cut') Object.assign(relay, { mode, scope });
    if (mode !== 'silent') for (const pair of [...pairs]) if (scope === 'all' || scope === pair.kind) kill(pair);
  };
  relay.ok = () => { relay.mode = 'ok'; };
  // Round trip in milliseconds and rate in megabits per second, shared by every connection.
  relay.link = ({ rtt = 0, mbit = 0 } = {}) => { relay.delay = rtt / 2; relay.rate = mbit * 125_000; linkFree = 0; };
  relay.close = () => { clearInterval(pump); for (const pair of [...pairs]) kill(pair); return new Promise(resolve => server.close(resolve)); };
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  relay.port = server.address().port;
  relay.origin = `http://127.0.0.1:${relay.port}`;
  return relay;
}
