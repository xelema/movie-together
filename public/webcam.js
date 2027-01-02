// Visio en face-à-face : la caméra se demande au premier appui, jamais à
// l'entrée de la séance, et la signalisation WebRTC passe par le relais de la
// séance. Le flux reste pair-à-pair : le serveur ne voit que des messages
// JSON. Aucun son n'est capturé (audio: false) pour préserver la fidélité du
// film, et chaque piste est arrêtée proprement pour que le voyant s'éteigne.
import { getUserMedia } from './media-permission.js';
import { isTv } from './device.js';

const DEFAULT_ICE_SERVERS = [
  { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
];
const STATE_NAMES = {
  idle: 'Activer la caméra',
  starting: 'Activation de la caméra…',
  active: 'Couper la caméra',
  error: 'Caméra indisponible sur cet appareil.',
};
const MIN_W = 140, MIN_H = 105, MAX_W = 480, MAX_H = 360;

// A TV decodes one video at a time: `tv` shows who has a camera on, never its picture.
export function attachWebcam({ toggle, overlay, player, t, label, onEvent, timing, iceServers, welcome, tv = isTv() }) {
  const stage = overlay.parentElement;
  const body = overlay.querySelector('.webcam-body') || overlay;
  let remote = overlay.querySelector('#webcam-remote-video');
  let preview = overlay.querySelector('#webcam-self-preview');
  const placeholder = overlay.querySelector('#webcam-placeholder');
  const peerName = overlay.querySelector('#webcam-peer');
  const dot = overlay.querySelector('#webcam-status');
  const minimize = overlay.querySelector('#webcam-minimize');
  const close = overlay.querySelector('#webcam-close');
  const grip = overlay.querySelector('#webcam-resize');

  const ensureRemote = () => {
    if (!remote && typeof document !== 'undefined') {
      remote = document.createElement('video');
      remote.id = 'webcam-remote-video';
      remote.autoplay = true;
      remote.playsInline = true;
      remote.muted = true;
      body.prepend(remote);
    }
    return remote;
  };
  const ensurePreview = () => {
    if (!preview && typeof document !== 'undefined') {
      preview = document.createElement('video');
      preview.id = 'webcam-self-preview';
      preview.autoplay = true;
      preview.playsInline = true;
      preview.muted = true;
      body.append(preview);
    }
    return preview;
  };

  let state = 'idle', stream = null, pc = null, peerId = null, disposed = false;
  let makingOffer = false, ignoreOffer = false, dismissed = false, peerActive = false;
  let peerLabel = '';
  let note = '', noteTimer = null, savedHeight = '', announcedFor = null;
  let pendingCandidates = [];
  let customIceServers = Array.isArray(iceServers) && iceServers.length
    ? iceServers
    : (Array.isArray(welcome?.webcam?.iceServers) && welcome.webcam.iceServers.length ? welcome.webcam.iceServers : null);
  const resolveIceServers = () => {
    const configured = customIceServers ?? player?.webcam?.iceServers ?? player?.iceServers;
    return Array.isArray(configured) && configured.length ? configured : DEFAULT_ICE_SERVERS;
  };
  // Bornes de la garde de négociation : la reprise est bornée, jamais une boucle.
  const retryMs = timing?.retryMs ?? 6000, maxRetries = timing?.retries ?? 3;
  let retryTimer = null, attempts = 0;
  // Télémétrie : compteurs de signalisation et transitions, jamais le contenu
  // des SDP ou des candidats ICE — types et états uniquement.
  let tapAt = 0;
  const sig = { negotiations: 0, candidates: 0, candidatesRx: 0, restarts: 0 };
  const emit = fields => { try { onEvent?.('webcam', fields); } catch { } };
  const emitSignal = () => emit({
    conn: pc?.connectionState, peers: peerId ? 1 : 0, negotiations: sig.negotiations,
    candidates: sig.candidates + sig.candidatesRx, queued: pendingCandidates.length, restarts: sig.restarts,
  });
  // Lecture périodique des compteurs RTP tant qu'une connexion existe.
  const rtcPoll = async () => {
    const conn = pc;
    if (!conn || conn.connectionState === 'closed' || disposed || !conn.getStats) return;
    try {
      const stats = await conn.getStats();
      let pair, inbound, outbound;
      const candidates = {};
      stats.forEach(r => {
        if (r.type === 'local-candidate' || r.type === 'remote-candidate') candidates[r.id] = r;
        else if (r.type === 'candidate-pair' && (r.selected || (!pair && r.state === 'succeeded' && r.nominated))) pair = r;
        else if (r.type === 'inbound-rtp' && (r.kind ?? r.mediaType) === 'video') inbound = r;
        else if (r.type === 'outbound-rtp' && (r.kind ?? r.mediaType) === 'video') outbound = r;
      });
      const local = candidates[pair?.localCandidateId], distant = candidates[pair?.remoteCandidateId];
      onEvent?.('rtc', {
        conn: conn.connectionState, ice: conn.iceConnectionState, iceGather: conn.iceGatheringState, signaling: conn.signalingState,
        pair: pair ? { local: local?.candidateType, remote: distant?.candidateType, protocol: local?.protocol,
          rtt: Number.isFinite(pair.currentRoundTripTime) ? Math.round(pair.currentRoundTripTime * 1000) : undefined,
          outBitrate: pair.availableOutgoingBitrate } : undefined,
        in: inbound ? { bytes: inbound.bytesReceived, packets: inbound.packetsReceived, lost: inbound.packetsLost,
          jitter: inbound.jitter, frames: inbound.framesReceived, framesDecoded: inbound.framesDecoded, fps: inbound.framesPerSecond,
          w: inbound.frameWidth, h: inbound.frameHeight, freeze: inbound.freezeCount,
          freezeMs: Number.isFinite(inbound.totalFreezesDuration) ? Math.round(inbound.totalFreezesDuration * 1000) : undefined } : undefined,
        out: outbound ? { bytes: outbound.bytesSent, packets: outbound.packetsSent, nack: outbound.nackCount, pli: outbound.pliCount,
          retransmitted: outbound.retransmittedPacketsSent, frames: outbound.framesEncoded, fps: outbound.framesPerSecond,
          w: outbound.frameWidth, h: outbound.frameHeight, qlim: outbound.qualityLimitationReason } : undefined,
      });
    } catch { }
  };
  const rtcTimer = setInterval(rtcPoll, 5000);
  // Sous Node un minuteur oublié retiendrait le process ; unref est absent
  // des navigateurs où la page vit de toute façon jusqu'à son déchargement.
  rtcTimer.unref?.();

  const setState = (next, err) => {
    const changed = next !== state;
    state = next;
    if (changed) emit({ state: next, err, ms: (next === 'active' || next === 'error') && tapAt ? Math.round(performance.now() - tapAt) : undefined });
    toggle.dataset.state = next;
    toggle.setAttribute('aria-pressed', String(next === 'active'));
    toggle.setAttribute('aria-label', label(STATE_NAMES[next] ?? STATE_NAMES.idle));
  };
  const render = () => {
    const live = Boolean(remote?.srcObject);
    if (dot) dot.dataset.live = String(live);
    placeholder.textContent = live ? '' : note || (!peerActive ? '' : tv ? peerLabel : label('En attente de la caméra…'));
    if (tv) overlay.dataset.tv = '';
    overlay.hidden = dismissed || (!live && !stream && !placeholder.textContent);
    // When remote is not live but local camera is active, enlarge local preview to fill overlay
    const solo = Boolean(stream && !live);
    overlay.dataset.solo = String(solo);
    if (preview) preview.hidden = !stream;
  };
  // Les erreurs locales s'effacent seules : le bouton repasse au repos et la
  // vignette disparaît si rien d'autre ne la maintient.
  const say = (text, ms = 6000) => {
    note = text;
    render();
    clearTimeout(noteTimer);
    noteTimer = setTimeout(() => { note = ''; if (state === 'error') setState('idle'); render(); }, ms);
  };
  const send = payload => player.send({ type: 'webcam', ...payload });
  // L'annonce repart dès que la socket ou le pair change : une reconnexion ou
  // une arrivée tardive republie l'état, sans spammer à chaque état reçu.
  const announce = () => {
    const key = `${player.memberId}|${peerId}`;
    if (!stream || announcedFor === key) return;
    announcedFor = key;
    send({ action: 'status', active: true });
  };
  // Négociation dite « parfaite » : le pair le moins poli ignore une offre qui
  // entre en collision avec la sienne, l'autre fait machine arrière. Les
  // memberId sont des UUID : l'ordre arbitraire suffit à départager deux pairs.
  const polite = () => String(player.memberId) < String(peerId);
  const connect = () => {
    if (pc) return pc;
    const conn = new RTCPeerConnection({ iceServers: resolveIceServers() });
    pc = conn;
    conn.onnegotiationneeded = async () => {
      if (conn !== pc || makingOffer || conn.signalingState !== 'stable') return;
      try {
        makingOffer = true;
        await conn.setLocalDescription();
        if (conn !== pc) return;
        sig.negotiations++;
        send({ action: 'signal', to: peerId ?? undefined, signal: { description: conn.localDescription } });
        emitSignal();
      } catch { /* interrupted negotiation will retry on the next track or peer change */ }
      finally { if (conn === pc) makingOffer = false; }
    };
    conn.onicecandidate = ({ candidate }) => {
      if (conn !== pc || !candidate) return;
      sig.candidates++;
      send({ action: 'signal', to: peerId ?? undefined, signal: { candidate } });
      emitSignal();
    };
    conn.ontrack = event => {
      if (conn !== pc) return;
      const v = ensureRemote();
      v.srcObject = event.streams?.[0] || (event.track ? new MediaStream([event.track]) : null);
      dismissed = false;
      stopWatch();
      render();
    };
    conn.onconnectionstatechange = () => {
      if (conn !== pc) return;
      if (conn.connectionState === 'failed') {
        try { conn.restartIce?.(); sig.restarts++; } catch {}
      } else if (conn.connectionState === 'closed' && remote) {
        remote.srcObject = null; render();
      }
      emitSignal();
    };
    return conn;
  };
  const resetRemote = reconnect => {
    peerActive = false; peerId = null;
    stopWatch();
    if (peerName) peerName.textContent = '';
    if (remote) {
      remote.srcObject = null;
      remote.remove?.();
      remote = null;
    }
    ignoreOffer = false;
    makingOffer = false;
    pendingCandidates = [];
    try { pc?.close(); } catch {}
    pc = null;
    // La caméra locale survit à une reconnexion : la session neuve reçoit les
    // pistes et repart sur une négociation propre.
    if (reconnect && stream) {
      const conn = connect();
      for (const track of stream.getTracks()) conn.addTrack(track, stream);
    }
    render();
  };
  // Rebuild the peer connection with local tracks and let onnegotiationneeded emit a single offer.
  const renegotiate = async () => {
    ignoreOffer = false;
    makingOffer = false;
    pendingCandidates = [];
    try { pc?.close(); } catch {}
    pc = null;
    if (!stream) return false;
    const conn = connect();
    for (const track of stream.getTracks()) conn.addTrack(track, stream);
    announce();
    return true;
  };
  // Un pair annoncé en caméra dont l'image n'arrive pas laisse la vignette sur
  // « En attente de la caméra… » indéfiniment : une offre perdue, une réponse
  // routée vers un socket remplacé ou une collision de négociation ne se
  // rattrapent jamais seules. La garde observe l'état — pair actif, aucune
  // image — et redemande une négociation, un nombre de fois borné, en laissant
  // la trace de chaque tentative dans la télémétrie.
  const stopWatch = () => { clearTimeout(retryTimer); retryTimer = null; attempts = 0; };
  const watchPeer = () => {
    clearTimeout(retryTimer);
    attempts = 0;
    const tick = () => {
      retryTimer = null;
      if (disposed || !peerActive || remote?.srcObject) return;
      if (attempts >= maxRetries) { emit({ recovery: 'renegotiate-exhausted', peers: peerId ? 1 : 0 }); return; }
      attempts++;
      emit({ recovery: 'renegotiate', attempts, hasStream: !!stream });
      if (stream) renegotiate(); else if (peerId) send({ action: 'renegotiate' });
      retryTimer = setTimeout(tick, retryMs);
    };
    retryTimer = setTimeout(tick, retryMs);
  };
  const message = async event => {
    // Déconnexion de la séance : le distant est parti, on raccroche sans
    // toucher à la caméra locale.
    if (!event) return resetRemote(true);
    if (Array.isArray(event.webcam?.iceServers) && event.webcam.iceServers.length) {
      customIceServers = event.webcam.iceServers;
    }
    if (tv) {
      if (event.action === 'status') { peerActive = !!event.active; peerLabel = event.name ?? ''; dismissed = false; render(); }
      if (event.action === 'peer-left') { peerActive = false; render(); }
      return;
    }
    if (event.action === 'signal') {
      peerId = event.from;
      if (peerName && event.name) peerName.textContent = event.name;
      const conn = connect();
      const signal = event.signal ?? {};
      try {
        if (signal.description) {
          const collision = signal.description.type === 'offer' && (makingOffer || conn.signalingState !== 'stable');
          ignoreOffer = !polite() && collision;
          if (ignoreOffer) return;
          // Le poli recule explicitement avant d'accepter l'offre : sans ce
          // retour en arrière, une offre qui entre en collision avec la sienne
          // est refusée et les deux pairs restent sur « En attente de la
          // caméra… » sans jamais se rattraper.
          if (collision && conn.signalingState !== 'stable') {
            try { await conn.setLocalDescription({ type: 'rollback' }); } catch { }
          }
          await conn.setRemoteDescription(signal.description);
          if (signal.description.type === 'offer') {
            await conn.setLocalDescription();
            sig.negotiations++;
            send({ action: 'signal', to: peerId, signal: { description: conn.localDescription } });
          }
          emitSignal();
          while (pendingCandidates.length) {
            const cand = pendingCandidates.shift();
            try { await conn.addIceCandidate(cand); } catch {}
          }
        } else if (signal.candidate) {
          sig.candidatesRx++;
          if (!conn.remoteDescription) {
            pendingCandidates.push(signal.candidate);
          } else {
            try { await conn.addIceCandidate(signal.candidate); }
            catch (error) { if (!ignoreOffer) throw error; }
          }
          emitSignal();
        }
      } catch { /* signalisation périmée ou malformée : ignorée */ }
      return;
    }
    if (event.action === 'status') {
      peerId = event.from;
      if (peerName && event.name) peerName.textContent = event.name;
      peerActive = !!event.active;
      if (!peerActive && remote) {
        remote.srcObject = null;
        remote.remove?.();
        remote = null;
      }
      dismissed = false;
      // Le pair déclare sa caméra : l'image est surveillée, et redemandée si
      // elle ne vient pas. Le silence n'est jamais interprété comme un accord.
      if (peerActive) watchPeer(); else stopWatch();
      if (peerActive && stream) {
        const conn = connect();
        const senders = conn.getSenders?.() ?? [];
        for (const track of stream.getTracks()) {
          if (!senders.some(s => s.track === track)) conn.addTrack(track, stream);
        }
      }
      render();
      return;
    }
    // Un pair arrive après nous : la caméra locale repart sur une session
    // WebRTC propre, refait l'offre et republie son état.
    if (event.action === 'peer-joined') {
      peerId = event.from;
      if (peerName && event.name) peerName.textContent = event.name;
      if (stream) await renegotiate();
      return;
    }
    // Un pair réclame une négociation : on refait l'offre, c'est le seul camp
    // qui détient peut-être la caméra — l'autre ne peut que la demander.
    if (event.action === 'renegotiate') {
      if (event.from) peerId = event.from;
      if (peerName && event.name) peerName.textContent = event.name;
      if (stream) await renegotiate();
      return;
    }
    // One of the two came back on its seat after a cut. The picture does not go through the
    // server and may never have stopped: only a dead link is made again.
    if (event.action === 'peer-resumed' || event.action === 'resumed') {
      if (event.from) peerId = event.from;
      // Switched on or off during the cut, the camera was announced to nobody.
      if (event.action === 'resumed') { announcedFor = `${player.memberId}|${peerId}`; send({ action: 'status', active: !!stream }); }
      if (pc && !['failed', 'disconnected', 'closed'].includes(pc.connectionState)) return;
      if (stream) await renegotiate(); else if (peerActive) watchPeer();
      return;
    }
    if (event.action === 'peer-left') resetRemote(false);
  };
  const stopCamera = (notify = true) => {
    if (stream) for (const track of stream.getTracks()) track.stop();
    stream = null;
    if (preview) {
      preview.srcObject = null;
      preview.remove?.();
      preview = null;
    }
    try { if (pc) for (const sender of pc.getSenders()) if (sender.track) pc.removeTrack(sender); } catch {}
    if (notify) { announcedFor = null; send({ action: 'status', active: false }); }
    setState('idle');
    render();
  };
  const tap = async () => {
    if (state === 'starting') return;
    if (state === 'active') return stopCamera();
    setState('starting');
    tapAt = performance.now();
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('caméra absente');
      // La demande passe par le module : une invite de permission ne doit jamais
      // s'ouvrir pendant que la page est en plein écran, la rentrée se raconte
      // dans la télémétrie de la vignette (recovery : permission-*).
      const granted = await getUserMedia('camera', {
        video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { max: 30 } }, audio: false },
      (reason, detail) => emit({ recovery: reason, detail: String(detail ?? '').slice(0, 60) }));
      // Une permission résolue après un second geste ou le démontage produirait
      // un flux orphelin encore actif : il est arrêté plutôt qu'adopté.
      if (disposed || state !== 'starting') { granted.getTracks().forEach(track => track.stop()); return; }
      stream = granted;
      const prev = ensurePreview();
      prev.srcObject = stream;
      const conn = connect();
      for (const track of stream.getTracks()) conn.addTrack(track, stream);
      announce();
      setState('active');
      render();
    } catch (error) {
      setState('error', error?.name);
      say(label('Caméra indisponible sur cet appareil.'));
    }
  };
  // Déplacement borné à la scène : la vignette ne peut jamais sortir de
  // l'écran, en lecture normale comme en plein écran.
  const beginDrag = event => {
    if (event.target.closest?.('.webcam-resize-handle') || event.target.closest?.('#webcam-resize') || event.target.closest?.('button')) return;
    event.preventDefault();
    const rect = overlay.getBoundingClientRect(), bounds = stage.getBoundingClientRect();
    overlay.style.left = `${rect.left - bounds.left}px`;
    overlay.style.top = `${rect.top - bounds.top}px`;
    overlay.style.right = 'auto';
    const dx = event.clientX - rect.left, dy = event.clientY - rect.top;
    overlay.setPointerCapture(event.pointerId);
    const move = e => {
      const x = Math.max(0, Math.min(e.clientX - bounds.left - dx, bounds.width - rect.width));
      const y = Math.max(0, Math.min(e.clientY - bounds.top - dy, bounds.height - rect.height));
      overlay.style.left = `${x}px`;
      overlay.style.top = `${y}px`;
    };
    const end = () => {
      overlay.removeEventListener('pointermove', move);
      overlay.removeEventListener('pointerup', end);
      overlay.removeEventListener('pointercancel', end);
    };
    overlay.addEventListener('pointermove', move);
    overlay.addEventListener('pointerup', end);
    overlay.addEventListener('pointercancel', end);
  };
  overlay.addEventListener('pointerdown', beginDrag);
  const handles = overlay.querySelectorAll ? overlay.querySelectorAll('.webcam-resize-handle') : [];
  const resizeHandles = handles.length ? handles : (grip ? [grip] : []);
  const beginResize = event => {
    event.preventDefault();
    event.stopPropagation();
    const handle = event.currentTarget;
    const corner = handle.dataset.corner || 'se';
    const rect = overlay.getBoundingClientRect();
    const box = stage.getBoundingClientRect();
    handle.setPointerCapture(event.pointerId);

    const move = e => {
      let w = rect.width;
      let left = rect.left - box.left;
      let top = rect.top - box.top;

      if (corner === 'se') {
        const maxW = Math.min(MAX_W, box.width - left);
        const maxH = box.height - top;
        w = Math.max(MIN_W, Math.min(e.clientX - rect.left, maxW));
        let h = Math.round(w * 3 / 4);
        if (h > maxH) { h = maxH; w = Math.round(h * 4 / 3); }
        overlay.style.width = `${w}px`;
        overlay.style.height = `${h}px`;
      } else if (corner === 'sw') {
        const maxW = Math.min(MAX_W, rect.right - box.left);
        const maxH = box.height - top;
        w = Math.max(MIN_W, Math.min(rect.right - e.clientX, maxW));
        let h = Math.round(w * 3 / 4);
        if (h > maxH) { h = maxH; w = Math.round(h * 4 / 3); }
        overlay.style.width = `${w}px`;
        overlay.style.height = `${h}px`;
        overlay.style.left = `${rect.right - box.left - w}px`;
        overlay.style.right = 'auto';
      } else if (corner === 'ne') {
        const maxW = Math.min(MAX_W, box.width - left);
        const maxH = rect.bottom - box.top;
        w = Math.max(MIN_W, Math.min(e.clientX - rect.left, maxW));
        let h = Math.round(w * 3 / 4);
        if (h > maxH) { h = maxH; w = Math.round(h * 4 / 3); }
        overlay.style.width = `${w}px`;
        overlay.style.height = `${h}px`;
        overlay.style.top = `${rect.bottom - box.top - h}px`;
        overlay.style.bottom = 'auto';
      } else if (corner === 'nw') {
        const maxW = Math.min(MAX_W, rect.right - box.left);
        const maxH = rect.bottom - box.top;
        w = Math.max(MIN_W, Math.min(rect.right - e.clientX, maxW));
        let h = Math.round(w * 3 / 4);
        if (h > maxH) { h = maxH; w = Math.round(h * 4 / 3); }
        overlay.style.width = `${w}px`;
        overlay.style.height = `${h}px`;
        overlay.style.left = `${rect.right - box.left - w}px`;
        overlay.style.top = `${rect.bottom - box.top - h}px`;
        overlay.style.right = 'auto';
        overlay.style.bottom = 'auto';
      }
    };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', end);
      handle.removeEventListener('pointercancel', end);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', end);
    handle.addEventListener('pointercancel', end);
  };
  for (const h of resizeHandles) {
    h.addEventListener('pointerdown', beginResize);
  }
  const onMinimize = () => {
    const minimized = overlay.dataset.minimized === 'true';
    overlay.dataset.minimized = String(!minimized);
    if (minimized) overlay.style.height = savedHeight;
    else { savedHeight = overlay.style.height; overlay.style.height = 'auto'; }
    minimize.setAttribute('aria-label', label(minimized ? 'Réduire' : 'Agrandir'));
  };
  const onClose = () => { dismissed = true; render(); };
  minimize?.addEventListener('click', onMinimize);
  close?.addEventListener('click', onClose);
  toggle.addEventListener('click', tap);
  const rename = () => {
    setState(state);
    minimize?.setAttribute('aria-label', label(overlay.dataset.minimized === 'true' ? 'Agrandir' : 'Réduire'));
    close?.setAttribute('aria-label', label('Fermer'));
    render();
  };
  rename();
  return {
    message,
    announce,
    rename,
    dispose() {
      disposed = true;
      clearInterval(rtcTimer);
      clearTimeout(retryTimer);
      toggle.removeEventListener('click', tap);
      overlay.removeEventListener('pointerdown', beginDrag);
      for (const h of resizeHandles) h.removeEventListener('pointerdown', beginResize);
      minimize?.removeEventListener('click', onMinimize);
      close?.removeEventListener('click', onClose);
      clearTimeout(noteTimer);
      stopCamera(false);
      try { pc?.close(); } catch {}
      pc = null;
      if (remote) {
        remote.srcObject = null;
        remote.remove?.();
        remote = null;
      }
      toggle.dataset.state = 'idle';
      overlay.hidden = true;
    },
  };
}
