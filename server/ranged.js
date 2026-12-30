"use strict";

// === 원거리 병종 (궁병·노병) ==================================================
// 백병전(combat.js)과 별개로, 사거리 안의 적에게 매 틱 일방적으로 피해를 준다.
//  - 궁병: 멀리 곡사. 고지에 서면 더 멀리 나간다. 갑주 두른 정예엔 약하다.
//  - 노병(쇠뇌): 짧지만 강하게 직사. 돌격해 오는 기병의 천적.
// 공통 약점: 붙잡히면 약하다(combat.js 병종 상성). 화살이 떨어지면 못 쏜다.
// 행군 중에는 쏘지 못하고, 공격 명령 중에는 사거리에 들면 멈춰 서서 쏜다.

const { tileAt } = require("./map");
const weatherMod = require("./weather");
const battleMod = require("./battle");
const physics = require("./physics");

const RANGED = {
  archer:   { name: "궁병", range: 11.0, rate: 0.0036, vs: { infantry: 1.0, cavalry: 1.05, archer: 1.15, crossbow: 1.1 }, arc: 1 },
  crossbow: { name: "노병", range: 8.5, rate: 0.0036, vs: { infantry: 1.1, cavalry: 1.7, archer: 1.15, crossbow: 1.0 }, arc: 0 },
};
const isRanged = (a) => !!RANGED[a.type];

// 시위와 화살은 날씨를 탄다.
const WEATHER_MUL = { rain: 0.55, storm: 0.2, wind: 0.7, fog: 0.7, snow: 0.8 };
const AMMO_PER_SEC = 0.75;           // 화살통 100% ≈ 연속 사격 2.2일
const RETARGET_SEC = 1;

function rangeOf(game, a, t) {
  const def = RANGED[a.type];
  if (!def) return 0;
  // 내려다보고 쏘면 멀리 가고, 올려다보고 쏘면 짧아진다 (표적이 없으면 평지 기준).
  const up = elevAt(game, a) - (t ? elevAt(game, t) : 0);
  return def.range + Math.max(-2, Math.min(2.5, up * (def.arc ? 0.7 : 0.35)));
}
function elevAt(game, p) { const m = game.map; return m.elev ? m.elev[p.y * m.width + p.x] : 0; }
// 높이까지 넣은 직선거리
function dist3(game, a, b) { return Math.hypot(b.x - a.x, b.y - a.y, elevAt(game, b) - elevAt(game, a)); }

// 사이의 땅이 화살이 지나는 높이보다 솟아 있으면 쏠 수 없다.
// 궁병은 포물선이라 능선을 넘기지만, 노병은 곧게 쏘아 언덕 하나에도 막힌다.
function blocked(game, a, b) {
  const map = game.map;
  const n = Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y));
  for (let i = 1; i < n; i++) {
    const x = Math.round(a.x + (b.x - a.x) * i / n), y = Math.round(a.y + (b.y - a.y) * i / n);
    if (!map.elev) { if (map.tiles[y * map.width + x] === "peak") return true; continue; }
    const f = i / n, D = Math.hypot(b.x - a.x, b.y - a.y);
    const lob = RANGED[a.type].arc ? 0.6 + D * 0.24 : 0.15;
    const line = elevAt(game, a) * (1 - f) + elevAt(game, b) * f + 0.15 + lob * 4 * f * (1 - f);
    if (map.elev[y * map.width + x] > line) return true;
  }
  return false;
}

function inMelee(game, a) { return a._lastCombatT != null && game.simTime - a._lastCombatT < 1.5; }

function canShoot(game, a) {
  if (!isRanged(a) || !a.alive || inMelee(game, a)) return false;
  if ((a.ammo == null ? 100 : a.ammo) < 1) return false;
  return a.state === "defend" || a.state === "fortified" || a.state === "attack" || a.state === "skirmish";
}

function pickTarget(game, a, armies) {
  const R = RANGED[a.type].range + 2.5;
  let best = null, bestScore = -Infinity;
  for (const b of armies) {
    if (!b.alive || Math.abs(b.x - a.x) > R || Math.abs(b.y - a.y) > R) continue;
    if (!game.isHostile(a.ownerId, b.ownerId)) continue;
    const d = dist3(game, a, b);
    if (d > rangeOf(game, a, b) || battleMod.isConcealed(game, b, a.ownerId) || blocked(game, a, b)) continue;
    // 가까운 적 우선, 상성 좋은 적 가산, 아군과 뒤엉킨 적은 피한다.
    let s = -d + (RANGED[a.type].vs[b.type] || 1) * 2;
    if (inMelee(game, b)) s -= 3;
    if (a._shotAt === b.id) s += 1;
    if (a.target && a.target.x === b.x && a.target.y === b.y) s += 3;
    if (s > bestScore) { bestScore = s; best = b; }
  }
  return best;
}

// hooks: { applyDamage(unit, raw) → 실제 손실, pushEvent(game, ownerId, text), stepFacing(a, dt) }
function stepRanged(game, dt, hooks) {
  if (game.battle) landVolleys(game, hooks);
  const shooters = game.armies.filter((a) => canShoot(game, a));
  if (!shooters.length) return;
  const byId = new Map(game.armies.map((a) => [a.id, a]));
  const wx = (WEATHER_MUL[weatherMod.current(game).id] || 1) * (battleMod.isNight(game) ? 0.55 : 1);
  for (const a of shooters) {
    if (!a.alive) continue;
    let t = byId.get(a._shotAt);
    if (!t || !t.alive || game.simTime - (a._retargetT || -99) >= RETARGET_SEC) {
      a._retargetT = game.simTime;
      t = pickTarget(game, a, game.armies);
      a._shotAt = t ? t.id : null;
    }
    if (!t) continue;
    const def = RANGED[a.type];
    if (a.ammo == null) a.ammo = 100;
    const use = Math.min(dt, a.ammo / AMMO_PER_SEC);
    a.ammo = Math.max(0, a.ammo - AMMO_PER_SEC * dt);
    if (game.battle) { shootVolley(game, a, t, use, wx, hooks); hooks.stepFacing(a, dt); continue; }

    const tile = tileAt(game.map, t.x, t.y)?.id;
    const cover = tile === "forest" ? 0.5 : tile === "mountain" || tile === "hill" ? 0.85 : 1;
    const city = game.cityAt(t.x, t.y);
    const walls = city && city.ownerId === t.ownerId ? (game.battle ? 0.75 : 0.4) : 1;   // 목책은 성벽이 아니다
    const fort = 1 - (game.battle ? 0.1 : 0.15) * (t.fortLevel || 0);
    const form = t.formation === "bangwon" ? 0.7 : t.formation === "jangsa" ? 0.85 : t.formation === "eorin" ? 1.1 : 1;
    const far = 1 - 0.35 * Math.min(1, dist3(game, a, t) / rangeOf(game, a, t));
    const skill = (0.7 + a.training / 100 * 0.55) * (0.6 + a.morale / 100 * 0.5) * (1 - a.fatigue / 100 * 0.35)
      * (a._gen ? Math.max(0.85, 1 + (a._gen.lead - 60) * 0.004) : 1);
    // 한 번에 쏠 수 있는 인원에는 한계가 있다 — 대군일수록 효율 체감.
    const men = Math.min(a.strength, 900 + a.strength * 0.7);
    const raw = men * def.rate * (game.combatRateMul || 1) * (def.vs[t.type] || 1) * wx * cover * walls * fort * form
      * far * skill * (inMelee(game, t) ? 0.55 : 1) * use;
    const loss = hooks.applyDamage(t, Math.min(raw, t.strength * 0.5));
    t.morale = Math.max(0, t.morale - (loss / Math.max(1, t.strength)) * 55);
    a._fireT = game.simTime;
    a._shotX = t.x; a._shotY = t.y;
    if (!t._underFireT || game.simTime - t._underFireT > 45) {
      hooks.pushEvent(game, t.ownerId, `${t.name} 화살 세례를 받고 있다!`);
      hooks.pushEvent(game, a.ownerId, `${a.name} 사격 개시 — ${def.name}`);
    }
    t._underFireT = game.simTime;
    if (a.ammo < 1) hooks.pushEvent(game, a.ownerId, `${a.name} 화살이 바닥났다! 보급선에 두면 다시 채운다`);

    a._threatX = t.x; a._threatY = t.y; a._threatT = game.simTime;
    hooks.stepFacing(a, dt);

    const ea = game.empires[a.ownerId], et = game.empires[t.ownerId];
    if (ea && ea.stats) ea.stats.kills += loss;
    if (loss) require("./valor").stat(game, a.ownerId, "arrows", loss);
    if (et && et.stats) et.stats.losses += loss;
  }
}

// --- 전장의 화살: 진짜로 날아간다 ----------------------------------------------
// 일제 사격 한 번이 한 무리의 화살이다. 표적이 걷는 방향을 내다보고 쏘지만, 날아가는
// 동안 방향을 틀면 빗나간다. 떨어진 자리에 누가 얼마나 빽빽이 서 있느냐가 피해를 정한다.
const VOLLEY_SEC = 3.0;
function flightSec(type, D) { return (type === "archer" ? 1.1 + D * 0.17 : 0.32 + D * 0.09); }
function shootVolley(game, a, t, use, wx, hooks) {
  const def = RANGED[a.type];
  a._threatX = t.x; a._threatY = t.y; a._threatT = game.simTime;
  a._volAcc = (a._volAcc == null ? VOLLEY_SEC * 0.6 : a._volAcc) + use;
  if (a._volAcc < VOLLEY_SEC) return;
  const worth = Math.floor(a._volAcc / VOLLEY_SEC) * VOLLEY_SEC;
  a._volAcc -= worth;
  const D = dist3(game, a, t), T = flightSec(a.type, D), aim = 0.4 + a.training / 100 * 0.6;
  const x = t.x + (t._vx || 0) * T * aim, y = t.y + (t._vy || 0) * T * aim;
  const skill = (0.7 + a.training / 100 * 0.55) * (0.6 + a.morale / 100 * 0.5) * (1 - a.fatigue / 100 * 0.35)
    * (a._gen ? Math.max(0.85, 1 + (a._gen.lead - 60) * 0.004) : 1);
  const men = Math.min(a.strength, 900 + a.strength * 0.7);
  // 떨어지며 붙는 힘: 고지에서 쏘면 더 깊이 박힌다.
  const drop = Math.max(0.75, Math.min(1.4, 1 + (elevAt(game, a) - elevAt(game, t)) * 0.07));
  (game._volleys = game._volleys || []).push({
    at: game.simTime + T, x, y, from: a, type: a.type, ownerId: a.ownerId, D,
    r: (def.arc ? 0.7 + D * 0.11 : 0.45 + D * 0.07) * (wx < 0.75 ? 1.5 : 1),
    dmg: men * def.rate * (game.combatRateMul || 1) * wx * skill * drop * (1 - 0.35 * Math.min(1, D / rangeOf(game, a, t))) * worth,
  });
  a._sameN = a._volFor === t.id ? (a._sameN || 0) + 1 : 0; a._volFor = t.id;
  a._few = a._sameN > 24 || t.strength < 150 + a.strength * 0.15;          // 얼마 안 남았거나 오래 쏘아도 안 무너지는 적에게는 다가간다
  a._fireT = game.simTime; a._volN = ((a._volN || 0) + 1) % 1000;
  a._shotX = Math.round(x * 2) / 2; a._shotY = Math.round(y * 2) / 2;
  if (!t._underFireT || game.simTime - t._underFireT > 45) {
    hooks.pushEvent(game, t.ownerId, `${t.name} 화살 세례를 받고 있다!`);
    hooks.pushEvent(game, a.ownerId, `${a.name} 사격 개시 — ${def.name}`);
    t._underFireT = game.simTime - 0.001;
  }
  if (a.ammo < 1) hooks.pushEvent(game, a.ownerId, `${a.name} 화살이 바닥났다! 보급선에 두면 다시 채운다`);
}
function landVolleys(game, hooks) {
  const q = game._volleys; if (!q || !q.length) return;
  game._volleys = q.filter((v) => v.at > game.simTime);
  for (const v of q) {
    if (v.at > game.simTime) continue;
    const def = RANGED[v.type], hit = []; let sum = 0;
    for (const u of game.armies) {
      if (!u.alive || u === v.from) continue;
      const foe = game.isHostile(v.ownerId, u.ownerId);
      if (!foe && !(inMelee(game, u))) continue;                       // 아군은 적과 뒤엉켰을 때만 휘말린다
      const [w, dp] = physics.dims(u), body = Math.sqrt(w * dp) * 0.56, d = Math.hypot(u.x - v.x, u.y - v.y);
      const out = Math.max(0, d - body * 0.6) / (body * 0.4 + v.r);
      let k = Math.exp(-out * out * 1.6);
      if (k < 0.03) continue;
      k *= Math.min(1, body / v.r);                                    // 작은 표적에는 화살이 흩어진다
      if (!foe) k *= 0.22;
      hit.push([u, k, foe]); sum += k;
    }
    const norm = sum > 1 ? 1 / sum : 1;
    for (const [u, k, foe] of hit) {
      const tile = tileAt(game.map, u.x, u.y)?.id, city = game.cityAt(u.x, u.y);
      const cover = tile === "forest" ? 0.5 : tile === "mountain" || tile === "hill" ? 0.85 : 1;
      const walls = city && city.ownerId === u.ownerId ? 0.75 : 1, fort = 1 - 0.1 * (u.fortLevel || 0);
      // 밀집할수록 잘 맞는다. 방진은 방패를 머리 위로 잇는다. 포위돼 뭉치면 피할 데가 없다.
      const form = (u.formation === "bangwon" ? 0.7 : u.formation === "jangsa" ? 0.85 : u.formation === "hakik" ? 0.92 : 1.1) * (1 + 0.5 * Math.max(0, (u._cover || 0) - 0.4));
      const loss = hooks.applyDamage(u, Math.min(v.dmg * k * norm * (def.vs[u.type] || 1) * cover * walls * fort * form, u.strength * 0.5));
      u.morale = Math.max(0, u.morale - (loss / Math.max(1, u.strength)) * 55);
      u._underFireT = game.simTime;
      const ea = game.empires[v.ownerId], et = game.empires[u.ownerId];
      if (foe && ea && ea.stats) ea.stats.kills += loss;
      if (foe && loss) require("./valor").stat(game, v.ownerId, "arrows", loss);
      if (et && et.stats) et.stats.losses += loss;
    }
  }
}

// 공격 명령 중 사거리에 든 원거리 부대는 전진을 멈추고 쏜다.
function holdsPosition(game, a) {
  return isRanged(a) && !a._few && a.state === "attack" && a._fireT != null && game.simTime - a._fireT < (game.battle ? VOLLEY_SEC + 0.8 : 1.2) && a.ammo >= 1;
}

const firing = (game, a) => (a._fireT != null && game.simTime - a._fireT < (game.battle ? VOLLEY_SEC + 1 : 2.5) ? [a._shotX, a._shotY] : null);

module.exports = { RANGED, isRanged, rangeOf, stepRanged, holdsPosition, firing };
