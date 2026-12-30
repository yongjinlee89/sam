"use strict";

const path = require("path");
const http = require("http");
const fs = require("fs");
const crypto = require("crypto");
const wire = require("./wire");
const express = require("express");
const { Server } = require("socket.io");

const { createGame, applyOrder } = require("./game");
const { runBotAI } = require("./ai");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: "*" },
  // Mobile browsers freeze background tabs when the screen turns off, so the
  // socket stops responding to pings. Bump the timeout so we don't drop them
  // on a normal "phone in pocket" lock-screen pause. The reconnection grace
  // period below also covers the case where the OS does eventually close the
  // socket — the player keeps their slot and resumes seamlessly.
  pingInterval: 15000,
  pingTimeout: 60000,
  // permessage-deflate. 기본은 꺼져 있는데, 최초 접속 스냅샷(지도 타일 ~1MB)과
  // 키프레임(도시 목록)이 반복 문자열 투성이라 압축이 특히 잘 듣는다.
  // 문맥을 이어 쓰는 연결에서는 ws 가 threshold 와 상관없이 작은 델타까지 압축한다.
  perMessageDeflate: { threshold: 1024 },
});

const PUBLIC_DIR = path.join(__dirname, "..", "public");
// HTML 셸만 매번 재검증시킨다. 스크립트는 ?v= 로 버전이 붙어 있어 캐시해도
// 안전하지만, 셸이 캐시되면 "옛 index.html + 새 JS" 조합이 만들어져 새로 추가된
// DOM 요소를 찾지 못한 UI 코드가 통째로 죽는다.
//
// 배포 환경에서는 파일 내용의 지문을 ?v= 로 붙여 1년 동안 다시 묻지 않게 한다.
// 배포해도 내용이 바뀐 파일만 새로 받는다 (three.js 같은 큰 파일은 그대로 쓴다).
// 지문이 맞지 않는 요청(배포가 바뀌는 순간 등)은 오래 담아 두지 않는다.
const fileTag = new Map();
if (process.env.RENDER || process.env.NODE_ENV === "production") {
  const html = fs.readFileSync(path.join(PUBLIC_DIR, "index.html"), "utf8")
    .replace(/(src|href)="(\/(?:js|css|vendor)\/[^"?]+)(?:\?[^"]*)?"/g, (all, attr, url) => {
      const file = path.join(PUBLIC_DIR, url);
      if (!fs.existsSync(file)) return all;
      const tag = crypto.createHash("sha1").update(fs.readFileSync(file)).digest("hex").slice(0, 10);
      fileTag.set(file, tag);
      return `${attr}="${url}?v=${tag}"`;
    });
  app.get(["/", "/index.html"], (_req, res) => res.set("Cache-Control", "no-cache").type("html").send(html));
}
app.use(express.static(PUBLIC_DIR, {
  setHeaders(res, filePath) {
    const tag = fileTag.get(filePath);
    if (filePath.endsWith(".html")) res.setHeader("Cache-Control", "no-cache");
    else if (tag && res.req.query.v === tag) res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  },
}));

// Hosting platforms (Render, HF Spaces) poll this to decide the instance is up.
app.get("/healthz", (_req, res) => res.status(200).send("ok"));

const PORT = process.env.PORT || 3000;

const MAX_PLAYERS = 11;       // total room (humans + bots)
const MAX_HUMANS = 5;         // multi cap on actual people
const MAX_AI_SOLO = 10;
const FACTION_COLORS = [
  "#d94a3a", // red
  "#3a78d9", // blue
  "#3aa84a", // green
  "#d9a83a", // yellow
  "#9c4ad9", // purple
  "#3ad9c4", // teal
  "#d96fa8", // pink
  "#a8d93a", // lime
  "#d97a3a", // orange
  "#7a7a7a", // grey
  "#dca8ff", // lilac
];
const BOT_NAMES = [
  "조조", "유비", "손권", "원소", "동탁",
  "마등", "공손찬", "여포", "원술", "유표",
  "장로", "유장",
];

// Lobby + room state
const rooms = new Map(); // roomId -> { id, players: [{id,name,faction,ready,socketId,isBot}], game, tickHandle }
const socketRoom = new Map(); // socketId -> roomId

// 배포 뒤에도 새로고침하지 않은 탭: 새 델타 형식을 모르므로 예전 형식으로 보낸다.
const wireOf = (sock) => +sock.handshake.query.wire || 1;
const oldTab = (sock) => wireOf(sock) < 2;

// 스냅샷 보내기. 형식 3 을 아는 화면에는 직접 압축해서 보낸다 (server/wire.js) —
// 배포 환경의 중계 서버가 웹소켓 압축을 떼어 버리기 때문이다. 사전이 이어지므로
// 연결마다 압축기 하나를 두고, 만든 순서대로 빠짐없이 보내야 한다.
function sendState(sock, view) {
  if (!view) return;
  if (wireOf(sock) < 3) return sock.emit("game:state", view);
  if (!sock.data.pack) sock.data.pack = wire.writer();
  sock.compress(false).emit("game:z", sock.data.pack(view));
}

function publicRoomList() {
  return Array.from(rooms.values()).map((r) => ({
    id: r.id,
    players: r.players.map((p) => ({ name: p.name, faction: p.faction, ready: p.ready })),
    started: !!r.game,
    mode: r.mode || "campaign",
  }));
}

function broadcastLobby() {
  io.to("lobby").emit("lobby:rooms", publicRoomList());
}

function leaveRoom(socket) {
  const roomId = socketRoom.get(socket.id);
  if (!roomId) return;
  const room = rooms.get(roomId);
  socketRoom.delete(socket.id);
  socket.leave(roomId);
  if (!room) return;
  const idx = room.players.findIndex((p) => p.socketId === socket.id);
  if (idx >= 0) {
    const p = room.players[idx];
    if (p._reconnectTimer) { clearTimeout(p._reconnectTimer); p._reconnectTimer = null; }
    dropFromVoice(room, p); // 남은 참가자들이 P2P 연결을 정리할 수 있게 알린다
    room.players.splice(idx, 1);
  }
  const humans = room.players.filter((p) => !p.isBot && (p.socketId || p.disconnected));
  if (humans.length === 0) {
    if (room.tickHandle) clearInterval(room.tickHandle);
    rooms.delete(roomId);
  } else {
    io.to(roomId).emit("room:state", roomPublic(room));
  }
  broadcastLobby();
}

// Grace period for an in-game disconnect. The player keeps their slot and the
// game keeps running (their armies obey existing delegations) until they either
// rejoin or the grace expires.
const RECONNECT_GRACE_MS = 5 * 60 * 1000;

function handleDisconnect(socket) {
  const roomId = socketRoom.get(socket.id);
  if (!roomId) return;
  const room = rooms.get(roomId);
  if (!room) { socketRoom.delete(socket.id); return; }
  const player = room.players.find((p) => p.socketId === socket.id);
  if (!player) { socketRoom.delete(socket.id); return; }
  socketRoom.delete(socket.id);
  socket.leave(roomId);
  if (!room.game) {
    // No game in progress yet — drop them from lobby slot immediately.
    const idx = room.players.indexOf(player);
    if (idx >= 0) room.players.splice(idx, 1);
    const humans = room.players.filter((p) => !p.isBot);
    if (humans.length === 0) { rooms.delete(room.id); }
    else { io.to(room.id).emit("room:state", roomPublic(room)); }
    broadcastLobby();
    return;
  }
  // In-game: hold the slot, schedule cleanup after grace.
  player.socketId = null;
  player.disconnected = true;
  player.disconnectedAt = Date.now();
  if (player._reconnectTimer) clearTimeout(player._reconnectTimer);
  player._reconnectTimer = setTimeout(() => {
    if (player.socketId) return; // reconnected in time
    const idx = room.players.indexOf(player);
    if (idx >= 0) room.players.splice(idx, 1);
    const stillHumanLive = room.players.some((p) => !p.isBot && p.socketId);
    if (!stillHumanLive) {
      if (room.tickHandle) clearInterval(room.tickHandle);
      rooms.delete(room.id);
    } else {
      io.to(room.id).emit("room:state", roomPublic(room));
    }
    broadcastLobby();
  }, RECONNECT_GRACE_MS);
  io.to(room.id).emit("room:state", roomPublic(room));
}

function roomPublic(room) {
  return {
    id: room.id,
    players: room.players.map((p) => ({
      id: p.id,
      name: p.name,
      faction: p.faction,
      ready: p.ready,
      isBot: !!p.isBot,
      // 음성 채팅 상태 — 누가 들어와 있고 누가 마이크를 껐는지.
      voice: { on: !!(p.voice && p.voice.on), muted: !!(p.voice && p.voice.muted) },
    })),
    started: !!room.game,
    mode: room.mode || "campaign",
  };
}

// === 음성 채팅 (WebRTC 메시) ===============================================
// 사람은 방당 최대 5명(MAX_HUMANS)이라 P2P 풀메시로 충분하다 — 각자 최대 4개
// 연결. 미디어 서버(SFU)를 두지 않으므로 Render 무료 플랜/HF Spaces 같은
// 단일 인스턴스 호스팅에서도 그대로 돌아간다. 서버는 오디오를 만지지 않고
// offer/answer/ICE 만 중계한다.
//
// TURN 은 선택이다. 같은 Wi-Fi나 대부분의 가정용 NAT에서는 STUN 만으로 연결되지만,
// 양쪽이 symmetric NAT(회사망·일부 LTE)이면 중계 서버가 필요하다.
function iceServers() {
  const list = [{ urls: ["stun:stun.l.google.com:19302", "stun:stun1.l.google.com:19302"] }];
  if (process.env.TURN_URL) {
    list.push({
      urls: process.env.TURN_URL.split(",").map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USERNAME || undefined,
      credential: process.env.TURN_PASSWORD || undefined,
    });
  }
  return list;
}

// socket → { room, player }. 음성 이벤트는 전부 이걸 거쳐 방 안에서만 중계된다.
function contextOf(socket) {
  const roomId = socketRoom.get(socket.id);
  const room = roomId ? rooms.get(roomId) : null;
  if (!room) return null;
  const player = room.players.find((p) => p.socketId === socket.id);
  return player ? { room, player } : null;
}

function voicePeers(room, exceptId) {
  return room.players
    .filter((p) => !p.isBot && p.socketId && p.voice && p.voice.on && p.id !== exceptId)
    .map((p) => ({ id: p.id, name: p.name, muted: !!p.voice.muted }));
}

// 음성에서 빠질 때(나가기·연결 끊김·방 이탈) 남은 참가자에게 알린다.
function dropFromVoice(room, player) {
  if (!player.voice || !player.voice.on) return;
  player.voice.on = false;
  player.voice.muted = false;
  io.to(room.id).emit("voice:peer-left", { id: player.id });
}

function startGame(room) {
  if (room.game) return;
  if (room.players.length < 2) return;
  if (!room.players.every((p) => p.ready || p.isBot)) return;

  const factions = room.players.map((p, i) => ({
    id: p.id,
    name: p.name,
    color: FACTION_COLORS[i] || "#888888",
    home: null, // capital placement is randomized in createGame
    isBot: !!p.isBot,
  }));

  // 2026-05 grand update: map area ×5 (400×250 → 900×560). Wire cost is held
  // down by RLE-compressed vis + palette-encoded tiles (see buildView); render
  // cost by chunked terrain on the client.
  // 전투 모드(會戰): 1대1 전용의 작은 전장. 전국 모드는 기존 대륙 지도.
  const battle = room.mode === "battle";
  room.game = createGame(battle
    ? { width: 160, height: 100, factions: factions.slice(0, 2), botDifficulty: room.botDifficulty || "normal", mode: "battle", deploy: true }
    : { width: 900, height: 560, factions, botDifficulty: room.botDifficulty || "normal" });

  // Tick loop: 10 ticks/sec for sim accuracy; broadcast snapshots at 5 Hz.
  // Decoupling matters because buildView (vision mask + serialization) is the heaviest
  // per-tick cost — running it every tick saturates the event loop and starves incoming
  // socket messages, making button presses feel laggy.
  const TICK_MS = 100;
  const SNAPSHOT_MS = 200;
  let lastSent = 0;
  room.tickHandle = setInterval(() => {
    if (!room.game) return;
    room.game.tick(TICK_MS);
    for (const p of room.players) {
      if (p.isBot) runBotAI(room.game, p.id);
    }
    const now = Date.now();
    if (now - lastSent >= SNAPSHOT_MS - 5) {
      lastSent = now;
      for (const p of room.players) {
        // 화면을 가린 사람에게는 보내지 않는다. 델타 기준점은 그대로 두므로
        // 돌아오면 다음 틱에 그동안 바뀐 것을 한 번에 받는다.
        if (!p.socketId || p.away) continue;
        const sock = io.sockets.sockets.get(p.socketId);
        if (!sock) continue;
        // viewFor 는 델타를 돌려주고, 바뀐 게 없으면 null 이다 — 일시정지 중이거나
        // 아무 일도 없는 틱에서는 아예 보내지 않는다.
        const delta = room.game.viewFor(p.id, oldTab(sock));
        sendState(sock, delta);
      }
    }

    // 승부가 났으면 마지막 스냅샷만 남기고 루프를 멈춘다. 이걸 안 하면 종료된
    // 게임이 방이 사라질 때까지(사람이 나갈 때까지) 계속 스냅샷을 뿌린다.
    if (room.game.won && room.tickHandle) {
      clearInterval(room.tickHandle);
      room.tickHandle = null;
      for (const p of room.players) {
        if (!p.socketId) continue;
        const sock = io.sockets.sockets.get(p.socketId);
        if (!sock) continue;
        room.game.resetWireFor(p.id);
        const finalView = room.game.viewFor(p.id, oldTab(sock));
        sendState(sock, finalView);
      }
    }
  }, TICK_MS);

  io.to(room.id).emit("game:start", { roomId: room.id });
}

io.on("connection", (socket) => {
  socket.join("lobby");
  socket.emit("lobby:rooms", publicRoomList());

  socket.on("lobby:list", () => {
    socket.emit("lobby:rooms", publicRoomList());
  });

  function makeBot() {
    const usedNames = new Set();
    return (room) => {
      for (const p of room.players) usedNames.add(p.name);
      const name = BOT_NAMES.find((n) => !usedNames.has(n)) || ("AI " + (room.players.length + 1));
      return {
        id: "b" + Math.random().toString(36).slice(2, 8),
        name,
        faction: null,
        ready: true,
        socketId: null,
        isBot: true,
      };
    };
  }
  const newBot = makeBot();

  socket.on("lobby:create-solo", ({ name, aiCount, difficulty, mode }, ack) => {
    // 이전 방을 반드시 떠난다. 남아 있으면 그 방의 tick 루프가 이 소켓으로
    // game:state 를 계속 쏘고, 서로 다른 두 게임의 스냅샷이 5Hz 로 번갈아
    // 도착해 화면이 깜빡이며 진행이 멈춘 것처럼 보인다.
    leaveRoom(socket);
    const battle = mode === "battle";
    // 전투 모드는 1대1 — AI 는 정확히 하나.
    const ai = battle ? 1 : Math.max(1, Math.min(MAX_AI_SOLO, (aiCount | 0) || 1));
    const diff = ["easy", "normal", "hard", "brutal"].includes(difficulty) ? difficulty : "normal";
    const roomId = "s" + Math.random().toString(36).slice(2, 8);
    const player = {
      id: "p" + Math.random().toString(36).slice(2, 8),
      name: (name || "지휘관").slice(0, 16),
      faction: null,
      ready: true,
      socketId: socket.id,
    };
    const room = {
      id: roomId, players: [player], game: null, tickHandle: null,
      botDifficulty: diff,
      mode: battle ? "battle" : "campaign",
    };
    for (let i = 0; i < ai; i++) room.players.push(newBot(room));
    rooms.set(roomId, room);
    socketRoom.set(socket.id, roomId);
    socket.leave("lobby");
    socket.join(roomId);
    if (typeof ack === "function") ack({ roomId, playerId: player.id });
    io.to(roomId).emit("room:state", roomPublic(room));
    startGame(room);
    broadcastLobby();
  });

  socket.on("lobby:create", ({ name, difficulty, mode }, ack) => {
    leaveRoom(socket); // 이전 방 정리 — 이유는 lobby:create-solo 주석 참고
    const diff = ["easy", "normal", "hard", "brutal"].includes(difficulty) ? difficulty : "normal";
    const roomId = "r" + Math.random().toString(36).slice(2, 8);
    const player = {
      id: "p" + Math.random().toString(36).slice(2, 8),
      name: (name || "지휘관").slice(0, 16),
      faction: null,
      ready: false,
      socketId: socket.id,
      isHost: true,
    };
    const room = {
      id: roomId, players: [player], game: null, tickHandle: null,
      botDifficulty: diff,
      mode: mode === "battle" ? "battle" : "campaign",
    };
    rooms.set(roomId, room);
    socketRoom.set(socket.id, roomId);
    socket.leave("lobby");
    socket.join(roomId);
    if (typeof ack === "function") ack({ roomId, playerId: player.id });
    io.to(roomId).emit("room:state", roomPublic(room));
    broadcastLobby();
  });

  socket.on("lobby:join", ({ roomId, name }, ack) => {
    const room = rooms.get(roomId);
    if (!room) return ack && ack({ error: "방이 없습니다" });
    if (room.game) return ack && ack({ error: "이미 시작됨" });
    if (room.players.length >= MAX_PLAYERS) return ack && ack({ error: "정원 초과" });
    if (room.mode === "battle" && room.players.length >= 2) return ack && ack({ error: "전투 모드는 1대1입니다 (정원 2명)" });
    const humans = room.players.filter((p) => !p.isBot).length;
    if (humans >= MAX_HUMANS) return ack && ack({ error: "사람 정원 초과 (최대 " + MAX_HUMANS + "명)" });
    // 검증을 모두 통과한 뒤에 이전 방을 떠난다 — 참가에 실패했는데 원래 방까지
    // 잃으면 안 된다. 이유는 lobby:create-solo 주석 참고.
    leaveRoom(socket);
    const player = {
      id: "p" + Math.random().toString(36).slice(2, 8),
      name: (name || "지휘관").slice(0, 16),
      faction: null,
      ready: false,
      socketId: socket.id,
    };
    room.players.push(player);
    socketRoom.set(socket.id, roomId);
    socket.leave("lobby");
    socket.join(roomId);
    if (typeof ack === "function") ack({ roomId, playerId: player.id });
    io.to(roomId).emit("room:state", roomPublic(room));
    broadcastLobby();
  });

  socket.on("room:add-bot", () => {
    const roomId = socketRoom.get(socket.id);
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || room.game) return;
    if (room.players.length >= MAX_PLAYERS) return;
    if (room.mode === "battle" && room.players.length >= 2) return; // 1대1
    // Only host (first human) can add/remove bots.
    const host = room.players.find((p) => !p.isBot);
    if (!host || host.socketId !== socket.id) return;
    room.players.push(newBot(room));
    io.to(room.id).emit("room:state", roomPublic(room));
    broadcastLobby();
  });

  socket.on("room:remove-bot", () => {
    const roomId = socketRoom.get(socket.id);
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || room.game) return;
    const host = room.players.find((p) => !p.isBot);
    if (!host || host.socketId !== socket.id) return;
    for (let i = room.players.length - 1; i >= 0; i--) {
      if (room.players[i].isBot) { room.players.splice(i, 1); break; }
    }
    io.to(room.id).emit("room:state", roomPublic(room));
    broadcastLobby();
  });

  socket.on("room:start", () => {
    const roomId = socketRoom.get(socket.id);
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || room.game) return;
    const host = room.players.find((p) => !p.isBot);
    if (!host || host.socketId !== socket.id) return;
    // Host force-start when all human players are ready (bots auto-ready).
    const humans = room.players.filter((p) => !p.isBot);
    if (humans.some((p) => !p.ready)) return;
    if (room.players.length < 2) return;
    startGame(room);
  });

  socket.on("room:ready", ({ ready }) => {
    const roomId = socketRoom.get(socket.id);
    const room = roomId ? rooms.get(roomId) : null;
    if (!room) return;
    const p = room.players.find((pp) => pp.socketId === socket.id);
    if (!p) return;
    p.ready = !!ready;
    io.to(room.id).emit("room:state", roomPublic(room));
    if (room.players.length >= 2 && room.players.every((pp) => pp.ready)) {
      startGame(room);
    }
  });

  socket.on("room:leave", () => leaveRoom(socket));

  // ack 는 선택적이다. 계략/외교처럼 "왜 안 됐는지"가 중요한 명령은 클라이언트가
  // 콜백을 넘겨 실패 사유를 그대로 받아 화면에 띄운다.
  socket.on("game:order", (order, ack) => {
    const roomId = socketRoom.get(socket.id);
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || !room.game) { if (typeof ack === "function") ack({ ok: false, msg: "게임이 없습니다" }); return; }
    const p = room.players.find((pp) => pp.socketId === socket.id);
    if (!p) { if (typeof ack === "function") ack({ ok: false, msg: "참가자가 아닙니다" }); return; }
    const res = applyOrder(room.game, p.id, order);
    if (typeof ack === "function") ack(res || { ok: true });
  });

  // 탭이 가려졌는지 알려준다. 게임은 계속 돌고, 화면 갱신만 멈춘다.
  socket.on("game:away", (payload) => {
    const ctx = contextOf(socket);
    if (ctx) ctx.player.away = !!(payload && payload.away);
  });

  socket.on("game:speed", ({ speed }) => {
    const roomId = socketRoom.get(socket.id);
    const room = roomId ? rooms.get(roomId) : null;
    if (!room || !room.game) return;
    // Both players agree by averaging - simple shared speed for now.
    room.game.setSpeed(Number.isFinite(+speed) ? Math.max(0, Math.min(200, +speed)) : 1);
  });

  // Resume an in-game session after the socket reconnects (mobile screen-off,
  // network blip, browser refresh, etc.). Client supplies the previous roomId
  // and playerId; server reattaches them to the same slot if it's still alive.
  socket.on("game:resume", ({ roomId, playerId }, ack) => {
    const room = rooms.get(roomId);
    if (!room) return ack && ack({ error: "방이 없습니다" });
    const player = room.players.find((p) => p.id === playerId && !p.isBot);
    if (!player) return ack && ack({ error: "플레이어 슬롯이 만료됐습니다" });
    if (player.socketId && player.socketId !== socket.id) {
      // Slot has another live socket — refuse so we don't kick the active session.
      return ack && ack({ error: "이미 다른 기기에서 접속 중" });
    }
    if (player._reconnectTimer) {
      clearTimeout(player._reconnectTimer);
      player._reconnectTimer = null;
    }
    player.socketId = socket.id;
    player.disconnected = false;
    player.away = false; // 아직 가려져 있으면 클라이언트가 바로 다시 알려준다
    socketRoom.set(socket.id, roomId);
    socket.leave("lobby");
    socket.join(roomId);
    if (typeof ack === "function") ack({ ok: true, started: !!room.game });
    io.to(roomId).emit("room:state", roomPublic(room));
    if (room.game) {
      // Force re-send of static map tiles since the client cache was reset on game:start.
      // 델타 기준점도 함께 버린다 — 클라이언트 캐시가 비었는데 델타만 보내면
      // 영원히 빈 화면이 된다.
      room.game.resetWireFor(player.id);
      socket.emit("game:start", { roomId });
      sendState(socket, room.game.viewFor(player.id, oldTab(socket)));
    }
  });

  // --- 음성 채팅 시그널링 -------------------------------------------------
  // 참가하면 "지금 들어와 있는 사람 목록"을 받는다. 새로 들어온 쪽이 기존
  // 참가자 전원에게 offer 를 보내고, 기존 참가자는 answer 만 한다 — 서버가
  // 이벤트를 순차 처리하므로 이 규칙만으로 동시 offer(glare)가 생기지 않는다.
  socket.on("voice:join", (_payload, ack) => {
    const ctx = contextOf(socket);
    if (!ctx) return ack && ack({ ok: false, msg: "방에 참가한 뒤 이용할 수 있습니다" });
    const { room, player } = ctx;
    if (!player.voice) player.voice = { on: false, muted: false };
    const peers = voicePeers(room, player.id);
    player.voice.on = true;
    player.voice.muted = false;
    socket.to(room.id).emit("voice:peer-joined", { id: player.id, name: player.name });
    io.to(room.id).emit("room:state", roomPublic(room));
    if (typeof ack === "function") ack({ ok: true, peers, iceServers: iceServers(), you: player.id });
  });

  socket.on("voice:leave", () => {
    const ctx = contextOf(socket);
    if (!ctx) return;
    dropFromVoice(ctx.room, ctx.player);
    io.to(ctx.room.id).emit("room:state", roomPublic(ctx.room));
  });

  socket.on("voice:mute", ({ muted }) => {
    const ctx = contextOf(socket);
    if (!ctx || !ctx.player.voice) return;
    ctx.player.voice.muted = !!muted;
    io.to(ctx.room.id).emit("voice:peer-state", { id: ctx.player.id, muted: !!muted });
    io.to(ctx.room.id).emit("room:state", roomPublic(ctx.room));
  });

  // offer / answer / ICE candidate 중계. 페이로드는 그대로 통과시키되 수신자는
  // 반드시 같은 방의 살아 있는 참가자여야 한다.
  socket.on("voice:signal", ({ to, data }) => {
    const ctx = contextOf(socket);
    if (!ctx || !to || !data) return;
    const target = ctx.room.players.find((p) => p.id === to && !p.isBot && p.socketId);
    if (!target) return;
    const sock = io.sockets.sockets.get(target.socketId);
    if (!sock) return;
    sock.emit("voice:signal", { from: ctx.player.id, data });
  });

  // 종료 경로 검증용 훅. SAM_DEBUG=1 로 띄웠을 때만 존재한다 — 게임을 즉시
  // 승리 상태로 만들어 "승부 후 브로드캐스트가 멈추는가"를 실측할 수 있다.
  if (process.env.SAM_DEBUG) {
    socket.on("debug:win", () => {
      const ctx = contextOf(socket);
      if (ctx && ctx.room.game) ctx.room.game.won = ctx.player.id;
    });
  }

  socket.on("disconnect", () => {
    const ctx = contextOf(socket);
    if (ctx) dropFromVoice(ctx.room, ctx.player);
    handleDisconnect(socket);
  });
});

server.listen(PORT, () => {
  // eslint-disable-next-line no-console
  console.log(`SAM RTS server listening on http://localhost:${PORT}`);
});
