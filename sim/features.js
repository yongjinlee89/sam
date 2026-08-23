"use strict";

// 날씨 / 계략 / 외교 기능 검증. 봇 시뮬레이션은 운에 좌우되므로(계략이 한 판에
// 몇 번 안 나온다) 여기서는 상황을 직접 조립하고 Math.random 을 고정해 각 메커니즘이
// 실제로 값을 바꾸는지 확정적으로 확인한다.
//
// Usage: node sim/features.js

const path = require("path");
const { createGame } = require(path.join(__dirname, "..", "server", "game.js"));
const weatherMod = require(path.join(__dirname, "..", "server", "weather.js"));
const diploMod = require(path.join(__dirname, "..", "server", "diplomacy.js"));
const stratMod = require(path.join(__dirname, "..", "server", "stratagem.js"));
const { tileAt } = require(path.join(__dirname, "..", "server", "map.js"));

let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log("  PASS  " + name); }
  else { fail++; console.log("  FAIL  " + name + (detail ? "  → " + detail : "")); }
}

// Math.random 고정용. 낮은 값 = 확률 판정 성공, 높은 값 = 실패.
function withRandom(value, fn) {
  const orig = Math.random;
  Math.random = () => value;
  try { return fn(); } finally { Math.random = orig; }
}

function newGame(botFlags) {
  const factions = [
    { id: "p1", name: "한", color: "#d0a040", isBot: !!(botFlags && botFlags[0]) },
    { id: "p2", name: "위", color: "#4090d0", isBot: !!(botFlags && botFlags[1]) },
    { id: "p3", name: "오", color: "#40c070", isBot: !!(botFlags && botFlags[2]) },
  ];
  return createGame({ width: 120, height: 80, factions, botDifficulty: "normal" });
}

// game.js rleEncode 와 짝이 되는 디코더. 선두 1바이트가 0이면 원본, 1이면 RLE.
function decodeVis(raw, total) {
  const src = raw instanceof Uint8Array ? raw : new Uint8Array(raw.buffer || raw);
  if (src.length === 0) return new Uint8Array(total);
  if (src[0] === 0) return src.subarray(1);
  const out = new Uint8Array(total);
  let oi = 0;
  for (let i = 1; i + 2 < src.length + 1 && oi < total; i += 3) {
    const v = src[i];
    const run = src[i + 1] | (src[i + 2] << 8);
    out.fill(v, oi, Math.min(total, oi + run));
    oi += run;
  }
  return out;
}

// 지정한 지형의 타일을 찾는다 (화공/매복 지형 조건 테스트용).
function findTile(game, terrainId) {
  const m = game.map;
  for (let y = 2; y < m.height - 2; y++) {
    for (let x = 2; x < m.width - 2; x++) {
      const t = tileAt(m, x, y);
      if (t && t.id === terrainId) return { x, y };
    }
  }
  return null;
}

function placeArmy(game, ownerId, x, y, opts) {
  const o = opts || {};
  const a = {
    id: o.id || ("t" + Math.floor(Math.random() * 1e6)),
    ownerId, x, y,
    type: "infantry", name: o.name || "시험부대",
    strength: o.strength || 5000, maxStrength: o.strength || 5000,
    morale: o.morale == null ? 90 : o.morale,
    fatigue: 0, training: 65,
    supplyDays: o.supplyDays == null ? 18 : o.supplyDays, maxSupplyDays: 28,
    state: o.state || "defend", fortLevel: 0, fortBuildProgress: 0,
    target: null, path: o.path || [], moveProgress: 0,
    visionBase: 7, alive: true, stratCdUntil: 0,
    lastSupplyState: { connected: true, interdicted: false, length: 0 },
    orderQueue: [], policy: { kind: "manual" },
  };
  if (o.gen) { a._gen = o.gen; a.generalName = o.genName || "시험장수"; }
  game.armies.push(a);
  return a;
}

// === 1. 날씨 ================================================================
console.log("\n=== 날씨 ===");
{
  const g = newGame();
  const kinds = Object.keys(weatherMod.WEATHER);
  check("날씨 7종 정의", kinds.length === 7, kinds.join(","));

  // 계절별 확률표에서 뽑히는 값이 전부 유효한 종류인지.
  let bad = null;
  for (let season = 0; season < 4; season++) {
    for (let i = 0; i < 400; i++) {
      g.weather = { kind: "clear", daysLeft: 1 };
      weatherMod.dailyWeatherTick(g, season, () => {});
      if (!weatherMod.WEATHER[g.weather.kind]) { bad = g.weather.kind; break; }
    }
  }
  check("계절별 추첨이 항상 유효한 기상을 낸다", bad === null, String(bad));

  // 지속일수 2~5.
  let minD = 99, maxD = 0;
  for (let i = 0; i < 300; i++) {
    g.weather = { kind: "clear", daysLeft: 1 };
    weatherMod.dailyWeatherTick(g, 0, () => {});
    minD = Math.min(minD, g.weather.daysLeft);
    maxD = Math.max(maxD, g.weather.daysLeft);
  }
  check("기상 지속 2~5일", minD >= 2 && maxD <= 5, minD + "~" + maxD);

  // 행군 속도에 실제로 반영되는가. 지도는 매 판 새로 생성되므로 좌표를 고정하면
  // 산/절벽(moveCost Infinity)에 걸려 양쪽 다 같은 자리에서 멈춰버린다. 평지가
  // 길게 이어지는 구간을 먼저 찾아 그 위에서만 비교한다.
  function findPlainRun(gg, len) {
    const m = gg.map;
    for (let y = 3; y < m.height - 3; y++) {
      let runStart = -1;
      for (let x = 3; x < m.width - 3; x++) {
        const t = tileAt(m, x, y);
        const ok = t && t.id === "plain";
        if (ok) {
          if (runStart < 0) runStart = x;
          if (x - runStart + 1 >= len) return { x: runStart, y };
        } else {
          runStart = -1;
        }
      }
    }
    return null;
  }
  function marchDistance(kind, seedGame) {
    const gg = seedGame;
    gg.weather = { kind, daysLeft: 30 };
    const run = findPlainRun(gg, 26);
    if (!run) return null;
    const a = placeArmy(gg, "p1", run.x, run.y, { state: "march", strength: 2000 });
    a.path = [];
    for (let i = 1; i <= 25; i++) a.path.push({ x: run.x + i, y: run.y });
    for (let i = 0; i < 40; i++) gg.tick(200);
    return a.x - run.x;
  }
  // 같은 지도를 두 벌 만들기 위해 동일 조건으로 생성한 게임 각각에서 측정한다.
  let dClear = null, dStorm = null, tries = 0;
  while ((dClear === null || dStorm === null) && tries++ < 12) {
    const gA = newGame(), gB = newGame();
    dClear = marchDistance("clear", gA);
    dStorm = marchDistance("storm", gB);
  }
  check("폭풍우가 행군을 늦춘다", dClear !== null && dStorm !== null && dStorm < dClear,
    "clear=" + dClear + " storm=" + dStorm);

  // 시야: 안개면 부대 시야 반경이 줄어 보이는 타일 수가 준다.
  function visibleCount(kind) {
    const gg = newGame();
    gg.weather = { kind, daysLeft: 30 };
    placeArmy(gg, "p1", 60, 40, { strength: 2000 });
    const v = gg.viewFor("p1");
    const vis = decodeVis(v.vis, v.map.width * v.map.height);
    let n = 0;
    for (let i = 0; i < vis.length; i++) if (vis[i] === 2) n++;
    return n;
  }
  const visClear = visibleCount("clear");
  const visFog = visibleCount("fog");
  check("안개가 시야를 줄인다", visFog < visClear, "clear=" + visClear + " fog=" + visFog);

  // 보급 소모: 눈(supplyMul 1.35)이면 하루 소모가 더 크다.
  function supplyDrain(kind) {
    const gg = newGame();
    gg.weather = { kind, daysLeft: 30 };
    const a = placeArmy(gg, "p1", 60, 40, { state: "march", strength: 2000, supplyDays: 20 });
    a.path = [];
    const before = a.supplyDays;
    while (gg.day < 3) gg.tick(200);
    return before - a.supplyDays;
  }
  const drClear = supplyDrain("clear");
  const drSnow = supplyDrain("snow");
  check("눈이 군량 소모를 늘린다", drSnow > drClear, "clear=" + drClear.toFixed(2) + " snow=" + drSnow.toFixed(2));
}

// === 2. 계략 ================================================================
console.log("\n=== 계략 ===");
{
  const GOOD = { war: 70, lead: 80, int: 95 };  // 제갈량급
  const DULL = { war: 95, lead: 70, int: 40 };  // 장비급

  // 장수가 없으면 사용 불가.
  {
    const g = newGame();
    const a = placeArmy(g, "p1", 30, 30, { strength: 5000 });
    g.empires.p1.gold = 2000;
    check("장수 없는 부대는 계략 불가", !stratMod.canUse(g, a, "fire").ok, JSON.stringify(stratMod.canUse(g, a, "fire")));
  }

  // 화공: 숲 타일 + 맑음 → 성공 시 병력/사기/군량이 깎인다.
  {
    const g = newGame();
    const spot = findTile(g, "forest");
    check("지도에 숲이 존재", !!spot);
    g.weather = { kind: "clear", daysLeft: 30 };
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", spot.x + 2, spot.y, { gen: GOOD, strength: 5000 });
    const foe = placeArmy(g, "p2", spot.x, spot.y, { gen: DULL, strength: 5000, id: "foe1" });
    const before = { s: foe.strength, m: foe.morale, sup: foe.supplyDays, gold: g.empires.p1.gold };
    const res = withRandom(0.01, () => stratMod.applyStratagem(g, "p1", { kind: "fire", armyId: me.id, targetArmyId: foe.id }));
    check("화공 성공 처리", res.ok && res.success === true, JSON.stringify(res));
    check("화공: 적 병력 감소", foe.strength < before.s, before.s + " → " + foe.strength);
    check("화공: 적 사기 감소", foe.morale < before.m, before.m + " → " + foe.morale);
    check("화공: 적 군량 감소", foe.supplyDays < before.sup);
    check("화공: 금 소모", g.empires.p1.gold === before.gold - stratMod.STRATAGEMS.fire.gold);
    check("화공: 재사용 대기 설정", me.stratCdUntil > g.simTime);
    check("화공: 대기 중 재사용 불가", !stratMod.canUse(g, me, "fire").ok);
  }

  // 화공: 폭풍우(fireMul 0)에는 시도 자체가 거부되고, 비(0.15)에는 시도는 되지만
  // 성공률이 바닥으로 떨어진다.
  {
    const g = newGame();
    const spot = findTile(g, "forest");
    g.weather = { kind: "storm", daysLeft: 30 };
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", spot.x + 2, spot.y, { gen: GOOD });
    const foe = placeArmy(g, "p2", spot.x, spot.y, { gen: DULL, id: "foe2" });
    const res = stratMod.applyStratagem(g, "p1", { kind: "fire", armyId: me.id, targetArmyId: foe.id });
    check("폭풍우에는 화공 거부", res.ok === false, JSON.stringify(res));
    check("거부 시 금 미소모", g.empires.p1.gold === 2000);

    const g2 = newGame();
    g2.weather = { kind: "clear", daysLeft: 30 };
    g2.empires.p1.gold = 2000;
    const me2 = placeArmy(g2, "p1", spot.x + 2, spot.y, { gen: GOOD });
    const foe2 = placeArmy(g2, "p2", spot.x, spot.y, { gen: DULL, id: "foe2b" });
    const clearRes = withRandom(0.99, () => stratMod.applyStratagem(g2, "p1", { kind: "fire", armyId: me2.id, targetArmyId: foe2.id }));
    const g3 = newGame();
    g3.weather = { kind: "rain", daysLeft: 30 };
    g3.empires.p1.gold = 2000;
    const me3 = placeArmy(g3, "p1", spot.x + 2, spot.y, { gen: GOOD });
    const foe3 = placeArmy(g3, "p2", spot.x, spot.y, { gen: DULL, id: "foe2c" });
    const rainRes = withRandom(0.99, () => stratMod.applyStratagem(g3, "p1", { kind: "fire", armyId: me3.id, targetArmyId: foe3.id }));
    check("비는 화공 성공률을 크게 떨어뜨린다", rainRes.chance < clearRes.chance * 0.5,
      "clear=" + clearRes.chance.toFixed(3) + " rain=" + rainRes.chance.toFixed(3));
  }

  // 화공: 강 위의 적에게는 불가 (태울 것이 없다).
  {
    const g = newGame();
    const spot = findTile(g, "river");
    if (spot) {
      g.weather = { kind: "clear", daysLeft: 30 };
      g.empires.p1.gold = 2000;
      const me = placeArmy(g, "p1", spot.x + 2, spot.y, { gen: GOOD });
      const foe = placeArmy(g, "p2", spot.x, spot.y, { gen: DULL, id: "foe3" });
      const res = stratMod.applyStratagem(g, "p1", { kind: "fire", armyId: me.id, targetArmyId: foe.id });
      check("강 위 적에게 화공 불가", res.ok === false, JSON.stringify(res));
    } else {
      check("강 위 적에게 화공 불가 (지도에 강 없음 — 생략)", true);
    }
  }

  // 매복: 배치 → 적 진입 → 발동.
  {
    const g = newGame();
    const spot = findTile(g, "forest");
    g.weather = { kind: "fog", daysLeft: 30 };
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", spot.x + 3, spot.y + 3, { gen: GOOD, strength: 6000 });
    const res = stratMod.applyStratagem(g, "p1", { kind: "ambush", armyId: me.id, x: spot.x, y: spot.y });
    check("매복 배치 성공", res.ok && g.ambushes.length === 1, JSON.stringify(res));
    check("매복은 본인에게만 보인다",
      stratMod.ambushView(g, "p1").length === 1 && stratMod.ambushView(g, "p2").length === 0);

    const foe = placeArmy(g, "p2", spot.x, spot.y, { gen: DULL, strength: 5000, id: "foe4" });
    const beforeS = foe.strength, beforeM = foe.morale;
    withRandom(0.01, () => stratMod.stepAmbushes(g, 1));
    check("매복 발동: 병력 감소", foe.strength < beforeS, beforeS + " → " + foe.strength);
    check("매복 발동: 사기 감소", foe.morale < beforeM);
    check("매복은 발동 후 소모", g.ambushes.length === 0);

    // 평지에는 매복 불가.
    const plain = findTile(g, "plain");
    me.stratCdUntil = 0;
    const bad = stratMod.applyStratagem(g, "p1", { kind: "ambush", armyId: me.id, x: plain.x, y: plain.y });
    check("평지 매복 거부", bad.ok === false, JSON.stringify(bad));
  }

  // 매복: 우방 부대는 밟아도 터지지 않는다.
  {
    const g = newGame();
    const spot = findTile(g, "forest");
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", spot.x + 3, spot.y + 3, { gen: GOOD, strength: 6000 });
    stratMod.applyStratagem(g, "p1", { kind: "ambush", armyId: me.id, x: spot.x, y: spot.y });
    diploMod.propose(g, "p1", "p2", { kind: "truce" });
    // p2 는 사람이므로 제안이 대기열에 남는다 — 직접 수락시킨다.
    const prop = g.diplo.proposals[0];
    diploMod.respond(g, "p2", prop.id, true);
    const ally = placeArmy(g, "p2", spot.x, spot.y, { strength: 5000, id: "ally1" });
    const beforeS = ally.strength;
    withRandom(0.01, () => stratMod.stepAmbushes(g, 1));
    check("우방은 매복에 걸리지 않는다", ally.strength === beforeS && g.ambushes.length === 1);
  }

  // 유언비어: 사기/훈련 하락 + 탈영.
  {
    const g = newGame();
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", 40, 40, { gen: GOOD });
    const foe = placeArmy(g, "p2", 46, 40, { gen: DULL, strength: 5000, morale: 90, id: "foe5" });
    const before = { s: foe.strength, m: foe.morale, tr: foe.training };
    const res = withRandom(0.01, () => stratMod.applyStratagem(g, "p1", { kind: "rumor", armyId: me.id, targetArmyId: foe.id }));
    check("유언비어 성공", res.ok && res.success === true, JSON.stringify(res));
    check("유언비어: 사기 하락", foe.morale < before.m, before.m + " → " + foe.morale.toFixed(1));
    check("유언비어: 훈련 하락", foe.training < before.tr);
    check("유언비어: 탈영 발생", foe.strength < before.s, before.s + " → " + foe.strength);
  }

  // 병량 소각: 부대 대상 / 도시 대상.
  {
    const g = newGame();
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", 40, 40, { gen: GOOD });
    const foe = placeArmy(g, "p2", 43, 40, { gen: DULL, supplyDays: 20, id: "foe6" });
    const res = withRandom(0.01, () => stratMod.applyStratagem(g, "p1", { kind: "raid", armyId: me.id, targetArmyId: foe.id }));
    check("병량 소각(부대) 성공", res.ok && res.success === true, JSON.stringify(res));
    check("병량 소각: 군량 급감", foe.supplyDays <= 1.5, String(foe.supplyDays));

    // 수도에는 시작 수비대가 올라가 있어 "부대 표적"으로 잡힌다. 빈 중립 도시를
    // 골라 p2 소유로 만든 뒤 창고를 태운다.
    const city = g.cities.find((c) => !c.ownerId && !g.armies.some((a) => a.x === c.x && a.y === c.y));
    city.ownerId = "p2";
    city.storedFood = 100;
    const me2 = placeArmy(g, "p1", city.x + 2, city.y, { gen: GOOD, id: "me2" });
    const res2 = withRandom(0.01, () => stratMod.applyStratagem(g, "p1", { kind: "raid", armyId: me2.id, x: city.x, y: city.y }));
    check("병량 소각(도시) 성공", res2.ok && res2.success === true, JSON.stringify(res2));
    check("도시 비축 식량 감소", city.storedFood < 100, String(city.storedFood));
  }

  // 실패 판정: 난수를 높게 고정하면 실패하고, 표적은 경계 상태가 된다.
  {
    const g = newGame();
    const spot = findTile(g, "forest");
    g.weather = { kind: "clear", daysLeft: 30 };
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", spot.x + 2, spot.y, { gen: DULL });
    const foe = placeArmy(g, "p2", spot.x, spot.y, { gen: GOOD, strength: 5000, id: "foe7" });
    const before = foe.strength;
    const res = withRandom(0.99, () => stratMod.applyStratagem(g, "p1", { kind: "fire", armyId: me.id, targetArmyId: foe.id }));
    check("계략 실패 처리", res.ok && res.success === false, JSON.stringify(res));
    check("실패 시 적 무손실", foe.strength === before);
    check("실패해도 금은 소모", g.empires.p1.gold === 2000 - stratMod.STRATAGEMS.fire.gold);
    check("실패한 표적은 경계 상태", foe._stratAlertUntil > g.simTime);
  }

  // 우방에게는 계략 불가.
  {
    const g = newGame();
    g.empires.p1.gold = 2000;
    const me = placeArmy(g, "p1", 40, 40, { gen: GOOD });
    const ally = placeArmy(g, "p2", 43, 40, { gen: DULL, id: "ally2" });
    diploMod.propose(g, "p1", "p2", { kind: "truce" });
    diploMod.respond(g, "p2", g.diplo.proposals[0].id, true);
    const res = stratMod.applyStratagem(g, "p1", { kind: "rumor", armyId: me.id, targetArmyId: ally.id });
    check("우방에게 계략 거부", res.ok === false, JSON.stringify(res));
  }
}

// === 3. 외교 ================================================================
console.log("\n=== 외교 ===");
{
  // 기본 관계는 전쟁.
  {
    const g = newGame();
    check("기본 관계는 전쟁", diploMod.getRel(g, "p1", "p2").state === "war");
    check("기본은 서로 적대", g.isHostile("p1", "p2") === true);
    check("중립 도시는 항상 적대", g.isHostile("p1", null) === true);
  }

  // 사람↔사람: 제안 → 수락 → 휴전.
  {
    const g = newGame();
    const res = diploMod.propose(g, "p1", "p2", { kind: "truce" });
    check("제안 대기열 생성", res.ok && res.pending === true, JSON.stringify(res));
    check("수신자 뷰에 제안 노출", g.viewFor("p2").diplo.incoming.length === 1);
    diploMod.respond(g, "p2", g.diplo.proposals[0].id, true);
    check("수락 시 휴전 성립", diploMod.getRel(g, "p1", "p2").state === "truce");
    check("휴전이면 서로 비적대", g.isHostile("p1", "p2") === false);
    check("휴전은 시야 공유 안 함", diploMod.areAllied(g, "p1", "p2") === false);
  }

  // 휴전 중에는 전투가 일어나지 않는다.
  {
    const g = newGame();
    const a = placeArmy(g, "p1", 50, 50, { strength: 5000, state: "attack" });
    const b = placeArmy(g, "p2", 50, 51, { strength: 5000, state: "defend", id: "b1" });
    for (let i = 0; i < 30; i++) g.tick(200);
    const foughtBefore = a.strength < 5000 || b.strength < 5000;
    check("적대 상태에서는 교전한다", foughtBefore, a.strength + " / " + b.strength);

    const g2 = newGame();
    diploMod.propose(g2, "p1", "p2", { kind: "truce" });
    diploMod.respond(g2, "p2", g2.diplo.proposals[0].id, true);
    const a2 = placeArmy(g2, "p1", 50, 50, { strength: 5000, state: "attack" });
    const b2 = placeArmy(g2, "p2", 50, 51, { strength: 5000, state: "defend", id: "b2" });
    for (let i = 0; i < 30; i++) g2.tick(200);
    check("휴전 중에는 교전하지 않는다", a2.strength === 5000 && b2.strength === 5000,
      a2.strength + " / " + b2.strength);
  }

  // 휴전 중에는 도시를 점령하지 못한다.
  {
    const g = newGame();
    const city = g.cities.find((c) => !c.ownerId);
    city.ownerId = "p2";
    city.buildings.walls = 0;
    diploMod.propose(g, "p1", "p2", { kind: "truce" });
    diploMod.respond(g, "p2", g.diplo.proposals[0].id, true);
    placeArmy(g, "p1", city.x, city.y, { strength: 9000, state: "attack" });
    for (let i = 0; i < 200; i++) g.tick(200);
    check("휴전 중 도시 점령 불가", city.ownerId === "p2", "owner=" + city.ownerId);
  }

  // 동맹은 시야를 공유한다.
  {
    const g = newGame();
    diploMod.propose(g, "p1", "p2", { kind: "alliance" });
    diploMod.respond(g, "p2", g.diplo.proposals[0].id, true);
    check("동맹 성립", diploMod.areAllied(g, "p1", "p2") === true);
    // p2 부대를 p1 영토에서 아주 먼 곳에 두고, p1 시야에 그 주변이 뚫리는지 본다.
    const far = { x: 100, y: 65 };
    placeArmy(g, "p2", far.x, far.y, { strength: 3000, id: "far1" });
    const v = g.viewFor("p1");
    const w = v.map.width;
    const vis = decodeVis(v.vis, w * v.map.height);
    check("동맹 부대 주변이 내 시야에 들어온다", vis[far.y * w + far.x] === 2);
  }

  // 파기: 다시 전쟁 + 신의 하락 + 사기 페널티.
  {
    const g = newGame();
    diploMod.propose(g, "p1", "p2", { kind: "alliance" });
    diploMod.respond(g, "p2", g.diplo.proposals[0].id, true);
    const a = placeArmy(g, "p1", 50, 50, { strength: 5000, morale: 90 });
    const trustBefore = diploMod.getRel(g, "p1", "p2").trust;
    diploMod.breakPact(g, "p1", "p2");
    check("파기 후 전쟁 복귀", diploMod.getRel(g, "p1", "p2").state === "war");
    check("파기 시 신의 하락", diploMod.getRel(g, "p1", "p2").trust < trustBefore);
    check("파기 시 아군 사기 하락", a.morale < 90, String(a.morale));
    check("파기 시 상대 원한 누적", (g.empires.p2.grudges.p1 || 0) > 0);
  }

  // 조공: 자원 이동 + 신의 상승.
  {
    const g = newGame();
    g.empires.p1.gold = 1000; g.empires.p1.food = 500;
    const beforeGold2 = g.empires.p2.gold;
    const trustBefore = diploMod.getRel(g, "p1", "p2").trust;
    const res = diploMod.tribute(g, "p1", "p2", { gold: 300, food: 100 });
    check("조공 성공", res.ok === true, JSON.stringify(res));
    check("조공: 발신자 자원 감소", g.empires.p1.gold === 700 && g.empires.p1.food === 400);
    check("조공: 수신자 자원 증가", g.empires.p2.gold === beforeGold2 + 300);
    check("조공: 신의 상승", diploMod.getRel(g, "p1", "p2").trust > trustBefore);
    const res2 = diploMod.tribute(g, "p1", "p2", { gold: 0, food: 0 });
    check("빈 조공 거부", res2.ok === false);
  }

  // 휴전 만료: TRUCE_DAYS 후 자동으로 전쟁 복귀.
  {
    const g = newGame();
    diploMod.propose(g, "p1", "p2", { kind: "truce" });
    diploMod.respond(g, "p2", g.diplo.proposals[0].id, true);
    check("만료일 설정", diploMod.getRel(g, "p1", "p2").untilDay === g.day + diploMod.TRUCE_DAYS);
    g.day += diploMod.TRUCE_DAYS;
    diploMod.dailyDiploTick(g);
    check("휴전 만료 후 전쟁", diploMod.getRel(g, "p1", "p2").state === "war");
  }

  // 최후의 결전: 생존 세력이 전부 우방이면 협정이 강제 파기된다.
  {
    const g = newGame();
    for (const pair of [["p1", "p2"], ["p1", "p3"], ["p2", "p3"]]) {
      diploMod.propose(g, pair[0], pair[1], { kind: "alliance" });
      diploMod.respond(g, pair[1], g.diplo.proposals[0].id, true);
    }
    check("전면 동맹 성립", diploMod.areAllied(g, "p1", "p2") && diploMod.areAllied(g, "p2", "p3"));
    diploMod.dailyDiploTick(g);
    check("전원 우방이면 협정 강제 파기",
      diploMod.getRel(g, "p1", "p2").state === "war" && diploMod.getRel(g, "p2", "p3").state === "war");
  }

  // 봇은 즉답한다 (수락/거절 중 하나로 확정된다 — 대기열에 남지 않는다).
  {
    const g = newGame([false, true, true]);
    const res = diploMod.propose(g, "p1", "p2", { kind: "truce", gold: 0 });
    check("봇 상대는 즉답", res.ok && res.pending !== true && typeof res.accepted === "boolean",
      JSON.stringify(res));
    check("봇 응답 후 대기열 비어 있음", g.diplo.proposals.length === 0);
  }

  // 조공을 크게 얹으면 봇의 수락 확률이 올라간다 (같은 국력 상황에서 비교).
  {
    let acceptedWithout = 0, acceptedWith = 0;
    for (let i = 0; i < 40; i++) {
      const g1 = newGame([false, true, true]);
      if (diploMod.propose(g1, "p1", "p2", { kind: "truce" }).accepted) acceptedWithout++;
      const g2 = newGame([false, true, true]);
      g2.empires.p1.gold = 5000;
      if (diploMod.propose(g2, "p1", "p2", { kind: "truce", gold: 2000 }).accepted) acceptedWith++;
    }
    check("조공이 수락률을 높인다", acceptedWith >= acceptedWithout,
      "무조공 " + acceptedWithout + "/40, 조공 " + acceptedWith + "/40");
  }
}

console.log("\n=== 결과: " + pass + " pass / " + fail + " fail ===");
process.exit(fail === 0 ? 0 : 1);
