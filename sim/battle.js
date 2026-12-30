"use strict";

// 전투 모드 헤드리스 검증: 봇 대 봇으로 N판을 돌려 (1) 반드시 승부가 나는지,
// (2) 얼마나 걸리는지, (3) 급습/측면 피습이 실제로 발생하는지 확인한다.
//
// Usage: node sim/battle.js [games=6] [verbose]

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));
const { runBotAI } = require(path.join(__dirname, "..", "server", "ai.js"));

const GAMES = parseInt(process.argv[2] || "6", 10);
const VERBOSE = process.argv.includes("verbose");
const MAX_DAYS = 60;

let decided = 0, totalDays = 0, surprises = 0, flankHits = 0;
const terrainTally = {};

for (let g = 0; g < GAMES; g++) {
  const factions = [
    { id: "p1", name: "조조", color: "#d94a3a", isBot: true },
    { id: "p2", name: "원소", color: "#3a78d9", isBot: true },
  ];
  const game = createGame({ width: 160, height: 100, factions, botDifficulty: "normal", mode: "battle" });
  if (g === 0) {
    for (const t of game.map.tiles) terrainTally[t] = (terrainTally[t] || 0) + 1;
    console.log("지형 분포:", Object.entries(terrainTally)
      .map(([k, v]) => k + " " + (v / game.map.tiles.length * 100).toFixed(1) + "%").join(", "));
    console.log("거점:", game.cities.map((c) => `${c.name}(${c.x},${c.y})`).join(" "));
    console.log("편제:", game.armies.filter((a) => a.ownerId === "p1")
      .map((a) => `${a.name}${a.generalName ? "·" + a.generalName : ""} ${a.strength}`).join(", "));
  }
  let seenEvt = 0;
  const t0 = Date.now();
  while (!game.won && game.day < MAX_DAYS) {
    game.tick(100);          // speed 2 → 0.2 sim sec per tick
    runBotAI(game, "p1");
    runBotAI(game, "p2");
    for (; seenEvt < game.events.length; seenEvt++) {
      const e = game.events[seenEvt];
      if (/급습 성공/.test(e.text)) surprises++;
      if (/피습!/.test(e.text)) flankHits++;
      if (VERBOSE && g === 0) console.log(`  D${e.day} ${e.text}`);
    }
    if (game.events.length > 180) { /* game trims to 150 — resync cursor */ seenEvt = Math.min(seenEvt, game.events.length); }
  }
  const alive = (id) => game.armies.filter((a) => a.alive && a.ownerId === id).reduce((s, a) => s + a.strength, 0);
  console.log(`판 ${g + 1}: ${game.won ? "승자 " + game.won : "미결"} · ${game.day}일 · ` +
    `잔존 p1 ${alive("p1")} / p2 ${alive("p2")} · ${Date.now() - t0}ms`);
  if (game.won) { decided++; totalDays += game.day; }
}

console.log(`\n결판 ${decided}/${GAMES} · 평균 ${decided ? (totalDays / decided).toFixed(1) : "-"}일 · ` +
  `급습 ${surprises}회 · 측면/배후 전령 ${flankHits}회`);
process.exit(decided === GAMES ? 0 : 1);
