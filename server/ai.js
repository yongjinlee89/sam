"use strict";

const { applyOrder } = require("./game");
const stratMod = require("./stratagem");
const battleMod = require("./battle");
const tactics = require("./tactics");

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

  // 전투 모드: 내정이 없고 전술만 있다 — 전용 두뇌로 분기.
  if (game.battle) {
    if (tactics.deploying(game)) { tactics.botDeploy(game, playerId); return; }
    if (game.simTime - mem.lastDecide >= Math.max(1.5, 4 * t.decideMul)) {
      mem.lastDecide = game.simTime;
      battleBotTurn(game, playerId, mem, t);
      require("./valor").botTurn(game, playerId);
    }
    stratMod.botStratagemTurn(game, playerId);
    return;
  }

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
  const unitType = Math.random() < cavalryProb ? "cavalry" : require("./empire").footType(role);

  // Affordability check at AI side (server validates anyway).
  const def = require("./empire").FORM_RATES[unitType];
  const goldNeed = Math.ceil(def.goldPerSoldier * size);
  const mpNeed = Math.ceil(def.manpowerMul * size);
  if (emp.gold < goldNeed || emp.manpower < mpNeed) return null;

  return { kind: "formation", unitType, size, role };
}

// === 전투 모드 봇 ============================================================
// 사람과 같은 시야 규칙으로 싸운다 (battle.visibleEnemies) — 숲의 매복에 봇도 속는다.
//  - 중군은 본영을 지킨다.
//  - 적이 안 보이면: 기병은 양 날개 촌락 쪽으로 척후, 보병 본대는 중앙 촌락 →
//    적 본영 순으로 뭉쳐서 전진.
//  - 적이 보이면: 본대는 가장 가까운 적 하나에 화력을 모으고, 기병은 표적의
//    옆구리 지점으로 돌아간 뒤 측면에서 돌입한다.
//  - 수적 열세면 가까운 아군 거점으로 물러나 방진을 친다.
// 같은 명령을 반복해서 내리지 않는다 — 재명령은 경로와 타일 진행도를 초기화해
// 험지에서 부대가 제자리걸음을 하게 만든다.
function battleBotTurn(game, playerId, mem, tt) {
  const mine = game.armies.filter((a) => a.alive && a.ownerId === playerId);
  if (!mine.length) return;
  const myCamp = game.cities.find((c) => c.ownerId === playerId && c.isCapital);
  const enemyCamp = game.cities.find((c) => c.isCapital && c.ownerId && c.ownerId !== playerId);
  const seen = battleMod.visibleEnemies(game, playerId);
  if (!mem.orders) mem.orders = {};

  const issue = (a, order, key) => {
    const idle = (!a.path || a.path.length === 0)
      && !(a._lastCombatT && game.simTime - a._lastCombatT < 4);
    if (mem.orders[a.id] === key && !idle) return;
    // 같은 키라도 한가하게 서 있으면 다시 내린다 (단, 너무 자주는 아님).
    if (mem.orders[a.id] === key && game.simTime - (mem.orderT?.[a.id] || -99) < 12) return;
    mem.orders[a.id] = key;
    if (!mem.orderT) mem.orderT = {};
    mem.orderT[a.id] = game.simTime;
    applyOrder(game, playerId, Object.assign({ armyId: a.id }, order));
  };
  const moveTo = (a, x, y, tag) => {
    if (cheby(a, { x, y }) <= 1) return;
    issue(a, { type: "move", x, y }, "m|" + tag + "|" + x + "," + y);
  };
  const attackArmy = (a, e) => {
    // 표적이 3칸 넘게 움직이면 새 명령으로 본다.
    const key = "a|" + e.id + "|" + Math.round(e.x / 3) + "," + Math.round(e.y / 3);
    issue(a, { type: "attack", targetArmyId: e.id, x: e.x, y: e.y }, key);
  };

  // 사기 붕괴 직전 부대는 본영으로 뺀다.
  // 재정비: 사기가 꺾였거나 군량이 바닥난 부대는 본영으로 물려 쉬게 한다.
  // 충분히 회복(사기 55+, 군량 4일+)할 때까지 전선에 다시 내보내지 않는다 —
  // 이게 없으면 패잔병이 본영과 전선 사이를 오가며 굶어 죽는다.
  if (!mem.rest) mem.rest = {};
  const fit = [];
  for (const a of mine) {
    if (a.battleRole === "guard") { fit.push(a); continue; }
    // 서른 날이 넘으면 양쪽 다 지쳤다 — 더 쉬어 봐야 굶을 뿐이니 남은 힘으로 결판을 낸다.
    const worn = game.day < 30 && (a.morale < 24 || a.supplyDays < 0.5);
    if (game.day >= 30) mem.rest[a.id] = false;
    if (worn) mem.rest[a.id] = true;
    else if (mem.rest[a.id] && a.morale >= 55 && a.supplyDays >= 4) mem.rest[a.id] = false;
    if (!mem.rest[a.id]) { if (a.state !== "retreat") fit.push(a); continue; }
    if (!myCamp) continue;
    if (cheby(a, myCamp) > 8) {
      // 교전 중이면 패주(후퇴 명령), 아니면 본영으로 행군.
      if (a.state !== "retreat" || !a.path || a.path.length === 0) moveTo(a, myCamp.x, myCamp.y, "rest");
    } else if (a.state !== "defend" && a.state !== "fortified") {
      applyOrder(game, playerId, { type: "defend", armyId: a.id });
      mem.orders[a.id] = "resting";
    }
  }

  const guard = fit.find((a) => a.battleRole === "guard");
  const held = tactics.botHeld(game, playerId, seen);
  const ready = fit.filter((a) => a !== guard && !held.has(a.id));
  const errands = tactics.botErrands(game, playerId, ready, seen, { attackArmy, moveTo });
  const field = ready.filter((a) => !errands.has(a.id));

  // 야전군이 소멸했고 본영 근처에 적도 안 보이면, 중군이 직접 적 본영으로 나간다 —
  // 양쪽 수비대가 각자 본영에 틀어박혀 영원히 대치하는 것을 막는다.
  let sortie = false;
  if (!field.length && !held.size && !errands.size && guard && enemyCamp && !seen.some((e) => cheby(e, myCamp || guard) <= 12)) {
    mem.sortieT = mem.sortieT || game.simTime;
    sortie = game.simTime - mem.sortieT > 40;
  } else {
    mem.sortieT = 0;
  }

  // 중군: 본영 사수 (출격 중이 아니면).
  if (guard && sortie) {
    const near = seen.slice().sort((p, q) => cheby(p, guard) - cheby(q, guard))[0];
    if (near && cheby(near, guard) <= 6) attackArmy(guard, near);
    else issue(guard, { type: "attack", x: enemyCamp.x, y: enemyCamp.y }, "sortie");
  } else if (guard && myCamp) {
    const near = seen.filter((e) => cheby(e, myCamp) <= 4).sort((p, q) => cheby(p, myCamp) - cheby(q, myCamp))[0];
    if (near && guard.strength >= near.strength * 0.7 && cheby(guard, myCamp) <= 3) attackArmy(guard, near);
    else moveTo(guard, myCamp.x, myCamp.y, "home");
  }

  if (!field.length) return;
  const inf = field.filter((a) => a.type !== "cavalry");
  const cav = field.filter((a) => a.type === "cavalry");
  const core = inf.length ? inf : field;
  let cx = 0, cy = 0, coreStr = 0;
  for (const a of core) { cx += a.x; cy += a.y; coreStr += a.strength; }
  cx /= core.length; cy /= core.length;
  const centroid = { x: Math.round(cx), y: Math.round(cy) };

  // 본영이 위협받으면 전군 회군.
  const campThreat = myCamp
    ? seen.filter((e) => cheby(e, myCamp) <= 9).sort((p, q) => cheby(p, myCamp) - cheby(q, myCamp))[0]
    : null;

  // 표적: 본영 위협 > 본대에서 가장 가까운 가시 적.
  let target = campThreat || null;
  if (!target && seen.length) {
    target = seen.slice().sort((p, q) => cheby(p, centroid) - cheby(q, centroid))[0];
    if (cheby(target, centroid) > 34) target = null;
  }

  if (target) {
    let enemyStr = 0;
    for (const e of seen) if (cheby(e, target) <= 7) enemyStr += e.strength;
    const ratio = (coreStr + cav.reduce((s, a) => s + a.strength, 0)) / Math.max(1, enemyStr);
    // 20일이 넘도록 결판이 안 나면 계산을 접고 결전을 건다 (대치 고착 방지).
    if (ratio >= tt.attackRatio * 0.85 || campThreat || game.day >= 20) {
      for (const a of core) attackArmy(a, target);
      // 기병: 본대→표적 축의 수직 방향으로 6칸 벗어난 지점에 먼저 가고, 거기서 돌입.
      const ux = target.x - cx, uy = target.y - cy;
      const ul = Math.hypot(ux, uy) || 1;
      const px = -uy / ul, py = ux / ul;
      cav.forEach((a, i) => {
        const side = i % 2 === 0 ? 1 : -1;
        const wx = clamp(Math.round(target.x + px * 6 * side + (ux / ul) * 2), 1, game.map.width - 2);
        const wy = clamp(Math.round(target.y + py * 6 * side + (uy / ul) * 2), 1, game.map.height - 2);
        const key = target.id + "|" + side;
        if (!mem.flank) mem.flank = {};
        const inPos = mem.flank[a.id] === key || cheby(a, { x: wx, y: wy }) <= 2
          || cheby(a, target) <= 3;
        if (inPos) { mem.flank[a.id] = key; attackArmy(a, target); }
        else moveTo(a, wx, wy, "flank" + key);
      });
    } else {
      // 열세: 가장 가까운 아군 거점으로 물러난다.
      const holds = game.cities.filter((c) => c.ownerId === playerId);
      const hold = holds.length
        ? holds.reduce((b, c) => (cheby(c, centroid) < cheby(b, centroid) ? c : b), holds[0])
        : myCamp;
      if (hold) for (const a of field) moveTo(a, hold.x, hold.y, "fallback");
    }
    return;
  }

  // 적이 안 보인다 — 척후를 풀고 본대는 목표로 전진.
  const villages = game.cities.filter((c) => !c.isCapital).sort((p, q) => p.y - q.y);
  const midV = villages.length ? villages[Math.floor(villages.length / 2)] : null;
  let objective = null;
  if (midV && midV.ownerId !== playerId) objective = midV;
  else if (enemyCamp) objective = enemyCamp;
  if (objective) {
    core.forEach((a, i) => {
      // 선두 한 부대만 거점 타일에 올라가 점령하고, 나머지는 주변에 포진한다.
      if (i === 0 || objective.isCapital) {
        issue(a, { type: "attack", x: objective.x, y: objective.y }, "o|" + objective.id);
      } else {
        const off = i % 2 === 0 ? 3 : -3;
        moveTo(a, clamp(objective.x, 1, game.map.width - 2),
          clamp(objective.y + off, 1, game.map.height - 2), "esc" + objective.id);
      }
    });
  }
  // 기병 척후: 북/남 촌락 → 적 본영 측방을 훑는다.
  cav.forEach((a, i) => {
    if (!mem.scout) mem.scout = {};
    const st = mem.scout[a.id] || 0;
    const wing = villages.length ? (i % 2 === 0 ? villages[0] : villages[villages.length - 1]) : null;
    let dest = null;
    if (st === 0 && wing) dest = { x: wing.x, y: wing.y };
    else if (enemyCamp) {
      dest = {
        x: clamp(Math.round((enemyCamp.x + (wing ? wing.x : enemyCamp.x)) / 2), 1, game.map.width - 2),
        y: clamp(enemyCamp.y + (i % 2 === 0 ? -9 : 9), 1, game.map.height - 2),
      };
    }
    if (!dest) return;
    if (cheby(a, dest) <= 3) { mem.scout[a.id] = st === 0 ? 1 : 0; return; }
    moveTo(a, dest.x, dest.y, "scout" + st);
  });
}

function cheby(a, b) { return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)); }
function jitter(r) { return Math.floor((Math.random() - 0.5) * 2 * r); }
function recordOrder(mem, armyId, simT) {
  if (!mem.armyOrderT) mem.armyOrderT = {};
  mem.armyOrderT[armyId] = simT;
}
function clamp(v, lo, hi) { return Math.max(lo, Math.min(hi, v)); }

module.exports = { runBotAI };
