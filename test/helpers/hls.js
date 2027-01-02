// The hls.js file the browser receives, run in Node on the few globals it touches. Tests that
// depend on its private parts check the real ones instead of a stand-in.
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

export const HLS_FILE = new URL('../../node_modules/hls.js/dist/hls.min.js', import.meta.url);
export function loadHls(globals = {}) {
  const self = { console, performance, URL, navigator: { userAgent: 'test', onLine: true }, location: { href: 'http://localhost/' },
    addEventListener() {}, removeEventListener() {}, status: '',
    setTimeout: (...args) => setTimeout(...args), clearTimeout: (...args) => clearTimeout(...args),
    setInterval: (...args) => setInterval(...args), clearInterval: (...args) => clearInterval(...args), ...globals };
  self.self = self.window = self;
  vm.runInNewContext(readFileSync(HLS_FILE, 'utf8'), self);
  return self.Hls;
}
