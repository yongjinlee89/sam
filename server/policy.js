"use strict";

const { findPath } = require("./pathfinding");
const { tileFootprint } = require("./combat");

// Per-army standing orders. Server re-evaluates each army's policy every
// POLICY_INTERVAL sim seconds and may issue path/state changes accordingly.
//
// Policy shapes:
//   { kind: "manual" }
//   { kind: "guard",  cityId }
//   { kind: "siege",  cityId }
//   { kind: "hunt"  }                 // seek nearest enemy army with favorable odds
//   { kind: "auto"  }                 // empire-posture-driven free agent

// Sim seconds between policy re-evaluations per army. Bumped 4→8 (2026-05) so
// idle/garrisoned armies don't burn through abandon-memory and bounce between
// borderline targets every couple seconds.
const POLICY_INTERVAL = 8;

function defaultPolicy() {
  return { kind: "manual" };
}

function setArmyPolicy(army, policy) {
  if (!policy || !policy.kind) policy = { kind: "manual" };
  army.policy = policy;
  army._lastPolicyDecide = -Infinity;
}

// Called whenever the player issues a direct manual order; downgrades policy.
function bumpToManual(army) {
  if (!army) return;
  army.policy = { kind: "manual" };
}

function processArmyPolicies(game) {
  for (const a of game.armies) {
    if (!a.alive) continue;
    const pol = a.policy || (a.policy = defaultPolicy());
    if (pol.kind === "manual") continue;
    if (game.simTime - (a._lastPolicyDecide || -Infinity) < POLICY_INTERVAL) continue;
    // Don't re-evaluate during/just-after combat — let the engagement resolve.
    if (a._lastCombatT && game.simTime - a._lastCombatT < 8) continue;

    // Active-siege lock: if we're standing on a non-friendly city (capture in
    // progress), DON'T re-evaluate the policy at all. The army has clearly
    // committed; let the capture finish, the defender arrive, or morale break it.
    let onCapturing = false;
    for (const c of game.cities) {
      if (game.isHostile(a.ownerId, c.ownerId) && c.x === a.x && c.y === a.y) { onCapturing = true; break; }
    }
    if (onCapturing) {
      // Still tag the timestamp so cooldown stays normal once we leave.
      a._lastPolicyDecide = game.simTime;
      continue;
    }

    // Anti-oscillation: while marching toward a committed target with a live path,
    // re-eval at a relaxed cadence so we don't bail mid-march.
    const movingToTarget = (a.state === "march" || a.state === "attack" || a.state === "retreat")
      && a.path && a.path.length > 0
      && a.target;
    if (movingToTarget) {
      if (game.simTime - (a._lastPolicyDecide || -Infinity) < POLICY_INTERVAL * 4) continue;
    }
    a._lastPolicyDecide = game.simTime;
    decide(game, a, pol);
  }
}

// Top-level dispatcher.
function decide(game, a, pol) {
  // Survival overrides — only at truly desperate state, not on first sign of trouble.
  if (a.morale < 14 || a.supplyDays < -2.5) {
    retreatToNearestCity(game, a);
    return;
  }
  // Post-retreat rest: armies that just bailed from a stronger relief sit tight at
  // the nearest own city for ~1.5 game days before considering another sortie.
  // Without this they march, get scared, retreat, march, repeat — every few seconds.
  if (inPostRetreatRest(a, game.simTime)) {
    const home = nearestOwnCity(game, a);
    if (home) {
      if (cheby(a, home) === 0) {
        a.path = []; a.state = a.fortLevel > 0 ? "fortified" : "defend";
      } else {
        pathToward(game, a, home.x, home.y, "retreat");
      }
      return;
    }
  }
  switch (pol.kind) {
    case "guard":   return doGuard(game, a, pol);
    case "expand":  return doAuto(game, a, { posture: "expand" });    // 평정
    case "conquer": return doConquer(game, a, pol);                    // 공격
    case "siege":   return doSiege(game, a, pol);
    case "hunt":    return doHunt(game, a, pol);
    case "auto":    return doAuto(game, a, pol);                       // legacy: empire posture
  }
}

// Restrict candidate cities to the empire's designated 공격 대상. If the player has
// chosen a target faction, conquer armies only consider that faction's cities (with
// neutrals as a fallback when no targeted-enemy city is reachable, so units don't
// just stand idle). Returns the original list when no target is set.
function filterToConquerTarget(game, a, candidates) {
  const emp = game.empires[a.ownerId];
  const targetId = emp && emp.conquerTargetId;
  if (!targetId) return candidates;
  const targeted = candidates.filter((c) => c.ownerId === targetId);
  if (targeted.length > 0) return targeted;
  // Fallback: neutrals are still fair game (they're not a "different empire") so the
  // army can keep growing while waiting for a path to the designated enemy.
  const neutrals = candidates.filter((c) => !c.ownerId);
  return neutrals.length > 0 ? neutrals : [];
}

// --- Conquer: march on a winnable non-friendly city, swap target after capture. ---
function doConquer(game, a, pol) {
  // Hold the assigned primary unless it became ours (or no longer matches the
  // empire's designated 공격 대상 — the player may have switched targets).
  const emp = game.empires[a.ownerId];
  const targetId = emp && emp.conquerTargetId;
  let target = pol.primaryCityId
    ? game.cities.find((c) => c.id === pol.primaryCityId && game.isHostile(a.ownerId, c.ownerId))
    : null;
  if (target && targetId && target.ownerId && target.ownerId !== targetId) {
    target = null; // primary belongs to a non-designated faction now — repick.
  }

  // Re-pick if no primary, or we've been stuck on the primary for a while with no progress.
  const stuckOnPrimary = target && a._lastCombatT && (game.simTime - a._lastCombatT) > 60
    && a.strength < a.maxStrength * 0.7;

  if (!target || stuckOnPrimary) {
    pruneAbandoned(a, game.simTime);
    let candidates = game.cities.filter((c) => game.isHostile(a.ownerId, c.ownerId));
    if (candidates.length === 0) {
      // Literally no foreign cities — total victory or starting state.
      a.policy = { kind: "manual" };
      a.path = []; a.state = "defend";
      return;
    }
    candidates = filterToConquerTarget(game, a, candidates);
    if (candidates.length === 0) {
      // Designated target faction has no reachable cities right now — wait, don't
      // wander off attacking unrelated empires. Hold position; policy is preserved.
      a.path = []; a.state = "defend";
      return;
    }
    // Drop ALL recently-abandoned targets (we may have bounced off several).
    if (a._abandonedTargets) {
      const filtered = candidates.filter((c) => !isAbandonedTarget(a, c.id));
      if (filtered.length > 0) candidates = filtered;
    }
    // If we're re-picking because of "stuck", treat the old primary as abandoned too.
    if (stuckOnPrimary && pol.primaryCityId) {
      markAbandonedTarget(a, pol.primaryCityId, game.simTime);
      const filtered = candidates.filter((c) => c.id !== pol.primaryCityId);
      if (filtered.length > 0) candidates = filtered;
    }
    const empSelf = game.empires[a.ownerId];
    const scored = candidates.map((c) => {
      const d = cheby(c, a);
      const def = defenseAt(game, c);
      const overlap = ownCommitTo(game, a.ownerId, c, a.id);
      const winRatio = a.strength / Math.max(300, def);
      const winW = winRatio < 0.55 ? 4.0 : winRatio < 0.85 ? 1.6 : 1.0;
      const overlapW = Math.max(0.7, 1 - overlap * 0.15);
      const ownW = c.ownerId ? 1.0 : 0.7;
      const empireDist = distToOwn(game, a.ownerId, c);
      const empireW = Math.pow(1 + empireDist / distNormOf(game), 1.5);
      const converging = enemyConvergingTo(game, a.ownerId, c);
      const trapW = 1 + converging / 1500;
      const grudgeW = grudgeWeight(empSelf, c.ownerId);
      return { c, score: d * empireW * winW * overlapW * ownW * trapW * grudgeW };
    }).sort((x, y) => x.score - y.score);
    target = scored[0].c;
    pol.primaryCityId = target.id;
  }

  // 공격 위임은 commitment. Only refuse if we'd be obliterated (group strength
  // less than half of defender effective). Otherwise march and finish the job —
  // the doSiege loop now skips the relief-retreat for conquer too.
  const groupStr = nearbyFriendlyStrength(game, a, 5);
  const def = defenseAt(game, target);
  const winRatio = groupStr / Math.max(300, def);
  if (winRatio < 0.5) {
    markAbandonedTarget(a, target.id, game.simTime);
    pol.primaryCityId = null;
    const home = nearestOwnCity(game, a);
    if (home) {
      if (cheby(a, home) === 0) {
        a.path = []; a.state = a.fortLevel > 0 ? "fortified" : "defend";
      } else {
        pathToward(game, a, home.x, home.y, "march");
      }
    } else {
      a.path = []; a.state = "defend";
    }
    return;
  }
  doSiege(game, a, { kind: "siege", cityId: target.id });
}

// --- Guard a city: stay near, intercept threats ---
//
// Smart distribution: every GUARD_REBALANCE sim sec the engine reconsiders which of
// our cities this guard should sit at, picking the one with the highest unmet "need"
// (border proximity + nearby threats + capital floor − existing garrison). This makes
// 수비 위임 spread units across cities and stack them on the borders rather than
// piling them all on the nearest one.
const GUARD_REBALANCE = 25; // sim sec
const BORDER_REACH = 30;    // tiles within which an enemy/neutral city counts as "border pressure"

function cityBorderScore(game, ownerId, city) {
  let s = 0;
  for (const oc of game.cities) {
    if (oc.id === city.id) continue;
    if (oc.ownerId === ownerId) continue;
    const d = cheby(oc, city);
    if (d > BORDER_REACH) continue;
    const w = oc.ownerId ? 1.0 : 0.45; // enemy cities pull harder than neutrals
    s += w * Math.max(0, 1 - d / BORDER_REACH);
  }
  return s;
}

function pickGuardCity(game, a) {
  const own = game.cities.filter((c) => c.ownerId === a.ownerId);
  if (!own.length) return null;
  const myArmies = game.armies.filter((aa) => aa.alive && aa.ownerId === a.ownerId);

  const scored = own.map((c) => {
    const border = cityBorderScore(game, a.ownerId, c);
    let threat = 0;
    for (const e of game.armies) {
      if (!e.alive || e.ownerId === a.ownerId) continue;
      const d = cheby(e, c);
      if (d <= 18) threat += e.strength * (1 - d / 20);
    }
    let garrison = 0;
    for (const f of myArmies) {
      if (f.id === a.id) continue;
      const fk = f.policy?.kind || "";
      if (fk === "guard" && f.policy?.cityId === c.id) garrison += f.strength;
      else if (cheby(f, c) <= 1) garrison += f.strength * 0.6;
    }
    const capFloor = c.isCapital ? 1800 : 0;
    // Threat weight bumped 1.4 → 4.0: an actively-threatened city pulls guards
    // far more than a quiet border one.
    const want = capFloor + 1200 + border * 3000 + threat * 4.0;
    const deficit = Math.max(0, want - garrison);
    const d = cheby(a, c);
    return { c, deficit, score: -deficit + d * 6 };
  }).sort((x, y) => x.score - y.score);

  return scored[0].c;
}

// Find the most urgently threatened own city within reach of this army. "Threat"
// here means hostile units adjacent to or right next to the city walls. Used as
// an emergency override in doGuard so a guard army responds immediately when a
// neighbouring city comes under siege, instead of waiting for the next rebalance.
function mostThreatenedCity(game, a) {
  const own = game.cities.filter((c) => c.ownerId === a.ownerId);
  let best = null, bestScore = 0;
  for (const c of own) {
    let nearby = 0;
    for (const e of game.armies) {
      if (!e.alive || e.ownerId === a.ownerId) continue;
      const d = cheby(e, c);
      // Only count truly close threats (besieging or 1-2 tiles out).
      if (d <= 5) nearby += e.strength * (1 - d / 7);
    }
    if (nearby < 250) continue; // ignore stragglers
    const distToCity = cheby(a, c);
    if (distToCity > 30) continue; // can't realistically respond
    // Closer + bigger threat wins.
    const score = nearby / Math.max(1, distToCity);
    if (score > bestScore) { bestScore = score; best = c; }
  }
  return best;
}

function doGuard(game, a, pol) {
  // EMERGENCY: any of our cities under active siege within reach? Reassign
  // immediately, bypassing the 25-sec rebalance window. Closer/bigger threats win.
  const urgent = mostThreatenedCity(game, a);
  if (urgent && urgent.id !== pol.cityId) {
    pol.cityId = urgent.id;
    a._guardCityT = game.simTime;
  } else {
    // Smart re-pick: if no city assigned, or it's been a while since last consideration,
    // reconsider which city we should sit at based on current needs.
    const needsRepick = !pol.cityId
      || !game.cities.find((cc) => cc.id === pol.cityId && cc.ownerId === a.ownerId)
      || (game.simTime - (a._guardCityT || -Infinity)) > GUARD_REBALANCE;
    if (needsRepick) {
      const best = pickGuardCity(game, a);
      if (best && best.id !== pol.cityId) {
        pol.cityId = best.id;
        a._guardCityT = game.simTime;
      } else if (!a._guardCityT) {
        a._guardCityT = game.simTime;
      }
    }
  }
  const c = game.cities.find((cc) => cc.id === pol.cityId);
  if (!c || c.ownerId !== a.ownerId) {
    // Lost or no longer ours -> fall back to manual.
    a.policy = { kind: "manual" };
    return;
  }

  const d = cheby(a, c);

  // Enemy near the guarded city? intercept if winnable.
  const threats = game.armies.filter((e) => e.alive && game.isHostile(a.ownerId, e.ownerId))
    .map((e) => ({ e, d: cheby(e, c) }))
    .filter((k) => k.d <= 6 + tileFootprint(k.e.strength))
    .sort((x, y) => x.d - y.d);

  // If already adjacent to a threat, stay engaged.
  const adjacentThreat = game.armies.find((e) =>
    e.alive && game.isHostile(a.ownerId, e.ownerId) && cheby(e, a) <= 1
  );
  if (adjacentThreat) {
    if (a.state !== "attack" && a.state !== "retreat") a.state = "attack";
    return;
  }

  if (threats.length) {
    const t = threats[0];
    const ratio = a.strength / Math.max(1, t.e.strength);
    if (ratio >= 0.75) {
      pathToward(game, a, t.e.x, t.e.y, "attack");
      return;
    }
    if (d > 0) pathToward(game, a, c.x, c.y, "march");
    else { a.path = []; a.state = c.buildings && c.buildings.walls > 0 ? "fortified" : "defend"; a.fortLevel = Math.max(a.fortLevel, c.buildings ? c.buildings.walls : 0); }
    return;
  }

  // No threat: sit on city tile UNLESS we've been idle and there's a neutral
  // city nearby — reactive expansion. Guard armies that just sit waste their
  // potential in the early game; this lets them poach neutrals while still
  // being available for emergency recall (handled by mostThreatenedCity above).
  // Keep policy.kind="guard" so once we own the new neutral, the guard tick
  // will re-pick a real threat-frontier city to garrison.
  if (d > 0) { pathToward(game, a, c.x, c.y, "march"); return; }

  // At post. Check for nearby threats within 12 tiles before launching reactive expansion.
  let threatNearby = false;
  for (const e of game.armies) {
    if (!e.alive || e.ownerId === a.ownerId) continue;
    if (cheby(e, a) <= 12 && e.strength >= 400) { threatNearby = true; break; }
  }
  if (!threatNearby && a.strength >= 600) {
    // Find nearest neutral city within 18 tiles.
    let nearest = null, bestD = 19;
    for (const cc of game.cities) {
      if (cc.ownerId) continue; // neutrals only
      const dd = cheby(cc, a);
      if (dd < bestD) { bestD = dd; nearest = cc; }
    }
    if (nearest) {
      const { findPath } = require("./pathfinding");
      const path = findPath(game.map, { x: a.x, y: a.y }, { x: nearest.x, y: nearest.y });
      if (path && path.length > 0) {
        a.path = path; a.target = { x: nearest.x, y: nearest.y };
        a.state = "attack";
        return;
      }
    }
  }
  a.path = []; a.state = a.fortLevel > 0 ? "fortified" : "defend";
}

// --- Siege a city: march and stay adjacent until captured ---
function doSiege(game, a, pol) {
  const c = game.cities.find((cc) => cc.id === pol.cityId);
  if (!c) { a.policy = { kind: "manual" }; return; }
  if (c.ownerId === a.ownerId) {
    // Captured already -> hold city or roam idle (manual).
    a.policy = { kind: "manual" };
    a.path = []; a.state = "defend";
    return;
  }

  const d = cheby(a, c);
  // Are we already engaged with an adjacent enemy? Don't run away mid-fight.
  const adjacentEnemy = game.armies.find((e) =>
    e.alive && game.isHostile(a.ownerId, e.ownerId) && cheby(e, a) <= 1
  );
  if (adjacentEnemy) {
    if (a.state !== "attack" && a.state !== "retreat") a.state = "attack";
    return;
  }

  // Are we currently sitting on the target city tile (capture in progress)?
  const onTargetTile = (a.x === c.x && a.y === c.y);

  // Conquer policy = full commitment. The player explicitly told this army to
  // attack, so don't bounce off because of relief; only the survival override
  // at the top of decide() (morale < 14 or supplyDays < -2.5) breaks the siege.
  // For other policies (auto/expand) we still bail when a much stronger relief
  // force is nearby, since those are AI-driven and shouldn't suicide.
  const isConquer = a.policy?.kind === "conquer";
  if (!isConquer) {
    const enemies = game.armies.filter((e) => e.alive && game.isHostile(a.ownerId, e.ownerId));
    const close = enemies
      .map((e) => ({ e, d: cheby(e, a) }))
      .sort((x, y) => x.d - y.d)
      .find((k) => k.d <= 5);
    const reliefThreshold = onTargetTile ? 2.6 : 1.8;
    if (close && close.e.strength > a.strength * reliefThreshold) {
      markAbandonedTarget(a, pol.cityId, game.simTime);
      markPostRetreatRest(a, game.simTime); // forced home-rest before next sortie
      retreatToNearestCity(game, a);
      return;
    }
  }

  if (d > 0) {
    if (!a.path || a.path.length === 0 || a.target?.x !== c.x || a.target?.y !== c.y) {
      pathToward(game, a, c.x, c.y, "attack");
    }
  } else {
    a.path = []; a.state = "attack";
  }
}

// --- Abandoned-target memory ---
// When an army gives up on a target (refit, relief retreat, repeated failure),
// remember the target for ABANDON_TTL sim seconds so it doesn't get re-picked
// immediately. We track MULTIPLE recent targets so an army doesn't ping-pong
// between two equally-bad cities.
const ABANDON_TTL = 300;        // sim sec ≈ 5 game days
const POST_RETREAT_REST = 90;   // forced home-rest after a relief-forced retreat

function markAbandonedTarget(a, cityId, simTime) {
  if (!cityId) return;
  if (!a._abandonedTargets) a._abandonedTargets = {};
  a._abandonedTargets[cityId] = simTime + ABANDON_TTL;
  // Legacy single-id field kept in sync for any old reads.
  a._abandonedTargetId = cityId;
  a._abandonedTargetT = simTime;
  if (a._autoTargetId === cityId) a._autoTargetId = null;
}
function pruneAbandoned(a, simTime) {
  if (!a._abandonedTargets) return;
  for (const id in a._abandonedTargets) {
    if (a._abandonedTargets[id] <= simTime) delete a._abandonedTargets[id];
  }
  // Backwards-compat for the older single-field codepath.
  if (a._abandonedTargetId && !a._abandonedTargets[a._abandonedTargetId]) {
    a._abandonedTargetId = null;
  }
}
function isAbandonedTarget(a, cityId) {
  return !!(a._abandonedTargets && a._abandonedTargets[cityId]);
}
function markPostRetreatRest(a, simTime) {
  a._postRetreatT = simTime;
}
function inPostRetreatRest(a, simTime) {
  return a._postRetreatT && (simTime - a._postRetreatT) < POST_RETREAT_REST;
}

// --- Hunt: seek an isolated enemy we can beat without being dogpiled by reinforcements. ---
function doHunt(game, a) {
  const enemies = game.armies.filter((e) => e.alive && game.isHostile(a.ownerId, e.ownerId));
  if (enemies.length === 0) { a.path = []; a.state = "defend"; return; }

  // Score each candidate: prefer close, weak, isolated targets.
  const scored = enemies
    .map((e) => {
      const d = cheby(e, a);
      // Sum of OTHER enemies near this candidate — high = ambush risk.
      let support = 0;
      for (const o of enemies) {
        if (o === e) continue;
        const od = cheby(o, e);
        if (od <= 5) support += o.strength * (1 - od / 6);
      }
      const totalThreat = e.strength + support * 0.6;
      // Solo can engage up to 1.4× our strength; with friends nearby, more.
      const groupStr = nearbyFriendlyStrength(game, a, 4);
      const winRatio = groupStr / Math.max(200, totalThreat);
      return { e, d, winRatio };
    })
    .filter((k) => k.winRatio >= 0.85)
    .sort((x, y) => x.d - y.d);

  if (!scored.length) {
    // Nothing beatable nearby — pull back to refit/regroup.
    retreatToNearestCity(game, a);
    return;
  }
  const t = scored[0].e;
  if (cheby(a, t) > 0) pathToward(game, a, t.x, t.y, "attack");
}

// Estimate effective defense of a city (garrison strength + walls + capital bonus).
function defenseAt(game, city) {
  let s = 0;
  for (const e of game.armies) {
    if (!e.alive || e.ownerId !== city.ownerId) continue;
    if (cheby(e, city) <= 1) s += e.strength;
  }
  const wallBonus = (city.buildings ? city.buildings.walls : 0) * 700;
  const capBonus = city.isCapital ? 900 : 0;
  return s + wallBonus + capBonus;
}

// Count own armies already heading to / sitting on this city (for spreading targets out).
function ownCommitTo(game, ownerId, city, excludeId) {
  let n = 0;
  for (const a of game.armies) {
    if (!a.alive || a.ownerId !== ownerId || a.id === excludeId) continue;
    const onIt = cheby(a, city) <= 3;
    const headingTo = a.target && a.target.x === city.x && a.target.y === city.y;
    if (onIt || headingTo) n++;
  }
  return n;
}

function nearestOwnCity(game, a) {
  let best = null, bd = Infinity;
  for (const c of game.cities) {
    if (c.ownerId !== a.ownerId) continue;
    const d = cheby(c, a);
    if (d < bd) { bd = d; best = c; }
  }
  return best;
}

// Distance from a candidate city to the empire's nearest owned city. Used to score
// "expand from the border outward" — picking the closest non-friendly city to our
// own territory rather than a deep-interior target across the map.
// Distance normalizer for target scoring. The /10 constant was tuned on small
// maps; on the ×5 continent (900×560) it made anything beyond the home region
// score as unreachable, so armies only ever ate nearby neutrals and never
// marched on actual enemies. Scales with map size: ~36 on the full map.
function distNormOf(game) {
  return Math.max(10, (game.map.width + game.map.height) / 40);
}

function distToOwn(game, ownerId, city) {
  let bd = Infinity;
  for (const c of game.cities) {
    if (c.ownerId !== ownerId) continue;
    const d = cheby(c, city);
    if (d < bd) bd = d;
  }
  return bd === Infinity ? 100 : bd;
}

// Sum of enemy strength heading toward (or sitting near) a candidate city. A high
// value means we'd be walking into a relief force — used to penalize "obvious trap"
// targets so the AI/delegation prefers easier, isolated cities.
function enemyConvergingTo(game, ownerId, city) {
  let total = 0;
  for (const e of game.armies) {
    if (!e.alive || e.ownerId === ownerId) continue;
    // Same-faction garrison reinforcing this city counts as relief.
    const friendlyToCity = e.ownerId === city.ownerId;
    const dCity = cheby(e, city);
    if (dCity > 12) continue;
    const proximityW = 1 - dCity / 14;
    const allegianceW = friendlyToCity ? 1.0 : 0.5; // hostile-to-us-but-not-defender still threatens flanks
    total += e.strength * proximityW * allegianceW;
  }
  return total;
}

// Grudge multiplier: cities owned by an empire we've taken heavy damage from get a
// score bonus (lower score = more attractive). Score is multiplied by grudgeW so
// values < 1 favor the target. A 5000-grudge attacker drops cities to ~0.5×, an
// extreme 20000+ grudge drops to 0.25×.
function grudgeWeight(emp, cityOwnerId) {
  if (!emp || !emp.grudges || !cityOwnerId) return 1.0;
  const g = emp.grudges[cityOwnerId] || 0;
  if (g <= 0) return 1.0;
  return Math.max(0.25, 1 - g / 8000);
}

// Combined nearby friendly strength (for "is this fight winnable as a group" calls).
function nearbyFriendlyStrength(game, a, radius) {
  let s = a.strength;
  for (const f of game.armies) {
    if (!f.alive || f.ownerId !== a.ownerId || f.id === a.id) continue;
    if (cheby(f, a) <= radius) s += f.strength * 0.7; // discounted because not co-located yet
  }
  return s;
}

// Find largest friendly we should rally with (small unit joining a bigger force).
function nearestRallyAnchor(game, a, radius) {
  let best = null, bestStr = a.strength * 1.6;
  for (const f of game.armies) {
    if (!f.alive || f.ownerId !== a.ownerId || f.id === a.id) continue;
    if (f.strength <= bestStr) continue;
    if (cheby(f, a) > radius) continue;
    best = f; bestStr = f.strength;
  }
  return best;
}

// --- Auto: empire posture decides, with strength/refit/spread awareness ---
//
// Anti-oscillation rules ("갈팡질팡 방지"):
//   * Refit uses HYSTERESIS — once the army starts refitting it stays home until ALL
//     stats are well-recovered, not just past the entry threshold.
//   * Target picks are STICKY — current target is kept unless a new option is meaningfully
//     better (>=30% lower score), and never switched within 20 sim sec of the last switch.
//   * Same stickiness applied to defensive guard target.
//
function doAuto(game, a, pol) {
  // Posture: explicit override (from "expand" kind dispatch) > empire posture > default.
  const posture = (pol && pol.posture)
    || (game.empires[a.ownerId] && game.empires[a.ownerId].posture)
    || "expand";

  // Are we sitting on an enemy/neutral city tile right now (active capture in progress)?
  // If so, refit threshold becomes stricter — we don't bail out of a near-done siege.
  const onCity = game.cities.find((cc) => cc.x === a.x && cc.y === a.y);
  const activeSiege = onCity && game.isHostile(a.ownerId, onCity.ownerId);

  // Refit hysteresis. Enter when any stat is bad; exit only when ALL stats are
  // truly recovered. 2026-05: bumped exit thresholds (supply 10→12, morale 75→85,
  // strength 0.7→0.85) so an army doesn't sortie at half-strength, take a beating,
  // come home, leave again — the classic "공격했다 말았다" cycle.
  const enterRefit = activeSiege
    ? (a.supplyDays < 1 || a.morale < 25 || a.strength < a.maxStrength * 0.25)
    : (a.supplyDays < 4 || a.fatigue > 80 || a.morale < 45 || a.strength < a.maxStrength * 0.45);
  const fullyRecovered = a.supplyDays >= 12 && a.fatigue <= 20 && a.morale >= 85 && a.strength >= a.maxStrength * 0.85;
  if (a._refitting && fullyRecovered) a._refitting = false;
  else if (!a._refitting && enterRefit) a._refitting = true;

  if (a._refitting) {
    // Mark the target we're abandoning so we don't bounce right back to it after refit.
    if (a._autoTargetId) markAbandonedTarget(a, a._autoTargetId, game.simTime);
    const home = nearestOwnCity(game, a);
    if (home) {
      if (cheby(a, home) === 0) {
        a.path = []; a.state = a.fortLevel > 0 ? "fortified" : "defend";
      } else {
        pathToward(game, a, home.x, home.y, "march");
      }
      return;
    }
    // No own city to refit at — fall through to acting.
  }
  // Expire stale abandoned-target memory so we can pick it again later.
  pruneAbandoned(a, game.simTime);

  // Tiny units (< 600) seek a stronger friendly to rally with rather than soloing a city.
  if (a.strength < 600) {
    const anchor = nearestRallyAnchor(game, a, 14);
    if (anchor) {
      if (cheby(a, anchor) > 1) pathToward(game, a, anchor.x, anchor.y, "march");
      else { a.path = []; a.state = "defend"; }
      return;
    }
  }

  // Defensive posture: spread guards across own cities, prefer under-defended ones nearby.
  // Sticky target: keep current guard city unless meaningfully better candidate appears AND
  // we haven't just switched.
  if (posture === "defensive") {
    const own = game.cities.filter((c) => c.ownerId === a.ownerId);
    if (own.length) {
      const scored = own.map((c) => {
        let garrison = 0;
        for (const f of game.armies) {
          if (!f.alive || f.ownerId !== a.ownerId || f.id === a.id) continue;
          if (cheby(f, c) <= 2) garrison += f.strength;
        }
        let threat = 0;
        for (const e of game.armies) {
          if (!e.alive || e.ownerId === a.ownerId) continue;
          const d = cheby(e, c);
          if (d <= 10) threat += e.strength * (1 - d / 12);
        }
        const score = garrison * 0.6 - threat * 0.8 + cheby(c, a) * 15 + (c.isCapital ? -200 : 0);
        return { c, score };
      }).sort((x, y) => x.score - y.score);

      const chosen = pickStickyTarget(game, a, scored, "_guardCityId", "_guardCityT", 60, 0.5);
      doGuard(game, a, { kind: "guard", cityId: chosen.id });
      return;
    }
  }

  const enemyOwned = game.cities.filter((c) => c.ownerId && game.isHostile(a.ownerId, c.ownerId));
  const neutrals = game.cities.filter((c) => c.ownerId === null);

  if (posture === "aggressive") {
    const groupStrength = nearbyFriendlyStrength(game, a, 4);
    const enemies = game.armies.filter((e) => e.alive && game.isHostile(a.ownerId, e.ownerId));
    const close = enemies
      .map((e) => ({ e, d: cheby(e, a) }))
      .filter((k) => k.d <= 8 && k.e.strength < groupStrength * 0.85)
      .sort((x, y) => x.d - y.d)[0];
    if (close) { pathToward(game, a, close.e.x, close.e.y, "attack"); return; }
  }

  let candidates = enemyOwned.concat(neutrals);
  if (posture === "aggressive" && enemyOwned.length) candidates = enemyOwned;
  candidates = filterToConquerTarget(game, a, candidates);
  // Drop ALL recently-abandoned targets so we don't ping-pong between two equally-
  // bad cities (single-id memory had that exact failure mode).
  if (a._abandonedTargets) {
    const filtered = candidates.filter((c) => !isAbandonedTarget(a, c.id));
    if (filtered.length > 0) candidates = filtered;
  }
  if (candidates.length === 0) { a.path = []; a.state = "defend"; return; }

  const empSelf = game.empires[a.ownerId];
  const scored = candidates.map((c) => {
    const d = cheby(c, a);
    const def = defenseAt(game, c);
    const overlap = ownCommitTo(game, a.ownerId, c, a.id);
    const winRatio = a.strength / Math.max(300, def);
    const winW = winRatio < 0.55 ? 5.0 : winRatio < 0.85 ? 1.8 : winRatio > 1.6 ? 0.8 : 1.0;
    const overlapW = 1 + overlap * 0.7;
    const ownW = c.ownerId ? (posture === "aggressive" ? 0.8 : 1.15) : 0.65;
    const capW = c.isCapital
      ? (posture === "aggressive" ? 0.65 : 1.6)
      : 1.0;
    const empireDist = distToOwn(game, a.ownerId, c);
    const empireExp = posture === "aggressive" ? 1.2 : 1.6;
    const empireW = Math.pow(1 + empireDist / distNormOf(game), empireExp);
    const converging = enemyConvergingTo(game, a.ownerId, c);
    const trapW = 1 + converging / 1500;
    const grudgeW = grudgeWeight(empSelf, c.ownerId);
    return { c, score: d * empireW * winW * overlapW * ownW * capW * trapW * grudgeW };
  }).sort((x, y) => x.score - y.score);

  // Strong stickiness: minLifetime 60 sim sec (≈1 game day) and acceptRatio 0.5
  // means we only swap targets if the new candidate is at least 2× better.
  const chosen = pickStickyTarget(game, a, scored, "_autoTargetId", "_autoTargetT", 60, 0.5);

  // "Don't march to certain death" gate: if even the chosen target's defenders are
  // strong enough that we (plus nearby allies) can't reasonably take it, fall back
  // to a friendly city to grow instead of bouncing 500-strong squads off walls.
  const groupStr = nearbyFriendlyStrength(game, a, 5);
  const def = defenseAt(game, chosen);
  const winRatio = groupStr / Math.max(300, def);
  // Allow a fight if we have at least 70% of the defender's effective strength
  // counting nearby friendlies. Stronger threshold than the per-city decisions
  // since this is the up-front commit, not mid-siege bail-out.
  if (winRatio < 0.85) {
    if (chosen.id) markAbandonedTarget(a, chosen.id, game.simTime);
    const home = nearestOwnCity(game, a);
    if (home) {
      if (cheby(a, home) === 0) {
        a.path = []; a.state = a.fortLevel > 0 ? "fortified" : "defend";
      } else {
        pathToward(game, a, home.x, home.y, "march");
      }
    } else {
      a.path = []; a.state = "defend";
    }
    return;
  }
  doSiege(game, a, { kind: "siege", cityId: chosen.id });
}

// Sticky target chooser: prefer the previously chosen city while it is still a candidate
// and either (a) we switched recently (< minLifetime sim sec ago) or (b) the new best
// isn't meaningfully better (current.score <= best.score / acceptRatio, since lower=better).
function pickStickyTarget(game, a, scored, idField, tField, minLifetime, acceptRatio) {
  const prevId = a[idField];
  const prevT = a[tField] || 0;
  if (prevId) {
    const prev = scored.find((s) => s.c.id === prevId);
    if (prev) {
      const tooSoon = (game.simTime - prevT) < minLifetime;
      const stillGoodEnough = prev.score <= scored[0].score / Math.max(0.1, acceptRatio);
      if (tooSoon || stillGoodEnough) return prev.c;
    }
  }
  const newChoice = scored[0].c;
  if (a[idField] !== newChoice.id) {
    a[idField] = newChoice.id;
    a[tField] = game.simTime;
  }
  return newChoice;
}

// --- helpers ---
function cheby(a, b) { return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)); }

function pathToward(game, a, tx, ty, state) {
  // Skip redundant A*: if we already have a live path to the same target, just refresh state.
  // At high sim speed (200×) policy re-eval fires every 100ms; without this guard the same
  // unreachable lookup runs 10× per second per army and starves the event loop.
  if (a.path && a.path.length > 0 && a.target && a.target.x === tx && a.target.y === ty) {
    if (state && a.state !== state) a.state = state;
    return;
  }
  // Cool down repeated findPath failures to the same target: if a recent attempt failed,
  // don't retry until POLICY_INTERVAL × 3 has elapsed.
  const failKey = (tx | 0) * 100000 + (ty | 0);
  if (a._pathFailKey === failKey && a._pathFailT && (game.simTime - a._pathFailT) < POLICY_INTERVAL * 3) {
    return;
  }
  const path = findPath(game.map, { x: a.x, y: a.y }, { x: tx, y: ty });
  if (!path || path.length === 0) {
    a._pathFailKey = failKey;
    a._pathFailT = game.simTime;
    return;
  }
  a._pathFailKey = null;
  a.path = path;
  a.moveProgress = 0;
  a.target = { x: tx, y: ty };
  a.state = state || "march";
}

function retreatToNearestCity(game, a) {
  const own = game.cities.filter((c) => c.ownerId === a.ownerId);
  if (!own.length) return;
  const c = own.reduce((b, c) => cheby(c, a) < cheby(b, a) ? c : b, own[0]);
  if (cheby(a, c) === 0) {
    a.path = []; a.state = a.fortLevel > 0 ? "fortified" : "defend";
    return;
  }
  pathToward(game, a, c.x, c.y, "retreat");
}

module.exports = {
  defaultPolicy, setArmyPolicy, bumpToManual,
  processArmyPolicies,
  POLICY_INTERVAL,
};
