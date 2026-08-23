"use strict";

const { applyOrder } = require("./game");
const stratMod = require("./stratagem");

// Per-bot memory (keyed by playerId, scoped under the game). Earlier this was per-game
// shared, which caused all bots to step on each other's decision cadence.
const memByGame = new WeakMap();
const BASE_DECIDE_INTERVAL = 6;       // sim sec between army-level decisions
const BASE_CITY_INTERVAL = 10;        // sim sec between city-build decisions

// Difficulty knobs the bot uses on each tick. Higher difficulty = thinks faster and
// aggressively earlier. 2026-05: hard/brutal sharpened — they now think roughly
// twice as often, attack at lower odds, and retreat only when truly losing.
const DIFF_TUNE = {
  easy:   { decideMul: 1.6, cityMul: 1.4, aggrDayBase: 14, aggrDayJit: 5,  attackRatio: 1.05, retreatRatio: 0.30 },
  normal: { decideMul: 1.0, cityMul: 1.0, aggrDayBase: 5,  aggrDayJit: 3,  attackRatio: 0.80, retreatRatio: 0.40 },
  hard:   { decideMul: 0.40, cityMul: 0.5, aggrDayBase: 2, aggrDayJit: 1,  attackRatio: 0.55, retreatRatio: 0.55 },
  brutal: { decideMul: 0.22, cityMul: 0.30, aggrDayBase: 1, aggrDayJit: 0, attackRatio: 0.40, retreatRatio: 0.70 },
};

function tune(game) {
  return DIFF_TUNE[game.botDifficulty] || DIFF_TUNE.normal;
}

function runBotAI(game, playerId) {
  if (game.won) return;
  let gameMem = memByGame.get(game);
  if (!gameMem) { gameMem = new Map(); memByGame.set(game, gameMem); }
  let mem = gameMem.get(playerId);
  if (!mem) {
    const t = tune(game);
    mem = {
      lastDecide: -Infinity,
      lastCity: -Infinity,
      lastSpyDay: 0,
      aggressionDay: t.aggrDayBase + Math.floor(Math.random() * (t.aggrDayJit + 1)),
    };
    gameMem.set(playerId, mem);
  }

  const t = tune(game);
  const decideInterval = BASE_DECIDE_INTERVAL * t.decideMul;
  const cityInterval = BASE_CITY_INTERVAL * t.cityMul;

  if (game.simTime - mem.lastDecide >= decideInterval) {
    mem.lastDecide = game.simTime;
    decideArmies(game, playerId, mem);
  }
  if (game.simTime - mem.lastCity >= cityInterval) {
    mem.lastCity = game.simTime;
    decideCities(game, playerId);
  }
  // 계략은 자체 쿨다운(45 sim sec)을 들고 있어 매 tick 호출해도 안전하다.
  // 봇이 안 쓰면 계략은 플레이어 전용 일방 기능이 되어버린다.
  stratMod.botStratagemTurn(game, playerId);
}

function decideArmies(game, playerId, mem) {
  const myArmies = game.armies.filter((a) => a.alive && a.ownerId === playerId);
  if (myArmies.length === 0) return;
  const enemies = game.armies.filter((a) => a.alive && game.isHostile(playerId, a.ownerId));
  const myFaction = game.factions.find((f) => f.id === playerId);
  const enemyFaction = game.factions.find((f) => f.id !== playerId);
  if (!myFaction || !enemyFaction) return;

  const myCapital = game.cities.find((c) => c.ownerId === playerId && c.isCapital);
  const enemyCapital = game.cities.find((c) => c.ownerId === enemyFaction.id && c.isCapital);

  const fighters = myArmies;

  if (fighters.length === 0) return;
  if (game.day < mem.aggressionDay) return; // hold turtle phase

  const targets = game.cities.filter((c) => game.isHostile(playerId, c.ownerId));
  if (targets.length === 0) return;
  const myCities = game.cities.filter((c) => c.ownerId === playerId);

  // CAMPAIGN TARGET (hard/brutal only): every decision pass, pick THE single most
  // attractive enemy city across the whole map and route every idle attacker
  // through it. This is what makes high-diff bots feel "살벌" — armies converge
  // instead of scattering. The pick is grudge-weighted, weakness-weighted, and
  // ignores border-first so deep strikes are on the table.
  const myEmp = game.empires[playerId];
  const diff = myEmp?.botDifficulty;
  let campaignTarget = null;
  if ((diff === "hard" || diff === "brutal") && fighters.length >= 2) {
    let best = null, bestS = Infinity;
    for (const c of targets) {
      const g = (myEmp?.grudges?.[c.ownerId]) || 0;
      const grudgeW = g > 0 ? Math.max(0.20, 1 - g / 5000) : 1.0;
      let garrisonNear = 0;
      for (const e of enemies) {
        if (e.ownerId !== c.ownerId) continue;
        if (cheby(e, c) <= 3) garrisonNear += e.strength;
      }
      const wallBonus = c.buildings ? (c.buildings.walls || 0) * 700 : 0;
      const effDef = garrisonNear + wallBonus + (c.isCapital ? 900 : 0);
      // Average distance to our armies — proxy for "how easily can the empire
      // bring force here". Closer to our overall position = better target.
      let avgD = 0;
      for (const f of fighters) avgD += cheby(f, c);
      avgD /= fighters.length;
      const score = avgD * grudgeW * (1 + effDef / 1500);
      if (score < bestS) { bestS = score; best = c; }
    }
    campaignTarget = best;
  }


  // For each idle/defending fighter, assign a target.
  for (const f of fighters) {
    // Survival overrides.
    if (f.morale < 30 || f.supplyDays < -1) {
      if (f.state !== "retreat") applyOrder(game, playerId, { type: "retreat", armyId: f.id });
      continue;
    }
    // Skip armies that have an active delegation policy — policy.js drives them
    // with the same smart heuristics the human player gets. ai.js only steers
    // armies the bot is "manually" controlling (starting garrison, etc.).
    const polKind = f.policy?.kind || "manual";
    if (polKind !== "manual") continue;
    const idle = (f.state === "defend" || f.state === "fortified") && (!f.path || f.path.length === 0);
    if (!idle) continue;

    // ANTI-OSCILLATION (2026-05): once a bot army is on or adjacent to a non-friendly
    // city, leave it there — it's actively pressing/capturing or holding the gate.
    // Without this guard, every decideArmies tick redirects them to a new target,
    // creating the "공격했다 말았다" pattern.
    let pressing = null;
    for (const c of game.cities) {
      if (c.ownerId === playerId) continue;
      if (Math.abs(c.x - f.x) <= 1 && Math.abs(c.y - f.y) <= 1) { pressing = c; break; }
    }
    if (pressing) {
      // If we're adjacent but not on the city tile, keep pushing onto it.
      if (f.x !== pressing.x || f.y !== pressing.y) {
        applyOrder(game, playerId, { type: "attack", armyId: f.id, x: pressing.x, y: pressing.y });
      }
      continue;
    }
    // Per-army cooldown: once a target was issued, don't redirect for ~30 sim sec
    // unless the army has clearly arrived idle without an active target.
    const lastOrder = mem.armyOrderT && mem.armyOrderT[f.id];
    if (lastOrder != null && (game.simTime - lastOrder) < 30) continue;

    // Engage adjacent enemy if winnable. Threshold scales with difficulty —
    // brutal bots will attack at lower odds and retreat less.
    const tt = tune(game);
    const closeEn = enemies.map((e) => ({ e, d: cheby(e, f) }))
      .sort((a, b) => a.d - b.d).find((k) => k.d <= 6);
    if (closeEn) {
      const ratio = f.strength / Math.max(1, closeEn.e.strength);
      if (ratio >= tt.attackRatio) {
        applyOrder(game, playerId, { type: "attack", armyId: f.id, targetArmyId: closeEn.e.id, x: closeEn.e.x, y: closeEn.e.y });
        recordOrder(mem, f.id, game.simTime);
        continue;
      }
      if (ratio < tt.retreatRatio) {
        applyOrder(game, playerId, { type: "retreat", armyId: f.id });
        recordOrder(mem, f.id, game.simTime);
        continue;
      }
    }

    // High-diff bots: if a campaign target was chosen this pass and this army is
    // big enough to contribute, route them straight there — concentrated force.
    let tgt = null;
    if (campaignTarget && f.strength >= 600) {
      tgt = campaignTarget;
    }
    if (!tgt) {
      // Per-army best target. Scoring weights:
      //   - distance from this army (linear)
      //   - border-first (lighter for hard/brutal so they leapfrog)
      //   - 원수(grudge) score (high-diff multiplier sharper)
      //   - weakness (under-defended = preferred, especially for grudge enemies)
      const empireExp = diff === "brutal" ? 0.6 : diff === "hard" ? 1.0 : 1.5;
      const grudgeFloor = diff === "brutal" ? 0.18 : diff === "hard" ? 0.25 : 0.30;
      const grudgeDivisor = diff === "brutal" ? 4500 : diff === "hard" ? 5500 : 6000;
      const scored = targets.map((c) => {
        const d = cheby(c, f);
        const capWeight = c.isCapital ? 0.55 : 1.0;
        const ownWeight = c.ownerId ? 1.0 : 0.65;
        let bdToOwn = Infinity;
        for (const own of myCities) {
          const dd = cheby(own, c);
          if (dd < bdToOwn) bdToOwn = dd;
        }
        const empireDist = bdToOwn === Infinity ? 100 : bdToOwn;
        // Map-size-normalized distance (was /10 — on the ×5 map that locked
        // bots into their home region; see policy.js distNormOf rationale).
        const distNorm = Math.max(10, (game.map.width + game.map.height) / 40);
        const empireW = Math.pow(1 + empireDist / distNorm, empireExp);
        const g = (myEmp && myEmp.grudges && c.ownerId && myEmp.grudges[c.ownerId]) || 0;
        const grudgeW = g > 0 ? Math.max(grudgeFloor, 1 - g / grudgeDivisor) : 1.0;
        let garrisonNear = 0;
        for (const e of enemies) {
          if (e.ownerId !== c.ownerId) continue;
          const ed = cheby(e, c);
          if (ed <= 3) garrisonNear += e.strength;
        }
        const wallBonus = c.buildings ? (c.buildings.walls || 0) * 700 : 0;
        const effDef = garrisonNear + wallBonus + (c.isCapital ? 900 : 0);
        const weakExp = g > 1500 ? 1.2 : 0.6;
        const weaknessW = Math.pow(1 + effDef / 1200, weakExp);
        return { c, score: d * empireW * ownWeight * capWeight * grudgeW * weaknessW };
      }).sort((a, b) => a.score - b.score);
      tgt = scored[0].c;
    }

    // Tiny units (< 200) shouldn't solo-attack a city; have them defend.
    if (f.strength < 250) {
      if (myCities.length) {
        const home = myCities.reduce((b, c) => cheby(c, f) < cheby(b, f) ? c : b, myCities[0]);
        if (cheby(home, f) > 1) {
          applyOrder(game, playerId, { type: "move", armyId: f.id, x: home.x, y: home.y });
          recordOrder(mem, f.id, game.simTime);
        }
      }
      continue;
    }

    applyOrder(game, playerId, { type: "attack", armyId: f.id, x: tgt.x, y: tgt.y });
    recordOrder(mem, f.id, game.simTime);
  }

  // Spies every 5 days.
  if (game.day - mem.lastSpyDay >= 5 && game.day >= 4 && enemyCapital) {
    mem.lastSpyDay = game.day;
    applyOrder(game, playerId, {
      type: "spy",
      x: clamp(enemyCapital.x + jitter(6), 0, game.map.width - 1),
      y: clamp(enemyCapital.y + jitter(5), 0, game.map.height - 1),
    });
  }
}

function decideCities(game, playerId) {
  const cities = game.cities.filter((c) => c.ownerId === playerId);
  const emp = game.empires[playerId];
  if (!emp) return;

  // Caps to prevent unit spam.
  const myArmies = game.armies.filter((a) => a.alive && a.ownerId === playerId);
  const armyCap = 14; // hard cap
  const overArmyCap = myArmies.length >= armyCap;
  const overstock = emp.manpower < 800;
  const queuedUnits = cities.reduce((s, c) => s + c.buildQueue.filter((q) => q.kind === "unit").length, 0);
  const tooManyQueued = queuedUnits >= 4;

  for (const c of cities) {
    if (c.buildQueue.length >= 2) continue;
    if (overstock && c.buildings.granary === 0 && c.buildings.walls >= 1 && c.buildings.barracks >= 1) continue;

    // Decide priority based on empire state and current city.
    // Priorities:
    // 1. If walls < 1, build walls (defense).
    // 2. If granary < 1 and pop near max, build granary.
    // 3. If barracks < 1, build barracks.
    // 4. Otherwise recruit a unit (rotating types).
    const want = pickBuildOrder(c, emp, game, { skipUnits: overArmyCap || tooManyQueued });
    if (!want) continue;
    if (want.kind === "building") {
      applyOrder(game, playerId, { type: "city:enqueue", cityId: c.id, kind: "building", key: want.key });
    } else if (want.kind === "formation") {
      applyOrder(game, playerId, { type: "city:form", cityId: c.id, unitType: want.unitType, size: want.size, role: want.role });
    }
  }

  // Adjust policy: high tax if low gold, high conscription if early-mid game.
  const totalStr = myArmies.reduce((s, a) => s + a.strength, 0);
  const goalStr = 6000 + game.day * 60;

  if (emp.gold < 300 && emp.taxRate !== "high") {
    applyOrder(game, playerId, { type: "empire:policy", taxRate: "high" });
  } else if (emp.gold > 1500 && emp.taxRate !== "medium") {
    applyOrder(game, playerId, { type: "empire:policy", taxRate: "medium" });
  }

  if (totalStr < goalStr * 0.6 && emp.conscription !== "high") {
    applyOrder(game, playerId, { type: "empire:policy", conscription: "high" });
  } else if (totalStr > goalStr && emp.conscription !== "medium") {
    applyOrder(game, playerId, { type: "empire:policy", conscription: "medium" });
  }
}

function pickBuildOrder(c, emp, game, opts) {
  const totalQueued = c.buildQueue;
  const queuedBuilding = (key) => totalQueued.filter((q) => q.kind === "building" && q.key === key).length;
  const queuedUnit = totalQueued.filter((q) => q.kind === "unit").length;

  if (c.buildings.walls + queuedBuilding("walls") < (c.isCapital ? 2 : 1)) {
    return { kind: "building", key: "walls" };
  }
  if (c.buildings.granary + queuedBuilding("granary") < 1 && c.population >= 6) {
    return { kind: "building", key: "granary" };
  }
  if (c.buildings.barracks + queuedBuilding("barracks") < 1) {
    return { kind: "building", key: "barracks" };
  }
  if (c.buildings.market + queuedBuilding("market") < 1 && emp.gold < 500) {
    return { kind: "building", key: "market" };
  }

  if (opts && opts.skipUnits) {
    // Buildings only - level-up something useful.
    if (c.buildings.walls + queuedBuilding("walls") < 3 && c.isCapital) return { kind: "building", key: "walls" };
    if (c.buildings.market + queuedBuilding("market") < 2) return { kind: "building", key: "market" };
    return null;
  }

  if (queuedUnit >= 1) return null;

  // Size: scale with empire wealth.
  const size = emp.gold > 1500 && emp.manpower > 3500 ? 2000
             : emp.gold > 700  && emp.manpower > 1500 ? 1000
             : 500;
  // Role: pick whichever of the three (guard/expand/conquer) is most under-represented
  // vs empire.roleRatios. Early game biases toward expand to grab neutrals.
  const own = game.armies.filter((a) => a.alive && a.ownerId === c.ownerId);
  const ratios = emp.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 };
  const totals = { guard: 0, expand: 0, conquer: 0 };
  let total = 0;
  for (const a of own) {
    const k = a.policy?.kind || "manual";
    if (k === "guard") { totals.guard += a.strength; total += a.strength; }
    else if (k === "conquer") { totals.conquer += a.strength; total += a.strength; }
    else if (k === "expand" || k === "auto") { totals.expand += a.strength; total += a.strength; }
  }
  let role;
  if (total === 0) {
    role = Object.entries(ratios).sort((x, y) => y[1] - x[1])[0][0];
  } else {
    let bestRole = "expand", bestShort = -Infinity;
    for (const rk of ["guard", "expand", "conquer"]) {
      const sh = (ratios[rk] || 0) - (totals[rk] / total);
      if (sh > bestShort) { bestShort = sh; bestRole = rk; }
    }
    role = bestRole;
  }
  if (game.day < 8 && role === "conquer") role = "expand"; // early-game safety
  // Two unit types only. Cavalry bias depends on the chosen role.
  const cavalryProb = role === "conquer" ? 0.45 : role === "guard" ? 0.10 : 0.25;
  const unitType = Math.random() < cavalryProb ? "cavalry" : "infantry";

  // Affordability check at AI side (server validates anyway).
  const def = require("./empire").FORM_RATES[unitType];
  const goldNeed = Math.ceil(def.goldPerSoldier * size);
  const mpNeed = Math.ceil(def.manpowerMul * size);
  if (emp.gold < goldNeed || emp.manpower < mpNeed) return null;

  return { kind: "formation", unitType, size, role };
}

function cheby(a, b) { return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)); }
function jitter(r) { return Math.floor((Math.random() - 0.5) * 2 * r); }
function recordOrder(mem, armyId, simT) {
  if (!mem.armyOrderT) mem.armyOrderT = {};
  mem.armyOrderT[armyId] = simT;
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

module.exports = { runBotAI };
