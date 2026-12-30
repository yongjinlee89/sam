"use strict";

// === 전투 조건 (전투 모드) ======================================================
// 싸움의 유불리를 정하는 조건을 한곳에 모았다. 숫자는 전부 아래 표에서 고친다.
//
//  대열(coh 0~100) : 전투력의 뼈대. 대열이 온전해야 서로 지켜 주며 싸운다.
//    포위·기습·밀림·험한 땅·추격·큰 손실이 대열을 무너뜨리고, 멈춰 서면 다시 갖춘다.
//    무너진 만큼 "이탈병"이 생긴다 — 혼자 떨어진 병사는 거의 못 싸우고 쉽게 죽는다.
//    진형의 이점도 대열이 남아 있는 만큼만 산다. 방원진도 깨지면 그만이다.
//  포위(enc 0~1)   : 둘레 중 트인 각도로 잰다. 몇 명이 둘러쌌느냐가 아니라 빠져나갈 틈의 문제다.

const { tileAt } = require("./map");
const physics = require("./physics");

const RULES = {
  // 포위
  gapFree: 235, gapFull: 60,             // 트인 각이 이보다 넓으면 포위 아님 / 이보다 좁으면 완전 포위 (도)
  encTake: 0.35, encDeal: 0.15,          // 완전 포위: 받는 피해 +35%, 주는 피해 −15%
  encCoh: 1.1, encMorale: 0.3,           // 초당 대열·사기 손실
  squareGuard: 0.6,                      // 방원진은 포위의 영향을 6할만 받는다 (없애지는 못한다)
  // 대열
  whole: 75, gone: 15,                   // 75 이상이면 이탈병 없음, 15 이하면 전원 이탈
  strayDeal: 0.45, strayTake: 0.6,       // 이탈병은 피해를 절반 남짓만 주고 60% 더 받는다
  broken: 35, mended: 60,                // 진법이 깨졌다고 보는 선 / 다시 갖췄다고 보는 선
  lossCoh: 1.0,                          // 병력 1% 를 잃을 때마다
  restCoh: 4.5, marchCoh: 0.8, fightCoh: 0.35,    // 초당 회복: 서 있을 때 / 평지 행군 / 정면으로만 싸울 때
  chaseCoh: 1.6, chargeCoh: 0.9,         // 추격·돌격은 대열을 흐트러뜨린다
  move: { forest: 1.6, marsh: 2.6, river: 3.6, hill: 0.7, mountain: 2.4 },   // 험한 땅을 지날 때 초당
  // 병종과 땅·날씨: 말은 트인 마른 땅에서만 제 힘을 낸다
  cavGround: { forest: 0.65, marsh: 0.6, river: 0.6, mountain: 0.55, hill: 0.9 },
  cavWet: 0.85,                          // 비·눈·폭풍우
};
const GRADE = ["", "협공", "세 면 포위", "완전 포위"];
const clamp = (v, a, b) => Math.max(a, Math.min(b, v)), RAD = 180 / Math.PI;

// 닿아 있는 적들이 막고 선 각도를 합쳐, 가장 크게 트인 각을 구한다.
function openGap(arcs) {
  if (!arcs || !arcs.length) return 360;
  const cut = [];
  for (const [mid, half] of arcs) {
    const a = ((mid - half) % 360 + 360) % 360, b = a + half * 2;
    cut.push([a, Math.min(b, 360)]); if (b > 360) cut.push([0, b - 360]);
  }
  cut.sort((p, q) => p[0] - q[0]);
  let end = cut[0][1], gap = 0;
  for (const [a, b] of cut) { gap = Math.max(gap, a - end); end = Math.max(end, b); }
  return Math.max(gap, 360 - end + cut[0][0]);
}

// pairs/contacts: physics.stepContacts 가 낸 접촉 목록
function stepEnclose(armies, pairs, contacts) {
  const arcs = new Map(), add = (u, th, L) => {
    const half = clamp(L / physics.perimeter(u) * 180, 28, 170);
    if (!arcs.has(u)) arcs.set(u, []); arcs.get(u).push([th * RAD, half]);
  };
  pairs.forEach(([i, j], n) => { const c = contacts[n]; if (!c) return; add(armies[i], c.th, c.L); add(armies[j], c.th + Math.PI, c.L); });
  for (const u of armies) {
    const list = arcs.get(u), gap = openGap(list);
    u._gap = gap; u._enc = clamp((RULES.gapFree - gap) / (RULES.gapFree - RULES.gapFull), 0, 1);
    u._encN = u._enc < 0.12 ? 0 : gap <= 95 ? 3 : gap <= 150 ? 2 : 1;
  }
}
const encOf = (u) => (u._enc || 0) * (u.formation === "bangwon" ? RULES.squareGuard : 1);

// 이탈병의 비율 (0~1)
const stray = (u) => clamp((RULES.whole - (u.coh == null ? 100 : u.coh)) / (RULES.whole - RULES.gone), 0, 1);
const steady = (u) => 1 - ((u._gen ? clamp(u._gen.lead - 60, -20, 40) * 0.006 : 0) + clamp((u.training || 60) - 60, -40, 40) * 0.005);   // 명장과 정예는 덜 흐트러진다
function shake(u, n) { u.coh = clamp((u.coh == null ? 100 : u.coh) - n * steady(u), 0, 100); }

function ground(game, u) {
  if (u.type !== "cavalry") return 1;
  const w = (game.weather || {}).kind;
  return (RULES.cavGround[(tileAt(game.map, u.x, u.y) || {}).id] || 1) * (w === "rain" || w === "snow" || w === "storm" ? RULES.cavWet : 1);
}
// 준 피해 배수 / 받는 피해 배수
function deal(game, u) {
  const s = stray(u), sq = u.formation === "bangwon" ? 0.25 : 0;
  return (1 - RULES.encDeal * encOf(u)) * (1 - (RULES.strayDeal + sq * 0.4) * s) * ground(game, u);
}
function take(game, u) {
  const s = stray(u), sq = u.formation === "bangwon" ? 0.35 : 0;       // 깨진 방진은 방진의 이점을 잃는다
  return (1 + RULES.encTake * encOf(u)) * (1 + (RULES.strayTake + sq) * s);
}

// hooks: { say(ownerId, text, fx), charging(a), feinting(a), night }
function step(game, dt, hooks) {
  const now = game.simTime;
  for (const u of game.armies) {
    if (!u.alive) continue;
    if (u.coh == null) { u.coh = 100; u._cohN = u.strength; }
    const fighting = u._lastCombatT != null && now - u._lastCombatT < 1.5, e = fighting ? encOf(u) : 0;
    if (!fighting) { u._enc = 0; u._encN = 0; }
    const id = (tileAt(game.map, u.x, u.y) || {}).id, moving = !!(u.path && u.path.length) && u.state !== "defend" && !fighting;
    let d = 0;
    if (e > 0.02) { d -= RULES.encCoh * e; u.morale = Math.max(0, u.morale - RULES.encMorale * e * dt); }
    else if (fighting && !(u._shk > 0)) d += RULES.fightCoh;
    if (u._shk > 0) d -= 1.8 * u._shk;
    if (moving) {
      const r = RULES.move[id] || 0;
      d += r ? -r * (u.type === "cavalry" ? 1.3 : 1) * (u.formation === "jangsa" ? 0.5 : 1) * (hooks.night ? 1.3 : 1) : RULES.marchCoh;
    } else if (!fighting && u.state !== "retreat") d += RULES.restCoh * (u.state === "build" ? 0.5 : 1);
    if (u.state === "retreat") d -= 2.5;
    if (hooks.charging(u)) d -= RULES.chargeCoh;
    if (hooks.feinting(u)) d -= 0.5;
    if (u._luredT != null && now - u._luredT < 3) d -= RULES.chaseCoh * 2;
    if (d < 0) shake(u, -d * dt); else u.coh = Math.min(100, u.coh + d * dt);
    // 갑작스레 많이 쓰러지면 옆이 비어 대열이 흔들린다
    if (u.strength < u._cohN) shake(u, (u._cohN - u.strength) / Math.max(1, u._cohN) * 100 * RULES.lossCoh * 0.5);
    u._cohN = u.strength;

    if (!u._broken && u.coh < RULES.broken && u.state !== "retreat") {
      u._broken = true; u.morale = Math.max(0, u.morale - 8);
      hooks.say(u.ownerId, `진법이 깨졌다! ${u.name} 병사들이 흩어진다`, { kind: "broken", x: u.x, y: u.y, bad: 1 });
      for (const b of game.armies) if (b.alive && game.isHostile(u.ownerId, b.ownerId) && Math.hypot(b.x - u.x, b.y - u.y) < 7) { hooks.say(b.ownerId, `적의 진법을 깨뜨렸다! 이탈병을 몰아쳐라`, { kind: "broken", x: u.x, y: u.y }); break; }
    } else if (u._broken && u.coh > RULES.mended) { u._broken = false; hooks.say(u.ownerId, `${u.name} 대열을 다시 갖췄다`); }

    if (u._encN >= 2 && !(now - (u._encSay || -99) < 45)) {
      u._encSay = now;
      hooks.say(u.ownerId, `${u.name} ${GRADE[u._encN]}당했다! 대열이 무너져 간다`);
    }
    // 한쪽을 틔워 주면 달아날 길이 보여 일찍 무너진다 (圍師必闕). 사방이 막히면 끝까지 버틴다.
    if (u._encN === 2 && u._gap > 80 && u.morale < 22 && u.morale > 11 && u.state !== "retreat" && u._broken) u.morale = 11;
  }
}

// 화면용: 지금 이 부대에 걸린 조건들. [이름, 주는 피해 %, 받는 피해 %]
function list(game, u, extra) {
  const out = [], put = (name, d, t) => {
    const a = Math.round((d - 1) * 20) * 5, b = Math.round((t - 1) * 20) * 5;
    if (a || b) out.push([name, a, b]);
  };
  const e = encOf(u), s = stray(u);
  if (u._encN) put(GRADE[u._encN], 1 - RULES.encDeal * e, 1 + RULES.encTake * e);
  if (s > 0.03) put(`이탈병 ${Math.round(s * 100)}%`, 1 - RULES.strayDeal * s, 1 + RULES.strayTake * s);
  put("기병 불리한 땅·날씨", ground(game, u), 1);
  for (const [n, d, t] of extra || []) put(n, d, t);
  return out;
}

module.exports = { RULES, GRADE, openGap, stepEnclose, encOf, stray, shake, deal, take, step, list };
