"use strict";

// Verify the bot AI defaults after the tournament-driven update. Run several
// 4-bot games where each faction uses the SAME difficulty profile from
// BOT_DIFFICULTY (no preset overrides) and observe whether they end up
// roughly balanced — if one keeps getting crushed, something's off.

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));

const difficulties = ["easy", "normal", "hard", "brutal"];
const games = 4;
const simMin = 25;

console.log(`=== Bot Profile Verification: ${games} games × ${simMin} min, all 4 bots same diff ===`);

for (const diff of difficulties) {
  console.log(`\n--- ${diff.toUpperCase()} ---`);
  let totalCities = 0, totalTroops = 0, totalGold = 0;
  let maxCities = 0, minCities = Infinity;
  for (let g = 0; g < games; g++) {
    const factions = [
      { id: "p1", name: "위", color: "#4090d0", isBot: true },
      { id: "p2", name: "촉", color: "#d05050", isBot: true },
      { id: "p3", name: "오", color: "#40c070", isBot: true },
      { id: "p4", name: "한", color: "#d0a040", isBot: true },
    ];
    const game = createGame({ width: 180, height: 120, factions, botDifficulty: diff });
    const targetT = simMin * 60;
    while (game.simTime < targetT && !game.won) game.tick(200);

    const cityCounts = factions.map((f) => game.cities.filter((c) => c.ownerId === f.id).length);
    const troops = factions.map((f) =>
      game.armies.filter((a) => a.alive && a.ownerId === f.id).reduce((s, a) => s + a.strength, 0)
    );
    const golds = factions.map((f) => Math.round(game.empires[f.id].gold));
    const elim = factions.map((f) => !!game.eliminated[f.id]).filter(Boolean).length;
    console.log(
      `  game ${g + 1}: cities=[${cityCounts.join(",")}] troops=[${troops.join(",")}] elim=${elim} winner=${game.won || "-"}`
    );
    cityCounts.forEach((c) => { totalCities += c; if (c > maxCities) maxCities = c; if (c < minCities) minCities = c; });
    troops.forEach((t) => totalTroops += t);
    golds.forEach((g) => totalGold += g);
  }
  const avgC = (totalCities / (4 * games)).toFixed(1);
  const avgT = (totalTroops / (4 * games)).toFixed(0);
  const avgG = (totalGold / (4 * games)).toFixed(0);
  console.log(`  AVG: cities/faction=${avgC}, troops=${avgT}, gold=${avgG}, range=[${minCities}..${maxCities}]`);
}
