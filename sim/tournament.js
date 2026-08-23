"use strict";

// SAM strategy tournament. Runs many headless 4-faction games with each
// faction using a different preset. Scores by cities held, troops, and
// economy at end of game (or by elimination). Outputs a leaderboard.
//
// Usage: node sim/tournament.js [gamesPerRotation] [simMinutes]
//   default: 3 games per rotation, 25 sim-min per game.
//
// Strategy presets are objects with:
//   - tax, conscript: "low"/"medium"/"high"
//   - ratios: { guard, expand, conquer } (must sum to 1.0)
//   - internal: "stable" | "warprep"
//   - cavalryBias: 0..1 added to base cavalry probabilities in autoForm
//   - formSizeMul: scales autoForm minimum sizes

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));

const STRATEGIES = {
  RUSH:    { label: "전군공세", tax: "high",   conscript: "high",   ratios: { guard: 0.10, expand: 0.20, conquer: 0.70 }, internal: "warprep", cavalryBias: 0.0,  formSizeMul: 1.0 },
  TURTLE:  { label: "수성위주", tax: "low",    conscript: "low",    ratios: { guard: 0.60, expand: 0.30, conquer: 0.10 }, internal: "stable",  cavalryBias: 0.0,  formSizeMul: 1.0 },
  BALANCED:{ label: "균형",    tax: "medium", conscript: "medium", ratios: { guard: 0.33, expand: 0.34, conquer: 0.33 }, internal: "stable",  cavalryBias: 0.0,  formSizeMul: 1.0 },
  CAV:     { label: "기병중심", tax: "high",   conscript: "medium", ratios: { guard: 0.15, expand: 0.30, conquer: 0.55 }, internal: "warprep", cavalryBias: 0.4,  formSizeMul: 1.0 },
  EXPAND:  { label: "평정주력", tax: "medium", conscript: "medium", ratios: { guard: 0.20, expand: 0.60, conquer: 0.20 }, internal: "stable",  cavalryBias: 0.0,  formSizeMul: 1.0 },
  BIG:     { label: "대군",    tax: "high",   conscript: "high",   ratios: { guard: 0.20, expand: 0.30, conquer: 0.50 }, internal: "warprep", cavalryBias: 0.0,  formSizeMul: 2.0 },
};

const gamesPerRotation = parseInt(process.argv[2] || "3", 10);
const simMinutes = parseFloat(process.argv[3] || "25");

const STRAT_KEYS = Object.keys(STRATEGIES);

// One game: 4 factions, each gets a different strategy assignment.
function runGame(assignment, gameSeed) {
  // assignment: { p1: "RUSH", p2: "TURTLE", ... }
  const factions = [
    { id: "p1", name: "위", color: "#4090d0", isBot: true },
    { id: "p2", name: "촉", color: "#d05050", isBot: true },
    { id: "p3", name: "오", color: "#40c070", isBot: true },
    { id: "p4", name: "한", color: "#d0a040", isBot: true },
  ];
  const game = createGame({ width: 180, height: 120, factions, botDifficulty: "normal" });
  // Apply each faction's preset on top of default empire.
  for (const f of factions) {
    const strat = STRATEGIES[assignment[f.id]];
    const emp = game.empires[f.id];
    emp.taxRate = strat.tax;
    emp.conscription = strat.conscript;
    emp.roleRatios = { ...strat.ratios };
    emp.internalMode = strat.internal;
    emp.autoForm = true;
    emp.autoDelegate = true;
    emp.autoInternal = true;
    emp._stratFormSizeMul = strat.formSizeMul; // not used by game core, just metadata
    emp._stratCavBias = strat.cavalryBias;     // ditto
    emp._stratLock = true;                     // disables adaptive shift so the preset stands
  }
  // Tick loop.
  const TICK_MS = 200; // 2 sim-sec per tick at speed=10 (game.speed default 10)
  const TARGET_SIM_SEC = simMinutes * 60;
  while (game.simTime < TARGET_SIM_SEC && !game.won) {
    game.tick(TICK_MS);
  }
  // Score per faction.
  const scores = {};
  for (const f of factions) {
    const emp = game.empires[f.id];
    const cities = game.cities.filter((c) => c.ownerId === f.id);
    const armies = game.armies.filter((a) => a.alive && a.ownerId === f.id);
    const troops = armies.reduce((s, a) => s + a.strength, 0);
    const eliminated = !!game.eliminated[f.id];
    // Composite: cities × 10 + troops/1000 + econ blend, doubled if alive at end
    // when others died. Eliminated → low score, with cities-at-death credit.
    const econ = (emp.gold + emp.food + emp.manpower / 20) / 100;
    let score = cities.length * 10 + troops / 1000 + econ * 0.5;
    if (eliminated) score *= 0.3;
    if (game.won === f.id) score *= 2;
    scores[f.id] = { strat: assignment[f.id], cities: cities.length, troops, econ: Math.round(econ), eliminated, won: game.won === f.id, score };
  }
  return { winner: game.won, simSec: game.simTime, day: game.day, scores };
}

// Compose all 4! = 24 assignments of strategies to factions? Too many for 6 strats.
// Instead, do "rotations" — generate a few random permutations of 4 picks from 6 strats.
// Each strategy needs roughly equal exposure to each position. We'll do a simple
// round-robin: rotate strategies through positions.
function buildAssignments(n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    // Random pick 4 distinct strategies from STRAT_KEYS, random order.
    const shuffled = STRAT_KEYS.slice().sort(() => Math.random() - 0.5).slice(0, 4);
    out.push({ p1: shuffled[0], p2: shuffled[1], p3: shuffled[2], p4: shuffled[3] });
  }
  return out;
}

const assignments = buildAssignments(gamesPerRotation);

// Tally per-strategy: total score, wins, eliminations, average cities,
// plus variance, comebacks (recovered from <50% leader), and max-vs-min
// score within games (snowball indicator).
const tally = {};
for (const k of STRAT_KEYS) tally[k] = {
  games: 0, totalScore: 0, scoreSqSum: 0, wins: 0, elims: 0, cities: 0, troops: 0,
  comebacks: 0, lowestScore: Infinity, highestScore: -Infinity,
};
let totalRange = 0;   // sum of (max-min city counts) per game — lower = less snowball
let drawCount = 0;    // games that ended without winner

console.log(`=== SAM Tournament: ${gamesPerRotation} games × ${simMinutes} sim-min ===`);
console.log(`Strategies: ${STRAT_KEYS.join(", ")}`);
const tStart = Date.now();
const verbose = assignments.length <= 20;
for (let gi = 0; gi < assignments.length; gi++) {
  const asn = assignments[gi];
  if (verbose) console.log(`\n[Game ${gi + 1}/${assignments.length}] ${asn.p1} vs ${asn.p2} vs ${asn.p3} vs ${asn.p4}`);
  else if ((gi + 1) % 50 === 0) console.log(`...${gi + 1}/${assignments.length} games done`);
  const result = runGame(asn, gi);
  if (verbose) {
    console.log(`  → simT=${result.simSec.toFixed(0)}s (day ${result.day}), winner=${result.winner || "(none)"}`);
  }
  if (!result.winner) drawCount++;
  // Game-level snowball metric: spread of city counts.
  const cityCounts = Object.values(result.scores).map((r) => r.cities);
  totalRange += Math.max(...cityCounts) - Math.min(...cityCounts);
  for (const fid of Object.keys(result.scores)) {
    const r = result.scores[fid];
    if (verbose) {
      const tag = r.won ? "[WIN]" : r.eliminated ? "[X]  " : "     ";
      console.log(`    ${tag} ${fid} ${r.strat.padEnd(8)}: cities=${r.cities}, troops=${r.troops}, econ=${r.econ}, score=${r.score.toFixed(1)}`);
    }
    const t = tally[r.strat];
    t.games++;
    t.totalScore += r.score;
    t.scoreSqSum += r.score * r.score;
    if (r.won) t.wins++;
    if (r.eliminated) t.elims++;
    t.cities += r.cities;
    t.troops += r.troops;
    if (r.score < t.lowestScore) t.lowestScore = r.score;
    if (r.score > t.highestScore) t.highestScore = r.score;
  }
}

const elapsed = (Date.now() - tStart) / 1000;
console.log(`\n=== Leaderboard (${elapsed.toFixed(0)}s real) ===`);
const ranked = STRAT_KEYS
  .map((k) => ({ strat: k, ...tally[k] }))
  .filter((r) => r.games > 0)
  .sort((a, b) => (b.totalScore / b.games) - (a.totalScore / a.games));

console.log("Rank Strategy   Games  Wins  Elim  AvgCities AvgTroops  AvgScore  StDev    WinRate");
console.log("---- --------   -----  ----  ----  --------- ---------  --------  -----    -------");
ranked.forEach((r, i) => {
  const avgCities = (r.cities / r.games).toFixed(1);
  const avgTroops = (r.troops / r.games).toFixed(0);
  const avgScore = (r.totalScore / r.games);
  const variance = (r.scoreSqSum / r.games) - (avgScore * avgScore);
  const stdev = Math.sqrt(Math.max(0, variance));
  const winRate = (r.wins / r.games * 100).toFixed(1);
  const label = STRATEGIES[r.strat].label;
  console.log(
    `${(i + 1).toString().padStart(2)}.  ${r.strat.padEnd(9)} ` +
    `${r.games.toString().padStart(5)} ` +
    `${r.wins.toString().padStart(5)} ` +
    `${r.elims.toString().padStart(5)} ` +
    `${avgCities.padStart(10)} ` +
    `${avgTroops.padStart(9)}  ` +
    `${avgScore.toFixed(1).padStart(8)}  ` +
    `${stdev.toFixed(1).padStart(5)}    ` +
    `${winRate.padStart(5)}%   (${label})`
  );
});

const avgRange = (totalRange / assignments.length).toFixed(2);
console.log(`\nSnowball indicator: avg city-count spread per game = ${avgRange} (lower = less polarized)`);
console.log(`Draws (no faction eliminated all others): ${drawCount}/${assignments.length}`);

console.log(`\nWinner: ${ranked[0].strat} — ${STRATEGIES[ranked[0].strat].label}`);
console.log("Recommended config:");
const top = STRATEGIES[ranked[0].strat];
console.log(`  tax=${top.tax}, conscript=${top.conscript}, internal=${top.internal}`);
console.log(`  ratios=${JSON.stringify(top.ratios)}`);
