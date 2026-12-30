"use strict";

window.SAM = window.SAM || {};
const state = window.SAM;

// Auto-reconnect with retry — Socket.IO defaults already do this but make it
// explicit so mobile screen-off / network-blip recoveries are predictable.
state.socket = io({
  // 처음부터 웹소켓으로 붙는다. 롱폴링은 메시지마다 HTTP 헤더가 붙어 무겁다.
  transports: ["websocket"],
  query: { wire: "3" },          // 이 화면이 읽을 줄 아는 전송 형식 (server.js oldTab)
  reconnection: true,
  reconnectionDelay: 800,
  reconnectionDelayMax: 4000,
  reconnectionAttempts: Infinity,
  timeout: 25000,
});
// 웹소켓이 막힌 네트워크(일부 회사망)에서만 롱폴링으로 물러선다.
let everConnected = false, connectFails = 0;
state.socket.on("connect_error", () => {
  if (!everConnected && ++connectFails === 2) state.socket.io.opts.transports = ["polling", "websocket"];
});
// 화면을 가리면 갱신을 멈춰 데이터를 아낀다. 돌아오면 놓친 것을 한 번에 받는다.
function reportAway() {
  if (state.socket.connected) state.socket.emit("game:away", { away: document.hidden });
}
document.addEventListener("visibilitychange", reportAway);
state.playerId = null;
state.roomId = null;

// Persist the active room+player so we can resume after disconnect/refresh.
function rememberSession(roomId, playerId) {
  state.playerId = playerId;
  state.roomId = roomId;
  try { localStorage.setItem("sam.session", JSON.stringify({ roomId, playerId, t: Date.now() })); } catch (e) {}
}
function forgetSession() {
  try { localStorage.removeItem("sam.session"); } catch (e) {}
}
state.rememberSession = rememberSession;
state.forgetSession = forgetSession;
state.you = null;
state.gameView = null;       // latest server snapshot
state.selected = null;       // selected own army id
state.pendingOrder = null;   // 'move' | 'attack' | 'spy' | etc.
state.camera = { x: 0, y: 0, zoom: 32 }; // tile size in px
state.factions = [];
state.lastMyArmies = [];

// Lobby + reconnection resume
let unpack = null;             // 압축 사전은 연결마다 새로 시작한다 (wire.js)
state.socket.on("connect", () => {
  everConnected = true;
  unpack = window.SAMWire.reader();
  // Persist name in localStorage
  const saved = localStorage.getItem("sam.name");
  if (saved) document.getElementById("name").value = saved;

  // If we have a stored session, attempt to resume. Server will reattach us to
  // our previous slot if grace hasn't expired and the game is still alive.
  let sess = null;
  try { sess = JSON.parse(localStorage.getItem("sam.session") || "null"); } catch (e) {}
  if (sess && sess.roomId && sess.playerId && Date.now() - (sess.t || 0) < 10 * 60 * 1000) {
    state.socket.emit("game:resume", { roomId: sess.roomId, playerId: sess.playerId }, (res) => {
      if (res?.ok) {
        state.playerId = sess.playerId;
        state.roomId = sess.roomId;
        // Server will push room:state and (if game active) game:start + game:state.
        if (document.hidden) reportAway();
      } else {
        // Stale session — drop it so the user lands in lobby cleanly.
        forgetSession();
      }
    });
  }
});

state.socket.on("lobby:rooms", (rooms) => {
  const wrap = document.getElementById("rooms");
  wrap.innerHTML = "";
  if (!rooms.length) {
    wrap.innerHTML = '<div class="muted small">대기 중인 방이 없습니다. 방을 만드세요.</div>';
    return;
  }
  for (const r of rooms) {
    if (r.started) continue;
    const div = document.createElement("div");
    div.className = "room";
    div.innerHTML = `
      <div>
        <div class="meta">${r.mode === "battle" ? "⚔ 전투" : "🗺 전국"} · ${r.id}</div>
        <div class="muted small">${r.players.map((p) => p.name).join(", ")} (${r.players.length}${r.mode === "battle" ? "/2" : "명"})</div>
      </div>`;
    const btn = document.createElement("button");
    btn.textContent = "참가";
    btn.onclick = () => joinRoom(r.id);
    div.appendChild(btn);
    wrap.appendChild(div);
  }
});

state.socket.on("room:state", (room) => {
  state.roomId = room.id;
  // 음성 참가자/음소거 상태가 여기 실려 온다 — 음성 UI 가 이 스냅샷을 읽는다.
  state.room = room;
  document.getElementById("roomId").textContent = room.id;
  const wrap = document.getElementById("roomPlayers");
  wrap.innerHTML = "";
  for (const p of room.players) {
    const div = document.createElement("div");
    div.className = "player" + (p.ready ? " ready" : "");
    const tag = p.isBot ? '<span class="muted small"> · AI</span>' : "";
    const me = p.id === state.playerId ? '<span class="muted small"> (나)</span>' : "";
    div.innerHTML = `<strong>${p.name}</strong>${tag}${me}`;
    wrap.appendChild(div);
  }
  // Show host-only controls (add/remove bot, start) to the first non-bot player.
  const hostId = (room.players.find((p) => !p.isBot) || {}).id;
  const isHost = hostId === state.playerId;
  const hc = document.getElementById("hostControls");
  if (hc) hc.style.display = isHost ? "" : "none";
  // 게임이 시작된 뒤에도 room:state 는 계속 날아온다 (참가자 이탈, 음성 참가/음소거).
  // 그때마다 화면을 대기실로 되돌리면 플레이 중에 튕겨 나간다 — 시작 전에만 전환한다.
  if (!room.started) showScreen("room");
  if (state.renderVoice) state.renderVoice();
});

state.socket.on("game:start", () => {
  state.cachedTiles = null;
  state.gameView = null;   // 델타 병합 기준점 초기화 — 새 게임의 full 을 기다린다
  state.cameraInitialized = false;
  state.selected = null;
  state.selectedGroup = null;
  state.pendingOrder = null;
  state._defeatShown = false;
  state._lastSeasonIdx = undefined;
  state.seasonBanner = null;
  document.getElementById("winOverlay").classList.add("hidden");
  showScreen("game");
  setTimeout(() => window.SAM.resizeCanvas && window.SAM.resizeCanvas(), 50);
});

// Decode the server's RLE fog buffer (header 1) or raw passthrough (header 0)
// back into a flat Uint8Array of per-tile visibility values.
// 머리글 2 는 지난 시야(prev)에서 바뀐 칸만 담은 것이다 (server/game.js visDelta).
function decodeVis(raw, total, prev) {
  const src = raw instanceof Uint8Array ? raw
    : new Uint8Array(raw instanceof ArrayBuffer ? raw : raw.buffer || raw);
  if (src.length === 0) return new Uint8Array(total);
  if (src[0] === 2) {
    const out = prev && prev.length === total ? prev.slice() : new Uint8Array(total);
    for (let i = 1, at = 0; i < src.length;) {
      let q = 0, m = 1, b;
      do { b = src[i++]; q += (b & 127) * m; m *= 128; } while (b & 128);
      const v = q % 4, end = Math.min(total, at + Math.floor(q / 4));
      if (v) for (; at < end; at++) out[at] ^= v;
      at = end;
    }
    return out;
  }
  if (src[0] === 0) return src.subarray(1);
  const out = new Uint8Array(total);
  let oi = 0;
  for (let i = 1; i + 2 < src.length + 1 && oi < total; i += 3) {
    const v = src[i];
    const run = src[i + 1] | (src[i + 2] << 8);
    out.fill(v, oi, Math.min(total, oi + run));
    oi += run;
  }
  return out;
}

// === 델타 스냅샷 병합 =====================================================
// 서버는 바뀐 것만 보낸다 (server/game.js diffView 주석 참고). 여기서 캐시된
// 뷰에 병합해, 렌더러/UI 는 예전처럼 "전체 스냅샷" 하나만 보면 되게 만든다.
function mergeById(arr, deltas, key) {
  const idx = new Map();
  for (const x of arr) idx.set(x[key], x);
  for (const d of deltas) {
    const cur = idx.get(d[key]);
    if (cur) Object.assign(cur, d);
    else { arr.push(d); idx.set(d[key], d); }
  }
}

// 부대의 행군로·자취는 바뀐 끝만 온다. 화면이 먼저 고쳐 놓은 값(정지 명령 등)에
// 이어 붙이면 어긋나므로, 서버가 준 원본(_p, _t)을 따로 들고 거기에 잇는다.
function growLists(d, cur) {
  if (d.pathD) { const [k, ...add] = d.pathD; d.path = ((cur && cur._p) || []).slice(k).concat(add); delete d.pathD; }
  if (d.trailD) { const [n, ...add] = d.trailD; d.trail = add.concat(((cur && cur._t) || []).slice(0, n)); delete d.trailD; }
  if (d.path) d._p = d.path;
  if (d.trail) d._t = d.trail;
}

function mergeSnapshot(msg) {
  if (msg.full || !state.gameView) {
    // 기준점이 없는데 델타만 왔다 — full 이 올 때까지 버린다 (재접속 직후 한두 개).
    if (!msg.full) return null;
    for (const a of msg.armies || []) growLists(a, null);
    state.gameView = msg;
    return msg;
  }
  const v = state.gameView;
  for (const k of Object.keys(msg)) {
    if (k === "full") continue;
    if (k === "armies") { const by = new Map(v.armies.map((a) => [a.id, a])); for (const d of msg.armies) growLists(d, by.get(d.id)); mergeById(v.armies, msg.armies, "id"); continue; }
    if (k === "cities") { mergeById(v.cities, msg.cities, "id"); continue; }
    if (k === "supplyLines") { mergeById(v.supplyLines, msg.supplyLines, "armyId"); continue; }
    if (k === "armiesGone") {
      const gone = new Set(msg.armiesGone);
      v.armies = v.armies.filter((a) => !gone.has(a.id));
      if (v.supplyLines) v.supplyLines = v.supplyLines.filter((l) => !gone.has(l.armyId));
      continue;
    }
    if (k === "events") { v.events = (v.events || []).concat(msg.events).slice(-60); continue; }
    // empire 는 필드 단위 델타 — 통째로 덮으면 안 온 필드(장수 명단 등)가 사라진다.
    if (k === "empire" && v.empire && msg.empire) { Object.assign(v.empire, msg.empire); continue; }
    // 외교 델타 — 바뀐 세력의 바뀐 필드만 온다.
    if (k === "diploD") {
      const { rels, ...rest } = msg.diploD;
      Object.assign(v.diplo, rest);
      if (rels) mergeById(v.diplo.rels, rels, "id");
      continue;
    }
    // map 은 키프레임에서 {width,height} 만 오므로 통째로 덮으면 타일을 잃는다.
    if (k === "map") { v.map = Object.assign(v.map || {}, msg.map); continue; }
    v[k] = msg[k];
  }
  return v;
}

// 압축해서 온 스냅샷을 풀어 game:state 로 넘긴다. 풀지 못하면 사전이 어긋난 것이라
// 이어서 받을 수 없다 — 압축하지 않는 형식으로 다시 접속해 처음부터 받는다.
state.socket.on("game:z", (data) => {
  if (!unpack) return;
  let msg;
  try { msg = unpack(data); } catch (e) {
    console.warn("전송 압축을 풀지 못해 다시 접속합니다:", e);
    unpack = null;
    state.socket.io.opts.query = { wire: "2" };
    state.socket.disconnect().connect();
    return;
  }
  for (const f of state.socket.listeners("game:state")) f(msg);
});

state.socket.on("game:state", (msg) => {
  // 내 것이 아닌 스냅샷은 버린다. 이전 방의 tick 루프가 아직 살아 있으면 서로
  // 다른 게임의 상태가 5Hz 로 번갈아 도착해 화면이 깜빡이고 진행이 멈춘 것처럼
  // 보인다. 서버에서도 방 정리로 막지만, 클라이언트도 스스로 걸러낸다.
  if (state.playerId && msg && msg.you && msg.you !== state.playerId) return;
  const prevVis = state.gameView && state.gameView.vis;
  const view = mergeSnapshot(msg);
  if (!view) return;

  // Static map: server sends palette + u8 indices once; decode into the string
  // tile-id array all the render/input code expects, then cache it.
  // 이번 메시지에 타일이 실려 왔을 때만 디코드한다. 병합된 view 를 조건으로 쓰면
  // 캐시에 남은 tilesIdx 때문에 매 스냅샷마다 50만 칸 배열을 다시 만들게 된다.
  if (msg.map && msg.map.tilesIdx && msg.map.palette) {
    const idxRaw = view.map.tilesIdx;
    const idx = idxRaw instanceof Uint8Array ? idxRaw
      : new Uint8Array(idxRaw instanceof ArrayBuffer ? idxRaw : idxRaw.buffer || idxRaw);
    const pal = view.map.palette;
    const tiles = new Array(idx.length);
    for (let i = 0; i < idx.length; i++) tiles[i] = pal[idx[i]];
    view.map.tiles = tiles;
    state.cachedTiles = tiles;
    state.cachedMapW = view.map.width;
    state.cachedMapH = view.map.height;
  } else if (view.map && view.map.tiles) {
    state.cachedTiles = view.map.tiles;
    state.cachedMapW = view.map.width;
    state.cachedMapH = view.map.height;
  } else if (state.cachedTiles && view.map) {
    view.map.tiles = state.cachedTiles;
    view.map.width = state.cachedMapW;
    view.map.height = state.cachedMapH;
  }
  // Fog buffer arrives RLE-compressed — decode to flat Uint8Array.
  // 이미 디코드된 Uint8Array 를 다시 디코드하지 않도록, 이번 메시지에 실려 온
  // 경우에만 처리한다.
  if (msg.vis && view.map) {
    view.vis = decodeVis(msg.vis, view.map.width * view.map.height, prevVis);
  }
  state.gameView = view;
  state.you = view.you;
  state.factions = view.factions || [];
  // 계절 전환 배너: 새 계절 진입 시 4.5초간 안내 오버레이.
  if (view.season && state._lastSeasonIdx !== view.season.idx) {
    if (state._lastSeasonIdx !== undefined) {
      const info = [
        { icon: "🌸", t: "봄이 왔습니다", s: "새로운 원정의 계절" },
        { icon: "☀", t: "여름", s: "식량 생산 +10%" },
        { icon: "🍂", t: "가을 — 추수", s: "식량 생산 +35%, 곳간을 채우십시오" },
        { icon: "❄", t: "겨울", s: "식량 -45% · 행군 -18% · 야전 보급 -30% — 원정은 신중히" },
      ][view.season.idx];
      state.seasonBanner = { icon: info.icon, title: info.t, sub: info.s, until: Date.now() + 4500 };
    }
    state._lastSeasonIdx = view.season.idx;
  }
  // Center camera initially on home tile.
  if (!state.cameraInitialized && view) {
    state.cameraInitialized = true;
    const me = view.factions.find((f) => f.id === view.you);
    if (me && me.home) {
      state.camera.x = me.home.x;
      state.camera.y = me.home.y;
    }
    // 전투 모드는 전술 시점 — 병사 대열이 보이는 거리에서 시작한다.
    state.camera.yaw = 0;
    // 오른쪽 정보창에 본영이 가리지 않게 시선을 살짝 옮긴다.
    if (view.mode === "battle" && window.innerWidth > 900) state.camera.x += 5;
    if (view.mode === "battle") state.camera.zoom = 30;
    if (view.tac && view.tac.deploy) { state.camera.zoom = window.innerWidth > 900 ? 17 : 12; state.camera.x += view.tac.side * 12; }    // 포진 구역이 한눈에 들어오게
  }
  handleFxEvents(view);
  if (view.report) {
    const r = view.report, el = document.getElementById("winReport");
    const rows = [["회전 기간", r.days + "일"], ["벤 적", r.kills.toLocaleString() + "명"], ["잃은 병사", r.losses.toLocaleString() + "명"],
      ["화살로 쓰러뜨린 적", r.arrows.toLocaleString() + "명"], ["무너뜨린 부대", r.routs], ["급습 성공", r.raids + r.gorge]];
    el.innerHTML = rows.map(([k, x]) => `<span>${k}</span><b>${x}</b>`).join("");
    el.classList.remove("hidden");
  } else document.getElementById("winReport").classList.add("hidden");
  document.getElementById("btnAgain").classList.toggle("hidden", view.mode !== "battle" || !view.factions.some((f) => f.isBot));
  if (view.won) {
    document.getElementById("winText").textContent =
      view.won === view.you ? "승리!" : view.won === "draw" ? "무승부" : "패배...";
    document.getElementById("winOverlay").classList.remove("hidden");
  } else if (view.youEliminated && !state._defeatShown) {
    // Player has lost their last city — game keeps running for survivors but
    // for this user it's over. Surface the same overlay to take them to lobby.
    state._defeatShown = true;
    document.getElementById("winText").textContent =
      view.mode === "battle" ? "패배 — 본영이 함락되거나 전군이 궤멸했습니다" : "패배 — 모든 성을 잃었습니다";
    document.getElementById("winOverlay").classList.remove("hidden");
  }
  window.SAM.updateUI && window.SAM.updateUI();
});

// 연출이 딸린 전령(북소리)을 한 번씩만 재생한다.
function handleFxEvents(view) {
  const evs = view.events || [];
  const last = evs.reduce((m, e) => Math.max(m, e.seq || 0), 0);
  if (state._fxGame !== state.roomId || state._fxSeq == null || last < state._fxSeq) { state._fxGame = state.roomId; state._fxSeq = last; return; }
  for (const e of evs) {
    if ((e.seq || 0) <= state._fxSeq || !e.fx) continue;
    if (/^(shock|depot|blaze|broken)$/.test(e.fx.kind)) (state.tacFx = state.tacFx || []).push(Object.assign({ t0: performance.now() }, e.fx));
    if (e.fx.kind === "rally") state.rallyFx = Object.assign({ t0: performance.now() }, e.fx);
  }
  state._fxSeq = last;
}

// 받침에 맞는 조사 고르기: "강유을(를)" → "강유를"
state.josa = (t) => String(t).replace(/(\S)( ?)(을\(를\)|이\(가\)|은\(는\)|와\(과\))/g, (m, ch, sp, j) => {
  const c = ch.charCodeAt(0) - 0xac00, has = c >= 0 && c < 11172 ? c % 28 > 0 : false;
  return ch + { "을(를)": ["를", "을"], "이(가)": ["가", "이"], "은(는)": ["는", "은"], "와(과)": ["와", "과"] }[j][has ? 1 : 0];
});

function showScreen(name) {
  for (const id of ["lobby", "room", "game"]) {
    document.getElementById(id).classList.toggle("hidden", id !== name);
  }
  document.body.classList.toggle("in-game", name === "game");
}
state.showScreen = showScreen;

function getName() {
  const v = document.getElementById("name").value.trim() || "지휘관";
  localStorage.setItem("sam.name", v);
  return v;
}

// 게임 모드: campaign(전국) | battle(1대1 회전).
state.mode = "campaign";
const MODE_HINTS = {
  campaign: "전국: 대륙 전체에서 내정·외교·정복으로 천하를 통일합니다.",
  battle: "전투: 내정 없이 한 판의 회전(1대1). 먼저 서로 모르게 포진하고, 매복·야습·거짓 후퇴로 적의 허를 찌르세요. 적 본영을 함락하거나 적군을 전멸시키면 승리.",
};
function setMode(m) {
  state.mode = m === "battle" ? "battle" : "campaign";
  document.querySelectorAll(".mode").forEach((x) => x.classList.toggle("active", x.dataset.mode === state.mode));
  const battle = state.mode === "battle";
  const hint = document.getElementById("modeHint");
  if (hint) hint.textContent = MODE_HINTS[state.mode];
  const row = document.getElementById("aiCountRow"), lbl = document.getElementById("aiCountLabel");
  if (row) row.style.display = battle ? "none" : "";
  if (lbl) lbl.style.display = battle ? "none" : "";
  const mh = document.getElementById("multiHint");
  if (mh) mh.textContent = battle
    ? "멀티: 1대1. 상대가 들어오면 시작하거나, 방장이 AI 를 추가해 겨룹니다."
    : "멀티: 최대 5인 + AI. 방장이 AI/난이도를 정합니다.";
  try { localStorage.setItem("sam.mode", state.mode); } catch (e) {}
}
document.querySelectorAll(".mode").forEach((b) => { b.onclick = () => setMode(b.dataset.mode); });
try { setMode(localStorage.getItem("sam.mode") || "campaign"); } catch (e) { setMode("campaign"); }

document.getElementById("btnCreate").onclick = () => {
  state.socket.emit("lobby:create",
    { name: getName(), difficulty: state.difficulty, mode: state.mode },
    (res) => {
      if (res?.error) return alert(res.error);
      rememberSession(res.roomId, res.playerId);
    });
};
// AI count stepper (1..10).
state.aiCount = 2;
const aiDisp = document.getElementById("aiCountDisplay");
function setAiCount(n) {
  state.aiCount = Math.max(1, Math.min(10, n | 0));
  if (aiDisp) aiDisp.textContent = String(state.aiCount);
}
const _btnMinus = document.getElementById("btnAiMinus");
const _btnPlus = document.getElementById("btnAiPlus");
if (_btnMinus) _btnMinus.onclick = () => setAiCount(state.aiCount - 1);
if (_btnPlus) _btnPlus.onclick = () => setAiCount(state.aiCount + 1);

// Difficulty.
state.difficulty = "normal";
const DIFF_HINTS = {
  easy:   "쉬움: 자원·병력 −30%, 공격 자제",
  normal: "보통: 균형 잡힌 AI",
  hard:   "어려움: 자원·병력 +50%, 공격적이고 빠른 확장",
  brutal: "극악: 자원·병력 +120%, 매우 공격적, 즉시 진군",
};
function setDiff(d) {
  state.difficulty = d;
  document.querySelectorAll(".diff").forEach((x) => x.classList.toggle("active", x.dataset.diff === d));
  const hint = document.getElementById("diffHint");
  if (hint) hint.textContent = DIFF_HINTS[d] || "";
}
document.querySelectorAll(".diff").forEach((b) => {
  b.onclick = () => setDiff(b.dataset.diff);
});

document.getElementById("btnSolo").onclick = () => {
  state.socket.emit("lobby:create-solo",
    { name: getName(), aiCount: state.aiCount, difficulty: state.difficulty, mode: state.mode },
    (res) => {
      if (res?.error) return alert(res.error);
      rememberSession(res.roomId, res.playerId);
    });
};
document.getElementById("btnRefresh").onclick = () => {
  state.socket.emit("lobby:list");
};
function joinRoom(roomId) {
  state.socket.emit("lobby:join", { roomId, name: getName() }, (res) => {
    if (res?.error) return alert(res.error);
    rememberSession(res.roomId, res.playerId);
  });
}
state.joinRoom = joinRoom;

document.getElementById("btnReady").onclick = () => {
  state.ready = !state.ready;
  state.socket.emit("room:ready", { ready: state.ready });
};
document.getElementById("btnLeave").onclick = () => {
  state.socket.emit("room:leave");
  state.ready = false;
  forgetSession();
  showScreen("lobby");
};

document.getElementById("btnAddBot").onclick = () => {
  state.socket.emit("room:add-bot");
};
document.getElementById("btnRemoveBot").onclick = () => {
  state.socket.emit("room:remove-bot");
};
document.getElementById("btnStartGame").onclick = () => {
  state.socket.emit("room:start");
};
// 같은 설정으로 곧바로 새 전장에 선다 (상대가 AI 일 때만).
document.getElementById("btnAgain").onclick = () => {
  document.getElementById("btnBackToLobby").onclick();
  state.mode = "battle";
  document.getElementById("btnSolo").onclick();
};
document.getElementById("btnBackToLobby").onclick = () => {
  // 음성 정리 — 이걸 빼먹으면 로비로 나간 뒤에도 마이크가 켜진 채 P2P 오디오가
  // 계속 흘러나간다 (서버 트래픽은 아니지만 사용자 회선 트래픽 + 프라이버시 문제).
  if (state.voice && state.voice.active) state.voice.leave();
  state.socket.emit("room:leave");
  document.getElementById("winOverlay").classList.add("hidden");
  state.gameView = null;
  state.cameraInitialized = false;
  state.ready = false;
  forgetSession();
  showScreen("lobby");
};

document.querySelectorAll(".speed").forEach((b) => {
  b.onclick = () => {
    // 전투 모드는 전술 템포 — 같은 버튼이 1/5 속도를 뜻한다 (1x = sim 2배속).
    const battle = state.gameView && state.gameView.mode === "battle";
    const sp = parseFloat(b.dataset.speed) * (battle ? 0.2 : 1);
    state.socket.emit("game:speed", { speed: sp });
    if (state.gameView) state.gameView.speed = sp;
    if (state.updateUI) state.updateUI();
  };
});

// 짧은 알림. 계략·외교는 거절 사유 자체가 규칙 설명이라 그대로 노출한다.
let _toastTimer = null;
state.toast = function (msg, bad) {
  msg = state.josa(msg);
  const el = document.getElementById("toast");
  if (!el || !msg) return;
  el.textContent = msg;
  el.classList.toggle("bad", !!bad);
  el.classList.remove("hidden");
  if (_toastTimer) clearTimeout(_toastTimer);
  _toastTimer = setTimeout(() => el.classList.add("hidden"), 2600);
};

// sendOrder(order, optimisticFn?)
//   optimisticFn(view) is called synchronously before the next server snapshot arrives,
//   so UI can reflect user intent immediately (no 200ms latency).
//   서버는 ack 로 { ok, msg } 를 돌려준다 — 거절당한 명령은 사유를 띄운다.
state.sendOrder = function (order, optimistic) {
  state.socket.emit("game:order", order, (res) => {
    if (!res) return;
    if (res.ok === false) state.toast(res.msg || "명령이 거절되었습니다", true);
    else if (res.msg) state.toast(res.msg);
    if (state.updateUI) state.updateUI();
  });
  if (typeof optimistic === "function" && state.gameView) {
    try { optimistic(state.gameView); } catch (e) { console.error(e); }
  }
  if (state.updateUI) state.updateUI();
};
