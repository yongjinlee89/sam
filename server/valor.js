"use strict";

// === 무용(武勇) — 회전 중에 직접 쓰는 전술 명령 ================================
//  돌격: 한동안 피해 +35%·행군 +40%. 대신 받는 피해 +12%, 피로가 쌓인다.
//  고무: 북을 울려 주변 아군의 사기를 올리고 피로를 던다. 세력 공용 재사용 대기.
//  일기토: 가까운 적장에게 도전. 이기면 적의 사기가 꺾이고, 지면 되돌아온다.
//         무력 차가 크면 상대가 거절할 수 있다 (거절한 쪽은 비웃음을 산다).
// 사기 붕괴는 옆 부대로 번진다 (연쇄 패주).

const CHARGE_SEC = 14, CHARGE_CD = 70, RALLY_CD = 90, RALLY_R = 8, DUEL_CD = 100, DUEL_R = 5;

const bump = (u, d) => { u.morale = Math.max(0, Math.min(100, u.morale + d)); };
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const near = (game, u, r, own) => game.armies.filter((b) => b !== u && b.alive && dist(u, b) <= r
  && (own ? b.ownerId === u.ownerId : game.isHostile(u.ownerId, b.ownerId)));
const say = (game, ownerId, text, fx) => {
  const e = { t: game.simTime, day: game.day, ownerId, text };
  if (fx) e.fx = fx;
  game.events.push(e);
};
const isCharging = (game, a) => a._chargeUntil != null && game.simTime < a._chargeUntil;

function stat(game, pid, key, n = 1) {
  if (!game.battle) return;
  if (!game.tally) game.tally = {};
  const t = game.tally[pid] || (game.tally[pid] = {});
  t[key] = (t[key] || 0) + n;
}

function duelTarget(game, a) {
  if (!a._gen) return null;
  let best = null, bd = DUEL_R + 0.01;
  for (const b of near(game, a, DUEL_R, false)) {
    if (!b._gen || b.state === "retreat") continue;
    const d = dist(a, b);
    if (d < bd) { bd = d; best = b; }
  }
  return best;
}

// 반환: { ok, msg }
function applyValor(game, playerId, { armyId, kind }, releaseGeneral) {
  if (!game.battle) return { ok: false, msg: "전투 모드 전용 명령입니다" };
  const a = game.armies.find((u) => u.id === armyId && u.alive && u.ownerId === playerId);
  if (!a) return { ok: false, msg: "부대를 찾을 수 없습니다" };
  if (a.state === "retreat") return { ok: false, msg: "패주 중에는 쓸 수 없습니다" };
  const now = game.simTime;

  if (kind === "charge") {
    if (now < (a._chargeAt || 0)) return { ok: false, msg: "아직 숨을 고르는 중입니다" };
    if (a.fatigue > 85) return { ok: false, msg: "너무 지쳐 돌격할 수 없습니다" };
    a._chargeUntil = now + CHARGE_SEC; a._chargeAt = now + CHARGE_CD;
    a.fatigue = Math.min(100, a.fatigue + 12);
    say(game, playerId, `${a.name} 돌격!`);
    return { ok: true };
  }
  if (kind === "rally") {
    if (!game._rallyAt) game._rallyAt = {};
    if (now < (game._rallyAt[playerId] || 0)) return { ok: false, msg: "북소리가 아직 가시지 않았습니다" };
    game._rallyAt[playerId] = now + RALLY_CD;
    const k = a._gen ? 1 + Math.max(0, a._gen.lead - 60) * 0.01 : 0.8;
    const group = [a, ...near(game, a, RALLY_R, true)];
    for (const u of group) { bump(u, 11 * k); u.fatigue = Math.max(0, u.fatigue - 12); }
    say(game, playerId, `둥둥둥 — 북소리에 ${group.length}개 부대의 사기가 오른다`, { kind: "rally", x: a.x, y: a.y, r: RALLY_R });
    return { ok: true };
  }
  if (kind === "duel") {
    if (!a._gen) return { ok: false, msg: "이끄는 장수가 없습니다" };
    if (now < (a._duelAt || 0)) return { ok: false, msg: "장수가 숨을 고르는 중입니다" };
    const b = duelTarget(game, a);
    if (!b) return { ok: false, msg: `적장이 ${DUEL_R}칸 안에 없습니다` };
    a._duelAt = now + DUEL_CD;
    const A = a.generalName, B = b.generalName;
    const both = (text, fx) => { say(game, a.ownerId, text, fx); say(game, b.ownerId, text, fx); };
    const fx = { kind: "duel", a: A, b: B, wa: a._gen.war, wb: b._gen.war, ao: a.ownerId, bo: b.ownerId, x: b.x, y: b.y };
    if (a._gen.war - b._gen.war > 14 && Math.random() < 0.7) {
      bump(a, 5); bump(b, -7);
      both(`${B}, ${A}의 도전을 피하다 — ${b.name} 사기 저하`, Object.assign(fx, { refuse: true }));
      return { ok: true };
    }
    b._duelAt = Math.max(b._duelAt || 0, now + DUEL_CD * 0.5);
    const aWins = Math.random() < 1 / (1 + Math.pow(10, (b._gen.war - a._gen.war) / 22));
    const W = aWins ? a : b, L = aWins ? b : a, wn = aWins ? A : B, ln = aWins ? B : A;
    bump(W, 12); bump(L, -18);
    for (const u of near(game, W, 7, true)) bump(u, 4);
    for (const u of near(game, L, 7, true)) bump(u, -5);
    const slain = Math.random() < 0.18;
    if (slain) {
      const g = (game.generals || []).find((q) => q.armyId === L.id);
      if (releaseGeneral) releaseGeneral(game, L, false);
      if (g) g.alive = false;
      stat(game, W.ownerId, "slain");
    }
    stat(game, W.ownerId, "duels");
    both(`일기토! ${wn}, ${ln}${slain ? "의 목을 베다" : "을(를) 꺾다"}`, Object.assign(fx, { win: wn, slain }));
    return { ok: true };
  }
  return { ok: false, msg: "알 수 없는 명령" };
}

// 한 부대가 무너지면 옆이 흔들리고, 상대는 기세를 탄다.
function onRout(game, u) {
  if (!game.battle) return;
  for (const b of near(game, u, 6, true)) if (b.state !== "retreat" && b.battleRole !== "guard") bump(b, -6);
  const foes = near(game, u, 6, false);
  for (const b of foes) bump(b, 4);
  if (foes.length) stat(game, foes[0].ownerId, "routs");
}

// 돌격 보정: 준 피해 / 받은 피해
function damageMul(game, src, dst) {
  return (isCharging(game, src) ? 1.35 : 1) * (isCharging(game, dst) ? 1.12 : 1);
}

// 봇: 맞붙은 뒤 돌격, 사기가 꺾일 때 북, 무력이 앞설 때 도전.
function botTurn(game, playerId, releaseGeneral) {
  const mine = game.armies.filter((a) => a.alive && a.ownerId === playerId && a.state !== "retreat");
  const fighting = mine.filter((a) => a._lastCombatT != null && game.simTime - a._lastCombatT < 3);
  if (!fighting.length) return;
  const shaky = fighting.filter((a) => a.morale < 48);
  if (shaky.length >= Math.min(2, fighting.length)) applyValor(game, playerId, { armyId: shaky[0].id, kind: "rally" });
  for (const a of fighting) {
    if (a.morale > 45 && a.fatigue < 65 && a.battleRole !== "guard" && Math.random() < 0.25) applyValor(game, playerId, { armyId: a.id, kind: "charge" });
    const t = duelTarget(game, a);
    if (t && a._gen.war >= t._gen.war + 4 && Math.random() < 0.15) applyValor(game, playerId, { armyId: a.id, kind: "duel" }, releaseGeneral);
  }
}

// 화면용: 양군의 남은 병력 비율과 세력 공용 대기시간.
function forcesView(game, playerId) {
  if (!game.battle) return null;
  const sum = {};
  for (const a of game.armies) if (a.alive) sum[a.ownerId] = (sum[a.ownerId] || 0) + a.strength;
  if (!game._force0) game._force0 = Object.assign({}, sum);
  const pct = (id) => Math.round((sum[id] || 0) / Math.max(1, game._force0[id] || 1) * 100);
  const foe = Object.keys(game._force0).find((id) => id !== playerId);
  return { me: pct(playerId), foe: pct(foe), foeId: foe || null, rallyAt: (game._rallyAt && game._rallyAt[playerId]) || 0 };
}
function reportView(game, playerId) {
  if (!game.battle || !game.won) return null;
  const e = game.empires[playerId], s = (e && e.stats) || {}, t = (game.tally && game.tally[playerId]) || {};
  return { days: game.day, kills: s.kills || 0, losses: s.losses || 0, duels: t.duels || 0, slain: t.slain || 0,
    routs: t.routs || 0, raids: t.raids || 0, gorge: t.gorge || 0, arrows: Math.round(t.arrows || 0) };
}

module.exports = { applyValor, onRout, damageMul, isCharging, botTurn, forcesView, reportView, stat };
