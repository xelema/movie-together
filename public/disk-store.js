// The disk as the reserve sees it: names and bytes, each call answered or refused in bounded
// time. The film never waits for it. At the first failure it is no longer written to.
const SLOWEST_MB = 10;
const READ_MS = 2000, WRITE_MS = 15_000, OPEN_MS = 20_000;

export class DiskStore {
  constructor(worker, { onBroken } = {}) {
    Object.assign(this, { worker, onBroken, calls: new Map(), next: 0, broken: false });
    worker.onmessage = ({ data: { id, result, error, message } }) => {
      const call = this.calls.get(id);
      if (!call) return;
      this.calls.delete(id); clearTimeout(call.timer);
      error ? call.reject(Object.assign(new Error(message), { name: error })) : call.resolve(result);
    };
    worker.onerror = event => { event.preventDefault?.(); this.fail('worker'); };
  }
  call(op, args, ms, transfer = []) {
    return new Promise((resolve, reject) => {
      const id = ++this.next, timer = setTimeout(() => { this.calls.delete(id); reject(Object.assign(new Error(`${op} too slow`), { name: 'TimeoutError' })); }, ms);
      this.calls.set(id, { resolve, reject, timer });
      this.worker.postMessage({ id, op, ...args }, transfer);
    });
  }
  // `data` changes hands: the caller no longer has it.
  async put(file, data) { try { await this.call('put', { file, data }, WRITE_MS, [data]); } catch (error) { this.fail(error.name); throw error; } }
  async get(file) { try { return await this.call('get', { file }, READ_MS); } catch (error) { this.fail(error.name); throw error; } }
  remove(file) { this.call('remove', { file }, WRITE_MS).catch(() => {}); }
  fail(reason) { if (this.broken) return; this.broken = true; this.onBroken?.(reason); }
  // The folder goes with the tab's lock. Erased on the way out, or by the next tab that opens.
  close() {
    this.broken = true;
    this.call('erase', {}, WRITE_MS).catch(() => {}).then(() => { this.worker.terminate(); for (const { timer } of this.calls.values()) clearTimeout(timer); });
  }
}

// Null when this browser has no disk worth using: the reserve then stays in memory.
export async function openDisk(onBroken) {
  if (typeof Worker !== 'function' || !globalThis.navigator?.storage?.getDirectory && !globalThis.caches) return null;
  let disk = null;
  try {
    const name = Array.from(crypto.getRandomValues(new Uint8Array(8)), byte => byte.toString(16).padStart(2, '0')).join('');
    disk = new DiskStore(new Worker('/disk-worker.js'), { onBroken });
    Object.assign(disk, await disk.call('open', { name, slowest: SLOWEST_MB }, OPEN_MS));
    return disk;
  } catch { disk?.worker.terminate(); return null; }
}
