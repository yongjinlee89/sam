"use strict";

// === 음성 채팅 (WebRTC 메시) ===============================================
// 방당 사람은 최대 5명이라 P2P 풀메시로 충분하다 (각자 최대 4연결). 서버는
// offer/answer/ICE 만 중계하고 오디오는 건드리지 않는다.
//
// 연결 규칙: 새로 들어온 쪽이 기존 참가자 전원에게 offer 를 보내고, 기존
// 참가자는 answer 만 한다. 서버가 voice:join 을 순차 처리하므로 이 규칙만으로
// 양쪽이 동시에 offer 를 던지는 상황(glare)이 생기지 않는다.
//
// 마이크는 보안 컨텍스트(HTTPS 또는 localhost)에서만 열린다. 같은 Wi-Fi에서
// http://192.168.x.x:3000 으로 접속하면 브라우저가 getUserMedia 자체를 막으므로,
// 그 경우에는 이유와 해결책(start.ps1 의 Cloudflare 터널 / 배포 URL)을 안내한다.

(function () {
const state = window.SAM;

const V = {
  active: false,        // 음성 참가 중인가
  connecting: false,
  muted: false,         // 내 마이크 끔
  deafened: false,      // 상대 소리 전부 끔
  localStream: null,
  peers: new Map(),     // playerId → { pc, audio, stream, candidateQueue, level }
  iceServers: [{ urls: ["stun:stun.l.google.com:19302"] }],
  levels: new Map(),    // playerId → 0..1 최근 음량 (말하는 중 표시)
  myLevel: 0,
  error: null,
  audioCtx: null,
  meterTimer: null,
};
state.voice = V;

// --- 지원 여부 -------------------------------------------------------------
// 왜 안 되는지를 문자열로 돌려준다 (null = 사용 가능). UI 가 그대로 노출한다.
function unsupportedReason() {
  if (!window.RTCPeerConnection) return "이 브라우저는 WebRTC 를 지원하지 않습니다";
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    if (!window.isSecureContext) {
      return "마이크는 HTTPS 에서만 열립니다 — start.ps1 이 만들어 주는 "
        + "Cloudflare 터널 주소(https://…trycloudflare.com)나 배포된 https 주소로 접속하세요";
    }
    return "이 브라우저에서 마이크를 사용할 수 없습니다";
  }
  if (!window.isSecureContext) {
    return "마이크는 HTTPS 에서만 열립니다 — 터널/배포 주소(https://…)로 접속하세요";
  }
  return null;
}
V.unsupportedReason = unsupportedReason;

function notify(msg, bad) {
  if (state.toast) state.toast(msg, bad);
}

function refresh() {
  if (state.renderVoice) state.renderVoice();
}

// --- 참가 / 나가기 ---------------------------------------------------------
V.join = async function join() {
  if (V.active || V.connecting) return;
  const reason = unsupportedReason();
  if (reason) { V.error = reason; notify(reason, true); refresh(); return; }

  V.connecting = true;
  V.error = null;
  refresh();
  try {
    // 에코 제거를 켜지 않으면 스피커로 나간 상대 목소리가 다시 마이크로 들어가
    // 하울링이 난다 (전원이 이어폰을 쓴다는 보장이 없다).
    V.localStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: false,
    });
  } catch (e) {
    V.connecting = false;
    V.error = e && e.name === "NotAllowedError"
      ? "마이크 권한이 거부되었습니다 (주소창의 자물쇠 아이콘에서 허용)"
      : "마이크를 열 수 없습니다: " + (e && e.name ? e.name : e);
    notify(V.error, true);
    refresh();
    return;
  }

  state.socket.emit("voice:join", {}, (res) => {
    V.connecting = false;
    if (!res || !res.ok) {
      stopLocalStream();
      V.error = (res && res.msg) || "음성 참가에 실패했습니다";
      notify(V.error, true);
      refresh();
      return;
    }
    V.active = true;
    V.muted = false;
    if (res.iceServers && res.iceServers.length) V.iceServers = res.iceServers;
    startMeters();
    // 기존 참가자 전원에게 내가 offer 를 건다.
    for (const p of res.peers || []) connectTo(p.id, true);
    notify(res.peers && res.peers.length
      ? `음성 참가 (${res.peers.length}명과 연결 중)`
      : "음성 참가 — 아직 혼자입니다");
    refresh();
  });
};

V.leave = function leave() {
  if (!V.active) return;
  state.socket.emit("voice:leave");
  teardown();
  notify("음성에서 나갔습니다");
  refresh();
};

V.toggle = function toggle() { if (V.active) V.leave(); else V.join(); };

V.toggleMute = function toggleMute() {
  if (!V.active) return;
  V.muted = !V.muted;
  for (const t of V.localStream ? V.localStream.getAudioTracks() : []) t.enabled = !V.muted;
  state.socket.emit("voice:mute", { muted: V.muted });
  refresh();
};

// 상대 소리만 전부 끄기. 마이크는 그대로라 "듣기만 잠깐 끔"이 된다.
V.toggleDeafen = function toggleDeafen() {
  V.deafened = !V.deafened;
  for (const peer of V.peers.values()) {
    if (peer.audio) peer.audio.muted = V.deafened;
  }
  refresh();
};

function stopLocalStream() {
  if (!V.localStream) return;
  for (const t of V.localStream.getTracks()) t.stop();
  V.localStream = null;
}

function teardown() {
  for (const id of Array.from(V.peers.keys())) closePeer(id);
  stopLocalStream();
  stopMeters();
  V.active = false;
  V.muted = false;
  V.levels.clear();
  V.myLevel = 0;
}

function closePeer(id) {
  const peer = V.peers.get(id);
  if (!peer) return;
  try { peer.pc.close(); } catch (e) { /* 이미 닫힘 */ }
  if (peer.audio) {
    peer.audio.srcObject = null;
    peer.audio.remove();
  }
  if (peer.analyserSrc) { try { peer.analyserSrc.disconnect(); } catch (e) {} }
  V.peers.delete(id);
  V.levels.delete(id);
}

// --- P2P 연결 --------------------------------------------------------------
function createPeer(id) {
  const pc = new RTCPeerConnection({ iceServers: V.iceServers });
  const peer = { pc, audio: null, stream: null, candidateQueue: [], analyserSrc: null };
  V.peers.set(id, peer);

  if (V.localStream) {
    for (const track of V.localStream.getAudioTracks()) pc.addTrack(track, V.localStream);
  }

  pc.onicecandidate = (ev) => {
    if (ev.candidate) {
      state.socket.emit("voice:signal", { to: id, data: { candidate: ev.candidate } });
    }
  };

  pc.ontrack = (ev) => {
    const stream = ev.streams[0];
    peer.stream = stream;
    if (!peer.audio) {
      // playsInline 은 iOS Safari 가 오디오 엘리먼트를 전체화면 플레이어로
      // 가로채지 않게 한다. 재생 시작은 "참가" 버튼(사용자 제스처) 뒤라 허용된다.
      const el = document.createElement("audio");
      el.autoplay = true;
      el.playsInline = true;
      el.muted = V.deafened;
      el.style.display = "none";
      document.body.appendChild(el);
      peer.audio = el;
    }
    peer.audio.srcObject = stream;
    const p = peer.audio.play();
    if (p && p.catch) p.catch(() => { /* 자동재생 차단 — 다음 제스처에 재생됨 */ });
    attachMeter(id, stream);
    refresh();
  };

  pc.onconnectionstatechange = () => {
    if (pc.connectionState === "failed") {
      // ICE 실패는 대개 양쪽 다 symmetric NAT 인 경우다. TURN 없이는 못 뚫는다.
      notify("음성 연결 실패 (NAT 통과 불가 — TURN 서버 필요)", true);
    }
    refresh();
  };

  return peer;
}

async function connectTo(id, isOfferer) {
  let peer = V.peers.get(id);
  if (!peer) peer = createPeer(id);
  if (!isOfferer) return peer;
  try {
    const offer = await peer.pc.createOffer();
    await peer.pc.setLocalDescription(offer);
    state.socket.emit("voice:signal", { to: id, data: { sdp: peer.pc.localDescription } });
  } catch (e) {
    console.error("voice offer failed", e);
  }
  return peer;
}

async function handleSignal(from, data) {
  if (!V.active) return;
  let peer = V.peers.get(from);
  if (!peer) peer = createPeer(from);
  const pc = peer.pc;

  try {
    if (data.sdp) {
      await pc.setRemoteDescription(new RTCSessionDescription(data.sdp));
      // remote description 이 붙기 전에 도착한 candidate 들을 이제 흘려 넣는다.
      for (const c of peer.candidateQueue) {
        try { await pc.addIceCandidate(new RTCIceCandidate(c)); } catch (e) { /* 무시 */ }
      }
      peer.candidateQueue.length = 0;
      if (data.sdp.type === "offer") {
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        state.socket.emit("voice:signal", { to: from, data: { sdp: pc.localDescription } });
      }
    } else if (data.candidate) {
      if (pc.remoteDescription && pc.remoteDescription.type) {
        await pc.addIceCandidate(new RTCIceCandidate(data.candidate));
      } else {
        peer.candidateQueue.push(data.candidate);
      }
    }
  } catch (e) {
    console.error("voice signal error", e);
  }
}

// --- 말하는 중 표시 --------------------------------------------------------
// 각 스트림에 analyser 를 달고 RMS 를 재서 UI 에 초록 링을 띄운다. 누가 말하는지
// 안 보이면 5명이 동시에 말할 때 대화가 엉킨다.
function ensureAudioCtx() {
  if (!V.audioCtx) {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    V.audioCtx = new Ctx();
  }
  if (V.audioCtx.state === "suspended") V.audioCtx.resume().catch(() => {});
  return V.audioCtx;
}

function attachMeter(id, stream) {
  const ctx = ensureAudioCtx();
  if (!ctx) return;
  try {
    const src = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    src.connect(analyser);
    const peer = V.peers.get(id);
    if (peer) { peer.analyser = analyser; peer.analyserSrc = src; peer.buf = new Uint8Array(analyser.fftSize); }
  } catch (e) { /* 미터는 부가 기능 — 실패해도 통화는 된다 */ }
}

function rmsOf(analyser, buf) {
  analyser.getByteTimeDomainData(buf);
  let sum = 0;
  for (let i = 0; i < buf.length; i++) {
    const v = (buf[i] - 128) / 128;
    sum += v * v;
  }
  return Math.sqrt(sum / buf.length);
}

function startMeters() {
  const ctx = ensureAudioCtx();
  if (ctx && V.localStream) {
    try {
      const src = ctx.createMediaStreamSource(V.localStream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      src.connect(analyser);
      V.myAnalyser = analyser;
      V.myBuf = new Uint8Array(analyser.fftSize);
      V.myAnalyserSrc = src;
    } catch (e) { /* 무시 */ }
  }
  if (V.meterTimer) clearInterval(V.meterTimer);
  V.meterTimer = setInterval(() => {
    let changed = false;
    if (V.myAnalyser) {
      const lvl = V.muted ? 0 : rmsOf(V.myAnalyser, V.myBuf);
      if (Math.abs(lvl - V.myLevel) > 0.01) changed = true;
      V.myLevel = lvl;
    }
    for (const [id, peer] of V.peers) {
      if (!peer.analyser) continue;
      const lvl = rmsOf(peer.analyser, peer.buf);
      const prev = V.levels.get(id) || 0;
      if (Math.abs(lvl - prev) > 0.01) changed = true;
      V.levels.set(id, lvl);
    }
    if (changed) refresh();
  }, 120);
}

function stopMeters() {
  if (V.meterTimer) { clearInterval(V.meterTimer); V.meterTimer = null; }
  if (V.myAnalyserSrc) { try { V.myAnalyserSrc.disconnect(); } catch (e) {} V.myAnalyserSrc = null; }
  V.myAnalyser = null;
}

V.isSpeaking = function (id) {
  const lvl = id === state.playerId ? V.myLevel : (V.levels.get(id) || 0);
  return lvl > 0.045;
};

V.peerStatus = function (id) {
  const peer = V.peers.get(id);
  if (!peer) return "none";
  const s = peer.pc.connectionState;
  if (s === "connected") return "connected";
  if (s === "failed" || s === "closed") return "failed";
  return "connecting";
};

// --- 서버 이벤트 -----------------------------------------------------------
state.socket.on("voice:peer-joined", ({ id }) => {
  // 새로 들어온 쪽이 offer 를 보낸다 — 여기서는 연결만 준비하고 기다린다.
  if (!V.active) return;
  if (!V.peers.has(id)) createPeer(id);
  refresh();
});

state.socket.on("voice:peer-left", ({ id }) => {
  closePeer(id);
  refresh();
});

state.socket.on("voice:peer-state", () => refresh());

state.socket.on("voice:signal", ({ from, data }) => handleSignal(from, data));

// 소켓이 끊기면 P2P 도 의미가 없다 (시그널링이 죽어 재협상이 불가능).
state.socket.on("disconnect", () => {
  if (V.active) { teardown(); refresh(); }
});
})();
