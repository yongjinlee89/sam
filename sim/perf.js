"use strict";

// Full-size (900×560) performance probe for the grand update. Measures:
//   - createGame time (map gen + Voronoi precompute)
//   - average tick time at a busy mid-game army count
//   - buildView time + RLE-compressed vis size
//   - sanity: armies move, combat resolves, captures happen

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));

const factions = [
  { id: "p1", name: "위", color: "#4090d0", isBot: true },
  { id: "p2", name: "촉", color: "#d05050", isBot: true },
  { id: "p3", name: "오", color: "#40c070", isBot: true },
  { id: "p4", name: "한", color: "#d0a040", isBot: true },
];

console.log("=== PERF: 900×560 map ===");
let t0 = Date.now();
const game = createGame({ width: 900, height: 560, factions, botDifficulty: "hard" });
console.log(`createGame: ${Date.now() - t0}ms  (cities=${game.cities.length}, tiles=${900 * 560})`);

for (const f of factions) {
  const emp = game.empires[f.id];
  emp.autoForm = true; emp.autoDelegate = true; emp.autoInternal = true;
}

// Warm up the sim: run 10 sim-minutes at 200ms ticks to grow armies.
t0 = Date.now();
const TICK_MS = 200;
while (game.simTime < 600) game.tick(TICK_MS);
console.log(`warmup 600 sim-sec: ${Date.now() - t0}ms  (armies=${game.armies.length})`);

// Measure steady-state tick cost — including spike distribution. The stutter
// complaint is about MAX tick, not average: day-boundary work (supply BFS,
// daily empire pass) used to pile into one tick.
const N = 1200; // 2 sim-days at 2 sim-sec per tick → covers 2 day boundaries
const samples = [];
for (let i = 0; i < N; i++) {
  const s = process.hrtime.bigint();
  game.tick(TICK_MS);
  samples.push(Number(process.hrtime.bigint() - s) / 1e6);
}
samples.sort((a, b) => a - b);
const avg = samples.reduce((s, v) => s + v, 0) / N;
console.log(`tick avg=${avg.toFixed(2)}ms  p50=${samples[(N * 0.5) | 0].toFixed(2)}  p99=${samples[(N * 0.99) | 0].toFixed(2)}  MAX=${samples[N - 1].toFixed(2)}ms  (armies=${game.armies.length})`);

// Measure buildView + vis wire size.
t0 = Date.now();
let view = null;
for (let i = 0; i < 20; i++) view = game.viewFor("p1");
const viewMs = (Date.now() - t0) / 20;
// 델타 전송 이후 viewFor 는 변화가 없으면 null 을 돌려준다.
console.log(`avg viewFor: ${viewMs.toFixed(2)}ms; delta=${view ? "yes" : "null (변화 없음)"}${view && view.vis ? `; vis wire=${view.vis.length} bytes` : ""}`);

// Long-run sanity: 30 more sim-min, check cities get captured and armies fight.
t0 = Date.now();
while (game.simTime < 2400) game.tick(TICK_MS);
console.log(`long run to 2400 sim-sec: ${Date.now() - t0}ms`);
const owned = {};
for (const c of game.cities) if (c.ownerId) owned[c.ownerId] = (owned[c.ownerId] || 0) + 1;
console.log("cities owned:", JSON.stringify(owned));
const battles = game.events.filter((e) => /전투:/.test(e.text)).length;
console.log(`recent combat events: ${battles}, total armies: ${game.armies.length}`);
const moving = game.armies.filter((a) => a.path && a.path.length > 0).length;
console.log(`armies with active paths: ${moving}`);
console.log(game.won ? `winner: ${game.won}` : "no winner yet (expected for 40 sim-min)");
