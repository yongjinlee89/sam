"use strict";

// 스냅샷 전송량 계측. 서버는 viewFor(playerId) 결과를 5Hz 로 각 플레이어에게
// 보내므로 이 객체의 크기가 곧 대역폭이다. 실제 전송과 똑같이 200ms 마다
// viewFor 를 호출해 누적 바이트를 잰다 (델타 전송이라 한 장만 재면 의미가 없다).
//
// Usage: node sim/wire.js [simMinutes] [difficulty]

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));
const { runBotAI } = require(path.join(__dirname, "..", "server", "ai.js"));

const simMinutes = parseFloat(process.argv[2]) || 20;
const diff = process.argv[3] || "normal";
const TICK_MS = 100;
const SNAPSHOT_MS = 200;

const factions = [
  { id: "p1", name: "한", color: "#d0a040", isBot: false },
  { id: "p2", name: "위", color: "#4090d0", isBot: true },
  { id: "p3", name: "오", color: "#40c070", isBot: true },
  { id: "p4", name: "촉", color: "#d05050", isBot: true },
];

const game = createGame({ width: 900, height: 560, factions, botDifficulty: diff });
for (const f of factions) {
  const e = game.empires[f.id];
  e.autoForm = true; e.autoDelegate = true;
}

function sizeOf(v) {
  if (v == null) return 0;
  if (Buffer.isBuffer(v)) return v.length;
  if (ArrayBuffer.isView(v)) return v.byteLength;
  return Buffer.byteLength(JSON.stringify(v), "utf8");
}

function snapshotBytes(view) {
  let total = 0;
  const per = {};
  for (const key of Object.keys(view)) {
    const n = sizeOf(view[key]);
    per[key] = n;
    total += n;
  }
  return { total, per };
}

function fmt(n) {
  if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + " MB";
  if (n >= 1024) return (n / 1024).toFixed(1) + " KB";
  return Math.round(n) + " B";
}

console.log(`=== 스냅샷 전송량: ${simMinutes} sim-min, ${diff}, 900x560, 5Hz ===`);

const perSection = {};
let totalBytes = 0;
let firstBytes = 0;
let snapshots = 0;
let skipped = 0;
let lastSnap = -SNAPSHOT_MS;
const marks = [];
let nextMark = 60;

while (game.simTime < simMinutes * 60 && !game.won) {
  for (const f of factions) if (f.isBot) runBotAI(game, f.id);
  game.tick(TICK_MS);

  // 서버 루프와 동일하게 200ms(=sim 2초 @speed10) 간격으로 스냅샷을 만든다.
  if (game.simTime - lastSnap >= SNAPSHOT_MS / 1000 * game.speed) {
    lastSnap = game.simTime;
    const view = game.viewFor("p1");
    if (!view) { skipped++; continue; }
    const { total, per } = snapshotBytes(view);
    if (snapshots === 0) firstBytes = total;
    else {
      totalBytes += total;
      for (const k of Object.keys(per)) perSection[k] = (perSection[k] || 0) + per[k];
    }
    snapshots++;
  }

  if (game.simTime >= nextMark) {
    marks.push({
      min: nextMark / 60,
      armies: game.armies.length,
      cumulative: totalBytes,
    });
    nextMark += 60;
  }
}

const simSec = game.simTime;
const realSec = simSec / 10;   // 기본 속도 10 = 사용자에게 보이는 1x

console.log(`\n최초 접속 스냅샷(지도 포함, 1회): ${fmt(firstBytes)}`);
console.log(`스냅샷 ${snapshots}회 전송, ${skipped}회 생략(변화 없음)`);
console.log(`이후 누적: ${fmt(totalBytes)} / sim ${(simSec / 60).toFixed(1)}분`);
console.log(`→ 플레이어 1명당 ${fmt(totalBytes / realSec)}/s, ${fmt(totalBytes / realSec * 60)}/분`);
console.log(`→ 실시간 30분 플레이 시 약 ${fmt(totalBytes / realSec * 1800)} (최초 지도 ${fmt(firstBytes)} 별도)`);

console.log("\n--- 누적 섹션별 비중 ---");
Object.entries(perSection).sort((a, b) => b[1] - a[1]).forEach(([k, n]) => {
  if (n < 100) return;
  console.log(`  ${k.padEnd(14)} ${fmt(n).padStart(9)}  ${((n / totalBytes) * 100).toFixed(1).padStart(5)}%`);
});

console.log("\n--- 시간대별 누적 ---");
for (const m of marks) {
  console.log(`  ${String(m.min).padStart(2)}분  부대 ${String(m.armies).padStart(3)}  누적 ${fmt(m.cumulative)}`);
}
