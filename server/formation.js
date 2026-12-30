"use strict";

// === 진형(陣形) 시스템 ========================================================
// 전투를 "숫자 비비기"에서 "방향과 모양의 싸움"으로 바꾸는 핵심 레이어.
//
//  - 모든 부대는 진형(formation)과 향하는 방향(facing, 라디안)을 가진다.
//  - 공격이 들어온 방향을 수비 부대의 facing 과 비교해 정면/측면/배후를 판정하고,
//    진형별 방어 배수를 적용한다. 장사진의 측면은 종잇장이고, 방원진은 사방이 같다.
//  - 진형 전환은 즉시가 아니다 — REFORM_SEC 동안 "재정렬 중"이라 공수 모두 약하다.
//  - 교전 중인 부대는 가장 큰 위협 쪽으로 천천히 몸을 돌린다(turnMul). 혼자서는
//    협공을 다 받아낼 수 없다 — 두 방향에서 물리면 한쪽은 반드시 측면을 내준다.
//
// 방어 배수는 "수비 전투력에 곱하는 값"이다. 1보다 작으면 그 방향이 약점이다.

const battleMod = require("./battle");

const REFORM_SEC = 8;           // 진형 전환에 걸리는 sim 초
const TURN_RATE = Math.PI / 5;  // 교전 중 초당 회전 속도(기본)

const FORMATIONS = {
  eorin: {
    key: "eorin", name: "어린진", glyph: "魚",
    desc: "돌격 쐐기 — 정면 공격이 강하다. 측면·배후는 약점.",
    atkMul: 1.18, frontDef: 1.05, flankDef: 0.78, rearDef: 0.62,
    moveMul: 1.0, frontageMul: 0.9, turnMul: 1.0, chargeMul: 1.3,
  },
  hakik: {
    key: "hakik", name: "학익진", glyph: "鶴",
    desc: "포위 날개 — 넓은 전면으로 감싼다. 느리고 측면이 깊게 약하다.",
    atkMul: 1.08, frontDef: 1.14, flankDef: 0.68, rearDef: 0.58,
    moveMul: 0.82, frontageMul: 1.5, turnMul: 0.65, chargeMul: 1.0,
  },
  jangsa: {
    key: "jangsa", name: "장사진", glyph: "蛇",
    desc: "행군 종대 — 가장 빠르다. 전투 진형이 아니다: 측면을 찔리면 끝장.",
    atkMul: 0.80, frontDef: 0.92, flankDef: 0.50, rearDef: 0.55,
    moveMul: 1.30, frontageMul: 0.45, turnMul: 1.25, chargeMul: 0.8,
  },
  bangwon: {
    key: "bangwon", name: "방원진", glyph: "圓",
    desc: "원형 방진 — 사방이 같은 방어. 느리고 공격이 무디다.",
    atkMul: 0.85, frontDef: 1.16, flankDef: 1.16, rearDef: 1.16,
    moveMul: 0.68, frontageMul: 0.8, turnMul: 3.0, chargeMul: 0.7,
  },
};

function formOf(a) {
  return FORMATIONS[a.formation] || FORMATIONS.eorin;
}

function isForming(a, simTime) {
  return (a.formingUntil || 0) > simTime;
}

// 각도 정규화: (-PI, PI]
function normAng(x) {
  while (x > Math.PI) x -= Math.PI * 2;
  while (x <= -Math.PI) x += Math.PI * 2;
  return x;
}

// 공격이 수비 부대의 어느 면으로 들어오는가.
// bearing = 수비→공격 방향. facing 과의 차이로 판정:
//   |diff| < 60°  → front, < 125° → flank, 그 외 → rear
function sectorOf(def, att) {
  const bearing = Math.atan2(att.y - def.y, att.x - def.x);
  const diff = Math.abs(normAng(bearing - (def.facing || 0)));
  if (diff < Math.PI / 3) return "front";
  if (diff < Math.PI * 0.7) return "flank";
  return "rear";
}

// 전투 배수 묶음 — combat.resolveBattle 이 호출한다.
function combatMods(att, def, simTime) {
  const fa = formOf(att), fd = formOf(def);
  const sector = sectorOf(def, att);
  let atkMul = fa.atkMul;
  let defMul = sector === "front" ? fd.frontDef : sector === "flank" ? fd.flankDef : fd.rearDef;
  // 재정렬 중엔 공수 모두 약하다 — 진형 전환 타이밍이 곧 빈틈이다.
  if (isForming(att, simTime)) atkMul *= 0.70;
  if (isForming(def, simTime)) defMul *= 0.75;
  return {
    sector, atkMul, defMul,
    chargeMul: fa.chargeMul,
    attFrontMul: fa.frontageMul,
    defFrontMul: fd.frontageMul,
  };
}

// 행군 속도 배수 (재정렬 중 감속 포함).
function moveMulOf(a, simTime) {
  let m = formOf(a).moveMul;
  if (isForming(a, simTime)) m *= 0.6;
  return m;
}

// 교전 중 회전: 가장 큰 위협(_threat*) 쪽으로 제한된 속도로 몸을 돌린다.
// 비교전 시(march 등)에는 이동 코드가 facing 을 직접 세팅한다.
function stepFacing(a, dt) {
  if (a._threatT == null) return;
  const want = Math.atan2(a._threatY - a.y, a._threatX - a.x);
  const diff = normAng(want - (a.facing || 0));
  const maxTurn = TURN_RATE * formOf(a).turnMul * dt;
  if (Math.abs(diff) <= maxTurn) a.facing = want;
  else a.facing = normAng((a.facing || 0) + Math.sign(diff) * maxTurn);
}

// 보급 진입 방향: 보급로가 부대의 정면(교전 방향)으로 들어오면 수송대가
// 전선을 돌아와야 한다 → 비효율. path 는 보급원→부대 순서의 타일 열.
// 반환: "rear" | "front" (front 가 패널티).
function supplyEntrySector(a, path) {
  if (!path || path.length < 2) return "rear";
  // 부대 직전 몇 칸의 평균 접근 벡터 (지그재그 경로 노이즈 완화).
  const n = path.length;
  const from = path[Math.max(0, n - 4)];
  const vx = a.x - from.x, vy = a.y - from.y;
  if (!vx && !vy) return "rear";
  const entry = Math.atan2(vy, vx); // 보급이 흘러오는 방향 (부대 기준 진행 방향)
  // entry 가 facing 과 같은 방향 = 등 뒤에서 밀어주는 보급 (정상).
  // entry 가 facing 과 반대 = 정면에서 넘어오는 보급 (전선 통과) → 패널티.
  const diff = Math.abs(normAng(entry - (a.facing || 0)));
  return diff > Math.PI * 0.6 ? "front" : "rear";
}

// === AI/위임 부대의 자동 진형 선택 (하루 1회) =================================
// 행군 거리가 길면 장사진, 도시 수비면 방원진, 공세면 어린진,
// 수적 우위가 크면 학익진으로 감싼다. 플레이어의 "직접" 부대는 건드리지 않는다.
function autoFormationTurn(game) {
  const grid = new Map();
  const CELL = 12;
  for (const b of game.armies) {
    if (!b.alive) continue;
    const k = Math.floor(b.x / CELL) + 4096 * Math.floor(b.y / CELL);
    let arr = grid.get(k); if (!arr) { arr = []; grid.set(k, arr); }
    arr.push(b);
  }
  const strongestEnemyNear = (a) => {
    let best = 0;
    const cx = Math.floor(a.x / CELL), cy = Math.floor(a.y / CELL);
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const arr = grid.get(cx + dx + 4096 * (cy + dy));
        if (!arr) continue;
        for (const b of arr) {
          if (game.isHostile(a.ownerId, b.ownerId)
              && Math.max(Math.abs(b.x - a.x), Math.abs(b.y - a.y)) <= 10
              && b.strength > best
              // 전투 모드: 숲에 숨은 적은 모른다 — 종대로 걷다 옆구리를 내준다.
              && !battleMod.isConcealed(game, b, a.ownerId)) best = b.strength;
        }
      }
    }
    return best;
  };

  for (const a of game.armies) {
    if (!a.alive) continue;
    const f = game.factions.find((ff) => ff.id === a.ownerId);
    const isBot = !!(f && f.isBot);
    const delegated = a.policy && a.policy.kind !== "manual";
    if (!isBot && !delegated) continue; // 플레이어 직속 부대는 플레이어의 것

    let want;
    const enemyStr = strongestEnemyNear(a);
    const inCombat = a._lastCombatT && (game.simTime - a._lastCombatT) < 10;
    if (inCombat || enemyStr > 0) {
      // 근처에 적이 있다: 수적 우위 1.6× 이상이면 감싸고, 아니면 쐐기/방진.
      if (enemyStr > 0 && a.strength > enemyStr * 1.6) want = "hakik";
      else if (a.state === "defend" || a.state === "fortified") want = "bangwon";
      else want = "eorin";
    } else if ((a.state === "march" || a.state === "retreat") && a.path && a.path.length > 6) {
      want = "jangsa";
    } else if (a.state === "defend" || a.state === "fortified") {
      want = "bangwon";
    } else {
      want = "eorin";
    }
    if (want && want !== a.formation) {
      a.formation = want;
      a.formingUntil = game.simTime + REFORM_SEC;
    }
  }
}

module.exports = {
  FORMATIONS, REFORM_SEC,
  formOf, isForming, sectorOf, combatMods, moveMulOf,
  stepFacing, supplyEntrySector, autoFormationTurn, normAng,
};
