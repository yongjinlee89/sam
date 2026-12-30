"use strict";

// === 지략(智略) — 전투 모드의 배치와 기습 ======================================
// 병력을 맞바꾸는 싸움이 아니라, 어디에 두고 언제 치느냐로 승부가 갈리게 한다.
//
//  포진      : 싸움이 시작되기 전, 서로 보이지 않는 채로 부대와 장치를 배치한다.
//  매복 대기 : 숲·구릉·산·늪에 숨어 있다가 적이 지나갈 때 스스로 덮친다.
//  기습      : 들키지 않고 치거나, 옆·뒤를 치거나, 유인된 적을 치면 상대가 "혼란"에
//              빠진다. 혼란한 부대는 훨씬 많이 죽고 거의 반격하지 못한다.
//  밤        : 시야가 준다. 야습은 기습이 되기 쉽고 화살은 빗나간다.
//  거짓 후퇴 : 물러나는 척 끌어내면, 쫓아온 적은 대열이 풀려 복병에 크게 당한다.
//  군량고    : 불타면 전군이 굶는다. 어디에 숨기고 누가 지킬지가 문제다.
//  녹각·허수아비 : 기병을 막는 장애물과, 적을 속이는 가짜 부대.

const { tileAt } = require("./map");
const { findPath } = require("./pathfinding");
const spaceMod = require("./space");
const battleMod = require("./battle");
const formMod = require("./formation");
const valorMod = require("./valor");
const cond = require("./conditions");
const physics = require("./physics");
const fireMod = require("./fire");

const DEPLOY_SEC = 150;                // 포진 시간 (실제 초)
const ZONE = 42;                       // 포진 구역: 자기 쪽 끝에서 이만큼
const VAN = 62;                        // 별동대 하나는 여기까지 (숨을 수 있는 땅만)
const VAN_MEN = 2600;
const STAKES = 4, DECOYS = 2, STAKE_GOLD = 20, DECOY_GOLD = 40, DECOY_MEN = 2500;
const FEINT_SEC = 14, FEINT_CD = 45;
const BURN_SEC = 10, DEPOT_R = 2;
const { NIGHT_FROM, NIGHT_CYCLE } = battleMod;

const cheby = (a, b) => Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const no = (msg) => ({ ok: false, msg });
function say(game, ownerId, text, fx) {
  const e = { t: game.simTime, day: game.day, ownerId, text };
  if (fx) e.fx = fx;
  game.events.push(e);
}
const campOf = (game, pid) => game.cities.find((c) => c.ownerId === pid && c.isCapital) || null;
const mineOf = (game, pid) => game.armies.filter((a) => a.alive && a.ownerId === pid);
const open = (game, x, y) => { const t = tileAt(game.map, x, y); return !!t && isFinite(t.moveCost) && t.id !== "river"; };

// --- 준비 -----------------------------------------------------------------------
function init(game, deploy) {
  game.tac = { depots: [], stakes: [], decoys: [], known: {}, left: {}, ready: {}, side: {}, seq: 1, t: 0 };
  const taken = new Set();
  for (const f of game.factions) {
    const camp = campOf(game, f.id); if (!camp) continue;
    const west = camp.x < game.map.width / 2;
    game.tac.side[f.id] = west ? 1 : -1;
    game.tac.left[f.id] = { stakes: STAKES, decoys: DECOYS };
    // 군량고의 기본 자리: 본영 옆 (남북 중 넓은 쪽). 포진 때 옮길 수 있다.
    const up = camp.y > game.map.height / 2 ? -1 : 1;
    const p = battleMod.findOpenTile(game.map, camp.x + (west ? 4 : -4), camp.y + up * 14, taken);
    game.tac.depots.push({ id: "g" + game.tac.seq++, ownerId: f.id, x: p.x, y: p.y, burn: 0, burned: false });
  }
  fireMod.init(game);
  if (deploy) { game.phase = "deploy"; game.deployLeft = DEPLOY_SEC; }
}
const deploying = (game) => game.phase === "deploy";

// 포진 중의 시간. 모두 준비했거나 시간이 다 되면 개전한다.
function stepDeploy(game, realMs) {
  game.deployLeft -= realMs / 1000;
  const all = game.factions.every((f) => game.tac.ready[f.id]);
  if (!all && game.deployLeft > 0) return;
  game.phase = null; game.deployLeft = 0;
  say(game, null, "포진 완료 — 개전!");
}

const depth = (game, pid, x) => (game.tac.side[pid] > 0 ? x : game.map.width - 1 - x);
const hideable = (game, x, y) => !fireMod.isBurnt(game, x, y) && !!battleMod.HIDE[game.map.tiles[y * game.map.width + x]];

// 부대를 그 자리에 세운다 (포진 전용).
function place(game, pid, { armyId, x, y }) {
  const a = game.armies.find((u) => u.id === armyId && u.alive && u.ownerId === pid);
  if (!a) return no("부대를 찾을 수 없습니다");
  x = Math.round(x); y = Math.round(y);
  if (!open(game, x, y)) return no("부대를 세울 수 없는 땅입니다");
  const camp = campOf(game, pid);
  if (a.battleRole === "guard" && camp && cheby(camp, { x, y }) > 6) return no("중군은 본영 곁을 지켜야 합니다");
  const d = depth(game, pid, x);
  if (d > ZONE) {
    if (d > VAN || !hideable(game, x, y)) return no("포진 구역 밖입니다. 별동대 하나만 앞쪽 숲·구릉·산에 숨길 수 있습니다");
    if (a.strength > VAN_MEN) return no(`별동대는 ${VAN_MEN.toLocaleString()}명 이하만 보낼 수 있습니다`);
    if (mineOf(game, pid).some((b) => b !== a && depth(game, pid, b.x) > ZONE)) return no("별동대는 하나만 보낼 수 있습니다");
  }
  const near = game.armies.find((b) => b !== a && b.alive && b.ownerId === pid && spaceMod.overlap(game, a, x, y, b, b.x, b.y) > 1);
  if (near) return no(`${near.name}과(와) 겹칩니다. 조금 떨어진 곳에 세우세요`);
  a.x = x; a.y = y; a.path = []; a.trail = []; a.moveProgress = 0; a.target = null; a._vx0 = null;
  a.facing = game.tac.side[pid] > 0 ? 0 : Math.PI;
  a.lurk = false;
  if (a.battleRole === "guard") { const home = camp && camp.x === x && camp.y === y; a.state = home ? "fortified" : "defend"; a.fortLevel = home ? 1 : 0; }
  else a.state = "defend";
  if (d > ZONE) { a.lurk = true; a._lurkT = game.simTime - 99; return { ok: true, msg: `${a.name} 별동대로 매복` }; }
  return { ok: true };
}

// --- 명령 -----------------------------------------------------------------------
function applyTactic(game, pid, order) {
  if (!game.battle || !game.tac) return no("전투 모드 전용 명령입니다");
  const kind = order.kind, dep = deploying(game);
  if (kind === "ready") { if (dep) game.tac.ready[pid] = true; return { ok: true }; }
  if (kind === "depot") return moveDepot(game, pid, order);
  if (kind === "stake" || kind === "decoy") return putDevice(game, pid, kind, order);
  if (kind === "surround") return surround(game, pid, order);
  const a = game.armies.find((u) => u.id === order.armyId && u.alive && u.ownerId === pid);
  if (!a) return no("부대를 찾을 수 없습니다");
  if (kind === "lurk") {
    if (a.lurk) { a.lurk = false; return { ok: true, msg: `${a.name} 매복을 푼다` }; }
    if (a.state === "retreat") return no("패주 중에는 매복할 수 없습니다");
    if (!hideable(game, a.x, a.y)) return no("숲·구릉·산·늪에서만 매복할 수 있습니다");
    if (inFight(game, a)) return no("교전 중에는 숨을 수 없습니다");
    a.lurk = true; a._lurkT = dep ? game.simTime - 99 : game.simTime; a._lurkD = null;
    a.state = "defend"; a.path = []; a.target = null; a.moveProgress = 0;
    return { ok: true, msg: `${a.name} 숨을 죽이고 기다린다` };
  }
  if (kind === "feint") return feint(game, a, order);
  return no("알 수 없는 명령");
}

const inFight = (game, a) => a._lastCombatT != null && game.simTime - a._lastCombatT < 4;

function feint(game, a, order) {
  if (deploying(game)) return no("싸움이 시작된 뒤에 쓸 수 있습니다");
  if (a.state === "retreat") return no("패주 중에는 쓸 수 없습니다");
  if (a.type !== "infantry" && a.type !== "cavalry") return no("보병과 기병만 쓸 수 있습니다");
  if (game.simTime < (a._feintAt || 0)) return no("적이 아직 속임수를 경계합니다");
  if (a.morale < 35) return no("사기가 낮아 거짓 후퇴가 진짜 패주가 됩니다");
  const home = Number.isFinite(order.x) && Number.isFinite(order.y) ? order : campOf(game, a.ownerId);
  if (!home) return no("물러날 곳이 없습니다");
  const p = findPath(game.map, { x: a.x, y: a.y }, { x: Math.round(home.x), y: Math.round(home.y) });
  if (!p || !p.length) return no("물러날 길이 없습니다");
  const n = a.type === "cavalry" ? 14 : 9;
  a.path = p.slice(0, n); a.target = a.path[a.path.length - 1]; a.moveProgress = 0; a.state = "march"; a.lurk = false;
  a._feintUntil = game.simTime + FEINT_SEC; a._feintAt = game.simTime + FEINT_CD;
  say(game, a.ownerId, `${a.name} 거짓으로 물러난다 — 쫓아오는 적은 대열이 풀린다`);
  return { ok: true };
}
const feinting = (game, a) => a._feintUntil != null && game.simTime < a._feintUntil;

function moveDepot(game, pid, { x, y }) {
  if (!deploying(game)) return no("군량고는 포진할 때만 옮길 수 있습니다");
  x = Math.round(x); y = Math.round(y);
  const d = game.tac.depots.find((q) => q.ownerId === pid), camp = campOf(game, pid);
  if (!d || !open(game, x, y)) return no("군량고를 둘 수 없는 땅입니다");
  if (depth(game, pid, x) > ZONE) return no("포진 구역 안에만 둘 수 있습니다");
  if (camp && cheby(camp, { x, y }) < 8) return no("본영에서 여덟 칸 이상 떨어져야 합니다");
  d.x = x; d.y = y;
  return { ok: true, msg: "군량고를 옮겼다" };
}

function putDevice(game, pid, kind, { x, y }) {
  x = Math.round(x); y = Math.round(y);
  const T = game.tac, dep = deploying(game), left = T.left[pid], key = kind === "stake" ? "stakes" : "decoys";
  if (!left) return no("장치를 놓을 수 없습니다");
  if (!open(game, x, y) || tileAt(game.map, x, y).id === "city") return no("여기에는 놓을 수 없습니다");
  const own = T[key].findIndex((s) => s.ownerId === pid && cheby(s, { x, y }) <= (dep ? 0 : -1));
  if (own >= 0) { T[key].splice(own, 1); left[key]++; return { ok: true, msg: "거두었다" }; }
  if (T[key].some((s) => cheby(s, { x, y }) < 2)) return no("너무 가깝습니다");
  if (dep) {
    if (depth(game, pid, x) > ZONE) return no("포진 구역 안에만 놓을 수 있습니다");
    if (left[key] <= 0) return no("남은 것이 없습니다");
  } else {
    const r = kind === "stake" ? 3 : 8;
    if (!mineOf(game, pid).some((a) => a.type !== "cavalry" && !inFight(game, a) && cheby(a, { x, y }) <= r)) return no(`싸우지 않는 보병에게서 ${r}칸 안이어야 합니다`);
    if (left[key] <= 0) return no("남은 것이 없습니다");
    const emp = game.empires[pid], cost = kind === "stake" ? STAKE_GOLD : DECOY_GOLD;
    if (!emp || emp.gold < cost) return no(`군자금 ${cost} 부족`);
    emp.gold -= cost;
  }
  left[key]--;
  const it = { id: (kind === "stake" ? "k" : "d") + T.seq++, ownerId: pid, x, y };
  if (kind === "decoy") Object.assign(it, fakeArmy(game, it));
  T[key].push(it);
  return { ok: true, msg: kind === "stake" ? "녹각을 세웠다" : "허수아비 부대를 세웠다" };
}

// 적의 눈에는 진짜 부대로 보이는 허수아비.
function fakeArmy(game, it) {
  return { type: "infantry", name: "허수아비", strength: DECOY_MEN, maxStrength: DECOY_MEN, morale: 80, fatigue: 0, training: 60,
    supplyDays: 10, maxSupplyDays: 15, state: "defend", fortLevel: 0, fortBuildProgress: 0, formation: "eorin",
    facing: game.tac.side[it.ownerId] > 0 ? 0 : Math.PI, path: [], trail: [], moveProgress: 0, target: null, alive: true, fake: true };
}

// --- 기습 -----------------------------------------------------------------------
// 들킨 때를 적어 둔다: 숨어 있다가(또는 어둠·안개 속에서) 막 드러난 부대만 "기습"이 된다.
function trackSpotted(game) {
  const dim = battleMod.isNight(game) || battleMod.dim(game) < 0.7;
  for (const f of game.factions) {
    const seen = new Set(battleMod.visibleEnemies(game, f.id));
    for (const a of game.armies) {
      if (!a.alive || !game.isHostile(f.id, a.ownerId)) continue;
      if (battleMod.inCover(game, a) || dim) a._hidT = game.simTime;
      // 어둠·안개 속에서는 그림자가 보여도, 코앞에 와서야 적인 줄 안다.
      if (!seen.has(a) || (dim && !game.armies.some((m) => m.alive && m.ownerId === f.id && dist(m, a) <= 8))) continue;
      if (a._seenT == null || game.simTime - a._seenT > 8) {
        a._spotT = game.simTime; a._spotX = a.x; a._spotY = a.y;
        a._spotHid = a._hidT != null && game.simTime - a._hidT < 4;
      }
      a._seenT = game.simTime;
    }
    for (const d of game.tac.depots) {
      if (d.ownerId === f.id || (game.tac.known[f.id] || {})[d.id]) continue;
      if (mineOf(game, f.id).some((m) => dist(m, d) <= battleMod.sight(game, m))
        || game.spies.some((s) => s.ownerId === f.id && dist(s, d) <= s.radius)) {
        (game.tac.known[f.id] = game.tac.known[f.id] || {})[d.id] = true;
        say(game, f.id, "적의 군량고를 찾아냈다! 불태우면 적 전군이 굶는다");
      }
    }
  }
}
function unseen(game, v) {
  const now = game.simTime;
  if (v._hidT == null || now - v._hidT > 14) return false;
  if (v._seenT == null || now - v._seenT > 8) return true;
  return !!v._spotHid && now - v._spotT < 14 && Math.hypot(v.x - v._spotX, v.y - v._spotY) <= 3.6;
}

// v 가 u 를 덮쳤을 때 u 가 받는 충격의 크기 (0 = 정정당당한 싸움).
function surprise(game, u, v) {
  if (v.state !== "attack" || feinting(game, u)) return { k: 0, why: [] };
  const now = game.simTime, why = [];
  let k = 0;
  const hid = unseen(game, v), sprung = v._sprungT != null && now - v._sprungT < 16;
  if (hid) { k += inFight(game, u) ? 0.3 : 0.6; why.push(battleMod.isNight(game) ? "야습" : "기습"); }
  if (sprung) { k += 0.35; why.push("매복"); }
  const sector = formMod.sectorOf(u, v);
  if (sector === "rear") { k += 0.4; why.push("배후"); } else if (sector === "flank") { k += 0.22; why.push("측면"); }
  if (u._luredT != null && now - u._luredT < 14 && u._luredBy !== v.id) { k += 0.4; why.push("유인"); }
  if (!k) return { k, why };
  if (u.state === "march" || u.state === "build") k += 0.2;
  if (u.formation === "jangsa") k += 0.12;
  if ((hid || sprung) && battleMod.isGorge(game.map, u.x, u.y)) { k += 0.3; why.push("협곡"); }
  if (u.formation === "bangwon") k *= 0.6;            // 사방을 보는 진
  if (u.lurk) k *= 0.5;                               // 숨어서 살피던 부대는 덜 놀란다
  return { k: Math.min(1.4, k), why, hid, sprung };
}

// 새로 맞붙은 짝마다 한 번. 서로 놀란 만큼은 상쇄된다.
function onContact(game, A, B, applyDamage) {
  const sa = surprise(game, A, B), sb = surprise(game, B, A), d = sa.k - sb.k;
  if (Math.abs(d) < 0.35) return;             // 훤히 보면서 옆을 내준 정도로는 놀라지 않는다
  const [u, v, s] = d > 0 ? [A, B, sa] : [B, A, sb], k = Math.abs(d), now = game.simTime;
  const memo = u._shockBy || (u._shockBy = {});
  if (memo[v.id] != null && now - memo[v.id] < 90) return;
  if (u._shock && now - u._shock.t < 30 && k < u._shock.k * 1.25) return;      // 이미 놀란 부대는 더 큰 충격에만 다시 무너진다
  memo[v.id] = now;
  const left = shock(game, u);
  u._shock = { t: now, until: now + 10 + 14 * k, k: Math.min(1.4, Math.max(k, left + k * 0.4)) };
  u._shk = shock(game, u); cond.shake(u, 9 * k);
  u.morale = Math.max(0, u.morale - (6 + 13 * k));
  if (k >= 0.5 && u.state === "march") { u.state = "defend"; u.path = []; u.moveProgress = 0; }      // 행군 대열이 끊기고 그 자리에서 맞선다
  const lost = applyDamage(u, u.strength * (0.008 + 0.03 * k));
  const label = s.why.join("·"), big = k >= 0.7;
  say(game, u.ownerId, `${big ? "대혼란" : "급습당했다"}! ${u.name} — ${label} (−${lost})`, { kind: "shock", x: u.x, y: u.y, k: +k.toFixed(2), bad: 1 });
  say(game, v.ownerId, `${v.name} 급습 성공 (${label})! 적이 ${big ? "대혼란에 빠졌다" : "흔들린다"}`, { kind: "shock", x: u.x, y: u.y, k: +k.toFixed(2) });
  valorMod.stat(game, v.ownerId, s.why.includes("협곡") ? "gorge" : "raids");
}
// 지금 남은 혼란 (0~1.4). 절반이 지나면 서서히 수습된다.
function shock(game, u) {
  const s = u._shock; if (!s || game.simTime >= s.until) return 0;
  return s.k * Math.min(1, (s.until - game.simTime) / ((s.until - s.t) * 0.5));
}
// 주는 피해 배수: 혼란한 쪽은 못 때리고 더 맞는다. 높은 곳에서 치면 유리하다.
function damageMul(game, src, dst) {
  // 이미 등을 돌려 달아나는 부대에는 추격 보정이 따로 있다 — 혼란을 겹쳐 곱하지 않는다.
  const m = game.map, hurt = dst.state === "retreat" ? 0 : dst._shk || 0, drop = m.elev ? m.elev[src.y * m.width + src.x] - m.elev[dst.y * m.width + dst.x] : 0;
  return cond.deal(game, src) * cond.take(game, dst) * (1 - Math.min(0.55, 0.5 * (src._shk || 0))) * (1 + 0.7 * hurt) * (1 + clamp(drop * 0.12, -0.2, 0.3));
}
// 아무리 불리해도 한 부대가 순식간에 녹지는 않는다: 상대 하나가 1초에 벨 수 있는 몫의 한계.
// (달아나는 부대는 더 빨리 쓰러지고, 남은 몇백 명은 예외)
const capLoss = (u, raw, dt) => (u.strength < 300 ? raw : Math.min(raw, u.strength * (u.state === "retreat" ? 0.05 : 0.018 + 0.006 * cond.stray(u)) * dt));
// 크게 놀란 부대는 한동안 대열을 추스르느라 발이 묶인다.
const frozen = (game, a) => !!a._shock && a.state !== "retreat" && a._shock.k >= 0.5 && game.simTime - a._shock.t < 4 + 5 * a._shock.k;
// 행군 시간 배수: 녹각에 걸리면 느리고, 거짓 후퇴는 빠르다.
const slowMul = (game, a) => (a._slowUntil != null && game.simTime < a._slowUntil ? 2 : 1) * (feinting(game, a) ? 0.85 : 1);

// --- 매 틱 ----------------------------------------------------------------------
function step(game, dt, applyDamage) {
  const T = game.tac, now = game.simTime;
  T.t += dt;
  if (T.t >= 0.5) { T.t = 0; trackSpotted(game); }
  const night = battleMod.isNight(game);
  if (night !== !!T.night) { T.night = night; say(game, null, night ? "🌙 해가 졌다 — 시야가 줄어든다. 야습의 때" : "☀ 날이 밝았다"); }
  for (const a of game.armies) {
    if (!a.alive) continue;
    a._shk = shock(game, a);
    if (a._shk && a.state !== "retreat") a.morale = Math.max(0, a.morale - 0.7 * a._shk * dt);      // 혼란은 사기를 갉아먹는다
    if (a.lurk) stepLurk(game, a);
    // 기세도 군량도 잃고 달아나는 몇백 명은 흩어진다.
    if (a.state === "retreat" && a.strength < 400 && a.morale < 8 && a.supplyDays < 0 && !inFight(game, a)) {
      a.alive = false; require("./empire").releaseGeneral(game, a, false);
      say(game, a.ownerId, `${a.name} 패잔병이 흩어져 와해`); continue;
    }
    if (feinting(game, a)) for (const e of game.armies) {
      if (e.alive && e.state === "attack" && game.isHostile(a.ownerId, e.ownerId) && dist(a, e) <= 7
        && (e._vx || 0) * (a.x - e.x) + (e._vy || 0) * (a.y - e.y) > 0) { e._luredT = now; e._luredBy = a.id; }
    }
  }
  cond.step(game, dt, { say: (o, t, fx) => say(game, o, t, fx), charging: (a) => valorMod.isCharging(game, a), feinting: (a) => feinting(game, a), night });
  stepRings(game);
  fireMod.step(game, dt, applyDamage);
  game.armies = game.armies.filter((a) => a.alive);
  stepStakes(game, applyDamage);
  stepDecoys(game);
  stepDepots(game, dt);
  stepVillages(game, dt);
}

function stepLurk(game, a) {
  if (a.state !== "defend" || (a.path && a.path.length) || inFight(game, a)) { a.lurk = false; return; }
  let foe = null, d = 1e9;
  for (const e of game.armies) {
    if (!e.alive || e.lurk || !game.isHostile(a.ownerId, e.ownerId)) continue;
    const q = dist(a, e); if (q < d) { d = q; foe = e; }
  }
  if (!foe || d > 10) { a._lurkD = null; return; }
  const touch = Math.max(4.2, physics.touchDist(game, a, foe) + 0.7);
  const passing = a._lurkD != null && a._lurkFoe === foe.id && d > a._lurkD + 0.3 && d <= 7;   // 지나쳐 등을 보이는 순간
  if (a._lurkFoe !== foe.id || a._lurkD == null || d < a._lurkD) { a._lurkFoe = foe.id; a._lurkD = d; }
  if (d > touch + 0.8 && !passing) return;
  const p = findPath(game.map, { x: a.x, y: a.y }, { x: foe.x, y: foe.y });
  a.lurk = false; a._sprungT = game.simTime; a._hidT = game.simTime;
  if (p && p.length) { a.path = p; a.target = { x: foe.x, y: foe.y }; a.moveProgress = 0; a.facing = Math.atan2(foe.y - a.y, foe.x - a.x); }
  a.state = "attack";
  say(game, a.ownerId, `${a.name} 복병이 일어났다!`);
}

// --- 포위 공격 -------------------------------------------------------------------
// 고른 부대들이 저마다 다른 방향을 맡아 표적을 에워싼 뒤 한꺼번에 조여 든다.
function surround(game, pid, { armyIds, targetArmyId, x, y }) {
  if (deploying(game)) return no("싸움이 시작된 뒤에 쓸 수 있습니다");
  const ids = new Set(Array.isArray(armyIds) ? armyIds.slice(0, 20) : []);
  const us = mineOf(game, pid).filter((a) => ids.has(a.id) && a.state !== "retreat");
  if (us.length < 2) return no("부대를 둘 이상 고르세요");
  const seen = battleMod.visibleEnemies(game, pid);
  const t = seen.find((e) => e.id === targetArmyId) || seen.filter((e) => Number.isFinite(x) && Math.hypot(e.x - x, e.y - y) <= 4).sort((p, q) => Math.hypot(p.x - x, p.y - y) - Math.hypot(q.x - x, q.y - y))[0];
  if (!t) return no("보이는 적 부대를 지정하세요");
  // 자리 나누기: 부대 수만큼 고르게 벌린 방향을, 지금 있는 쪽에서 가까운 순서대로 맡는다.
  const melee = us.filter((a) => a.type === "infantry" || a.type === "cavalry"), shoot = us.filter((a) => !melee.includes(a));
  const set = melee.length >= 2 ? melee : us, n = set.length, mx = set.reduce((s, a) => s + a.x, 0) / n, my = set.reduce((s, a) => s + a.y, 0) / n;
  const base = Math.atan2(my - t.y, mx - t.x), step = n === 2 ? Math.PI : n === 3 ? Math.PI * 0.62 : Math.PI * 2 / n;
  const by = set.slice().sort((p, q) => formMod.normAng(Math.atan2(p.y - t.y, p.x - t.x) - base) - formMod.normAng(Math.atan2(q.y - t.y, q.x - t.x) - base));
  by.forEach((a, i) => ring(game, a, t, base + (i - (n - 1) / 2) * step));
  if (set !== us) for (const a of shoot) ring(game, a, t, base);
  return { ok: true, msg: `${us.length}개 부대가 ${t.fake ? "적" : t.name} 을(를) 에워싼다` };
}
function ring(game, a, t, th) {
  const m = game.map, touch = Math.ceil(physics.touchDist(game, a, t));
  a.lurk = false; a._ring = null;
  for (const R of [touch + 3, touch + 2, touch + 4, touch + 5]) for (const da of [0, 0.25, -0.25, 0.5, -0.5]) {
    const x = Math.round(t.x + Math.cos(th + da) * R), y = Math.round(t.y + Math.sin(th + da) * R);
    if (x < 1 || y < 1 || x >= m.width - 1 || y >= m.height - 1 || !open(game, x, y)) continue;
    const p = findPath(m, { x: a.x, y: a.y }, { x, y }, { avoid: [{ x: t.x, y: t.y, r: touch + 1, cost: 14 }] });
    if (!p) continue;
    a._ring = { id: t.id, x: t.x, y: t.y, t: game.simTime, th };
    a.path = p; a.target = { x, y }; a.moveProgress = 0; a.state = "march";
    return true;
  }
  return strike(game, a, t);
}
function strike(game, a, t) {
  a._ring = null;
  const p = findPath(game.map, { x: a.x, y: a.y }, { x: t.x, y: t.y });
  if (!p) return false;
  a.path = p; a.target = { x: t.x, y: t.y }; a.moveProgress = 0; a.state = "attack";
  return true;
}
function stepRings(game) {
  const groups = new Map();
  for (const a of game.armies) if (a.alive && a._ring) { const k = a.ownerId + a._ring.id; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(a); }
  for (const us of groups.values()) {
    const r = us[0]._ring, t = game.armies.find((e) => e.id === r.id && e.alive);
    if (!t) { for (const a of us) a._ring = null; continue; }
    // 다 모였거나, 누군가 이미 붙었거나, 너무 오래 걸리면 그대로 조여 든다.
    const there = us.filter((a) => !a.path || !a.path.length).length, moved = Math.hypot(t.x - r.x, t.y - r.y) > 5;
    if (there === us.length || us.some((a) => inFight(game, a)) || moved || game.simTime - r.t > 70) for (const a of us) strike(game, a, t);
  }
}

function stepStakes(game, applyDamage) {
  const T = game.tac;
  T.stakes = T.stakes.filter((s) => {
    if (fireMod.burning(game, s.x, s.y)) return false;
    const a = game.armies.find((u) => u.alive && u.path && u.path.length && u.state !== "defend" && game.isHostile(s.ownerId, u.ownerId) && cheby(u, s) <= 1);
    if (!a) return true;
    const cav = a.type === "cavalry", lost = applyDamage(a, a.strength * (cav ? 0.06 : 0.01));
    a._slowUntil = game.simTime + (cav ? 8 : 4);
    if (cav) { a._vx = a._vy = 0; a._chargeUntil = null; a.morale = Math.max(0, a.morale - 7); }
    say(game, a.ownerId, `${a.name} 녹각에 걸렸다! (−${lost})`);
    say(game, s.ownerId, `적 ${cav ? "기병" : "부대"}이 녹각에 걸려 멈칫한다`);
    return false;
  });
}

function stepDecoys(game) {
  const T = game.tac;
  T.decoys = T.decoys.filter((d) => {
    if (fireMod.burning(game, d.x, d.y)) { say(game, d.ownerId, "허수아비 부대가 불탔다"); return false; }
    const a = game.armies.find((u) => u.alive && game.isHostile(d.ownerId, u.ownerId) && cheby(u, d) <= 3);
    if (!a) return true;
    say(game, a.ownerId, `속았다! ${a.name} 앞의 적은 허수아비였다`);
    say(game, d.ownerId, "적이 허수아비에 속아 달려들었다");
    return false;
  });
}

function stepDepots(game, dt) {
  for (const d of game.tac.depots) {
    if (d.burned) continue;
    const near = game.armies.filter((a) => a.alive && a.state !== "retreat" && cheby(a, d) <= DEPOT_R + 1);
    const blaze = game.fire && [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1]].map(([x, y]) => game.fire.cells.get((d.y + y) * game.map.width + d.x + x)).find(Boolean);
    const foe = blaze ? null : near.find((a) => game.isHostile(d.ownerId, a.ownerId) && cheby(a, d) <= DEPOT_R);
    if (!blaze && (!foe || near.some((a) => a.ownerId === d.ownerId))) { d.burn = Math.max(0, d.burn - dt * 0.5); continue; }
    if (!d.burn) say(game, d.ownerId, blaze ? "🔥 군량고로 불길이 번졌다!" : "군량고가 습격당하고 있다!");
    d.burn += dt;
    if (d.burn < BURN_SEC) continue;
    d.burned = true;
    for (const a of mineOf(game, d.ownerId)) { a.maxSupplyDays = 4; a.supplyDays = Math.min(a.supplyDays, 3); a.morale = Math.max(12, a.morale - 12); }
    const by = foe ? foe.ownerId : blaze.by, won = by !== d.ownerId;
    if (won && game.empires[by]) game.empires[by].gold += 150;
    const fx = { kind: "depot", x: d.x, y: d.y };
    say(game, d.ownerId, "🔥 군량고가 불탔다! 전군의 군량이 사흘 치밖에 남지 않았다", fx);
    if (won) say(game, by, `🔥 ${foe ? foe.name + " " : "번진 불길이 "}적의 군량고를 불태웠다! (+150 군자금)`, fx);
  }
}

// 촌락: 쥐고 있으면 군자금이 들어오고, 곁에서 쉬는 부대가 기운과 화살을 되찾는다.
function stepVillages(game, dt) {
  for (const c of game.cities) {
    if (c.isCapital || !c.ownerId) continue;
    const emp = game.empires[c.ownerId]; if (emp) emp.gold += 20 / 60 * dt;
    for (const a of game.armies) {
      if (!a.alive || a.ownerId !== c.ownerId || cheby(a, c) > 3 || inFight(game, a)) continue;
      if (a.morale < 75) a.morale = Math.min(75, a.morale + 0.08 * dt);
      if (a.ammo != null) a.ammo = Math.min(100, a.ammo + 0.5 * dt);
    }
  }
}

// --- 봇 -------------------------------------------------------------------------
// 봇도 포진하고, 매복하고, 군량고를 노린다. 적의 배치는 모른 채 정한다.
function botDeploy(game, pid) {
  if (game.tac.ready[pid]) return;
  game.tac.ready[pid] = true;
  const camp = campOf(game, pid), foe = game.cities.find((c) => c.isCapital && c.ownerId !== pid);
  const units = mineOf(game, pid).filter((a) => a.battleRole !== "guard");
  if (!camp || !foe || !units.length) return;
  const route = findPath(game.map, { x: camp.x, y: camp.y }, { x: foe.x, y: foe.y }) || [];
  const side = game.tac.side[pid], roll = Math.random();
  const up = Math.random() < 0.5 ? -1 : 1, spot = { x: camp.x + side * Math.round(Math.random() * 8 - 4), y: clamp(camp.y + up * (12 + Math.round(Math.random() * 8)), 3, game.map.height - 4) };
  moveDepot(game, pid, spot);
  const inZone = route.filter((p) => depth(game, pid, p.x) <= ZONE);
  const head = inZone[Math.max(0, inZone.length - 12)] || camp;
  const until = game.simTime + 150 + Math.random() * 90;
  if (roll < 0.6 && inZone.length > 14) {
    // 매복 포진: 길가의 숲과 비탈에 두 부대를 숨기고, 본대는 그 뒤에서 기다린다.
    const cand = [];
    for (let y = 2; y < game.map.height - 2; y++) for (let x = 2; x < game.map.width - 2; x++) {
      const d = depth(game, pid, x);
      if (d < 20 || d > ZONE || !hideable(game, x, y)) continue;
      const r = Math.min(...inZone.map((p) => dist(p, { x, y })));
      if (r >= 3 && r <= 6) cand.push({ x, y, s: d + Math.random() * 6 - Math.abs(r - 4) * 2 });
    }
    cand.sort((p, q) => q.s - p.s);
    const pick = units.filter((a) => a.type === "infantry" && a.strength <= VAN_MEN).concat(units.filter((a) => a.type === "cavalry")).slice(0, 2);
    const used = [];
    for (const a of pick) {
      const c = cand.find((q) => used.every((u) => dist(u, q) >= 6)); if (!c) break;
      if (!place(game, pid, { armyId: a.id, x: c.x, y: c.y }).ok) continue;
      used.push(c); a.lurk = true; a._lurkT = game.simTime - 99; a._botHold = until;
    }
    if (used.length) for (const a of units) if (!a.lurk && a.type !== "cavalry") a._botHold = until;
  }
  // 본대 앞길에 녹각을, 더 앞에는 이따금 허수아비를 세운다.
  for (let i = 0; i < STAKES; i++) putDevice(game, pid, "stake", { x: head.x + side * 2, y: head.y + (i - 1.5) * 3 });
  // 이따금 기병 한 부대는 군량고를 찾아 적의 뒤를 뒤진다.
  const rider = units.filter((a) => a.type === "cavalry" && !a.lurk)[0];
  if (rider && Math.random() < 0.55) rider._raider = Math.random() < 0.5 ? 1 : -1;
  if (Math.random() < 0.6) { const f = inZone[inZone.length - 3]; if (f) putDevice(game, pid, "decoy", f); }
}

// 명령을 내리지 않고 기다리게 할 부대. (때가 되거나 복병이 일어나면 풀린다)
function botHeld(game, pid, seen) {
  const mine = mineOf(game, pid), held = new Set();
  const sprung = mine.some((a) => a._sprungT != null) || game.tac.depots.some((d) => d.ownerId === pid && (d.burn > 0 || d.burned));
  for (const a of mine) {
    if (a._botHold == null) continue;
    const near = seen.some((e) => cheby(e, a) <= 9);
    if (game.simTime >= a._botHold || (!a.lurk && (sprung || near || inFight(game, a))) || (a.lurk !== true && a._sprungT != null)) {
      a._botHold = null; a.lurk = false; continue;
    }
    held.add(a.id);
  }
  return held;
}

// 따로 맡길 일: 적 군량고 습격, 아군 군량고 구원, 복병 쪽으로 거짓 후퇴.
function botErrands(game, pid, field, seen, api) {
  const busy = new Set(), T = game.tac;
  const own = T.depots.find((d) => d.ownerId === pid && !d.burned), foe = T.depots.find((d) => d.ownerId !== pid && !d.burned && (T.known[pid] || {})[d.id]);
  const intruder = own && seen.find((e) => cheby(e, own) <= 6);
  if (intruder) {
    const a = field.filter((u) => !inFight(game, u) && u.strength >= intruder.strength * 0.6).sort((p, q) => dist(p, own) - dist(q, own))[0];
    if (a) { api.attackArmy(a, intruder); busy.add(a.id); }
  }
  if (foe) {
    const guards = seen.filter((e) => cheby(e, foe) <= 6).reduce((s, e) => s + e.strength, 0);
    const a = field.filter((u) => u.type === "cavalry" && !busy.has(u.id) && !inFight(game, u) && u.morale > 40 && u.strength > guards * 0.9)
      .sort((p, q) => dist(p, foe) - dist(q, foe))[0];
    if (a) { busy.add(a.id); if (cheby(a, foe) > 1) api.moveTo(a, foe.x, foe.y, "depot"); }
  }
  // 군량고를 아직 모르면 습격대가 적 본영의 위아래를 살핀다.
  const camp = !foe && T.depots.some((d) => d.ownerId !== pid && !d.burned) && game.cities.find((c) => c.isCapital && c.ownerId && c.ownerId !== pid);
  if (camp) for (const a of field) {
    if (!a._raider || busy.has(a.id) || inFight(game, a) || a.morale < 45) continue;
    const s = T.side[pid], pts = [[-26, 17], [0, 17], [0, -17]].map(([x, y]) => battleMod.findOpenTile(game.map, clamp(camp.x + x * s, 2, game.map.width - 3), clamp(camp.y + y * a._raider, 3, game.map.height - 4), new Set()));
    const i = a._raidStep || 0; if (i >= pts.length) { a._raider = 0; continue; }
    busy.add(a.id);
    if (cheby(a, pts[i]) <= 3) a._raidStep = i + 1; else api.moveTo(a, pts[i].x, pts[i].y, "search" + i);
  }
  const lurkers = mineOf(game, pid).filter((a) => a.lurk);
  if (lurkers.length) for (const a of field) {
    if (busy.has(a.id) || a.type !== "infantry" || !inFight(game, a) || Math.random() > 0.25) continue;
    const l = lurkers.find((q) => dist(q, a) >= 4 && dist(q, a) <= 14);
    if (l && feint(game, a, {}).ok) busy.add(a.id);
  }
  for (const a of field) if (feinting(game, a) || a._ring || (a._fleeT != null && game.simTime - a._fleeT < 9)) busy.add(a.id);
  // 대열이 흐트러진 부대는 적이 멀 때 멈춰 서서 다시 갖춘다.
  for (const a of field) {
    if (busy.has(a.id) || inFight(game, a) || seen.some((e) => cheby(e, a) <= 9)) { a._dress = false; continue; }
    if (a.coh < 50) a._dress = true; else if (a.coh > 80) a._dress = false;
    if (a._dress) { busy.add(a.id); if (a.path && a.path.length) { a.path = []; a.state = "defend"; } }
  }
  // 근처에 외따로 있는 적은 여럿이 에워싼다.
  const free = field.filter((a) => !busy.has(a.id) && !inFight(game, a) && (a.type === "infantry" || a.type === "cavalry") && a.coh > 60);
  if (free.length >= 3 && game.simTime - (T.ringT && T.ringT[pid] || -99) > 60) {
    const prey = seen.find((e) => {
      const near = free.filter((a) => cheby(a, e) <= 15), help = seen.filter((q) => q !== e && cheby(q, e) <= 7).reduce((s, q) => s + q.strength, 0);
      return near.length >= 3 && near.reduce((s, a) => s + a.strength, 0) > (e.strength + help) * 1.25 && !inFight(game, e);
    });
    if (prey) {
      const us = free.filter((a) => cheby(a, prey) <= 15).slice(0, 4);
      if (surround(game, pid, { armyIds: us.map((a) => a.id), targetArmyId: prey.id }).ok) { (T.ringT = T.ringT || {})[pid] = game.simTime; for (const a of us) busy.add(a.id); }
    }
  }
  return busy;
}

// 부대 정보창에 보여 줄 전투 조건 목록
function conditions(game, a) {
  const foe = inFight(game, a) && game.armies.filter((e) => e.alive && game.isHostile(a.ownerId, e.ownerId)).sort((p, q) => dist(p, a) - dist(q, a))[0];
  const ex = [], k = a._shk || 0;
  if (k > 0.05) ex.push(["기습의 혼란", 1 - Math.min(0.55, 0.5 * k), 1 + 0.7 * k]);
  if (foe) {
    const m = game.map, drop = m.elev ? m.elev[a.y * m.width + a.x] - m.elev[foe.y * m.width + foe.x] : 0;
    ex.push([drop > 0 ? "높은 곳" : "낮은 곳", 1 + clamp(drop * 0.12, -0.2, 0.3), 1 + clamp(-drop * 0.12, -0.2, 0.3)]);
    const s = formMod.combatMods(foe, a, game.simTime);
    if (s.sector !== "front") ex.push([s.sector === "rear" ? "배후를 내줌" : "측면을 내줌", 1, 1 / Math.max(0.3, s.defMul)]);
    if (physics.pinned(game, a)) ex.push(["물러설 곳 없음", 1, 1.25]);
  }
  ex.push(["피로", 1 - a.fatigue / 100 * 0.35, 1 + a.fatigue / 100 * 0.35]);
  ex.push(["사기", (0.55 + a.morale / 100 * 0.65) / 1.1, 1.1 / (0.55 + a.morale / 100 * 0.65)]);
  if (a.supplyDays < 3) { const f = Math.max(0.45, 0.45 + (a.supplyDays + 3) / 6 * 0.55); ex.push(["굶주림", f, 1 / f]); }
  if (valorMod.isCharging(game, a)) ex.push(["돌격", 1.35, 1.12]);
  return cond.list(game, a, ex);
}

// --- 화면용 ---------------------------------------------------------------------
function view(game, pid) {
  const T = game.tac; if (!T) return null;
  const mine = mineOf(game, pid), see = (p) => mine.some((m) => dist(m, p) <= battleMod.sight(game, m));
  const c = Math.floor(game.simTime / NIGHT_CYCLE) * NIGHT_CYCLE, night = battleMod.isNight(game);
  return {
    deploy: deploying(game) ? Math.max(1, Math.ceil(game.deployLeft)) : 0, ready: !!T.ready[pid],
    side: T.side[pid] || 1, zone: ZONE, van: VAN,
    night, turnAt: night ? c + NIGHT_CYCLE : c + NIGHT_FROM,
    left: Object.assign({}, T.left[pid]),
    depots: T.depots.filter((d) => d.ownerId === pid || (T.known[pid] || {})[d.id])
      .map((d) => ({ id: d.id, ownerId: d.ownerId, x: d.x, y: d.y, burned: d.burned, burn: Math.round(d.burn / BURN_SEC * 10) / 10 })),
    stakes: T.stakes.filter((s) => s.ownerId === pid || see(s)).map((s) => ({ id: s.id, ownerId: s.ownerId, x: s.x, y: s.y })),
    decoys: T.decoys.filter((d) => d.ownerId === pid).map((d) => ({ id: d.id, x: d.x, y: d.y })),
  };
}

module.exports = {
  init, deploying, stepDeploy, place, applyTactic, step, onContact, damageMul, slowMul, frozen, capLoss, shock, surprise, feinting, unseen,
  conditions, surround, botDeploy, botHeld, botErrands, view, ZONE, VAN, BURN_SEC, DEPLOY_SEC,
};
