"use strict";

// === 화공 (전투 모드) ===========================================================
// 주사위 한 번으로 끝나는 계략이 아니라, 땅에 실제로 불이 붙어 번진다.
//  - 땅   : 숲은 오래·크게 타고, 늪의 갈대는 확 타오르고, 풀밭은 빠르게 훑고 지나간다.
//           길·강·바위산은 타지 않아 불길을 끊는다. 불은 비탈을 타고 위로 잘 오른다.
//  - 바람 : 바람이 부는 쪽으로 몇 배 빨리 번지고 거스르면 거의 못 간다. 바람은 돌아서기도 한다.
//  - 날씨 : 비·눈·폭풍우에는 붙지 않고 타던 불도 꺼진다. 갠 뒤에도 땅이 마를 시간이 필요하다.
//  - 불은 편을 가리지 않는다. 바람을 등지고 놓아야 한다.

const { tileAt } = require("./map");
const { findPath } = require("./pathfinding");
const { tileFootprint } = require("./combat");
const weatherMod = require("./weather");
const cond = require("./conditions");

// spread: 옆 칸으로 옮겨 붙는 빠르기(/초) · keep: 한 칸 옮길 때 남는 불기운 · burn: 타는 시간(초) · heat: 뜨거움
const FUEL = {
  forest: { name: "숲",   spread: 0.075, keep: 0.98, burn: 30, heat: 1.25 },
  marsh:  { name: "갈대밭", spread: 0.11, keep: 0.90,  burn: 15, heat: 1.0 },
  hill:   { name: "덤불 비탈", spread: 0.075, keep: 0.87, burn: 13, heat: 0.75 },
  plain:  { name: "풀밭", spread: 0.11, keep: 0.84,  burn: 9,  heat: 0.6 },
  city:   { name: "진영", spread: 0.05, keep: 0.80,  burn: 20, heat: 0.9 },
};
const WIND = { clear: [0.2, 0.55], wind: [0.85, 1], storm: [0.8, 1], rain: [0.3, 0.5], fog: [0.03, 0.12], snow: [0.2, 0.4], drought: [0.35, 0.65] };
const WETS = { rain: 1, storm: 1.6, snow: 0.8 };
const STEP = 0.5, MAX_CELLS = 900;
const LOSS = 0.02, MORALE = 2.4, COH = 6;            // 온몸이 불길에 든 부대가 1초에 잃는 몫
// 전투 모드의 화공 명령 값. 화면도 이 값을 읽는다.
const ORDER = {
  id: "fire", name: "화공", icon: "🔥", gold: 40, cooldownDays: 1.5, range: 7, shootRange: 11, minStrength: 300,
  needsTarget: "tile", noGen: true, desc: "땅에 불을 놓는다. 불은 바람을 타고 번지며 편을 가리지 않는다. 궁병·노병은 불화살로 멀리 놓는다",
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), rnd = (a, b) => a + Math.random() * (b - a);
const COMPASS = ["동풍", "동남풍", "남풍", "서남풍", "서풍", "서북풍", "북풍", "동북풍"];
const windName = (dir) => COMPASS[((Math.round((dir + Math.PI) / (Math.PI / 4)) % 8) + 8) % 8];     // 바람 이름은 불어오는 쪽

function init(game) {
  const dir = Math.random() * Math.PI * 2;
  game.fire = { cells: new Map(), burnt: new Set(), dir, want: dir, s: 0.35, wantS: 0.35, turnT: 50, wet: 0, acc: 0, enc: "", kind: null };
}
const fuelAt = (game, x, y) => (x < 0 || y < 0 || x >= game.map.width || y >= game.map.height ? null : FUEL[game.map.tiles[y * game.map.width + x]] || null);
const isBurnt = (game, x, y) => !!game.fire && game.fire.burnt.has(y * game.map.width + x);
const burning = (game, x, y) => !!game.fire && game.fire.cells.has(y * game.map.width + x);
const dryness = (game) => weatherMod.current(game).fireMul * (1 - 0.85 * game.fire.wet);

function ignite(game, x, y, by, vig) {
  const F = game.fire, i = y * game.map.width + x, f = fuelAt(game, x, y);
  if (!f || F.burnt.has(i) || F.cells.has(i) || F.cells.size >= MAX_CELLS) return false;
  F.cells.set(i, { age: 0, life: f.burn * rnd(0.8, 1.2), vig: vig || 1, by, f });
  return true;
}

// 불을 놓는 명령. 못 놓을 까닭이 있으면 값을 치르기 전에 알려 준다.
function order(game, army, { x, y, targetArmyId }) {
  const no = (msg) => ({ ok: false, msg });
  if (game.phase === "deploy") return no("싸움이 시작된 뒤에 쓸 수 있습니다");
  if (army.state === "retreat") return no("패주 중에는 불을 놓을 수 없습니다");
  if (army.strength < ORDER.minStrength) return no(`병력 ${ORDER.minStrength} 이상 필요`);
  if (game.simTime < (army.stratCdUntil || 0)) return no(`재정비 ${Math.ceil((army.stratCdUntil - game.simTime) / 60)}일 남음`);
  const t = targetArmyId && game.armies.find((a) => a.id === targetArmyId && a.alive);
  if (t) { x = t.x; y = t.y; }
  x = Math.round(x); y = Math.round(y);
  if (!tileAt(game.map, x, y)) return no("땅을 지정하세요");
  const shoot = army.type === "archer" || army.type === "crossbow", R = shoot ? ORDER.shootRange : ORDER.range;
  if (Math.hypot(x - army.x, y - army.y) > R + 0.5) return no(`너무 멉니다 (${R}칸 안)`);
  const dry = dryness(game);
  if (dry < 0.3) return no(weatherMod.current(game).fireMul < 0.3 ? `${weatherMod.current(game).name} — 불이 붙지 않습니다` : "땅이 아직 젖어 있습니다. 더 말라야 합니다");
  const spots = [];
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const f = fuelAt(game, x + dx, y + dy);
    if (f && !isBurnt(game, x + dx, y + dy) && !burning(game, x + dx, y + dy)) spots.push([x + dx, y + dy, Math.hypot(dx, dy) - f.heat * 0.4 + Math.random() * 0.4]);
  }
  if (!spots.length) return no(isBurnt(game, x, y) ? "이미 타 버린 땅입니다" : "탈 것이 없는 땅입니다 (길·강·바위)");
  const emp = game.empires[army.ownerId];
  if (!emp || emp.gold < ORDER.gold) return no(`군자금 ${ORDER.gold} 부족`);
  emp.gold -= ORDER.gold; army.stratCdUntil = game.simTime + ORDER.cooldownDays * 60;
  army.lurk = false;
  const wit = army._gen ? army._gen.int : 50, n = 2 + (wit >= 75) + (wit >= 90) + (shoot ? 1 : 0);      // 지략 있는 장수는 여러 곳에 한꺼번에 놓는다
  spots.sort((a, b) => a[2] - b[2]).slice(0, n).forEach(([sx, sy]) => ignite(game, sx, sy, army.ownerId, 1));
  const F = game.fire, land = FUEL[game.map.tiles[y * game.map.width + x]];
  say(game, army.ownerId, `🔥 ${army.name} ${shoot ? "불화살을 쏘았다" : "불을 놓았다"} — ${land ? land.name : "마른 풀"}, ${windName(F.dir)}`, { kind: "fire", x, y });
  return { ok: true, success: true, msg: "불을 놓았다" };
}
function say(game, ownerId, text, fx) { const e = { t: game.simTime, day: game.day, ownerId, text }; if (fx) e.fx = fx; game.events.push(e); }

function stepWind(game, dt) {
  const F = game.fire, k = weatherMod.current(game).id;
  F.turnT -= dt;
  if (F.kind !== k || F.turnT <= 0) {
    const [a, b] = WIND[k] || WIND.clear, before = windName(F.want);
    F.wantS = rnd(a, b);
    F.want += (Math.random() < 0.22 ? rnd(1.4, 2.8) : rnd(0.1, 0.6)) * (Math.random() < 0.5 ? -1 : 1);
    if (F.kind !== null && windName(F.want) !== before && F.wantS > 0.25) say(game, null, `바람이 돌아선다 — ${windName(F.want)}`);
    F.kind = k; F.turnT = rnd(70, 160);
  }
  F.dir += (F.want - F.dir) * Math.min(1, dt / 12); F.s += (F.wantS - F.s) * Math.min(1, dt / 10);
  const w = WETS[k];
  F.wet = clamp(F.wet + (w ? w * dt / 25 : -dt / (k === "drought" ? 35 : k === "wind" ? 50 : 90)), 0, 1);
}

function spread(game) {
  const F = game.fire, W = game.map.width, el = game.map.elev, wetNow = WETS[weatherMod.current(game).id] || 0;
  const dry = dryness(game), cx = Math.cos(F.dir), cy = Math.sin(F.dir), born = [];
  for (const [i, c] of F.cells) {
    c.age += STEP; c.life -= STEP * (1 + 4 * wetNow);
    if (c.life <= 0) { F.cells.delete(i); F.burnt.add(i); continue; }
    if (c.age < 1.2 || dry < 0.15) continue;
    const x = i % W, y = (i / W) | 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      if (!dx && !dy) continue;
      const f = fuelAt(game, x + dx, y + dy), j = i + dy * W + dx;
      if (!f || F.cells.has(j) || F.burnt.has(j)) continue;
      const vig = c.vig * Math.pow(f.keep, 1 / clamp(dry * (0.8 + 0.5 * F.s), 0.4, 2));
      if (vig < 0.22) continue;
      const D = Math.hypot(dx, dy), up = el ? el[j] - el[i] : 0;
      const rate = f.spread * vig * dry * Math.exp(3 * F.s * (dx * cx + dy * cy) / D) * clamp(Math.exp(0.3 * up), 0.5, 2.2) / D;
      if (Math.random() < 1 - Math.exp(-rate * STEP)) born.push([x + dx, y + dy, c.by, vig]);
    }
  }
  for (const [x, y, by, vig] of born) ignite(game, x, y, by, vig);
}

// 부대가 차지한 땅 가운데 불타는 몫 (뜨거움으로 가중)
function coverOf(game, u) {
  const R = Math.max(1, tileFootprint(u.strength)), r = Math.ceil(R); let n = 0, h = 0, by = null;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    if (dx * dx + dy * dy > R * R + 0.3) continue;
    n++;
    const c = game.fire.cells.get((u.y + dy) * game.map.width + u.x + dx);
    if (c && u.x + dx >= 0 && u.x + dx < game.map.width) { h += c.f.heat * Math.min(1, c.age / 1.5); by = c.by; }
  }
  return [n ? h / n : 0, by];
}

function zones(game, u) {
  const out = new Map(), W = game.map.width;
  for (const i of game.fire.cells.keys()) {
    const x = i % W, y = (i / W) | 0; if (Math.abs(x - u.x) > 24 || Math.abs(y - u.y) > 24) continue;
    out.set(((x / 3) | 0) + "," + ((y / 3) | 0), { x: ((x / 3) | 0) * 3 + 1, y: ((y / 3) | 0) * 3 + 1, r: 2, cost: 9 });
  }
  return [...out.values()].slice(0, 60);
}
// 불길을 피해 가까운 안전한 땅으로: 이미 탄 자리, 타지 않는 땅, 바람을 거스르는 쪽이 낫다.
function flee(game, u) {
  const F = game.fire, W = game.map.width, near = [];
  for (const i of F.cells.keys()) { const x = i % W, y = (i / W) | 0; if (Math.abs(x - u.x) < 14 && Math.abs(y - u.y) < 14) near.push([x, y]); }
  let best = null, bs = -1e9;
  for (let dy = -9; dy <= 9; dy++) for (let dx = -9; dx <= 9; dx++) {
    const x = u.x + dx, y = u.y + dy, t = tileAt(game.map, x, y), D = Math.hypot(dx, dy);
    if (!t || !isFinite(t.moveCost) || t.id === "river" || D > 9 || D < 1 || F.cells.has(y * W + x)) continue;
    let m = 9; for (const [fx, fy] of near) m = Math.min(m, Math.hypot(fx - x, fy - y));
    const s = Math.min(m, 5) * 1.6 - D * 0.8 - (dx * Math.cos(F.dir) + dy * Math.sin(F.dir)) / D * 3 * F.s
      + (F.burnt.has(y * W + x) || !FUEL[t.id] ? 2.5 : 0) - (t.id === "forest" ? 2.5 : 0) - (t.moveCost > 3 ? 3 : 0);
    if (s > bs) { bs = s; best = { x, y }; }
  }
  const p = best && findPath(game.map, { x: u.x, y: u.y }, best, { avoid: zones(game, u) });
  if (!p || !p.length) return;
  // 불을 피한 뒤에는 받은 명령을 이어 간다
  if (!u._resume && u.path && u.path.length && (u.state === "march" || u.state === "attack")) u._resume = { goal: u.path[u.path.length - 1], state: u.state };
  u.path = p; u.target = best; u.moveProgress = 0; u.state = "march"; u.lurk = false; u._ring = null; u._fleeT = game.simTime;
}

const inMelee = (game, u) => u._lastCombatT != null && game.simTime - u._lastCombatT < 1.5;
function step(game, dt, applyDamage) {
  const F = game.fire; if (!F) return;
  stepWind(game, dt);
  for (const u of game.armies) u._blaze = 0;
  if (!F.cells.size && !game.armies.some((u) => u._resume)) { F.enc = ""; return; }
  F.acc += dt; let ran = false;
  while (F.acc >= STEP) { F.acc -= STEP; spread(game); ran = true; }
  if (ran) F.enc = encode(F.cells.keys());
  for (const u of game.armies) {
    if (!u.alive) continue;
    const [h, by] = coverOf(game, u);
    if (h > 0.02) {
      u._blaze = h;
      const loss = applyDamage(u, u.strength * LOSS * h * dt);
      u.morale = Math.max(0, u.morale - MORALE * h * (u.type === "cavalry" ? 1.4 : 1) * dt);
      u.fatigue = Math.min(100, u.fatigue + 1.2 * h * dt); u.supplyDays = Math.max(-2, u.supplyDays - 0.06 * h * dt);
      cond.shake(u, COH * h * dt);
      const et = game.empires[u.ownerId], ea = by && game.isHostile(by, u.ownerId) && game.empires[by];
      if (et && et.stats) et.stats.losses += loss;
      if (ea) { if (ea.stats) ea.stats.kills += loss; if (loss) require("./valor").stat(game, by, "burned", loss); }
      if (u.strength <= 0) { u.alive = false; require("./empire").releaseGeneral(game, u, false); say(game, u.ownerId, `${u.name} 불길 속에서 전멸`); continue; }
      if (u.lurk) { u.lurk = false; say(game, u.ownerId, `${u.name} 불길에 매복이 드러났다!`); }
      if (h > 0.08 && !(game.simTime - (u._blazeSay || -99) < 40)) {
        u._blazeSay = game.simTime;
        say(game, u.ownerId, `🔥 ${u.name} 불길에 휩싸였다!`, { kind: "blaze", x: u.x, y: u.y, bad: 1 });
        if (ea) say(game, by, `🔥 불길이 적 ${u.name}을(를) 덮쳤다!`, { kind: "blaze", x: u.x, y: u.y });
      }
    }
    const end = u.path && u.path[u.path.length - 1], camp = u.battleRole === "guard" || u.state === "fortified" || u.state === "retreat";
    if (h > 0.05 && !camp && !inMelee(game, u) && !(game.simTime - (u._fleeT == null ? -99 : u._fleeT) < 5) && (!end || burning(game, end.x, end.y) || u._fireWait > 1)) flee(game, u);
    if (u._resume && h < 0.02 && !end && u.state === "defend" && !inMelee(game, u) && !(game.simTime - (u._reT || -99) < 4)) {
      u._reT = game.simTime; const r = u._resume;
      const p = !burning(game, r.goal.x, r.goal.y) && findPath(game.map, { x: u.x, y: u.y }, r.goal, { avoid: zones(game, u) });
      if (p && p.length) { u.path = p; u.target = r.goal; u.state = r.state; u.moveProgress = 0; u._resume = null; }
    }
    // 불길에 막혀 섰으면 돌아가는 길을 찾는다.
    if (u._fireWait > 2 && end && !(game.simTime - (u._reT || -99) < 5)) {
      u._reT = game.simTime; u._fireWait = 0;
      const p = !burning(game, end.x, end.y) && findPath(game.map, { x: u.x, y: u.y }, end, { avoid: zones(game, u) });
      if (p && p.length) { u.path = p; u.moveProgress = 0; }
    }
  }
  game.armies = game.armies.filter((a) => a.alive);
}
// 제 발로 불 속에 들어가지는 않는다 (이미 불길 속이거나 달아나는 중이면 뚫고 나간다).
function blocks(game, u, x, y, dt) {
  if (!game.fire || !game.fire.cells.size || !burning(game, x, y)) return false;
  if (u.state === "retreat" || burning(game, u.x, u.y) || (u._fleeT != null && game.simTime - u._fleeT < 6)) return false;
  u._fireWait = (u._fireWait || 0) + dt;
  return true;
}

// 봇: 바람을 등지고, 아군이 없는 곳에 있는 적에게만 놓는다.
function botTurn(game, pid, visible) {
  const F = game.fire, emp = game.empires[pid];
  if (!F || !emp || emp.gold < ORDER.gold || dryness(game) < 0.6 || game.simTime - (emp._fireT || -99) < 8) return;
  emp._fireT = game.simTime;
  const mine = game.armies.filter((a) => a.alive && a.ownerId === pid), cx = Math.cos(F.dir), cy = Math.sin(F.dir);
  let best = null, bs = 0.28;
  for (const a of mine) {
    if (a.state === "retreat" || a.lurk || a.strength < ORDER.minStrength || game.simTime < (a.stratCdUntil || 0)) continue;
    const R = a.type === "archer" || a.type === "crossbow" ? ORDER.shootRange : ORDER.range;
    for (const e of visible) {
      const D = Math.hypot(e.x - a.x, e.y - a.y), f = fuelAt(game, e.x, e.y);
      if (D > R || D < 2.5 || !f || isBurnt(game, e.x, e.y) || (e._blaze || 0) > 0.1) continue;
      const risky = mine.some((b) => { const q = Math.hypot(b.x - e.x, b.y - e.y); return q < 2.6 + tileFootprint(b.strength) * 0.5 || (q < 8 && ((b.x - e.x) * cx + (b.y - e.y) * cy) / q > 0.35); });
      if (risky) continue;
      const s = Math.min(1, e.strength / 3000) * f.heat * (0.7 + F.s * ((e.x - a.x) * cx + (e.y - a.y) * cy) / D);
      if (s > bs) { bs = s; best = [a, e]; }
    }
  }
  if (best && Math.random() < 0.7) order(game, best[0], { x: best[1].x, y: best[1].y });
}

function encode(keys) {
  let last = 0; const out = [];
  for (const i of Array.from(keys).sort((a, b) => a - b)) { out.push((i - last).toString(36)); last = i; }
  return out.join(".");
}
function view(game) {
  const F = game.fire; if (!F) return null;
  const a = (Math.round(F.dir / 0.2) * 0.2) % (Math.PI * 2);
  return { a: +a.toFixed(1), s: Math.round(F.s * 10) / 10, name: windName(F.dir), dry: Math.round(dryness(game) * 10) / 10, wet: F.wet > 0.25 ? 1 : 0, cells: F.enc };
}
const scorch = (game) => (game.fire ? encode(game.fire.burnt) : "");

module.exports = { FUEL, ORDER, init, order, ignite, step, blocks, botTurn, view, scorch, burning, isBurnt, dryness, windName, coverOf };
