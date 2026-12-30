"use strict";

const { tileAt } = require("./map");
const weatherMod = require("./weather");

// === 계략 시스템 ============================================================
// 장수의 지력(int)은 지금까지 행군 효율에만 쓰였다. 계략은 그 수치를 전장에서
// 직접 쓰는 통로다. 네 가지가 있고, 전부 "지력 대결 → 확률 판정 → 결과"라는
// 같은 골격을 쓴다.
//
//   화공(fire)     — 인접한 적 부대를 태운다. 지형(마른 숲)과 날씨(가뭄·강풍)가
//                    성패와 위력을 좌우한다. 비/눈/폭풍우에는 사실상 불가능.
//   매복(ambush)   — 타일에 함정을 깔아둔다. 적이 밟으면 발동. 안개에서 최강.
//   유언비어(rumor) — 적 부대의 사기·훈련을 무너뜨리고 탈영을 유발한다.
//   병량 소각(raid) — 적 부대의 군량 또는 적 도시의 비축 식량을 태운다.
//
// 공통 제약:
//   - 장수가 없는 부대는 계략을 쓸 수 없다 (지력의 주체가 없다).
//   - 부대별 재사용 대기시간 + 금 소모. 실패하면 대가만 치른다.
//   - 실패한 표적은 한동안 "경계" 상태가 되어 재시도 성공률이 떨어진다.

const SEC_PER_DAY = 60;

const STRATAGEMS = {
  fire: {
    id: "fire", name: "화공", icon: "🔥",
    gold: 85, cooldownDays: 6, range: 4, minStrength: 800,
    needsTarget: "army",
    desc: "인접한 적 부대에 불을 지른다. 마른 지형·강풍·가뭄에서 위력이 배가된다",
  },
  ambush: {
    id: "ambush", name: "매복", icon: "🏹",
    gold: 55, cooldownDays: 5, range: 8, minStrength: 600,
    needsTarget: "tile",
    desc: "숲·구릉·산·늪에 복병을 숨긴다. 적이 지나가면 발동 (최대 4일)",
  },
  rumor: {
    id: "rumor", name: "유언비어", icon: "📜",
    gold: 70, cooldownDays: 7, range: 14, minStrength: 500,
    needsTarget: "army",
    desc: "적진에 헛소문을 퍼뜨려 사기·훈련을 무너뜨리고 탈영을 유발한다",
  },
  raid: {
    id: "raid", name: "병량 소각", icon: "🌾",
    gold: 65, cooldownDays: 5, range: 5, minStrength: 700,
    needsTarget: "armyOrCity",
    desc: "적 부대의 휴대 군량 또는 적 도시의 비축 식량을 태운다",
  },
};

// 화공이 붙는 정도. 산·강에서는 태울 것이 없다.
const FLAMMABILITY = {
  forest: 1.55, marsh: 1.30, plain: 1.00, road: 0.85,
  city: 0.80, hill: 0.90, mountain: 0.00, river: 0.00,
  peak: 0.00, deep_river: 0.00,
};

// 매복이 성립하는 지형 (몸을 숨길 수 있는 곳).
const AMBUSHABLE = { forest: 1.35, hill: 1.20, mountain: 1.30, marsh: 1.15 };

function cheby(a, b) { return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)); }

function intOf(army) {
  // 장수 없는 부대의 기본 지력 55 — 표적이 될 때만 쓰인다.
  return army && army._gen ? army._gen.int : 55;
}

function pushStratEvent(game, ownerId, text) {
  game.events.push({ t: game.simTime, day: game.day, ownerId, text });
}

function initStratagems(game) {
  game.ambushes = [];
  game._ambushId = 1;
}

// 지력 대결. caster 우위가 클수록 확률이 오르지만 0.05~0.90 밖으로는 못 나간다 —
// 아무리 제갈량이라도 확정은 없고, 아무리 장비라도 요행은 있다.
function contestChance(casterInt, targetInt, base, mods) {
  let p = base + (casterInt - 60) * 0.0095 - (targetInt - 60) * 0.0070;
  p *= (mods && mods.mul != null) ? mods.mul : 1;
  p += (mods && mods.add != null) ? mods.add : 0;
  return Math.max(0.05, Math.min(0.90, p));
}

// 사용 가능 여부. UI 가 회색 처리에 쓸 수 있도록 실패 사유를 문자열로 돌려준다.
function canUse(game, army, kind) {
  const def = STRATAGEMS[kind];
  if (!def) return { ok: false, msg: "알 수 없는 계략" };
  if (!army || !army.alive) return { ok: false, msg: "부대가 없습니다" };
  if (!army._gen) return { ok: false, msg: "장수가 없는 부대는 계략을 쓸 수 없습니다" };
  if (army.strength < def.minStrength) return { ok: false, msg: "병력 " + def.minStrength + " 이상 필요" };
  if (game.simTime < (army.stratCdUntil || 0)) {
    const days = Math.ceil((army.stratCdUntil - game.simTime) / SEC_PER_DAY);
    return { ok: false, msg: "재정비 " + days + "일 남음" };
  }
  const emp = game.empires[army.ownerId];
  if (!emp || emp.gold < def.gold) return { ok: false, msg: "금 " + def.gold + " 부족" };
  return { ok: true };
}

function spend(game, army, def) {
  game.empires[army.ownerId].gold -= def.gold;
  army.stratCdUntil = game.simTime + def.cooldownDays * SEC_PER_DAY;
}

// 실패한 표적은 한동안 경계한다 — 같은 수는 두 번 통하지 않는다.
function alertMul(game, target) {
  return (target && game.simTime < (target._stratAlertUntil || 0)) ? 0.65 : 1.0;
}
function setAlert(game, target, days) {
  if (target) target._stratAlertUntil = game.simTime + days * SEC_PER_DAY;
}

// --- 화공 -----------------------------------------------------------------
function doFire(game, army, target) {
  const def = STRATAGEMS.fire;
  const t = tileAt(game.map, target.x, target.y);
  const flam = FLAMMABILITY[t ? t.id : "plain"] != null ? FLAMMABILITY[t.id] : 1.0;
  if (flam <= 0) return { ok: false, msg: "산·강에서는 태울 것이 없습니다" };
  const wx = weatherMod.current(game);
  if (wx.fireMul < 0.1) return { ok: false, msg: wx.name + " 중에는 불을 지를 수 없습니다" };
  if (cheby(army, target) > def.range) return { ok: false, msg: "사거리 " + def.range + "칸 밖" };

  spend(game, army, def);
  const chance = contestChance(intOf(army), intOf(target), 0.34, {
    mul: Math.min(1.6, flam * Math.min(1.6, wx.fireMul)) * alertMul(game, target),
  });
  if (Math.random() > chance) {
    army.morale = Math.max(0, army.morale - 4);
    setAlert(game, target, 4);
    pushStratEvent(game, army.ownerId, "화공 실패 — " + target.name + " 진영이 이미 대비하고 있었다");
    pushStratEvent(game, target.ownerId, target.name + ": 적의 화공을 사전에 간파");
    return { ok: true, success: false, chance };
  }

  // 위력: 기본 5~11% + 지력 보너스, 여기에 지형 가연성 × 날씨 배수.
  const base = 0.05 + Math.random() * 0.06 + Math.max(0, (intOf(army) - 60)) * 0.0009;
  const pct = Math.min(0.30, base * flam * Math.min(2.0, wx.fireMul));
  const dmg = Math.max(1, Math.round(target.strength * pct));
  target.strength = Math.max(0, target.strength - dmg);
  target.morale = Math.max(0, target.morale - (14 + Math.random() * 16));
  target.fatigue = Math.min(100, target.fatigue + 12);
  // 불에 타면 휴대 군량도 함께 탄다.
  target.supplyDays = Math.max(-2, target.supplyDays - 3);
  setAlert(game, target, 3);
  if (target.strength <= 0) target.alive = false;

  pushStratEvent(game, army.ownerId,
    "🔥 화공 성공! " + target.name + " −" + dmg.toLocaleString() + " (" + wx.name + ")");
  pushStratEvent(game, target.ownerId,
    "🔥 적의 화공! " + target.name + " −" + dmg.toLocaleString());
  return { ok: true, success: true, chance, damage: dmg };
}

// --- 매복 -----------------------------------------------------------------
function doAmbush(game, army, x, y) {
  const def = STRATAGEMS.ambush;
  const t = tileAt(game.map, x, y);
  if (!t) return { ok: false, msg: "지도 밖입니다" };
  const terrMul = AMBUSHABLE[t.id];
  if (!terrMul) return { ok: false, msg: "숲·구릉·산·늪에만 매복할 수 있습니다" };
  if (cheby(army, { x, y }) > def.range) return { ok: false, msg: "사거리 " + def.range + "칸 밖" };
  if (!game.ambushes) initStratagems(game);
  if (game.ambushes.some((a) => a.ownerId === army.ownerId && a.x === x && a.y === y)) {
    return { ok: false, msg: "이미 매복이 깔려 있습니다" };
  }

  spend(game, army, def);
  game.ambushes.push({
    id: "amb" + (game._ambushId++),
    ownerId: army.ownerId,
    armyId: army.id,
    x, y,
    radius: 1,
    casterInt: intOf(army),
    terrMul,
    // 매복 위력은 매복을 건 부대 규모에 비례한다 (복병의 수).
    power: Math.min(4000, Math.round(army.strength * 0.35)),
    ttl: 4 * SEC_PER_DAY,
  });
  pushStratEvent(game, army.ownerId, "🏹 " + t.id + " 지대에 복병 배치 (" + x + "," + y + ")");
  return { ok: true, success: true };
}

// 매복 판정 — 매 틱 호출된다. 적대 부대가 반경 안에 들어오면 발동.
function stepAmbushes(game, dt) {
  if (!game.ambushes || game.ambushes.length === 0) return;
  const wx = weatherMod.current(game);
  const remain = [];
  for (const amb of game.ambushes) {
    amb.ttl -= dt;
    if (amb.ttl <= 0) continue;
    let victim = null;
    for (const a of game.armies) {
      if (!a.alive) continue;
      if (!game.isHostile(amb.ownerId, a.ownerId)) continue;
      if (cheby(a, amb) > amb.radius) continue;
      if (!victim || a.strength > victim.strength) victim = a;
    }
    if (!victim) { remain.push(amb); continue; }

    const chance = contestChance(amb.casterInt, intOf(victim), 0.50, {
      mul: amb.terrMul * wx.ambushMul * alertMul(game, victim),
    });
    if (Math.random() > chance) {
      setAlert(game, victim, 3);
      pushStratEvent(game, amb.ownerId, "매복 발각 — " + victim.name + " 이(가) 복병을 알아챘다");
      pushStratEvent(game, victim.ownerId, victim.name + ": 복병을 간파하고 우회");
      continue; // 매복은 소모된다
    }

    // 위력: 복병 규모 대비 + 지력. 행군 중이면 대열이 길어 피해가 커진다.
    const marching = victim.state === "march" || victim.state === "retreat";
    const raw = amb.power * (0.55 + Math.random() * 0.5) * (marching ? 1.35 : 1.0);
    const dmg = Math.max(1, Math.round(Math.min(victim.strength * 0.28, raw)));
    victim.strength = Math.max(0, victim.strength - dmg);
    victim.morale = Math.max(0, victim.morale - (18 + Math.random() * 14));
    victim.fatigue = Math.min(100, victim.fatigue + 16);
    if (victim.strength <= 0) victim.alive = false;
    pushStratEvent(game, amb.ownerId,
      "🏹 매복 적중! " + victim.name + " −" + dmg.toLocaleString());
    pushStratEvent(game, victim.ownerId,
      "🏹 복병 습격! " + victim.name + " −" + dmg.toLocaleString());
  }
  game.ambushes = remain;
  game.armies = game.armies.filter((a) => a.alive);
}

// --- 유언비어 -------------------------------------------------------------
function doRumor(game, army, target) {
  const def = STRATAGEMS.rumor;
  if (cheby(army, target) > def.range) return { ok: false, msg: "사거리 " + def.range + "칸 밖" };
  spend(game, army, def);
  // 통솔이 높은 장수가 이끄는 부대는 헛소문에 잘 흔들리지 않는다.
  const resist = target._gen ? (target._gen.lead - 60) * 0.004 : 0;
  const chance = contestChance(intOf(army), intOf(target), 0.42, {
    add: -resist, mul: alertMul(game, target),
  });
  if (Math.random() > chance) {
    setAlert(game, target, 5);
    pushStratEvent(game, army.ownerId, "유언비어 실패 — " + target.name + " 의 군기가 굳건하다");
    return { ok: true, success: false, chance };
  }
  const moraleHit = 16 + Math.random() * 18 + Math.max(0, intOf(army) - 60) * 0.12;
  target.morale = Math.max(0, target.morale - moraleHit);
  target.training = Math.max(0, target.training - 6);
  const desert = Math.round(target.strength * (0.010 + Math.random() * 0.015));
  target.strength = Math.max(0, target.strength - desert);
  setAlert(game, target, 4);
  if (target.strength <= 0) target.alive = false;
  pushStratEvent(game, army.ownerId,
    "📜 유언비어 적중! " + target.name + " 사기 −" + Math.round(moraleHit) + ", 탈영 " + desert.toLocaleString());
  pushStratEvent(game, target.ownerId,
    "📜 진중에 헛소문이 돌아 " + target.name + " 이(가) 동요 (탈영 " + desert.toLocaleString() + ")");
  return { ok: true, success: true, chance };
}

// --- 병량 소각 -------------------------------------------------------------
function doRaid(game, army, target, city) {
  const def = STRATAGEMS.raid;
  const spot = city || target;
  if (cheby(army, spot) > def.range) return { ok: false, msg: "사거리 " + def.range + "칸 밖" };
  spend(game, army, def);

  const targetInt = city ? 58 : intOf(target);
  const chance = contestChance(intOf(army), targetInt, 0.46, { mul: alertMul(game, target) });
  if (Math.random() > chance) {
    if (target) setAlert(game, target, 4);
    pushStratEvent(game, army.ownerId, "병량 소각 실패 — 치중대가 삼엄하게 경비되고 있었다");
    return { ok: true, success: false, chance };
  }

  if (city) {
    const burned = Math.round(city.storedFood * 0.65);
    city.storedFood = Math.max(0, city.storedFood - burned);
    city.happiness = Math.max(0, city.happiness - 6);
    const emp = game.empires[city.ownerId];
    if (emp) emp.food = Math.max(0, emp.food - Math.min(emp.food * 0.06, 120));
    pushStratEvent(game, army.ownerId, "🌾 " + city.name + " 창고 방화! 비축 −" + burned);
    pushStratEvent(game, city.ownerId, "🌾 " + city.name + " 창고가 불탔다! 비축 −" + burned);
    return { ok: true, success: true, chance, burned };
  }

  const before = target.supplyDays;
  target.supplyDays = Math.min(target.supplyDays, 1.5);
  target.morale = Math.max(0, target.morale - 8);
  setAlert(game, target, 3);
  const lost = Math.max(0, before - target.supplyDays).toFixed(1);
  pushStratEvent(game, army.ownerId, "🌾 " + target.name + " 치중대 소각! 군량 −" + lost + "일분");
  pushStratEvent(game, target.ownerId, "🌾 치중대 피습! " + target.name + " 군량 −" + lost + "일분");
  return { ok: true, success: true, chance };
}

// --- 명령 진입점 -----------------------------------------------------------
function applyStratagem(game, playerId, order) {
  const kind = order && order.kind;
  const def = STRATAGEMS[kind];
  if (!def) return { ok: false, msg: "알 수 없는 계략" };
  const army = game.armies.find((a) => a.id === order.armyId && a.ownerId === playerId && a.alive);
  if (!army) return { ok: false, msg: "부대를 찾을 수 없습니다" };
  if (kind === "fire" && game.battle && game.fire) return require("./fire").order(game, army, order);      // 전장의 불은 땅을 태우며 번진다
  const gate = canUse(game, army, kind);
  if (!gate.ok) return gate;

  if (kind === "ambush") {
    return doAmbush(game, army, Math.round(order.x), Math.round(order.y));
  }

  // 표적 해석: 부대 id 우선, 없으면 좌표에서 찾는다.
  let target = null;
  if (order.targetArmyId) {
    target = game.armies.find((a) => a.id === order.targetArmyId && a.alive) || null;
  }
  if (!target && order.x != null) {
    const tx = Math.round(order.x), ty = Math.round(order.y);
    target = game.armies.find((a) => a.alive && a.x === tx && a.y === ty && game.isHostile(playerId, a.ownerId)) || null;
  }
  if (target && !game.isHostile(playerId, target.ownerId)) {
    return { ok: false, msg: "우방에게는 계략을 쓸 수 없습니다" };
  }

  if (kind === "raid") {
    let city = null;
    if (!target && order.x != null) {
      const c = game.cityAt(Math.round(order.x), Math.round(order.y));
      if (c && c.ownerId && game.isHostile(playerId, c.ownerId)) city = c;
    }
    if (!target && !city) return { ok: false, msg: "적 부대나 적 도시를 지정하세요" };
    return doRaid(game, army, target, city);
  }

  if (!target) return { ok: false, msg: "적 부대를 지정하세요" };
  if (kind === "fire") return doFire(game, army, target);
  if (kind === "rumor") return doRumor(game, army, target);
  return { ok: false, msg: "알 수 없는 계략" };
}

// --- 봇 -------------------------------------------------------------------
// 봇도 계략을 쓴다. 안 그러면 플레이어만 일방적으로 쓰는 기능이 된다.
// 지력 높은 장수를 가진 부대가, 사거리 안에 적이 있고, 금이 넉넉할 때만.
const BOT_STRAT_INTERVAL = 45; // sim sec

function botStratagemTurn(game, playerId) {
  const emp = game.empires[playerId];
  if (!emp) return;
  if (game.battle && game.fire) require("./fire").botTurn(game, playerId, require("./battle").visibleEnemies(game, playerId));
  if (game.simTime - (emp._stratT || -999) < BOT_STRAT_INTERVAL) return;
  emp._stratT = game.simTime;
  // 봇 재정은 늘 빠듯하다 (관측: 금 중앙값 ~107, p90 ~228). 큰 유보금을
  // 요구하면 봇은 계략을 단 한 번도 쓰지 못하고, 그러면 계략은 플레이어
  // 전용 일방 기능이 된다. 가장 싼 계략 값 + 여유 60 정도만 본다.
  if (emp.gold < 120) return;

  const wx = weatherMod.current(game);
  const mine = game.armies.filter((a) =>
    a.alive && a.ownerId === playerId && a._gen && a._gen.int >= 58
    && game.simTime >= (a.stratCdUntil || 0));
  if (mine.length === 0) return;

  // 지력만 보고 한 부대를 고르면, 그 부대가 전선에서 멀 때 계략이 영영 안 나간다
  // (관측: 최고 지력 장수가 적으로부터 25칸 밖) — 적격 부대 전체에서
  // "사거리 안에 표적이 있는" 조합을 찾은 뒤 그중 지력이 가장 높은 쪽을 쓴다.
  let caster = null, best = null, bestScore = -1;
  for (const c of mine) {
    for (const e of game.armies) {
      if (!e.alive || !game.isHostile(playerId, e.ownerId)) continue;
      if (game.battle && require("./battle").isConcealed(game, e, playerId)) continue;   // 숨은 적은 봇도 모른다
      const d = cheby(c, e);
      if (d > STRATAGEMS.rumor.range) continue;
      const score = (e.strength / Math.max(1, d)) * (1 + (c._gen.int - 60) * 0.02);
      if (score > bestScore) { bestScore = score; caster = c; best = e; }
    }
  }
  if (!caster || !best) return;

  const d = cheby(caster, best);
  const t = tileAt(game.map, best.x, best.y);
  const flam = t ? (FLAMMABILITY[t.id] || 0) : 0;
  let kind = null;
  if (d <= STRATAGEMS.fire.range && flam > 0 && wx.fireMul >= 1.0 && !game.fire) kind = "fire";
  else if (d <= STRATAGEMS.raid.range && best.supplyDays > 4) kind = "raid";
  else if (d <= STRATAGEMS.rumor.range && best.morale > 45) kind = "rumor";

  // 매복은 표적이 아니라 "표적이 지나갈 길"에 건다. 적이 행군 중이면 그 경로의
  // 앞쪽 타일 중 은폐 가능한 곳을 찾는다 — 이게 없으면 매복은 사람 전용이 된다.
  let ambushSpot = null;
  if (best.path && best.path.length > 0) {
    for (const step of best.path.slice(0, 6)) {
      const st = tileAt(game.map, step.x, step.y);
      if (!st || !AMBUSHABLE[st.id]) continue;
      if (cheby(caster, step) > STRATAGEMS.ambush.range) continue;
      ambushSpot = step;
      break;
    }
  }
  if (ambushSpot && (!kind || Math.random() < 0.4)) kind = "ambush";

  if (!kind) return;
  if (!canUse(game, caster, kind).ok) return;
  // 곳간을 완전히 비우지는 않는다 — 건물/모병이 멈추면 그게 더 큰 손해다.
  if (emp.gold < STRATAGEMS[kind].gold + 60) return;

  if (kind === "ambush") {
    applyStratagem(game, playerId, { kind, armyId: caster.id, x: ambushSpot.x, y: ambushSpot.y });
    return;
  }
  applyStratagem(game, playerId, { kind, armyId: caster.id, targetArmyId: best.id });
}

// 뷰용: 내 매복 위치 (적에게는 보이지 않는다).
function ambushView(game, playerId) {
  if (!game.ambushes) return [];
  return game.ambushes
    .filter((a) => a.ownerId === playerId)
    .map((a) => ({ id: a.id, x: a.x, y: a.y, ttl: Math.round(a.ttl), power: a.power }));
}

module.exports = {
  STRATAGEMS, initStratagems, canUse, applyStratagem,
  stepAmbushes, botStratagemTurn, ambushView,
};
