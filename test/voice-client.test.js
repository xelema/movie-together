import test from 'node:test';
import assert from 'node:assert/strict';
import { attachVoice } from '../public/voice.js';
import { SyncPlayer } from '../public/sync-player.js';

// The 64 KiB bound decided in #39 lives in sendFrame: at the threshold the
// frame is refused rather than queued, and the caller aborts the prise.
test('sendFrame refuses the frame once the socket buffer reaches 64 KiB', () => {
  const ws = { readyState: WebSocket.OPEN, bufferedAmount: 0, sent: [], send(frame) { this.sent.push(frame); } };
  const player = { ws };
  assert.equal(SyncPlayer.prototype.sendFrame.call(player, new Uint8Array(8)), true);
  ws.bufferedAmount = 65535;
  assert.equal(SyncPlayer.prototype.sendFrame.call(player, new Uint8Array(8)), true);
  ws.bufferedAmount = 65536;
  assert.equal(SyncPlayer.prototype.sendFrame.call(player, new Uint8Array(8)), false);
  assert.equal(ws.sent.length, 2);
  ws.readyState = WebSocket.CLOSING;
  assert.equal(SyncPlayer.prototype.sendFrame.call(player, new Uint8Array(8)), false);
});

// Minimal stand-ins for the browser seams attachVoice consumes: the mic
// button, the two text cards, and the capture stack. Assertions stay on
// observable state: dataset.state, card contents and messages to the player.
const fakeButton = () => {
  const listeners = {};
  return {
    dataset: {}, attributes: {},
    addEventListener: (type, fn) => { (listeners[type] ??= []).push(fn); },
    removeEventListener: (type, fn) => { listeners[type] = (listeners[type] ?? []).filter(f => f !== fn); },
    setAttribute(name, value) { this.attributes[name] = value; },
    click() { return Promise.all((listeners.click ?? []).map(fn => fn())); },
  };
};
class FakeAudioContext {
  static instances = [];
  constructor() {
    this.audioWorklet = { addModule: async () => {} };
    this.destination = {};
    this.closed = false;
    FakeAudioContext.instances.push(this);
  }
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  close() { this.closed = true; return Promise.resolve(); }
}
class FakeWorkletNode {
  static instances = [];
  constructor() { this.port = {}; this.connected = false; FakeWorkletNode.instances.push(this); }
  connect() { this.connected = true; }
  disconnect() { this.connected = false; }
}
const stubCapture = (t, { getUserMedia } = {}) => {
  const saved = ['AudioContext', 'AudioWorkletNode', 'navigator', 'localStorage']
    .map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const storage = {};
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true, writable: true,
    value: { getItem: key => storage[key] ?? null, setItem: (key, value) => { storage[key] = value; } },
  });
  FakeAudioContext.instances = [];
  FakeWorkletNode.instances = [];
  const streams = [];
  const makeStream = () => {
    const track = { enabled: true, stopped: false, stop() { this.stopped = true; } };
    const stream = { track, getAudioTracks: () => [track], getTracks: () => [track] };
    streams.push(stream);
    return stream;
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { languages: ['fr'], mediaDevices: { getUserMedia: getUserMedia
      ? () => getUserMedia(makeStream)
      : async () => makeStream() } },
  });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeWorkletNode;
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return { streams, storage, makeStream };
};

test('a saturated socket aborts the prise: local error, clean teardown, retry works', async t => {
  const { streams } = stubCapture(t);
  const mic = fakeButton(), local = { textContent: '', hidden: true, dataset: {} }, supertitle = { textContent: '', hidden: true, dataset: {} };
  const player = { sent: [], send(message) { this.sent.push(message); }, sendFrame: () => false };
  const voice = attachVoice({ mic, local, supertitle, player, t: fr => fr, label: message => message });
  const firstTap = mic.click();
  assert.equal(mic.dataset.state, 'starting');
  await firstTap;
  await voice.message({ state: 'started', utterance: 'u1', seq: 1 });
  assert.equal(mic.dataset.state, 'listening');
  // The worklet's next PCM frame meets a socket that cannot take it (#40).
  FakeWorkletNode.instances.at(-1).port.onmessage({ data: new ArrayBuffer(960) });
  assert.equal(mic.dataset.state, 'error');
  assert.equal(local.hidden, false);
  assert.match(local.textContent, /Connexion lente/);
  // The room is told to release the lock. Nothing else ever left the page:
  // no stop, no command, no result and the supertitle stays untouched.
  assert.deepEqual(player.sent, [
    { type: 'voice', action: 'start', lang: 'fr' },
    { type: 'voice', action: 'cancel' },
  ]);
  assert.equal(FakeWorkletNode.instances.at(-1).connected, false);
  assert.equal(streams[0].track.enabled, false);
  assert.equal(streams[0].track.stopped, true);
  assert.equal(supertitle.hidden, true);
  assert.equal(mic.attributes['aria-label'], 'Réessayer de parler');
  // Retry acquires a fresh mic stream after the previous track was released.
  const retryTap = mic.click();
  assert.equal(mic.dataset.state, 'starting');
  await retryTap;
  await voice.message({ state: 'started', utterance: 'u2', seq: 2 });
  assert.equal(mic.dataset.state, 'listening');
  assert.equal(local.hidden, true);
  assert.equal(streams[1].track.enabled, true);
  assert.equal(streams[1].track.stopped, false);
  assert.equal(streams.length, 2);
  assert.deepEqual(player.sent.at(-1), { type: 'voice', action: 'start', lang: 'fr' });
  // Le texte compris reste local, sans préfixe et marqué pour l'italique (#47).
  await voice.message({ state: 'understood', utterance: 'u2', seq: 2, text: 'Bonjour le film.' });
  assert.equal(local.textContent, 'Bonjour le film.');
  assert.equal(local.dataset.kind, 'transcript');
  clearTimeout(local.hideTimer);
  voice.dispose();
  assert.equal(mic.dataset.state, 'idle');
  assert.equal(streams[1].track.stopped, true);
});

// La langue d'interface au premier appui fixe le sens (#44) : une interface
// coréenne demande une prise coréen -> français.
test('the start request carries the interface language of the speaker', async t => {
  const { storage } = stubCapture(t);
  storage.language = 'ko';
  const mic = fakeButton(), local = { textContent: '', hidden: true, dataset: {} }, supertitle = { textContent: '', hidden: true, dataset: {} };
  const player = { sent: [], send(message) { this.sent.push(message); }, sendFrame: () => true };
  const voice = attachVoice({ mic, local, supertitle, player, t: (fr, ko) => ko, label: message => message });
  await mic.click();
  assert.deepEqual(player.sent, [{ type: 'voice', action: 'start', lang: 'ko' }]);
  voice.dispose();
});

test('stopSpeaking and fail immediately stop mic tracks to release audio hardware', async t => {
  const { streams } = stubCapture(t);
  const mic = fakeButton(), local = { textContent: '', hidden: true, dataset: {} }, supertitle = { textContent: '', hidden: true, dataset: {} };
  const player = { sent: [], send(message) { this.sent.push(message); }, sendFrame: () => true };
  const voice = attachVoice({ mic, local, supertitle, player, t: fr => fr, label: message => message });
  await mic.click();
  await voice.message({ state: 'started', utterance: 'u1', seq: 1 });
  assert.equal(mic.dataset.state, 'listening');
  assert.equal(streams[0].track.stopped, false);
  // Second tap ends speaking and stops the track right away so Bluetooth returns to A2DP.
  await mic.click();
  assert.equal(mic.dataset.state, 'processing');
  assert.equal(streams[0].track.enabled, false);
  assert.equal(streams[0].track.stopped, true);
  assert.deepEqual(player.sent.at(-1), { type: 'voice', action: 'stop' });
  await voice.message({ state: 'result', utterance: 'u1', seq: 1, text: '안녕' });
  clearTimeout(supertitle.hideTimer);
  // A server refusal during starting also stops the acquired track immediately.
  await mic.click();
  assert.equal(streams.length, 2);
  assert.equal(streams[1].track.stopped, false);
  await voice.message({ state: 'failed', error: 'busy', message: 'Un participant parle déjà.' });
  assert.equal(mic.dataset.state, 'error');
  assert.equal(streams[1].track.enabled, false);
  assert.equal(streams[1].track.stopped, true);
  clearTimeout(local.hideTimer);
  voice.dispose();
});

test('tap sends start immediately while arming mic in gesture and stops orphan or refused streams', async t => {
  const pending = [];
  let calls = 0;
  const { streams } = stubCapture(t, {
    getUserMedia: makeStream => {
      calls++;
      return new Promise((resolve, reject) => {
        pending.push({ resolve: () => resolve(makeStream()), reject });
      });
    },
  });
  const mic = fakeButton(), local = { textContent: '', hidden: true, dataset: {} }, supertitle = { textContent: '', hidden: true, dataset: {} };
  const player = { sent: [], send(message) { this.sent.push(message); }, sendFrame: () => true };
  const voice = attachVoice({ mic, local, supertitle, player, t: fr => fr, label: message => message });
  // Tap 1: AudioContext, getUserMedia and voice start all fire inside the gesture,
  // so a busy refusal arrives immediately even while the permission prompt is open.
  mic.click();
  assert.equal(mic.dataset.state, 'starting');
  assert.equal(FakeAudioContext.instances.length, 1);
  assert.equal(calls, 1);
  assert.deepEqual(player.sent, [{ type: 'voice', action: 'start', lang: 'fr' }]);
  await voice.message({ state: 'failed', error: 'busy', message: 'Un participant parle déjà.' });
  assert.equal(mic.dataset.state, 'error');
  clearTimeout(local.hideTimer);
  // Tap 2 overlaps the still-pending first prompt and is also refused as busy.
  mic.click();
  assert.equal(calls, 2);
  await voice.message({ state: 'failed', error: 'busy', message: 'Un participant parle déjà.' });
  assert.equal(mic.dataset.state, 'error');
  clearTimeout(local.hideTimer);
  // Both delayed grants resolve after refusal: both tracks are muted and stopped.
  pending.splice(0).forEach(entry => entry.resolve());
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.equal(streams.length, 2);
  assert.equal(streams[0].track.enabled, false);
  assert.equal(streams[0].track.stopped, true);
  assert.equal(streams[1].track.enabled, false);
  assert.equal(streams[1].track.stopped, true);
  // A stale server started message while in error is cancelled without leaving error state.
  player.sent.length = 0;
  await voice.message({ state: 'started', utterance: 'ghost', seq: 99 });
  assert.equal(mic.dataset.state, 'error');
  assert.deepEqual(player.sent, [{ type: 'voice', action: 'cancel' }]);
  // A denied permission after started cancels the server utterance cleanly.
  player.sent.length = 0;
  mic.click();
  const started = voice.message({ state: 'started', utterance: 'u3', seq: 3 });
  pending.shift().reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' }));
  await started;
  assert.equal(mic.dataset.state, 'error');
  assert.equal(local.textContent, 'Micro refusé.');
  assert.deepEqual(player.sent, [
    { type: 'voice', action: 'start', lang: 'fr' },
    { type: 'voice', action: 'cancel' },
  ]);
  clearTimeout(local.hideTimer);
  voice.dispose();
});

// Surtitres incrémentaux : les fragments partagés se réécrivent sous
// séquence + révision, les périmés sont ignorés et l'échec les retire.
test('partials update the shared supertitle in order and stale ones drop', async t => {
  stubCapture(t);
  const mic = fakeButton(), local = { textContent: '', hidden: true, dataset: {} }, supertitle = { textContent: '', hidden: true, dataset: {} };
  const player = { sent: [], send(message) { this.sent.push(message); }, sendFrame: () => true };
  const voice = attachVoice({ mic, local, supertitle, player, t: fr => fr, label: message => message });
  await voice.message({ state: 'partial', utterance: 'u9', seq: 5, rev: 1, speaker: 'Alex', text: '짧은' });
  // Le surtitre ne porte que la traduction : le nom de l'orateur reste dans
  // le protocole sans etre affiche.
  assert.equal(supertitle.textContent, '짧은');
  assert.equal(supertitle.hidden, false);
  await voice.message({ state: 'partial', utterance: 'u9', seq: 5, rev: 2, speaker: 'Alex', text: '짧은 문장' });
  assert.equal(supertitle.textContent, '짧은 문장');
  // Révision réordonnée ou séquence passée : l'affiché ne recule jamais.
  await voice.message({ state: 'partial', utterance: 'u9', seq: 5, rev: 2, speaker: 'Alex', text: 'stale' });
  await voice.message({ state: 'partial', utterance: 'u8', seq: 4, rev: 9, speaker: 'Alex', text: 'stale' });
  assert.equal(supertitle.textContent, '짧은 문장');
  // La prise échoue côté serveur : le surtitre partiel est retiré chez tous.
  await voice.message({ state: 'withdrawn', utterance: 'u9', seq: 5 });
  assert.equal(supertitle.hidden, true);
  // Un résultat fige le surtitre : les fragments de la même prise comme les
  // résultats plus anciens ne le remplacent plus.
  await voice.message({ state: 'result', utterance: 'u9', seq: 6, speaker: 'Minji', text: 'On se voit.' });
  assert.equal(supertitle.textContent, 'On se voit.');
  await voice.message({ state: 'partial', utterance: 'u9', seq: 6, rev: 4, speaker: 'Minji', text: 'stale' });
  await voice.message({ state: 'result', utterance: 'u9', seq: 6, speaker: 'Minji', text: 'stale' });
  await voice.message({ state: 'result', utterance: 'u7', seq: 5, speaker: 'Ghost', text: 'stale' });
  assert.equal(supertitle.textContent, 'On se voit.');
  // La prise suivante repart en partiels : le verrou 'final' est par
  // séquence, pas définitif.
  await voice.message({ state: 'partial', utterance: 'u10', seq: 7, rev: 1, speaker: 'Alex', text: '다시' });
  await voice.message({ state: 'partial', utterance: 'u10', seq: 7, rev: 2, speaker: 'Alex', text: '다시 들어' });
  assert.equal(supertitle.textContent, '다시 들어');
  // Le texte compris en direct reste réservé à l'orateur de la prise.
  await voice.message({ state: 'heard', utterance: 'someone-else', seq: 9, text: 'not mine' });
  assert.equal(local.hidden, true);
  voice.dispose();
});

// Une carte d'echec locale (no-speech, fournisseur, micro) s'efface seule
// apres RESULT_MS : jamais immediatement, jamais en emportant la
// transcription qui suit.
test('a failure card clears itself after RESULT_MS without eating the next transcript', async t => {
  stubCapture(t);
  t.mock.timers.enable({ apis: ['setTimeout'], now: 0 });
  const mic = fakeButton(), local = { textContent: '', hidden: true, dataset: {} }, supertitle = { textContent: '', hidden: true, dataset: {} };
  const player = { sent: [], send(message) { this.sent.push(message); }, sendFrame: () => true };
  const voice = attachVoice({ mic, local, supertitle, player, t: fr => fr, label: message => message });
  await mic.click();
  await voice.message({ state: 'failed', error: 'no-speech', message: 'Aucune parole détectée.' });
  assert.equal(mic.dataset.state, 'error');
  assert.equal(local.hidden, false);
  assert.equal(local.textContent, 'Aucune parole détectée.');
  // La carte ne disparait ni tout de suite ni avant sa fenêtre.
  t.mock.timers.tick(7999);
  assert.equal(local.hidden, false);
  t.mock.timers.tick(1);
  assert.equal(local.hidden, true);
  // La prise suivante affiche son texte compris pour sa fenêtre pleine :
  // le minuteur de l'echec precedent ne l'emporte pas.
  await mic.click();
  await voice.message({ state: 'started', utterance: 'u2', seq: 2 });
  t.mock.timers.tick(4000);
  await voice.message({ state: 'heard', utterance: 'u2', seq: 2, text: 'Bonjour.' });
  assert.equal(local.textContent, 'Bonjour.');
  t.mock.timers.tick(7999);
  assert.equal(local.hidden, false);
  t.mock.timers.tick(1);
  assert.equal(local.hidden, true);
  voice.dispose();
});
