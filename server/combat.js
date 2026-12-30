"use strict";

const { tileAt } = require("./map");
const formationMod = require("./formation");
const { isGorge } = require("./battle");
const physics = require("./physics");

// Realistic-ish combat simulation:
// - Two armies in adjacent tiles engage, exchanging casualties per tick.
// - Frontage (contact area) caps how many soldiers can engage at once.
//   Tile size scales with army size (sqrt of strength), so frontage = min footprint of two armies.
// - Modifiers: terrain (defender's tile), morale, fatigue, supply, training, formation,
//   unit type matchup, fortifications, flanking.
// - Casualties are exchanged via lanchester-square-ish but bounded by frontage.

function tileFootprint(strength) {
  // Tile-radius for visual + frontage. 2026-05: rebased /800 → /600 so大軍
  // sprawl across multiple tiles visibly. Combat frontage scales with this too,
  // so massive battles resolve dramatically rather than poking at single tiles.
  // 500=0.91  1k=1.29  2k=1.83  5k=2.89  10k=4.08  20k=5.77  50k=9.13  100k=12.91
  return Math.max(1, Math.sqrt(strength / 600));
}

function frontageOf(att, def) {
  // Smaller side caps the front, but attacker rotates fresh men in over time.
  const r = Math.min(tileFootprint(att.strength), tileFootprint(def.strength));
  return Math.max(40, r * 700);
}

function unitTypeAdvantage(attType, defType) {
  // Two unit types: infantry vs cavalry. Cavalry has a flat edge in open engagements
  // (charge bonus); pay-off balance is via gold cost (cavalry 3.5× more per soldier).
  const m = {
    infantry: { infantry: 1.0,  cavalry: 0.88, archer: 1.35, crossbow: 1.28 },
    cavalry:  { infantry: 1.20, cavalry: 1.0,  archer: 1.65, crossbow: 1.45 },
    // 원거리 병종은 붙잡히면 약하다 — 사격은 ranged.js 가 따로 처리한다.
    archer:   { infantry: 0.60, cavalry: 0.45, archer: 1.0,  crossbow: 0.95 },
    crossbow: { infantry: 0.68, cavalry: 0.55, archer: 1.05, crossbow: 1.0 },
  };
  return (m[attType] && m[attType][defType]) || 1.0;
}

function stanceMods(army) {
  // 2026-05 sixth pass: defender bonuses dialed back from overshoot.
  // Previous: defend 1.35, fortified 1.50 — felt impossible to capture.
  // Now: defend 1.25, fortified 1.38. Still meaningful reward for digging in,
  // but conquest is achievable with a 1.5-2× force advantage.
  switch (army.state) {
    case "march":     return { atk: 0.95, def: 0.80 };
    case "defend":    return { atk: 0.88, def: 1.25 };
    case "build":     return { atk: 0.50, def: 1.15 };
    case "fortified": return { atk: 0.88, def: 1.38 };
    case "attack":    return { atk: 1.18, def: 0.90 };
    case "retreat":   return { atk: 0.40, def: 0.55 };
    case "skirmish":  return { atk: 1.05, def: 1.00 };
    default:          return { atk: 1.0, def: 1.0 };
  }
}

function moraleFactor(m) {
  // morale 0..100. <20 = rout risk, >80 = inspired. Maps to 0.55..1.20.
  return 0.55 + (m / 100) * 0.65;
}

function fatigueFactor(f) {
  // fatigue 0..100. Higher = worse.
  return 1.0 - (f / 100) * 0.35;
}

function supplyFactor(s) {
  // supplyDays remaining. Below 0 = starving, above = full.
  if (s >= 3) return 1.0;
  if (s <= -3) return 0.45;
  return 0.45 + ((s + 3) / 6) * 0.55;
}

function trainingFactor(t) {
  // 0..100 -> 0.7..1.25
  return 0.7 + (t / 100) * 0.55;
}

// Distance from attacker to nearest friendly city. Models supply train length,
// communication lag, fresh-troop reserves. Up to 15 tiles is "home theater" with
// no penalty; 35+ tiles is deep into hostile territory at 0.75× combat power.
function overExtendPenalty(game, att) {
  if (!game || !att.ownerId || !game.cities) return 1.0;
  let minD = Infinity;
  for (const c of game.cities) {
    if (c.ownerId !== att.ownerId) continue;
    const d = Math.max(Math.abs(c.x - att.x), Math.abs(c.y - att.y));
    if (d < minD) { minD = d; if (d <= 15) break; }
  }
  if (!isFinite(minD)) return 0.80; // no cities — totally homeless army
  if (minD <= 15) return 1.0;
  if (minD >= 35) return 0.75;
  return 1.0 - ((minD - 15) / 20) * 0.25;
}

// Rout multiplier on casualties. Broken-morale units take far more losses
// per tick — gives losing-side armies a real "collapse" curve rather than
// the linear bleed that makes battles drag forever. Encourages comebacks
// (winning side wraps up fast) and faster decisive engagements.
function routMul(u) {
  if (u.morale < 12) return 1.60;
  if (u.morale < 30) return 1.25;
  return 1.0;
}

// Compute power per side, then casualties per tick.
// dtSec = sim seconds elapsed this tick.
// `game` is optional and only used for overExtendPenalty (city lookup); older
// callers that pass nothing will simply skip the penalty.
// `opts` (2026-05 grand update) carries combat-reality context:
//   flankers          — distinct enemy armies pressing the defender (≥1)
//   attackerEngageAge — sim-seconds since the attacker first made contact
function resolveBattle(map, att, def, dtSec, defenderCity, game, opts) {
  const atkTile = tileAt(map, att.x, att.y);
  const defTile = tileAt(map, def.x, def.y);
  if (!atkTile || !defTile) return { attLoss: 0, defLoss: 0 };

  const attStance = stanceMods(att);
  const defStance = stanceMods(def);

  const matchup = unitTypeAdvantage(att.type, def.type);

  // 진형 & 방향 (2026-12 전투 개편): 공격이 수비의 정면/측면/배후 어디로
  // 들어오는지에 따라 수비력이 갈린다. 장사진 측면을 잡으면 학살이 된다.
  const form = formationMod.combatMods(att, def, game ? game.simTime : 0);

  // Baseline fort bonus per level — 0.10 → 0.12 (still meaningful, less harsh).
  // 전투 모드: 수비력은 교환비에 제곱으로 들어간다(내 손실↓ × 적 손실↑). 전국 모드의
  // 성벽·향토 보정을 그대로 곱하면 본영 안은 1:26 의 철옹성이 되므로 훨씬 작게 잡는다.
  const field = !!(game && game.battle);
  let fortBonus = def.fortLevel ? 1.0 + (field ? 0.07 : 0.12) * def.fortLevel : 1.0;

  // Defender on their own city tile gets stacked bonuses on top of the baseline:
  // stone-walls add +0.08/level (so walls go from +0.10 base → +0.18 effective),
  // capital adds +0.20, watchtower adds +0.05/level for spotting, and a flat
  // home-soil ×1.35 multiplier for militia/civilians/familiar streets. A maxed
  // capital ends up around 2.4× per soldier — historically appropriate.
  let cityDefMul = 1.0;
  if (defenderCity && defenderCity.ownerId === def.ownerId) {
    const walls = defenderCity.buildings ? defenderCity.buildings.walls : 0;
    // 2026-05 sixth pass: defender values dialed back. wall 0.12 → 0.10,
    // capital +0.30 → +0.22, watchtower 0.08 → 0.06, home-soil 1.55 → 1.42.
    // Max capital (walls 3, tower 3, capital, fort 2):
    //   fortBonus = 1 + 0.12*2 + 0.10*3 + 0.22 + 0.06*3 = 1.94
    //   cityDefMul = 1.42
    //   → 2.76× per soldier (vs 3.41× over-buff, vs 2.35× original)
    fortBonus += 0.10 * walls;
    if (defenderCity.isCapital) fortBonus += field ? 0.08 : 0.22;
    if (defenderCity.buildings && defenderCity.buildings.watchtower > 0) {
      fortBonus += 0.06 * defenderCity.buildings.watchtower;
    }
    cityDefMul = field ? 0.86 : 1.42;     // 전장의 본영은 목책뿐 (타일 자체의 ×1.2 는 그대로)
  }

  // Overextension: an attacker far from any of own cities fights at -25%.
  // Defender is always at home theater (they ARE the home), so only attacker
  // carries this penalty.
  // 전장은 보급·화살로 원정의 부담을 따로 치르므로 여기서 또 깎지 않는다.
  const overExtend = game && !field ? overExtendPenalty(game, att) : 1.0;

  // 장수 보정 (2026-05): 무력 drives attack, 통솔 drives defense. Stats are
  // centered at 60 — a legendary 97-무력 commander adds ~+15% attack, a poor
  // 40-무력 one costs -8%. Unled armies fight at baseline.
  const attGenMul = att._gen ? 1 + (att._gen.war - 60) * 0.004 : 1.0;
  const defGenMul = def._gen ? 1 + (def._gen.lead - 60) * 0.003 : 1.0;

  // Attacker's attack mod from their tile (e.g., charging from hill is fine; from marsh is bad).
  const attBase = att.strength
    * attStance.atk
    * moraleFactor(att.morale)
    * fatigueFactor(att.fatigue)
    * supplyFactor(att.supplyDays)
    * trainingFactor(att.training)
    * atkTile.attackMod
    * matchup
    * overExtend
    * attGenMul
    * form.atkMul;

  const defBase = def.strength
    * defStance.def
    * moraleFactor(def.morale)
    * fatigueFactor(def.fatigue)
    * supplyFactor(def.supplyDays)
    * trainingFactor(def.training)
    * defTile.defenseMod
    * fortBonus
    * cityDefMul
    * defGenMul
    * form.defMul
    * (1 / Math.max(0.5, matchup));

  // Footprint-based frontage: smaller side caps the front. Attacker rotates fresh men
  // through (effective engaged scales with attacker size, capped by 2x defender frontage).
  // 진형이 전면 폭을 바꾼다: 학익진은 넓게 펼치고(×1.5), 장사진은 좁다(×0.45).
  const rA = tileFootprint(att.strength) * form.attFrontMul;
  const rB = tileFootprint(def.strength) * form.defFrontMul;
  // 협곡: 전열이 좁아 양측 모두 일부만 싸운다. 대군의 우위(포위 가담분)도 사라진다.
  const gorge = !!(game && game.battle && isGorge(map, def.x, def.y));
  const baseFront = Math.max(40, Math.min(rA, rB) * 700) * (gorge ? 0.65 : 1);
  let defEng = Math.min(def.strength, baseFront);
  let attEng = Math.min(att.strength, Math.max(baseFront, Math.min(rA * 700, baseFront * (gorge ? 1 : 2))));
  // 전장: 어림한 폭 대신 실제로 맞닿은 길이가 교전 인원을 정한다 (physics.js).
  const touch = opts && opts.contact;
  if (touch) {
    const eng = physics.engaged(touch.L, Math.max(att._touch || 0, def._touch || 0)), share = (u) => u.strength * touch.L / Math.max(touch.L, u._touch || 0);
    const depth = Math.pow(share(att) / Math.max(1, share(def)), 0.3);   // 이 전선 뒤에 선 병력이 두터우면 교대가 빠르다
    attEng = Math.min(att.strength, eng * Math.max(0.75, Math.min(1.45, depth)));
    defEng = Math.min(def.strength, eng * Math.max(0.75, Math.min(1.45, 1 / depth)));
  }

  const attPerMan = attBase / Math.max(1, att.strength);
  const defPerMan = defBase / Math.max(1, def.strength);

  // 2026-05 fourth pass: 0.0038 → 0.0015. Player asked for "much longer"
  // battles. A balanced 1k-vs-1k bout now runs ~15 sim days — a proper
  // campaign-length engagement. Fatigue caps at 100 within ~80 sec which
  // shaves another 35% off the kill rate for the second half, so the tail
  // of a battle drags even more (matches "armies bled out over weeks").
  // 전투 모드(game.combatRateMul=3)는 한 판이 수 분 안에 결판나도록 사상 속도를 올린다.
  const baseRate = 0.0015 * ((game && game.combatRateMul) || 1);
  // Defender takes losses in proportion to attackers engaged (more attackers = more pressure).
  // Attacker takes losses in proportion to defenders engaged (limited by frontage).
  const noiseFactor = 0.85 + Math.random() * 0.3;
  let attLoss = defEng * baseRate * (defPerMan / Math.max(0.1, attPerMan)) * dtSec * noiseFactor;
  let defLoss = attEng * baseRate * (attPerMan / Math.max(0.1, defPerMan)) * dtSec * noiseFactor;

  // === Combat-reality modifiers (2026-05 grand update) ===
  const o = opts || {};

  // Flanking / encirclement: each additional distinct army pressing the
  // defender adds +12% to their casualties (cap +36% at 4 armies). Models
  // divided frontage, threatened flanks, and morale strain of being surrounded.
  if (touch) {
    // 포위도: 감싸인 쪽은 더 죽고, 조여들면 칼을 휘두를 틈이 없다.
    const ca = physics.crush(att), cd = physics.crush(def);
    defLoss *= cd.take * ca.deal; attLoss *= ca.take * cd.deal;
    if (physics.pinned(game, def)) { defLoss *= 1.25; def.morale = Math.max(0, def.morale - 0.06 * dtSec); }
    if (physics.pinned(game, att)) { attLoss *= 1.25; att.morale = Math.max(0, att.morale - 0.06 * dtSec); }
    if (def._cover > 0.45) def.morale = Math.max(0, def.morale - 0.12 * (def._cover - 0.45) * dtSec);
    if (att._cover > 0.45) att.morale = Math.max(0, att.morale - 0.12 * (att._cover - 0.45) * dtSec);
  } else if (o.flankers > 1) {
    const flankMul = 1 + Math.min(0.36, (o.flankers - 1) * 0.12);
    defLoss *= flankMul;
    // Being surrounded also drains morale faster (resolve below applies it).
    def.morale = Math.max(0, def.morale - 0.05 * (o.flankers - 1) * dtSec);
  }

  // Charge phase: the first ~8 sim-seconds of a fresh engagement. Cavalry hits
  // hardest on the charge (lance impact), infantry gets a modest first-clash
  // edge. After the charge window, melee settles into the grind rates.
  if (touch) {
    // 충격: 맞부딪친 순간의 속도에 비례한다. 창을 세운 방진은 기병의 충격을 되돌려준다.
    const age = game.simTime - touch.t0;
    if (age < 7) {
      const hit = (u, v, fm) => {
        const p = touch.imp[u.id] || 0, brace = u.type === "cavalry" && (v.formation === "bangwon" || v.state === "fortified") && v.type === "infantry";
        return [1 + p * (u.type === "cavalry" ? 0.55 : 0.18) * fm * (brace ? 0.3 : 1), brace ? 1 + 0.55 * p : 1];
      };
      const [a1, a2] = hit(att, def, form.chargeMul), [d1, d2] = hit(def, att, 1);
      defLoss *= a1 * d2; attLoss *= d1 * a2;
    }
  } else if (o.attackerEngageAge != null && o.attackerEngageAge < 8) {
    defLoss *= (att.type === "cavalry" ? 1.35 : 1.10) * form.chargeMul;
  }

  // 측면/배후 피격은 피해에 더해 사기를 직접 갉아먹는다 — 전열이 흔들린다.
  if (form.sector === "flank") def.morale = Math.max(0, def.morale - 0.035 * dtSec);
  else if (form.sector === "rear") def.morale = Math.max(0, def.morale - 0.08 * dtSec);

  // Pursuit: broken or retreating defenders are easy prey. Cavalry excels at
  // running down routers (×1.5); infantry can only harry (×1.15). This is what
  // historically turned battles into massacres — and it makes winning decisive.
  const defBroken = def.state === "retreat" || def.morale < 12;
  if (defBroken) {
    defLoss *= att.type === "cavalry" ? 1.5 : 1.15;
  }

  // Rout — broken-morale units shed strength much faster. Lets decisive fights
  // actually decide instead of bleeding linearly forever, and gives comebacks
  // teeth (the loser collapses, doesn't slow-bleed). Applies to the loss the
  // unit TAKES (so low-morale att takes more from def, and vice versa).
  attLoss *= routMul(att);
  defLoss *= routMul(def);
  if (attLoss > att.strength) attLoss = att.strength;
  if (defLoss > def.strength) defLoss = def.strength;

  // Morale damage scales with PERCENTAGE losses (so a big attacker losing 5% doesn't tank
  // morale faster than the defender losing 8%). The "we're losing" bonus also compares by %.
  const attLossPct = attLoss / Math.max(1, att.strength);
  const defLossPct = defLoss / Math.max(1, def.strength);
  // 2026-05 fifth pass: morale loss per kill 50 → 35, time-drag 0.04 → 0.02.
  // Battles last long; previous tuning had morale collapsing well before
  // attrition decided things. Now sustained engagements keep both sides
  // fighting at moderate morale rather than routing prematurely.
  const attMoraleHit = attLossPct * 35 + (defLossPct < attLossPct ? 0.02 : 0) * dtSec;
  const defMoraleHit = defLossPct * 35 + (attLossPct < defLossPct ? 0.02 : 0) * dtSec;

  att.morale = Math.max(0, att.morale - attMoraleHit);
  def.morale = Math.max(0, def.morale - defMoraleHit);

  // 2026-05 fifth pass: fatigue accumulation halved. With baseRate 0.0015 a
  // 1k vs 1k bout runs ~15 sim-days; at 1.2/sec attacker hit 100 within ~1.5
  // sim-days and stayed pegged there for the rest of the fight. Now they cap
  // at the midpoint, leaving room for tactical respite to actually matter.
  att.fatigue = Math.min(100, att.fatigue + 0.55 * dtSec);
  def.fatigue = Math.min(100, def.fatigue + 0.40 * dtSec);

  // Mark combat for downstream "do not interrupt" logic.
  att._lastCombatT = (att._lastCombatT || 0);
  def._lastCombatT = (def._lastCombatT || 0);

  return { attLoss, defLoss, attBase, defBase, attEng, defEng, sector: form.sector };
}

module.exports = {
  resolveBattle,
  tileFootprint,
  frontageOf,
  moraleFactor,
  fatigueFactor,
  supplyFactor,
  trainingFactor,
};
