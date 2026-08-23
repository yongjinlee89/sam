"use strict";

// Headless balance simulator. Requires the same server modules the live game uses,
// creates a game, steps it forward in fixed real-ms ticks, and reports metrics.
//
// Usage: node sim/headless.js [simMinutes] [botDifficulty]
//   simMinutes default 10. botDifficulty: easy/normal/hard/brutal (default normal)
//
// Reports every "interval" sim seconds: army count, total strength, gold/food/mp,
// and combat events seen in that window.

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));

const simMinutes = parseFloat(process.argv[2]) || 10;
const diff = process.argv[3] || "normal";

const factions = [
  { id: "p1", name: "한",   color: "#d0a040", isBot: false },
  { id: "p2", name: "위",   color: "#4090d0", isBot: true  },
  { id: "p3", name: "오",   color: "#40c070", isBot: true  },
  { id: "p4", name: "촉",   color: "#d05050", isBot: true  },
];

console.log(`=== SAM headless sim: ${simMinutes} sim-min, difficulty=${diff} ===`);
const game = createGame({ width: 180, height: 120, factions, botDifficulty: diff });
console.log(`map ${180}x${120}, cities=${game.cities.length}, armies=${game.armies.length}`);

// Force everyone (including p1) into autoForm + autoDelegate so the AI/policy
// engines drive armies. Player faction would normally idle without orders.
for (const f of factions) {
  const emp = game.empires[f.id];
  emp.autoForm = true;
  emp.autoDelegate = true;
  emp.autoInternal = true;
}

// Speed multiplier: game.tick uses (realMs/1000) * speed = sim seconds.
// With speed=10 (default UI "1x"), 1 real-sec = 10 sim-sec. We step in fixed
// 100ms real-time chunks (= 1 sim-sec per tick at speed=10).
const TICK_MS = 100;
const TARGET_SIM_SEC = simMinutes * 60;
const REPORT_EVERY_SIM_SEC = 30;
let lastReportAt = 0;

// Track combat events: count and totals seen between reports.
let combatLineCount = 0;
let totalCasualties = 0;
const origEvents = game.events;
// We can't easily wrap push; just scan the events list each report and diff by index.
let eventsSeenIdx = 0;

function summarize() {
  const lines = [];
  lines.push(`\n--- sim t=${game.simTime.toFixed(1)}s (day ${game.day}) ---`);
  // Per-faction summary.
  for (const f of factions) {
    const emp = game.empires[f.id];
    const ownArmies = game.armies.filter((a) => a.alive && a.ownerId === f.id);
    const ownCities = game.cities.filter((c) => c.ownerId === f.id);
    const totalStr = ownArmies.reduce((s, a) => s + a.strength, 0);
    const tag = f.isBot ? `BOT-${diff}` : "PLAYER";
    const elim = game.eliminated[f.id] ? ` *ELIM@${game.eliminated[f.id].toFixed(0)}s*` : "";
    lines.push(
      `  ${f.id}/${f.name} (${tag})${elim}: ` +
      `cities=${ownCities.length}, armies=${ownArmies.length}, troops=${totalStr}, ` +
      `gold=${(emp.gold | 0)}, food=${(emp.food | 0)}, mp=${(emp.manpower | 0)}` +
      (emp._foodShortage ? `, FOOD_DEBT=${emp._foodShortage.toFixed(0)}` : "")
    );
  }
  // Combat events since last report.
  let battles = 0, casualtiesThis = 0;
  for (let i = eventsSeenIdx; i < game.events.length; i++) {
    const ev = game.events[i];
    if (/전투:/.test(ev.text)) {
      battles++;
      // Try to extract -N -N from "전투: X(-A) vs Y(-B)"
      const m = ev.text.match(/-(\d+)\D+-(\d+)/);
      if (m) casualtiesThis += parseInt(m[1], 10) + parseInt(m[2], 10);
    }
    if (/와해|점령됨|사기 붕괴/.test(ev.text)) {
      lines.push(`  ! ${ev.text}`);
    }
  }
  eventsSeenIdx = game.events.length;
  lines.push(`  battles=${battles} (casualties ~${casualtiesThis})`);
  console.log(lines.join("\n"));
}

console.log("Starting tick loop...");
const start = Date.now();
while (game.simTime < TARGET_SIM_SEC && !game.won) {
  game.tick(TICK_MS);
  if (game.simTime - lastReportAt >= REPORT_EVERY_SIM_SEC) {
    summarize();
    lastReportAt = game.simTime;
  }
}
summarize();

const realElapsed = (Date.now() - start) / 1000;
console.log(`\n=== Done. real=${realElapsed.toFixed(1)}s, sim=${game.simTime.toFixed(1)}s, winner=${game.won || "(none)"} ===`);

// Final balance probe: pick a battle scenario and measure how long 1k vs 1k actually lasts.
console.log("\n--- BALANCE PROBE: 1k inf vs 1k inf, neutral terrain ---");
const { resolveBattle } = require(path.join(__dirname, "..", "server", "combat.js"));
const { generateMap } = require(path.join(__dirname, "..", "server", "map.js"));
const probeMap = generateMap(50, 50, 1, []);
const att = {
  ownerId: "X", x: 25, y: 25, type: "infantry",
  strength: 1000, maxStrength: 1000,
  morale: 90, fatigue: 0, training: 65, supplyDays: 14,
  state: "attack", fortLevel: 0, alive: true,
};
const def = {
  ownerId: "Y", x: 25, y: 25, type: "infantry",
  strength: 1000, maxStrength: 1000,
  morale: 90, fatigue: 0, training: 65, supplyDays: 14,
  state: "defend", fortLevel: 0, alive: true,
};
let probeSec = 0;
const PROBE_DT = 1; // 1 sim-sec ticks
while (att.strength > 1 && def.strength > 1 && probeSec < 3000) {
  const { attLoss, defLoss } = resolveBattle(probeMap, att, def, PROBE_DT, null);
  att.strength -= attLoss;
  def.strength -= defLoss;
  probeSec += PROBE_DT;
  if (probeSec % 60 === 0) {
    console.log(`  t=${probeSec}s (day ${(probeSec / 60).toFixed(1)}): att=${att.strength.toFixed(0)} mor=${att.morale.toFixed(0)} fat=${att.fatigue.toFixed(0)} / def=${def.strength.toFixed(0)} mor=${def.morale.toFixed(0)} fat=${def.fatigue.toFixed(0)}`);
  }
}
console.log(`  outcome at t=${probeSec}s (${(probeSec/60).toFixed(1)} sim-days): att=${att.strength.toFixed(0)}, def=${def.strength.toFixed(0)}`);
