// The disk side of the reserve, in a worker because only there can a page write a file at disk
// speed (OPFS synchronous handles, several times faster than the other ways in Chromium).
// One folder per tab, held by a lock of the same name for as long as the tab lives: a folder
// whose lock is free belongs to a tab that is gone, and is erased.
const ROOT = 'reserve';
const TRIAL_BYTES = 8 * 1024 ** 2;
let store = null;

const openFolder = async (name, create) => (await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create })).getDirectoryHandle(name, { create });
const files = async name => {
  const folder = await openFolder(name, true);
  const open = async (file, create) => (await folder.getFileHandle(file, { create })).createSyncAccessHandle();
  return {
    kind: 'opfs',
    async put(file, data) {
      const handle = await open(file, true);
      // A short write is a full disk, said by nobody.
      try { handle.truncate(0); if (handle.write(new Uint8Array(data), { at: 0 }) !== data.byteLength) throw new DOMException('short write', 'QuotaExceededError'); }
      finally { handle.close(); }
    },
    async get(file) {
      const handle = await open(file, false);
      try { const data = new ArrayBuffer(handle.getSize()); handle.read(new Uint8Array(data), { at: 0 }); return data; }
      finally { handle.close(); }
    },
    remove: file => folder.removeEntry(file),
    erase: async () => { await (await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT)).removeEntry(name, { recursive: true }); },
  };
};
// Slower, but everywhere Cache Storage exists.
const caches_ = async name => {
  const cache = await caches.open(`${ROOT}-${name}`), key = file => `/${ROOT}/${name}/${file}`;
  return {
    kind: 'cache',
    put: (file, data) => cache.put(key(file), new Response(data)),
    get: async file => { const found = await cache.match(key(file)); if (!found) throw new Error('missing'); return found.arrayBuffer(); },
    remove: file => cache.delete(key(file)),
    erase: () => caches.delete(`${ROOT}-${name}`),
  };
};

const held = name => new Promise(resolve => {
  navigator.locks.request(`${ROOT}-${name}`, lock => { resolve(!!lock); return new Promise(() => {}); }).catch(() => resolve(false));
});
// Removes what tabs that are gone left behind.
async function sweep(mine) {
  const names = new Set();
  try { for await (const name of (await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT)).keys()) names.add(name); } catch { }
  try { for (const name of await caches.keys()) if (name.startsWith(`${ROOT}-`)) names.add(name.slice(ROOT.length + 1)); } catch { }
  names.delete(mine);
  for (const name of names) await navigator.locks.request(`${ROOT}-${name}`, { ifAvailable: true }, async lock => {
    if (!lock) return;
    await (await (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT)).removeEntry(name, { recursive: true }).catch(() => {});
    await caches.delete(`${ROOT}-${name}`).catch(() => {});
  }).catch(() => {});
}

const work = {
  // What a browser says of its storage is not what it grants: only a real write tells.
  async open({ name, slowest }) {
    if (!navigator.locks || !await held(name)) throw new Error('no lock');
    // First of all: what a closed tab left may be what fills the disk.
    await sweep(name);
    for (const make of [files, caches_]) {
      let candidate = null;
      try {
        candidate = await make(name);
        const at = performance.now();
        await candidate.put('trial', new ArrayBuffer(TRIAL_BYTES));
        if ((await candidate.get('trial')).byteLength !== TRIAL_BYTES) throw new Error('short read');
        const speed = TRIAL_BYTES / 1024 ** 2 / ((performance.now() - at) / 1000);
        await candidate.remove('trial');
        if (speed < slowest) throw new Error(`${Math.round(speed)} MB/s`);
        store = candidate;
        return { kind: candidate.kind, speed: Math.round(speed) };
      } catch { await Promise.resolve(candidate?.erase()).catch(() => {}); }
    }
    throw new Error('no usable disk');
  },
  put: ({ file, data }) => store.put(file, data),
  get: ({ file }) => store.get(file),
  remove: ({ file }) => store.remove(file),
  erase: () => store?.erase(),
};
// One at a time: two writes at once are slower than one after the other.
let queue = Promise.resolve();
self.onmessage = ({ data: { id, op, ...args } }) => {
  queue = queue.then(() => work[op](args)).then(
    result => self.postMessage({ id, result }, result instanceof ArrayBuffer ? [result] : []),
    error => self.postMessage({ id, error: error?.name ?? 'Error', message: String(error?.message ?? error) }));
};
