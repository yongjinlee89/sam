"use strict";

// === 전장 물리 (전투 모드 전용) ================================================
// 부대를 "병사로 이뤄진 유체 덩어리"로 다룬다.
//  - 접촉면: 두 대형의 실제 폭·깊이에서 맞닿는 길이를 구한다. 처음엔 좁게 닿고,
//    뒤의 병사가 옆으로 흘러나오며 넓어진다. 남는 폭은 상대의 옆구리를 감싼다.
//  - 포위도: 둘레 중 적과 닿은 비율. 넓게 닿을수록 사상이 가파르게 늘고, 너무
//    조이면 무기를 휘두를 틈조차 없다.
//  - 압력: 더 세게 미는 쪽으로 전선이 밀린다. 절벽·강을 등지면 물러설 곳이 없다.
//  - 충격: 돌격의 위력은 맞부딪친 순간의 실제 속도(운동량)에서 나온다.
// 길이 단위는 타일, 시간은 sim 초.

const { tileAt } = require("./map");

const SP = { inf: [0.0664, 0.0648], cav: [0.1464, 0.0784] };   // 한 사람이 차지하는 앞뒤·좌우 (대 사이 틈 포함, 화면과 같은 값)
const MEN_PER_TILE = 281;      // 접촉선 1타일에서 번갈아 싸우는 인원
const L_REF = 4.8;             // 기준 접촉 폭 (보병 3천의 정면)
const MAX_SLOPE = 1.15;        // 이보다 가파르면 절벽 — 사람이 대열을 이뤄 설 수 없다

// 진형이 차지하는 [폭, 깊이]
function dims(a) {
  const n = Math.max(1, a.strength), q = Math.sqrt(n), cav = a.type === "cavalry", [sx, s] = cav ? SP.cav : SP.inf;
  switch (a.formation) {
    case "hakik":   return [2.85 * q * s * (cav ? 6 / 3.6 : 1), Math.max(2, q / (cav ? 6 : 3.6)) * sx * 1.6];
    case "jangsa":  return [q / (cav ? 1.5 : 1.8) * s, q * (cav ? 1.5 : 1.8) * sx];
    case "bangwon": return [1.28 * q * sx, 1.28 * q * sx];
    default:        return cav ? [2 * q * s, q * sx] : [1.414 * q * s, 1.3 * q * sx];
  }
}
// 방위각 th(라디안)에서 볼 때의 폭(가로)과 깊이(세로)
function extent(a, th) {
  const [w, d] = dims(a), r = th - (a.facing || 0), c = Math.cos(r), s = Math.sin(r);
  return [Math.hypot(w * c, d * s), Math.hypot(d * c, w * s)];
}
const perimeter = (a) => { const [w, d] = dims(a); return 1.75 * (w + d); };

// 거점을 지키고 선 부대는 울타리 바깥을 고리처럼 두른다 (화면의 배치와 같은 크기).
function homeOf(game, a, x = a.x, y = a.y) {
  const c = game.cityAt(x, y); return c && c.ownerId === a.ownerId && !(a.path && a.path.length && a.state !== "defend" && a.state !== "fortified") ? c : null;
}
// th 방향으로 대열이 뻗은 길이 (가운데에서 앞줄까지)
function half(game, a, th, x, y) {
  const c = homeOf(game, a, x, y);
  if (!c) return extent(a, th)[1] / 2;
  const r0 = (c.isCapital ? 2.2 : 1) * 1.45 + 0.1;
  return Math.sqrt(r0 * r0 + a.strength * (a.type === "cavalry" ? 0.0085 : 0.0032) / Math.PI * 1.05);
}
// 두 부대의 앞줄이 맞닿는 거리 (가운데에서 가운데까지)
function touchDist(game, a, b) {
  const th = Math.atan2(b.y - a.y, b.x - a.x);
  return half(game, a, th) + half(game, b, th);
}

const elev = (m, x, y) => (m.elev ? m.elev[y * m.width + x] : 0);
const passable = (m, x, y) => { const t = tileAt(m, x, y); return !!t && isFinite(t.moveCost); };

// 접촉선이 놓인 자리에서 좌우로 얼마나 펼 수 있는가 (골짜기 폭). 벼랑도 벽이다.
function openWidth(m, x, y, th) {
  const nx = -Math.sin(th), ny = Math.cos(th);
  let w = 1;
  for (const s of [-1, 1]) {
    let h = elev(m, Math.round(x), Math.round(y));
    for (let r = 1; r <= 8; r++) {
      const px = Math.round(x + nx * r * s), py = Math.round(y + ny * r * s);
      const t = tileAt(m, px, py);
      if (!t || t.id === "mountain" || !isFinite(t.moveCost) || Math.abs(elev(m, px, py) - h) > MAX_SLOPE) break;
      h = elev(m, px, py); w++;
    }
  }
  return w;
}

// 실제 속도 (sim 초당 타일). 돌격의 운동량을 재는 데 쓴다.
function trackSpeed(game, dt) {
  for (const a of game.armies) {
    const nx = a.path && a.path[0], k = nx ? a.moveProgress || 0 : 0;
    const x = a.x + (nx ? (nx.x - a.x) * k : 0), y = a.y + (nx ? (nx.y - a.y) * k : 0);
    if (a._vx0 != null) {
      const f = Math.min(1, dt / 1.5);
      a._vx = (a._vx || 0) + ((x - a._vx0) / dt - (a._vx || 0)) * f;
      a._vy = (a._vy || 0) + ((y - a._vy0) / dt - (a._vy || 0)) * f;
    }
    a._vx0 = x; a._vy0 = y;
  }
}

// 맞붙은 짝마다 접촉 폭을 키우고, 부대마다 포위도를 구한다.
// pairs: [i, j][] (armies 의 번호). 반환: 짝 순서대로의 접촉 정보.
function stepContacts(game, armies, pairs, dt) {
  const old = game._contacts || new Map(), now = new Map(), out = [], sum = new Map();
  for (const [i, j] of pairs) {
    const A = armies[i], B = armies[j], key = A.id < B.id ? A.id + "|" + B.id : B.id + "|" + A.id;
    const th = Math.atan2(B.y - A.y, B.x - A.x);
    const [wa, da] = extent(A, th), [wb, db] = extent(B, th);
    // 다른 적에게도 물려 있는 부대는 남는 병사가 없어 상대를 감싸지 못한다.
    const wide = wa > wb ? A : B, held = Math.max(0, (wide._touch || 0) - ((old.get(key) || {}).L || 0)) / perimeter(wide);
    const wrap = Math.min(Math.abs(wa - wb), 1.8 * (wa > wb ? db : da)) * Math.max(0, 1 - held * 4);
    const room = openWidth(game.map, (A.x + B.x) / 2, (A.y + B.y) / 2, th);
    const full = Math.max(0.4, Math.min(Math.min(wa, wb) + wrap, room));
    let c = old.get(key);
    if (!c) {
      const ux = Math.cos(th), uy = Math.sin(th);
      const va = Math.max(0, (A._vx || 0) * ux + (A._vy || 0) * uy), vb = Math.max(0, -(B._vx || 0) * ux - (B._vy || 0) * uy);
      const drop = elev(game.map, A.x, A.y) - elev(game.map, B.x, B.y);       // 내리막 돌격은 더 무겁다
      c = { L: Math.min(full, 0.6 + Math.min(wa, wb) * 0.2), t0: game.simTime, imp: {} };
      c.imp[A.id] = Math.min(1.6, va / 0.75 * (1 + Math.max(-0.4, Math.min(0.5, drop * 0.25))));
      c.imp[B.id] = Math.min(1.6, vb / 0.75 * (1 + Math.max(-0.4, Math.min(0.5, -drop * 0.25))));
    }
    // 흘러 퍼지는 속도: 빠른 병종일수록, 뒤에 남은 병력이 많을수록 빨리 넓어진다.
    const v = (A.type === "cavalry" || B.type === "cavalry" ? 0.44 : 0.27) * (1 + Math.min(1, Math.abs(wa - wb) / 6));
    c.L = c.L > full ? Math.max(full, c.L - 0.8 * dt) : Math.min(full, c.L + v * dt);
    c.th = th; c.room = room;
    now.set(key, c); out.push(c);
    sum.set(A, (sum.get(A) || 0) + c.L); sum.set(B, (sum.get(B) || 0) + c.L);
  }
  game._contacts = now;
  for (const a of armies) {
    const L = sum.get(a) || 0;
    a._touch = L; a._cover = L ? Math.min(1, L / perimeter(a)) : 0;
  }
  return out;
}

// 접촉 폭 → 교전 인원. 폭이 넓을수록 비례 이상으로 빠르게 늘어난다.
// (total = 여러 적에게 나뉘어 닿은 폭까지 더한 값 — 협공도 넓은 접촉이다)
const engaged = (L, total) => MEN_PER_TILE * L * Math.max(0.55, Math.min(1.9, Math.pow(Math.max(L, total || 0) / L_REF, 0.5)));
// 감싸인 쪽이 더 입는 피해 / 너무 조여 못 휘두르는 정도
function crush(u) {
  const c = u._cover || 0, k = u.formation === "bangwon" ? 0.6 : 1;
  return { take: 1 + 1.5 * Math.pow(Math.max(0, c - 0.28), 1.25) * k, deal: 1 - 0.55 * Math.max(0, (c - 0.55) / 0.45) * k };
}

const PUSH = { eorin: 1.2, hakik: 0.85, jangsa: 0.8, bangwon: 1.05 };
function pressure(game, u, foe, c, charging) {
  const age = game.simTime - c.t0, imp = age < 6 ? (c.imp[u.id] || 0) * (u.type === "cavalry" ? 0.9 : 0.35) : 0;
  const drop = elev(game.map, u.x, u.y) - elev(game.map, foe.x, foe.y);
  return Math.pow(Math.max(1, u.strength), 0.5) * (0.4 + u.morale / 100) * (1 - u.fatigue / 100 * 0.35) * (PUSH[u.formation] || 1)
    * (u.state === "attack" ? 1.15 : u.state === "fortified" ? 1.5 : 1) * (charging ? 1.35 : 1) * (1 + imp) * (1 - Math.min(0.5, 0.45 * (u._shk || 0))) * (0.55 + 0.45 * Math.min(1, (u.coh == null ? 100 : u.coh) / 75))
    * (1 + Math.max(-0.35, Math.min(0.45, drop * 0.18))) * (u.type === "archer" || u.type === "crossbow" ? 0.7 : 1);
}

// 전선 밀어내기: 압력 차만큼 약한 쪽이 뒷걸음친다. 물러설 곳이 없으면 짓눌린다.
// hooks: { charging(a), repath(a), pushEvent(game, ownerId, text) }
function stepPush(game, A, B, c, dt, hooks) {
  const r = Math.log(pressure(game, A, B, c, hooks.charging(A)) / pressure(game, B, A, c, hooks.charging(B)));
  if (Math.abs(r) < 0.12) return;
  const L = r > 0 ? B : A, s = r > 0 ? 1 : -1;
  if (L.state === "retreat") return;
  const city = game.cityAt(L.x, L.y);
  if (city && city.ownerId === L.ownerId) return;            // 진지는 버틴다
  const v = Math.min(0.2, (Math.abs(r) - 0.12) * 0.16) * dt;
  L._px = (L._px || 0) + Math.cos(c.th) * s * v; L._py = (L._py || 0) + Math.sin(c.th) * s * v;
  const d = Math.hypot(L._px, L._py);
  if (d < 1) return;
  const m = game.map, x = L.x + Math.round(L._px / d), y = L.y + Math.round(L._py / d);
  L._px = L._py = 0;
  const up = elev(m, x, y) - elev(m, L.x, L.y);
  if (!passable(m, x, y) || up > MAX_SLOPE || game.armies.some((b) => b.alive && b !== L && b.x === x && b.y === y)) {
    L._pinT = game.simTime;
    if (!(game.simTime - (L._pinSay || -99) < 40)) {
      L._pinSay = game.simTime;
      hooks.pushEvent(game, L.ownerId, `${L.name} 물러설 곳이 없다! 짓눌리고 있다`);
      hooks.pushEvent(game, (L === A ? B : A).ownerId, `${(L === A ? B : A).name} 적을 막다른 곳으로 몰았다`);
    }
    return;
  }
  (L.trail = L.trail || []).unshift({ x: L.x, y: L.y }); if (L.trail.length > 14) L.trail.length = 14;
  L.x = x; L.y = y; L.moveProgress = 0; L._vx0 = null;
  if (L.path && L.path.length) hooks.repath(L);
}
const pinned = (game, u) => u._pinT != null && game.simTime - u._pinT < 6;

// 비탈을 걷는 품: 오르막은 크게, 내리막은 조금, 옆으로 비스듬한 벼랑길도 느리다.
function slopeEffort(dh, plan, side) {
  const s = dh / Math.max(0.001, plan);
  return 1 + (s > 0 ? 1.15 * s : 0.35 * -s) + Math.max(0, (side || 0) - 0.6) * 0.8;
}

// 한 걸음의 품 = 땅의 거칢 × 비탈을 따라 잰 실제 길이 × 오르내리는 힘.
// 길찾기와 행군이 같은 값을 쓴다 — 산의 느림은 "높이가 곧 거리"라는 데서 나온다.
const ROUGH_ROCK = 2.6;        // 바위산의 거칢. (전국 지도의 6.5 는 오르막까지 뭉뚱그린 값이다)
// 전장의 길: 평지보다 1.4배쯤 빠르다. (전국 지도의 0.35 를 그대로 쓰면 병사가 세 배 속도로 달린다)
const ROAD = 0.7;
function stepEffort(map, x0, y0, x1, y1, moveCost) {
  const w = map.width, plan = Math.hypot(x1 - x0, y1 - y0) || 1;
  const dh = map.elev[y1 * w + x1] - map.elev[y0 * w + x0];
  const rough = map.tiles[y1 * w + x1] === "mountain" ? ROUGH_ROCK : Math.max(ROAD, moveCost);
  return rough * Math.hypot(plan, dh) * slopeEffort(dh, plan, map.steep ? map.steep[y1 * w + x1] : 0);
}

module.exports = { stepEffort, homeOf, half, touchDist, dims, extent, perimeter, openWidth, trackSpeed, stepContacts, engaged, crush, stepPush, pinned, pressure, slopeEffort, MAX_SLOPE, MEN_PER_TILE, L_REF };
