import test from 'node:test';
import assert from 'node:assert/strict';
import { attachWebcam } from '../public/webcam.js';

const fakeElement = (tag = 'div', id = '') => {
  const listeners = {};
  const el = {
    tag, id, dataset: {}, attributes: {}, style: {},
    hidden: false, textContent: '', srcObject: null,
    parentElement: null,
    children: [],
    listeners,
    addEventListener(type, fn) { (listeners[type] ??= []).push(fn); },
    removeEventListener(type, fn) { listeners[type] = (listeners[type] ?? []).filter(f => f !== fn); },
    dispatch(type, event = {}) { for (const fn of [...(listeners[type] ?? [])]) fn(event); },
    setAttribute(name, val) { this.attributes[name] = val; },
    getAttribute(name) { return this.attributes[name]; },
    closest(sel) {
      if (sel.startsWith('#') && this.id === sel.slice(1)) return this;
      if (sel.startsWith('.') && this.className?.split(/\s+/).includes(sel.slice(1))) return this;
      if (this.tag === sel) return this;
      return null;
    },
    querySelector(sel) {
      if (sel.startsWith('#')) {
        const targetId = sel.slice(1);
        if (this.id === targetId) return this;
        for (const child of this.children) {
          if (child.id === targetId) return child;
          const found = child.querySelector?.(sel);
          if (found) return found;
        }
      }
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        if (this.className === cls) return this;
        for (const child of this.children) {
          if (child.className === cls) return child;
          const found = child.querySelector?.(sel);
          if (found) return found;
        }
      }
      return null;
    },
    querySelectorAll(sel) {
      const results = [];
      const walk = el => {
        for (const child of el.children) {
          if (sel.startsWith('.') && child.className?.split(/\s+/).includes(sel.slice(1))) results.push(child);
          if (sel.startsWith('#') && child.id === sel.slice(1)) results.push(child);
          walk(child);
        }
      };
      walk(this);
      return results;
    },
    getBoundingClientRect() { return { left: 0, top: 0, width: 220, height: 165 }; },
    setPointerCapture() {},
    click() { for (const fn of listeners.click ?? []) fn(); },
  };
  return el;
};

const createMockOverlay = () => {
  const stage = fakeElement('div', 'video-stage');
  stage.getBoundingClientRect = () => ({ left: 0, top: 0, width: 800, height: 600 });

  const overlay = fakeElement('div', 'webcam-overlay');
  overlay.parentElement = stage;

  const body = fakeElement('div');
  body.className = 'webcam-body';
  const remote = fakeElement('video', 'webcam-remote-video');
  const preview = fakeElement('video', 'webcam-self-preview');
  const placeholder = fakeElement('div', 'webcam-placeholder');
  const grip = fakeElement('span', 'webcam-resize');
  grip.className = 'webcam-resize-handle';
  grip.dataset.corner = 'se';
  const handleNW = fakeElement('span'); handleNW.className = 'webcam-resize-handle'; handleNW.dataset.corner = 'nw';
  const handleNE = fakeElement('span'); handleNE.className = 'webcam-resize-handle'; handleNE.dataset.corner = 'ne';
  const handleSW = fakeElement('span'); handleSW.className = 'webcam-resize-handle'; handleSW.dataset.corner = 'sw';

  body.children = [remote, preview, placeholder];
  overlay.children = [body, grip, handleNW, handleNE, handleSW];
  return { stage, overlay, body, remote, preview, placeholder, grip, handleNW, handleNE, handleSW };
};

class FakeRTCPeerConnection {
  static instances = [];
  constructor(config) {
    this.config = config;
    this.signalingState = 'stable';
    this.connectionState = 'new';
    this.senders = [];
    this.tracks = [];
    FakeRTCPeerConnection.instances.push(this);
  }
  addTrack(track, stream) {
    const sender = { track, stream };
    this.senders.push(sender);
    this.tracks.push(track);
    if (!this.negotiationQueued) {
      this.negotiationQueued = true;
      queueMicrotask(() => {
        this.negotiationQueued = false;
        if (this.connectionState !== 'closed') this.onnegotiationneeded?.();
      });
    }
    return sender;
  }
  getSenders() { return this.senders; }
  removeTrack(sender) {
    this.senders = this.senders.filter(s => s !== sender);
  }
  setLocalDescription(desc) {
    if (desc?.type === 'rollback') {
      this.signalingState = 'stable';
      return Promise.resolve();
    }
    if (this.signalingState === 'have-remote-offer') {
      this.localDescription = desc || { type: 'answer', sdp: 'fake-answer' };
      this.signalingState = 'stable';
    } else {
      this.localDescription = desc || { type: 'offer', sdp: 'fake-sdp' };
      this.signalingState = 'have-local-offer';
    }
    return Promise.resolve();
  }
  setRemoteDescription(desc) {
    this.remoteDescription = desc;
    this.signalingState = desc?.type === 'offer' ? 'have-remote-offer' : 'stable';
    return Promise.resolve();
  }
  addIceCandidate(cand) {
    this.addedCandidates = (this.addedCandidates || []);
    this.addedCandidates.push(cand);
    return Promise.resolve();
  }
  close() {
    this.connectionState = 'closed';
  }
}

test('webcam module manages camera activation, WebRTC signaling, status events and cleanup', async t => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedRTC = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');

  const tracks = [];
  const fakeStream = {
    getTracks: () => tracks,
  };

  const createTrack = () => {
    const track = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
    tracks.push(track);
    return track;
  };

  createTrack();

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: {
      mediaDevices: {
        getUserMedia: async (constraints) => {
          assert.equal(constraints.audio, false);
          assert.equal(typeof constraints.video, 'object');
          return fakeStream;
        },
      },
    },
  });
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;

  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
    if (savedRTC) Object.defineProperty(globalThis, 'RTCPeerConnection', savedRTC);
    else delete globalThis.RTCPeerConnection;
  });

  const toggle = fakeElement('button', 'webcam-toggle');
  const { stage, overlay, remote, preview, placeholder, grip } = createMockOverlay();
  const sent = [];
  const player = {
    memberId: 'mem-1234',
    send: (msg) => sent.push(msg),
  };
  const tFn = (fr, ko) => fr;
  const labelFn = (text) => text;

  const controller = attachWebcam({ toggle, overlay, player, t: tFn, label: labelFn });

  // 1. Initial state
  assert.equal(toggle.dataset.state, 'idle');
  assert.equal(toggle.attributes['aria-pressed'], 'false');

  // 2. Click to activate camera
  await toggle.click();
  assert.equal(toggle.dataset.state, 'active');
  assert.equal(toggle.attributes['aria-pressed'], 'true');
  assert.equal(preview.hidden, false);
  assert.equal(preview.srcObject, fakeStream);
  assert.equal(overlay.dataset.solo, 'true');

  // Status active was sent to room
  assert.ok(sent.some(msg => msg.type === 'webcam' && msg.action === 'status' && msg.active === true));

  // 3. Receive remote peer status
  await controller.message({
    action: 'status',
    from: 'peer-5678',
    name: 'Alice',
    active: true,
  });

  // 4. Remote track received
  const remoteTrack = { kind: 'video', stop() {} };
  const remoteStream = { id: 'rem-stream', getTracks: () => [remoteTrack] };
  const pc = FakeRTCPeerConnection.instances[0];
  assert.ok(pc);
  pc.ontrack({ streams: [remoteStream] });
  assert.equal(remote.srcObject, remoteStream);
  assert.equal(overlay.hidden, false);
  assert.equal(overlay.dataset.solo, 'false');

  // 5. Remote peer disconnects
  await controller.message({ action: 'peer-left', from: 'peer-5678' });
  assert.equal(remote.srcObject, null);
  assert.equal(overlay.dataset.solo, 'true');

  // 6. Toggle camera off
  await toggle.click();
  assert.equal(toggle.dataset.state, 'idle');
  assert.equal(tracks[0].stopped, true);
  assert.ok(sent.some(msg => msg.type === 'webcam' && msg.action === 'status' && msg.active === false));

  // 7. Disposal cleans up
  controller.dispose();
  assert.equal(toggle.dataset.state, 'idle');
  assert.equal(overlay.hidden, true);
});

test('webcam queues ICE candidates until remote description is set', async t => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedRTC = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');

  const tracks = [{ kind: 'video', stopped: false, stop() {} }];
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => tracks }) } },
  });
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;
  FakeRTCPeerConnection.instances = [];

  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
    if (savedRTC) Object.defineProperty(globalThis, 'RTCPeerConnection', savedRTC);
    else delete globalThis.RTCPeerConnection;
  });

  const toggle = fakeElement('button', 'webcam-toggle');
  const { overlay } = createMockOverlay();
  const player = { memberId: 'mem-1234', send() {} };
  const controller = attachWebcam({ toggle, overlay, player, t: fr => fr, label: l => l });

  // 1. Candidate arrives before remote description
  await controller.message({
    action: 'signal',
    from: 'peer-9999',
    signal: { candidate: { candidate: 'cand-early' } }
  });
  const pc = FakeRTCPeerConnection.instances[0];
  assert.ok(pc);
  // Candidate should NOT be added yet because remoteDescription is null
  assert.equal(pc.addedCandidates?.length ?? 0, 0);

  // 2. Offer arrives, setting remote description and draining queued candidates
  await controller.message({
    action: 'signal',
    from: 'peer-9999',
    signal: { description: { type: 'offer', sdp: 'remote-sdp' } }
  });
  assert.equal(pc.addedCandidates?.length, 1);
  assert.equal(pc.addedCandidates[0].candidate, 'cand-early');

  controller.dispose();
});

test('a late-joining peer triggers a fresh offer and a status re-announce', async t => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedRTC = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  FakeRTCPeerConnection.instances = [];

  const track = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
  const fakeStream = { getTracks: () => [track] };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { mediaDevices: { getUserMedia: async () => fakeStream } },
  });
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;

  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
    if (savedRTC) Object.defineProperty(globalThis, 'RTCPeerConnection', savedRTC);
    else delete globalThis.RTCPeerConnection;
  });

  const toggle = fakeElement('button', 'webcam-toggle');
  const { overlay } = createMockOverlay();
  const sent = [];
  const player = { memberId: 'mem-1234', send: msg => sent.push(msg) };
  const controller = attachWebcam({ toggle, overlay, player, t: fr => fr, label: l => l });

  // Without a local camera, a peer arrival sends nothing.
  await controller.message({ action: 'peer-joined', from: 'peer-0', name: 'Early' });
  assert.equal(sent.length, 0);

  // Camera on: announce runs once, and repeats only when the peer changes.
  await toggle.click();
  assert.equal(sent.filter(m => m.action === 'status' && m.active === true).length, 1);
  controller.announce();
  assert.equal(sent.filter(m => m.action === 'status').length, 1);

  sent.length = 0;
  const first = FakeRTCPeerConnection.instances[0];
  await controller.message({ action: 'peer-joined', from: 'peer-42', name: 'Bob' });
  await new Promise(resolve => setTimeout(resolve, 0));

  // The old connection is hung up, the new one carries the local tracks and
  // a single offer driven by onnegotiationneeded, and status is published again.
  const pc = FakeRTCPeerConnection.instances[1];
  assert.ok(pc);
  assert.equal(first.connectionState, 'closed');
  assert.deepEqual(pc.tracks, [track]);
  const offers = sent.filter(m => m.action === 'signal' && m.to === 'peer-42' && m.signal?.description);
  assert.equal(offers.length, 1);
  assert.equal(sent.filter(m => m.action === 'status' && m.active === true).length, 1);

  // The announcement was already sent for this peer: announce() is idempotent.
  controller.announce();
  assert.equal(sent.filter(m => m.action === 'status').length, 1);

  controller.dispose();
});

test('a peer announced in camera but never visible asks for a bounded renegotiation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Chaque relance arme la suivante : l'horloge avance d'un délai à la fois.
  const elapse = async ms => {
    for (let spent = 0; spent < ms; spent += 20) { t.mock.timers.tick(20); await new Promise(setImmediate); }
  };
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedRTC = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  FakeRTCPeerConnection.instances = [];

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [] }) } },
  });
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;

  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
    if (savedRTC) Object.defineProperty(globalThis, 'RTCPeerConnection', savedRTC);
    else delete globalThis.RTCPeerConnection;
  });

  const toggle = fakeElement('button', 'webcam-toggle');
  const { overlay, placeholder } = createMockOverlay();
  const sent = [];
  const player = { memberId: 'mem-1234', send: msg => sent.push(msg) };
  // Bornes injectées : la garde se vérifie en quelques pas d'horloge.
  const controller = attachWebcam({ toggle, overlay, player, t: fr => fr, label: l => l,
    timing: { retryMs: 20, retries: 2 } });

  // Le pair déclare sa caméra : la vignette attend son image — c'est très
  // exactement le « chargement de la caméra » qui ne se résolvait jamais.
  await controller.message({ action: 'status', from: 'peer-77', name: 'Bob', active: true });
  assert.equal(placeholder.textContent, 'En attente de la caméra…');

  // Sans caméra locale, la garde redemande une négociation au pair, deux fois
  // puis s'arrête : jamais de boucle, même si le pair reste muet.
  await elapse(120);
  assert.equal(sent.filter(m => m.action === 'renegotiate').length, 2);
  await elapse(100);
  assert.equal(sent.filter(m => m.action === 'renegotiate').length, 2);

  // L'image finit par arriver : la garde se tait définitivement.
  await controller.message({ action: 'signal', from: 'peer-77', signal: { description: { type: 'offer', sdp: 'remote' } } });
  const pc = FakeRTCPeerConnection.instances[0];
  assert.ok(pc, 'la signalisation du pair ouvre une connexion');
  pc.ontrack({ streams: [{ getTracks: () => [{ kind: 'video' }] }] });
  assert.notEqual(placeholder.textContent, 'En attente de la caméra…');
  await elapse(120);
  assert.equal(sent.filter(m => m.action === 'renegotiate').length, 2);

  controller.dispose();
});

test('a renegotiation request from the peer makes the camera side offer again', async t => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedRTC = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  FakeRTCPeerConnection.instances = [];

  const track = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } },
  });
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;

  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
    if (savedRTC) Object.defineProperty(globalThis, 'RTCPeerConnection', savedRTC);
    else delete globalThis.RTCPeerConnection;
  });

  const toggle = fakeElement('button', 'webcam-toggle');
  const { overlay } = createMockOverlay();
  const sent = [];
  const player = { memberId: 'mem-1234', send: msg => sent.push(msg) };
  const controller = attachWebcam({ toggle, overlay, player, t: fr => fr, label: l => l });

  await toggle.click();
  const first = FakeRTCPeerConnection.instances[0];
  assert.ok(first);
  sent.length = 0;

  // Le pair réclame une négociation : la session est refaite et l'offre repart,
  // adressée au nouveau memberId du pair.
  await controller.message({ action: 'renegotiate', from: 'peer-88', name: 'Bob' });
  await new Promise(resolve => setTimeout(resolve, 0));
  const second = FakeRTCPeerConnection.instances[1];
  assert.ok(second, 'une nouvelle connexion est construite');
  assert.equal(first.connectionState, 'closed');
  assert.deepEqual(second.tracks, [track]);
  const offers = sent.filter(m => m.action === 'signal' && m.to === 'peer-88' && m.signal?.description);
  assert.equal(offers.length, 1);

  controller.dispose();
});

test('webcam uses welcome iceServers, falls back to MediaStream on empty streams, caches drag bounds and disposes all listeners', async t => {
  const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const savedRTC = Object.getOwnPropertyDescriptor(globalThis, 'RTCPeerConnection');
  const savedMS = Object.getOwnPropertyDescriptor(globalThis, 'MediaStream');
  FakeRTCPeerConnection.instances = [];

  class FakeMediaStream {
    constructor(tracks) { this.tracks = tracks; }
  }
  const track = { kind: 'video', stopped: false, stop() { this.stopped = true; } };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true, writable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track] }) } },
  });
  globalThis.RTCPeerConnection = FakeRTCPeerConnection;
  globalThis.MediaStream = FakeMediaStream;

  t.after(() => {
    if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
    else delete globalThis.navigator;
    if (savedRTC) Object.defineProperty(globalThis, 'RTCPeerConnection', savedRTC);
    else delete globalThis.RTCPeerConnection;
    if (savedMS) Object.defineProperty(globalThis, 'MediaStream', savedMS);
    else delete globalThis.MediaStream;
  });

  const toggle = fakeElement('button', 'webcam-toggle');
  const { stage, overlay, remote, grip, handleNW, handleNE, handleSW } = createMockOverlay();
  const header = fakeElement('div'); header.className = 'webcam-header';
  const minimize = fakeElement('button', 'webcam-minimize');
  const close = fakeElement('button', 'webcam-close');
  overlay.children.push(header, minimize, close);

  let stageRectReads = 0;
  stage.getBoundingClientRect = () => { stageRectReads++; return { left: 0, top: 0, width: 800, height: 600 }; };

  const customIce = [{ urls: 'turn:turn.example.com:3478', username: 'u', credential: 'p' }];
  const player = { memberId: 'mem-1', send() {} };
  const controller = attachWebcam({
    toggle, overlay, player, t: fr => fr, label: l => l,
    welcome: { webcam: { enabled: true, iceServers: customIce } },
  });

  // Header must not carry a duplicate beginDrag listener.
  assert.equal(header.listeners.pointerdown?.length ?? 0, 0);
  assert.equal(overlay.listeners.pointerdown?.length, 1);

  // Drag reads stage bounds once at pointerdown and reuses them across pointermove.
  overlay.dispatch('pointerdown', { target: overlay, clientX: 20, clientY: 20, pointerId: 1, preventDefault() {} });
  assert.equal(stageRectReads, 1);
  for (let i = 1; i <= 5; i++) overlay.dispatch('pointermove', { clientX: 20 + i * 10, clientY: 20 + i * 5 });
  assert.equal(stageRectReads, 1);
  // The overlay follows the pointer by the offset it was grabbed at.
  assert.deepEqual([overlay.style.left, overlay.style.top], ['50px', '25px']);
  overlay.dispatch('pointerup', {});

  // Configured ICE servers are passed to RTCPeerConnection, and ontrack falls back to new MediaStream([track]).
  await toggle.click();
  const pc = FakeRTCPeerConnection.instances[0];
  assert.deepEqual(pc.config.iceServers, customIce);
  const remoteTrack = { kind: 'video', stop() {} };
  pc.ontrack({ streams: [], track: remoteTrack });
  assert.ok(remote.srcObject instanceof FakeMediaStream);
  assert.deepEqual(remote.srcObject.tracks, [remoteTrack]);

  // dispose() removes listeners from toggle, overlay, all four resize handles, minimize and close.
  controller.dispose();
  assert.equal(toggle.listeners.click?.length ?? 0, 0);
  assert.equal(overlay.listeners.pointerdown?.length ?? 0, 0);
  for (const h of [grip, handleNW, handleNE, handleSW]) {
    assert.equal(h.listeners.pointerdown?.length ?? 0, 0);
  }
  assert.equal(minimize.listeners.click?.length ?? 0, 0);
  assert.equal(close.listeners.click?.length ?? 0, 0);
});
