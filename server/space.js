"use strict";

// === 부대의 자리 (전투 모드) =====================================================
// 부대는 점이 아니라 병사 수만큼 땅을 차지하는 덩어리다. 아군끼리도 같은 땅에 포개 설 수 없다.
//  - 가려는 자리에 이미 아군이 있으면 그 옆의 빈자리로 간다.
//  - 앞서 가는 아군의 꼬리를 밟지 않고, 길을 막고 선 아군은 돌아서 간다.
//  - 그래도 겹치면 걸어서 서로 벌어진다. (진지를 지키는 부대는 비키지 않는다)

const { tileAt } = require("./map");
const { findPath } = require("./pathfinding");
const physics = require("./physics");

const SLACK = 0.92;            // 이만큼까지 다가서면 "맞닿은" 것으로 본다 (대열의 모서리는 비어 있다)
const at = (p) => (p.path && p.path.length && (p.state === "march" || p.state === "attack") ? p.path[p.path.length - 1] : p);
const fighting = (game, a) => a._lastCombatT != null && game.simTime - a._lastCombatT < 1.5;
const moving = (a) => !!(a.path && a.path.length) && (a.state === "march" || a.state === "attack" || a.state === "retreat");
const stays = (game, a) => a.state === "build" || a.state === "fortified" || !!a.lurk || physics.homeOf(game, a);

// a 가 (ax,ay), b 가 (bx,by) 에 설 때 겹치는 깊이(칸). 0 이하면 겹치지 않는다.
function overlap(game, a, ax, ay, b, bx, by) {
  const dx = bx - ax, dy = by - ay, d = Math.hypot(dx, dy), th = d > 0.01 ? Math.atan2(dy, dx) : a.facing || 0;
  return (physics.half(game, a, th, ax, ay) + physics.half(game, b, th, bx, by)) * SLACK - d;
}
const friends = (game, a) => game.armies.filter((b) => b !== a && b.alive && !b.fake && b.ownerId === a.ownerId && b.state !== "retreat");

function standable(game, x, y) {
  const t = tileAt(game.map, x, y);
  return !!t && t.moveCost < 4 && !(game.fire && game.fire.cells.has(y * game.map.width + x));
}

// 목적지 둘레에서 아군과 겹치지 않는 가장 가까운 자리
function freeSpot(game, a, goal) {
  const us = friends(game, a).map((b) => [b, at(b)]);
  const worst = (x, y) => { let w = 0; for (const [b, p] of us) w = Math.max(w, overlap(game, a, x, y, b, p.x, p.y)); return w; };
  if (worst(goal.x, goal.y) <= 0.3) return goal;
  let best = null, bs = 1e9;
  for (let dy = -14; dy <= 14; dy++) for (let dx = -14; dx <= 14; dx++) {
    const x = goal.x + dx, y = goal.y + dy, D = Math.hypot(dx, dy), s = D + 0.25 * Math.hypot(x - a.x, y - a.y);
    if (D > 14 || s >= bs || !standable(game, x, y) || game.cityAt(x, y) || worst(x, y) > 0.3) continue;
    best = { x, y }; bs = s;
  }
  return best || goal;
}

// 다음 칸으로 들어서도 되는가. "go" 간다 / "wait" 기다린다 / "side" 옆으로 돈다 / "stop" 여기가 도착지다
function gate(game, a, next) {
  if (a.state === "retreat") return "go";
  const pass = a._passUntil != null && game.simTime < a._passUntil;      // 돌아갈 길이 없어 사이로 지나가는 중 (싸우는 아군 속으로는 안 들어간다)
  const goal = a.path[a.path.length - 1], hx = next.x - a.x, hy = next.y - a.y;
  for (const b of friends(game, a)) {
    if (Math.abs(b.x - a.x) > 16 || Math.abs(b.y - a.y) > 16) continue;
    const o1 = overlap(game, a, next.x, next.y, b, b.x, b.y);
    if (o1 <= 0.3 || (pass && !fighting(game, b))) continue;
    const more = o1 > overlap(game, a, a.x, a.y, b, b.x, b.y) + 0.01;
    if (moving(b) && !fighting(game, b)) {
      const q = b.path[0], qx = q.x - b.x, qy = q.y - b.y;
      if (hx * qx + hy * qy <= 0) continue;                          // 엇갈려 지나가는 중
      // 같은 쪽으로 가는 아군: 뒤에 선 쪽이 앞이 빌 때까지 기다려 간격을 둔다. 나란하면 한쪽이 먼저.
      const mine = (b.x - a.x) * hx + (b.y - a.y) * hy, his = (a.x - b.x) * qx + (a.y - b.y) * qy;
      if (mine > his + 0.01 || (Math.abs(mine - his) <= 0.01 && a.id > b.id)) return "wait";
      continue;
    }
    if (!more) continue;
    if (a.state === "attack" && fighting(game, b)) return "side";        // 싸우는 아군에 막혔다 — 적의 빈 옆으로 돈다
    if (overlap(game, a, goal.x, goal.y, b, b.x, b.y) > 0.3) return a.state === "attack" ? "side" : "stop";
    if (pass) return "wait";
    return "round";
  }
  return "go";
}
// 길을 막고 선 아군을 돌아가는 길. 없으면(협곡) 잠시 사이로 지나간다.
function detour(game, a) {
  const goal = a.path[a.path.length - 1];
  const avoid = friends(game, a).filter((b) => !moving(b) && Math.hypot(b.x - a.x, b.y - a.y) < 18)
    .map((b) => ({ x: b.x, y: b.y, r: Math.ceil(physics.half(game, a, 0) + physics.half(game, b, 0)), cost: 5 }));
  const p = findPath(game.map, { x: a.x, y: a.y }, goal, { avoid });
  a._passUntil = game.simTime + 5;
  if (p && p.length) a.path = p;
}

const DIRS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
function step(game, dt, repath) {
  const us = game.armies.filter((a) => a.alive && !a.fake && a.state !== "retreat"), push = new Map();
  for (let i = 0; i < us.length; i++) for (let j = i + 1; j < us.length; j++) {
    const a = us[i], b = us[j];
    if (a.ownerId !== b.ownerId || Math.abs(a.x - b.x) > 14 || Math.abs(a.y - b.y) > 14) continue;
    const o = overlap(game, a, a.x, a.y, b, b.x, b.y); if (o <= 0.4) continue;
    let dx = b.x - a.x, dy = b.y - a.y; const d = Math.hypot(dx, dy);
    if (d < 0.5) { dx = -Math.sin(a.facing || 0); dy = Math.cos(a.facing || 0); } else { dx /= d; dy /= d; }
    const f = Math.min(2, o);
    for (const [u, s] of [[a, -1], [b, 1]]) {
      const v = push.get(u) || [0, 0]; v[0] += dx * f * s; v[1] += dy * f * s; push.set(u, v);
    }
  }
  for (const u of us) {
    const v = push.get(u);
    if (!v || stays(game, u) || (moving(u) && !fighting(game, u) && !(u._heldT != null && game.simTime - u._heldT < 1))) { u._sx = u._sy = 0; continue; }
    const L = Math.hypot(v[0], v[1]); if (L < 0.2) continue;
    const sp = (u.type === "cavalry" ? 0.6 : 0.35) * (fighting(game, u) ? 0.5 : 1) * Math.min(1, L) * dt;
    u._sx = (u._sx || 0) + v[0] / L * sp; u._sy = (u._sy || 0) + v[1] / L * sp;
    const D = Math.hypot(u._sx, u._sy); if (D < 1) continue;
    const sum = (x, y) => { let s = 0; for (const b of us) if (b !== u && b.ownerId === u.ownerId) s += Math.max(0, overlap(game, u, x, y, b, b.x, b.y)); return s; };
    let best = null, bs = sum(u.x, u.y) - 0.15;
    for (const [ex, ey] of DIRS) {
      const x = u.x + ex, y = u.y + ey;
      if ((ex * u._sx + ey * u._sy) / D < -0.2 || !standable(game, x, y) || game.cityAt(x, y)) continue;
      if (game.map.elev && Math.abs(game.map.elev[y * game.map.width + x] - game.map.elev[u.y * game.map.width + u.x]) > physics.MAX_SLOPE) continue;
      if (game.armies.some((b) => b.alive && b !== u && b.x === x && b.y === y)) continue;
      const s = sum(x, y) - 0.2 * (ex * u._sx + ey * u._sy) / D;
      if (s < bs) { bs = s; best = [x, y]; }
    }
    u._sx = u._sy = 0;
    if (!best) continue;
    (u.trail = u.trail || []).unshift({ x: u.x, y: u.y }); if (u.trail.length > 14) u.trail.length = 14;
    u.x = best[0]; u.y = best[1]; u.moveProgress = 0; u._vx0 = null;
    if (u.path && u.path.length) repath(u);
  }
}

module.exports = { overlap, freeSpot, gate, detour, step, SLACK };
