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

// 모든 도시·기존 부대에서 가장 먼 평지 한 칸(바로 아래 칸도 육지)을 찾는다.
// 지도가 매번 랜덤이라 고정 좌표에 부대를 놓으면 가끔 제3세력 본거지나 중립
// 성 옆에 떨어져, 시험하려던 것과 무관한 교전·보급이 끼어든다 (간헐 실패 원인).
function quietSpot(game) {
  const m = game.map, LAND = { plain: 1, road: 1, hill: 1, forest: 1 };
  let best = null, bestD = -1;
  for (let y = 4; y < m.height - 5; y++) {
    for (let x = 4; x < m.width - 4; x++) {
      const t = tileAt(m, x, y), t2 = tileAt(m, x, y + 1);
      if (!t || !t2 || !LAND[t.id] || !LAND[t2.id]) continue;
      let d = Infinity;
      for (const c of game.cities) d = Math.min(d, Math.max(Math.abs(c.x - x), Math.abs(c.y - y)));
      for (const a of game.armies) if (a.alive) d = Math.min(d, Math.max(Math.abs(a.x - x), Math.abs(a.y - y)));
      if (d > bestD) { bestD = d; best = { x, y }; }
    }
  }
  return best || { x: 50, y: 50 };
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
  // 같은 판·같은 자리에서 연달아 잰다 — 판마다 지도가 달라 보급 연결 상태가
  // 다르면 날씨가 아니라 보급선 차이를 재게 된다.
  const gS = newGame();
  const spotS = quietSpot(gS);
  const aS = placeArmy(gS, "p1", spotS.x, spotS.y, { state: "march", strength: 2000, supplyDays: 20 });
  aS.path = [];
  function supplyDrain(kind, untilDay) {
    gS.weather = { kind, daysLeft: 30 };
    aS.supplyDays = 20;
    while (gS.day < untilDay) gS.tick(200);
    return 20 - aS.supplyDays;
  }
  const drClear = supplyDrain("clear", gS.day + 3);
  const drSnow = supplyDrain("snow", gS.day + 3);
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
    const q1 = quietSpot(g);
    const a = placeArmy(g, "p1", q1.x, q1.y, { strength: 5000, state: "attack" });
    const b = placeArmy(g, "p2", q1.x, q1.y + 1, { strength: 5000, state: "defend", id: "b1" });
    for (let i = 0; i < 30; i++) g.tick(200);
    const foughtBefore = a.strength < 5000 || b.strength < 5000;
    check("적대 상태에서는 교전한다", foughtBefore, a.strength + " / " + b.strength);

    const g2 = newGame();
    diploMod.propose(g2, "p1", "p2", { kind: "truce" });
    diploMod.respond(g2, "p2", g2.diplo.proposals[0].id, true);
    const q2 = quietSpot(g2);
    const a2 = placeArmy(g2, "p1", q2.x, q2.y, { strength: 5000, state: "attack" });
    const b2 = placeArmy(g2, "p2", q2.x, q2.y + 1, { strength: 5000, state: "defend", id: "b2" });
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

// === 4. 진형과 방향 =========================================================
console.log("\n=== 진형 ===");
{
  const formMod = require(path.join(__dirname, "..", "server", "formation.js"));
  const { resolveBattle } = require(path.join(__dirname, "..", "server", "combat.js"));
  const { applyOrder } = require(path.join(__dirname, "..", "server", "game.js"));

  check("진형 4종 정의", Object.keys(formMod.FORMATIONS).length === 4,
    Object.keys(formMod.FORMATIONS).join(","));

  // 섹터 판정: 동쪽(facing 0)을 보는 부대 기준.
  const dref = { x: 10, y: 10, facing: 0 };
  check("정면 판정", formMod.sectorOf(dref, { x: 14, y: 10 }) === "front");
  check("측면 판정", formMod.sectorOf(dref, { x: 10, y: 14 }) === "flank");
  check("배후 판정", formMod.sectorOf(dref, { x: 6, y: 10 }) === "rear");

  // 같은 지도·같은 자리에서 수비 부대의 방향만 바꿔 피해를 비교한다.
  const g = newGame();
  function defLossFacing(facing, formation) {
    return withRandom(0.5, () => {
      const d = placeArmy(g, "p2", 40, 40, { strength: 4000 });
      d.formation = formation || "eorin"; d.facing = facing;
      const a = placeArmy(g, "p1", 42, 40, { strength: 4000, state: "attack" });
      a.formation = "eorin"; a.facing = Math.PI;
      const r = resolveBattle(g.map, a, d, 1, null, g, {});
      g.armies = g.armies.filter((x) => x !== d && x !== a);
      return r.defLoss;
    });
  }
  const lossFront = defLossFacing(0);          // 공격자를 정면으로 맞는다
  const lossRear = defLossFacing(Math.PI);     // 등을 보이고 있다
  check("배후 피격이 정면보다 아프다", lossRear > lossFront * 1.3,
    "front=" + lossFront.toFixed(2) + " rear=" + lossRear.toFixed(2));

  // 측면전: 장사진의 측면은 방원진의 측면보다 훨씬 약하다.
  const flankJangsa = defLossFacing(Math.PI / 2, "jangsa");
  const flankBangwon = defLossFacing(Math.PI / 2, "bangwon");
  check("장사진 측면이 방원진보다 약하다", flankJangsa > flankBangwon * 1.5,
    "jangsa=" + flankJangsa.toFixed(2) + " bangwon=" + flankBangwon.toFixed(2));

  // 이동 배수: 장사진 > 어린진 > 방원진, 재정렬 중엔 감속.
  check("장사진이 가장 빠르다",
    formMod.moveMulOf({ formation: "jangsa" }, 0) > formMod.moveMulOf({ formation: "eorin" }, 0)
    && formMod.moveMulOf({ formation: "eorin" }, 0) > formMod.moveMulOf({ formation: "bangwon" }, 0));
  check("재정렬 중 감속",
    formMod.moveMulOf({ formation: "jangsa", formingUntil: 5 }, 1)
    < formMod.moveMulOf({ formation: "jangsa" }, 10));

  // 진형 명령: 유효 키만 받고, 재정렬 타이머가 걸린다.
  {
    const gg = newGame();
    const a = placeArmy(gg, "p1", 30, 30, {});
    applyOrder(gg, "p1", { type: "formation", armyId: a.id, formation: "hakik" });
    check("진형 전환 명령", a.formation === "hakik" && a.formingUntil > gg.simTime);
    const r = applyOrder(gg, "p1", { type: "formation", armyId: a.id, formation: "없는진형" });
    check("잘못된 진형 거부", a.formation === "hakik" && r && r.ok === false);
  }

  // 보급 진입 방향: 등 뒤에서 오면 정상, 정면을 넘어오면 패널티.
  {
    const army = { x: 10, y: 10, facing: 0 }; // 동쪽을 본다
    const fromWest = [{ x: 6, y: 10 }, { x: 7, y: 10 }, { x: 8, y: 10 }, { x: 9, y: 10 }, { x: 10, y: 10 }];
    const fromEast = [{ x: 14, y: 10 }, { x: 13, y: 10 }, { x: 12, y: 10 }, { x: 11, y: 10 }, { x: 10, y: 10 }];
    check("등 뒤 보급은 정상", formMod.supplyEntrySector(army, fromWest) === "rear");
    check("정면 보급은 패널티", formMod.supplyEntrySector(army, fromEast) === "front");
  }

  // 교전 회전: 제한 속도로 위협 쪽으로 돈다 (한 틱에 다 돌지 못한다).
  {
    const a = { x: 0, y: 0, facing: 0, formation: "eorin",
                _threatT: 1, _threatX: -5, _threatY: 0, _threatStr: 100 };
    formMod.stepFacing(a, 0.5); // 0.5초: 최대 회전 PI/5 * 0.5 = 0.314
    const turned = Math.abs(a.facing);
    check("교전 회전은 점진적", turned > 0.2 && turned < Math.PI * 0.5,
      "turned=" + turned.toFixed(2));
  }
}

// === 전투 모드 ==============================================================
console.log("\n=== 전투 모드 ===");
{
  const battleMod = require(path.join(__dirname, "..", "server", "battle.js"));
  const { TERRAIN } = require(path.join(__dirname, "..", "server", "map.js"));
  const { applyOrder } = require(path.join(__dirname, "..", "server", "game.js"));
  const mk = () => createGame({ width: 160, height: 100, mode: "battle", botDifficulty: "normal", factions: [
    { id: "p1", name: "조조", color: "#d94a3a", isBot: false }, { id: "p2", name: "원소", color: "#3a78d9", isBot: false }] });
  const g = mk();
  check("본영 2 + 촌락 3", g.cities.filter((c) => c.isCapital).length === 2 && g.cities.length === 5);
  check("양측 편제 동일", ["p1", "p2"].every((id) => g.armies.filter((a) => a.ownerId === id).length === battleMod.ROSTER.length));
  check("내정·외교 명령 차단", applyOrder(g, "p1", { type: "empire:tax", rate: 1 }).ok === false);

  // 산을 오르지 않고도 본영·촌락이 모두 이어져야 한다 (협곡/관도가 실제로 뚫려 있는가).
  let blocked = 0, gorges = 0;
  for (let s = 0; s < 60; s++) {
    const { map: m, sites } = battleMod.generateBattlefield(160, 100, s * 7919 + 13);
    const seen = new Set(), st = [[sites.camps[0].x, sites.camps[0].y]];
    while (st.length) {
      const [x, y] = st.pop(), k = y * m.width + x;
      if (x < 0 || y < 0 || x >= m.width || y >= m.height || seen.has(k)) continue;
      if (m.tiles[k] === "mountain" || !isFinite(TERRAIN[m.tiles[k]].moveCost)) continue;
      seen.add(k); st.push([x + 1, y], [x - 1, y], [x, y + 1], [x, y - 1]);
    }
    if ([sites.camps[1], ...sites.villages].some((c) => !seen.has(c.y * m.width + c.x))) blocked++;
    for (const k of seen) if (battleMod.isGorge(m, k % m.width, (k / m.width) | 0)) { gorges++; break; }
  }
  check("전장 60개 모두 통행 가능", blocked === 0, "막힘 " + blocked);
  check("전장마다 협곡 존재", gorges === 60, String(gorges));

  // 숲 은신: 멀리서는 안 보이고, 3칸 안이면 드러난다.
  const wood = findTile(g, "forest"), foe = g.armies.find((a) => a.ownerId === "p2" && a.battleRole !== "guard");
  const eye = g.armies.find((a) => a.ownerId === "p1" && a.battleRole !== "guard");
  for (const a of g.armies) if (a.ownerId === "p1") { a.x = 150; a.y = 95; }
  foe.x = wood.x; foe.y = wood.y; eye.x = wood.x + 5; eye.y = wood.y;
  check("숲 속 부대는 5칸 밖에서 안 보인다", battleMod.isConcealed(g, foe, "p1") === true);
  eye.x = wood.x + 2;
  check("2칸까지 다가가면 드러난다", battleMod.isConcealed(g, foe, "p1") === false);

  // 무용: 돌격 대기시간, 고무 사기, 연쇄 패주.
  {
    const q = mk(), spot = quietSpot(q); q.armies.length = 0;
    const A = placeArmy(q, "p1", spot.x, spot.y, { id: "v1", strength: 2000, state: "defend" });
    const A2 = placeArmy(q, "p1", spot.x, spot.y + 2, { id: "v2", strength: 2000, state: "defend" });
    const B = placeArmy(q, "p2", spot.x + 4, spot.y, { id: "v3", strength: 2000, state: "defend" });
    const go = (o) => applyOrder(q, "p1", Object.assign({ type: "valor", armyId: "v1" }, o));
    A.morale = A2.morale = B.morale = 60;
    check("돌격 발동 후 대기시간", go({ kind: "charge" }).ok === true && go({ kind: "charge" }).ok === false);
    check("고무가 주변 아군 사기를 올린다", go({ kind: "rally" }).ok && A2.morale > 60 && go({ kind: "rally" }).ok === false, String(A2.morale));
    check("일기토는 없앴다 (명령을 보내도 거절)", go({ kind: "duel" }).ok === false);
    check("남의 부대로는 명령 불가", applyOrder(q, "p1", { type: "valor", armyId: "v3", kind: "charge" }).ok === false);
  }

  // 원거리: 사거리 안에서만 일방 피해, 화살 소모, 붙잡히면 사격 중지, 전열 접촉 시 정지.
  {
    const mkDuel = (type, gap, foeState) => {
      const q = mk(), spot = quietSpot(q);
      q.armies.length = 0; q.weather = { kind: "clear", daysLeft: 30 };
      for (let dy = -9; dy <= 9; dy++) for (let dx = -9; dx <= 9; dx++) {
        const px = spot.x + dx, py = spot.y + dy;
        if (px >= 0 && py >= 0 && px < 160 && py < 100) { q.map.tiles[py * 160 + px] = "plain"; q.map.elev[py * 160 + px] = 0; }   // 높이도 평평하게 (사거리가 고저차를 탄다)
      }
      const A = placeArmy(q, "p1", spot.x, spot.y, { id: "s1", strength: 2000, state: "defend" });
      A.type = type; A.ammo = 100;
      const sx = spot.x + gap < 158 ? 1 : -1;
      const B = placeArmy(q, "p2", spot.x + sx * gap, spot.y, { id: "s2", strength: 2000, state: foeState || "defend" });
      return { q, A, B };
    };
    let d = mkDuel("archer", 6); for (let i = 0; i < 60; i++) d.q.tick(200);
    const bow6 = 2000 - d.B.strength;
    check("궁병은 6칸 밖을 일방적으로 때린다", bow6 > 0 && d.A.strength === 2000 && d.A.ammo < 100, `적 -${bow6}, 화살 ${d.A.ammo.toFixed(0)}`);
    d = mkDuel("crossbow", 10); for (let i = 0; i < 60; i++) d.q.tick(200);
    check("노병은 10칸에 닿지 않는다", d.B.strength === 2000);
    d = mkDuel("archer", 6); d.A.ammo = 0; for (let i = 0; i < 20; i++) d.q.tick(100);
    check("화살이 없으면 못 쏜다", d.B.strength === 2000, String(d.B.strength));
    d = mkDuel("archer", 2, "attack"); for (let i = 0; i < 60; i++) d.q.tick(200);
    check("붙잡힌 궁병은 보병에게 진다", 2000 - d.A.strength > 2000 - d.B.strength, `궁 ${d.A.strength} / 보 ${d.B.strength}`);
  }

  // 본영 수비 보정: 유리하되 철옹성은 아니다. 양측 4000 보병, 같은 조건으로 교환비를 잰다.
  {
    const ratio = (inCamp) => {
      const q = mk(), camp = q.cities.find((c) => c.isCapital && c.ownerId === "p2");
      for (let y = camp.y - 8; y <= camp.y + 8; y++) for (let x = camp.x - 16; x <= camp.x + 8; x++) {
        if (x < 0 || y < 0 || x >= 160 || y >= 100 || (x === camp.x && y === camp.y)) continue;
        q.map.tiles[y * 160 + x] = "plain"; q.map.elev[y * 160 + x] = 0;
      }
      q.map.elev[camp.y * 160 + camp.x] = 0;
      q.armies.length = 0; q.weather = { kind: "clear", daysLeft: 30 };
      const px = inCamp ? camp.x : camp.x - 8;
      const D = placeArmy(q, "p2", px, camp.y, { id: "d1", strength: 4000, state: inCamp ? "fortified" : "defend" });
      if (inCamp) D.fortLevel = 1;
      D.facing = Math.PI;
      const A = placeArmy(q, "p1", px - 3, camp.y, { id: "d2", strength: 4000, state: "attack" });
      A.facing = 0; A.path = []; A.target = null;
      for (let i = 0; i < 300; i++) q.tick(100);
      return (4000 - A.strength) / Math.max(1, 4000 - D.strength);
    };
    const open = ratio(false), camp = ratio(true);
    check("본영 안 수비가 평지보다 유리하다", camp > open, `${camp.toFixed(1)} / ${open.toFixed(1)}`);
    check("그래도 본영은 철옹성이 아니다 (교환비 6 미만)", camp < 6, camp.toFixed(1));
  }

  // 높이도 거리다: 같은 평면 거리라도 비탈길은 더 멀고, 오르는 데 더 걸린다.
  {
    const q = mk(), w = 160;
    const { findPath } = require("../server/pathfinding.js");
    const flat = { width: 9, height: 3, tiles: new Array(27).fill("plain"), elev: new Float32Array(27) };
    flat.elev[1 * 9 + 4] = 5; flat.elev[0 * 9 + 4] = 5;           // 가운데 능선, 아래쪽만 평지
    const p = findPath(flat, { x: 0, y: 1 }, { x: 8, y: 1 });
    check("길찾기가 높은 능선을 피해 돈다", p.some((s) => s.x === 4 && s.y === 2), JSON.stringify(p.map((s) => [s.x, s.y])));
    check("전장에는 타일별 높이가 있다", q.map.elev && q.map.elev.length === w * 100 && Math.max(...q.map.elev) > 3);
  }

  // 부대는 병사 수만큼 땅을 차지한다: 한 점에 모아도 벌려 서고, 포개 놓아도 걸어서 벌어진다.
  {
    const space = require("../server/space.js"), q = mk(), m = q.map;
    for (let i = 0; i < m.tiles.length; i++) { m.tiles[i] = "plain"; m.elev[i] = 0; if (m.steep) m.steep[i] = 0; }
    q.cities = q.cities.filter((c) => c.isCapital);
    q.armies = q.armies.filter((a) => a.ownerId === "p2" ? a.battleRole === "guard" : a.battleRole !== "guard");
    const us = q.armies.filter((a) => a.ownerId === "p1"), deep = () => { let w = 0; us.forEach((a, i) => us.forEach((b, j) => { if (j > i) w = Math.max(w, space.overlap(q, a, a.x, a.y, b, b.x, b.y)); })); return w; };
    for (const a of us) { a.x = 70; a.y = 50; a.path = []; a.state = "defend"; a.formation = "eorin"; a.strength = a.maxStrength = 2000; a.supplyDays = 20; }
    const before = deep(); for (let i = 0; i < 500; i++) { q.weather = { kind: "clear", daysLeft: 99 }; q.tick(100); }
    check("포개 선 아군은 걸어서 벌어진다", before > 3 && deep() < 1, `${before.toFixed(1)}칸 → ${deep().toFixed(1)}칸`);
    for (const a of us) applyOrder(q, "p1", { type: "move", armyId: a.id, x: 88, y: 50 });
    for (let i = 0; i < 900; i++) { q.weather = { kind: "clear", daysLeft: 99 }; q.tick(100); }
    check("여러 부대를 한 점에 보내도 겹쳐 서지 않는다", deep() < 1 && us.every((a) => Math.hypot(a.x - 88, a.y - 50) < 15), deep().toFixed(1));
  }

  // 불을 피해 물러난 부대는 불이 지나가면 받은 명령을 이어 간다.
  {
    const q = mk(), m = q.map, F = require("../server/fire.js");
    for (let i = 0; i < m.tiles.length; i++) { m.tiles[i] = "plain"; m.elev[i] = 0; if (m.steep) m.steep[i] = 0; }
    q.cities = q.cities.filter((c) => c.isCapital);
    const a = q.armies.find((u) => u.ownerId === "p1" && u.battleRole !== "guard"); q.armies = q.armies.filter((u) => u === a || u.battleRole === "guard");
    a.x = 60; a.y = 50; a.path = []; a.state = "defend"; a.supplyDays = 20;
    applyOrder(q, "p1", { type: "move", armyId: a.id, x: 84, y: 50 });
    q.weather = { kind: "clear", daysLeft: 99 }; if (!q.fire) F.init(q);
    for (let y = 46; y <= 54; y++) for (const x of [61, 62, 63]) F.ignite(q, x, y, "p2", 1);
    for (let i = 0; i < 1100; i++) { q.weather = { kind: "clear", daysLeft: 99 }; q.tick(100); }
    check("불을 피한 부대가 원래 가던 곳으로 다시 간다", Math.hypot(a.x - 84, a.y - 50) < 3, a.x + "," + a.y);
  }

  // 전송: 바뀐 끝만 이어 붙인 화면이 서버의 원본과 늘 같다 (클라이언트 코드를 그대로 불러 확인).
  {
    const src = require("fs").readFileSync(require("path").join(__dirname, "../public/js/client.js"), "utf8").replace(/\r\n/g, "\n");
    const load = new Function("state", src.slice(src.indexOf("function decodeVis"), src.indexOf('state.socket.on("game:z"')) + "\nreturn { decodeVis, mergeSnapshot };");
    const q = mk(), st = { gameView: null }, C = load(st); let bad = 0, small = 0;
    for (const a of q.armies) if (a.ownerId === "p1" && a.battleRole !== "guard") applyOrder(q, "p1", { type: "move", armyId: a.id, x: 60, y: 50 });
    for (let i = 0; i < 400; i++) {
      q.tick(100); const d = q.viewFor("p1"); if (!d) continue;
      const pv = st.gameView && st.gameView.vis, v = C.mergeSnapshot(JSON.parse(JSON.stringify(Object.assign({}, d, { vis: 1 }))));
      v.vis = d.vis ? C.decodeVis(new Uint8Array(d.vis), 16000, pv) : pv;
      small += (d.armies || []).filter((a) => a.pathD).length;
      if (i === 50) v.armies.forEach((a) => { a.path = []; });            // 화면이 먼저 고쳐 놓은 값
      const w = q._wire.get("p1"); if (!w.vis.equals(Buffer.from(v.vis))) bad++;
      for (const a of v.armies) { const o = w.armies.get(a.id); if (!o || JSON.stringify(o.path || []) !== JSON.stringify(a._p || []) || JSON.stringify(o.trail) !== JSON.stringify(a._t)) bad++; }
    }
    check("바뀐 것만 보내도 화면은 서버와 똑같다", bad === 0 && small > 20, `어긋남 ${bad}, 줄여 보냄 ${small}`);
    q.resetWireFor("p1"); q.viewFor("p1", true); let fresh = 0;
    for (let i = 0; i < 100; i++) { q.tick(100); const d = q.viewFor("p1", true); if (d && ((d.vis && d.vis[0] === 2) || (d.armies || []).some((a) => a.pathD || a.trailD))) fresh++; }
    check("새로고침하지 않은 옛 화면에는 예전 형식으로 보낸다", fresh === 0);
  }

  // 전송 압축: 서버가 줄인 것을 화면이 그대로 되살린다 (지도·시야 같은 이진 자료 포함).
  {
    const pack = require("../server/wire").writer(), unpack = require("../public/js/wire").reader(), q = mk();
    const plain = (x) => JSON.stringify(x, (k, v) => (v && v.type === "Buffer" ? v.data : v instanceof Uint8Array ? Array.from(v) : v));
    let bad = 0, raw = 0, sent = 0, n = 0;
    for (const a of q.armies) if (a.ownerId === "p1" && a.battleRole !== "guard") applyOrder(q, "p1", { type: "move", armyId: a.id, x: 60, y: 50 });
    for (let i = 0; i < 400; i++) {
      q.tick(100); const d = q.viewFor("p1"); if (!d) continue;
      const z = pack(d), back = unpack(z); if (plain(back) !== plain(d)) bad++;
      if (n++) { raw += JSON.stringify({ ...d, vis: 0 }).length; sent += z.length; }
    }
    check("압축해 보낸 화면이 원본과 똑같다", bad === 0 && n > 50, `어긋남 ${bad}/${n}`);
    check("압축하면 절반도 안 된다", sent < raw * 0.5, `${raw} → ${sent}`);
  }

  // 좁은 길목: 여러 부대를 한 점에 보내도 포개지지 않고 줄지어 선다.
  {
    const q = mk(), m = q.map;
    q.armies = q.armies.filter((a) => a.ownerId === "p1" && a.battleRole !== "guard").slice(0, 4);
    let spot = null;
    for (let x = 40; x < 60 && !spot; x++) for (let y = 5; y < 95; y++) if (battleMod.isGorge(m, x, y) && !q.cityAt(x, y)) { spot = { x, y }; break; }
    for (const a of q.armies) applyOrder(q, "p1", { type: "move", armyId: a.id, x: spot.x, y: spot.y });
    check("먼 협곡으로도 이동 명령이 모두 먹힌다", q.armies.every((a) => a.path.length > 0));
    const ends = q.armies.filter((a) => a.path.length).map((a) => a.path[a.path.length - 1]);
    let minD = 99;
    ends.forEach((a, i) => ends.forEach((b, j) => { if (j > i) minD = Math.min(minD, Math.hypot(a.x - b.x, a.y - b.y)); }));
    check("협곡에서는 부대가 줄지어 선다", minD >= 4.5, `최소 간격 ${minD.toFixed(1)}`);
  }

  const g2 = mk();
  for (const a of g2.armies) if (a.ownerId === "p2") { a.alive = false; a.strength = 0; }
  for (let i = 0; i < 5 && !g2.won; i++) g2.tick(100);
  check("적 전멸 시 승리", g2.won === "p1", String(g2.won));
}

// --- 전투 물리: 접촉면·협공·화살·밀림·비탈 --------------------------------------
console.log("\n[전투 물리]");
{
  const phys = require("../server/physics.js");
  // 아무것도 없는 평지에 부대만 세운다. specs: [편, dx, dy, 병력, 병종, 진형, 상태]
  const field = (specs, gorge) => {
    const g = createGame({ width: 160, height: 100, factions: [{ id: "p1", name: "a", color: "#f00" }, { id: "p2", name: "b", color: "#00f" }], botDifficulty: "normal", mode: "battle" });
    const m = g.map; m.tiles.fill("plain"); m.elev.fill(0); if (m.steep) m.steep.fill(0);
    g.cities = g.cities.filter((c) => c.isCapital); for (const c of g.cities) m.tiles[c.y * 160 + c.x] = "city";
    if (gorge) for (let x = 70; x <= 90; x++) for (let y = 30; y < 70; y++) if (Math.abs(y - 50) > gorge) { m.tiles[y * 160 + x] = "mountain"; m.elev[y * 160 + x] = 4; }
    g.weather = { kind: "clear", daysLeft: 99 };
    const tm = JSON.stringify(g.armies.find((a) => a.type === "infantry" && a.battleRole !== "guard"));
    const put = (id, own, x, y, n, type, form, state) => Object.assign(JSON.parse(tm), { id, name: id, ownerId: own, x, y, strength: n, maxStrength: n, type: type || "infantry", formation: form || "eorin", state: state || "attack", facing: own === "p1" ? 0 : Math.PI, path: [], target: null, _gen: null, generalName: null, ammo: 100, morale: 80, fatigue: 0, training: 60, trail: [] });
    const T = specs.map((s, i) => put("t" + i, s[0], 80 + s[1], 50 + s[2], s[3], s[4], s[5], s[6]));
    g.armies = T.concat([put("z1", "p1", 3, 3, 3000, null, null, "defend"), put("z2", "p2", 150, 95, 3000, null, null, "defend")]);
    return { g, T };
  };
  const fight = (specs, secs, gorge, times) => {
    let a = 0, b = 0; const n = times || 4;
    for (let k = 0; k < n; k++) { const { g, T } = field(specs, gorge); for (let i = 0; i < secs * 5; i++) g.tick(100); T.forEach((t, i) => { const lost = specs[i][3] - (t.alive ? t.strength : 0); if (t.ownerId === "p1") a += lost; else b += lost; }); }
    return [a / n, b / n];
  };
  const wide = fight([["p1", -2, 0, 3000], ["p2", 2, 0, 3000]], 40), narrow = fight([["p1", -2, 0, 3000], ["p2", 2, 0, 3000]], 40, 1);
  check("맞닿은 면이 넓을수록 피해가 빠르게 는다", wide[0] + wide[1] > (narrow[0] + narrow[1]) * 1.8, `평지 ${Math.round(wide[0] + wide[1])} / 협곡 ${Math.round(narrow[0] + narrow[1])}`);
  check("접촉 폭 3배면 피해는 3배보다 크다", phys.engaged(9, 9) > phys.engaged(3, 3) * 3, `${phys.engaged(9, 9)} / ${phys.engaged(3, 3)}`);
  const pin = fight([["p1", -2, 0, 1500], ["p1", 2, -3, 1500], ["p2", 2, 0, 3000]], 40, 0, 8);
  check("같은 병력이면 두 면에서 치는 쪽이 이긴다", pin[1] > pin[0], `아군 -${Math.round(pin[0])} / 적 -${Math.round(pin[1])}`);
  {
    const { g, T } = field([["p1", -1, 0, 3000], ["p2", 1, 0, 3000]]); let first = 0;
    for (let i = 0; i < 10; i++) g.tick(100); first = T[0]._touch;
    for (let i = 0; i < 150; i++) g.tick(100);
    check("접촉면은 시간이 가며 흘러 넓어진다", first > 0 && T[0]._touch > first * 1.3, `${first} → ${T[0]._touch}`);
  }
  {
    // 화살은 날아가는 동안 표적이 비키면 빗나간다.
    const shoot = (dodge) => { const { g, T } = field([["p1", -3, 0, 2500, "archer", "eorin", "defend"], ["p2", 3, 0, 2500, "infantry", "eorin", "defend"]]);
      let seen = 0; for (let i = 0; i < 40 && !seen; i++) { g.tick(100); seen = (g._volleys || []).length; }
      const before = T[1].strength; if (dodge) T[1].y += 6;
      const until = g._volleys && g._volleys[0] ? g._volleys[0].at : 0; while (g.simTime <= until) g.tick(100);
      return { seen, lost: before - T[1].strength }; };
    const hit = shoot(false), miss = shoot(true);
    check("화살은 날아가서 맞는다", hit.seen > 0 && hit.lost > 0, JSON.stringify(hit));
    check("비켜 선 부대에는 빗나간다", miss.lost < hit.lost * 0.3, `${miss.lost} / ${hit.lost}`);
  }
  {
    const { g, T } = field([["p1", -1, 0, 8000], ["p2", 1, 0, 2000, "infantry", "eorin", "defend"]]); const x0 = T[1].x; let far = x0;
    for (let i = 0; i < 250 && T[1].alive; i++) { g.tick(100); far = Math.max(far, T[1].x); }
    check("압도당한 전열은 뒤로 밀린다", far > x0, `${x0} → ${far}`);
  }
  {
    // 비탈: 같은 한 칸이라도 높이차만큼 더 걸리고, 오르막이 내리막보다 힘들다.
    const m = { width: 3, height: 1, tiles: ["plain", "plain", "plain"], elev: new Float32Array([0, 1, 1]) };
    const up = phys.stepEffort(m, 0, 0, 1, 0, 1), flat = phys.stepEffort(m, 1, 0, 2, 0, 1), down = phys.stepEffort(m, 1, 0, 0, 0, 1);
    check("오르막 한 칸은 빗면 길이보다 더 걸린다", up > flat * Math.SQRT2, `${up.toFixed(2)} / ${flat.toFixed(2)}`);
    check("내리막도 평지보다 길다 (높이도 거리)", down > flat && down < up, down.toFixed(2));
  }
}

// --- 지략: 포진 · 매복 · 야습 · 유인 · 군량고 ------------------------------------
console.log("\n[지략]");
{
  const { applyOrder } = require("../server/game.js"), bm = require("../server/battle.js");
  const make = (deploy) => createGame({ width: 160, height: 100, factions: [{ id: "p1", name: "a", color: "#f00" }, { id: "p2", name: "b", color: "#00f" }], botDifficulty: "normal", mode: "battle", deploy });
  // specs: [편, dx, dy, 병력, 병종, 진형, 상태]  wood: 숲으로 만들 네모 [x0,x1,y0,y1]
  const field = (specs, wood) => {
    const g = make(false), m = g.map; m.tiles.fill("plain"); m.elev.fill(0); if (m.steep) m.steep.fill(0);
    g.cities = g.cities.filter((c) => c.isCapital); for (const c of g.cities) m.tiles[c.y * 160 + c.x] = "city";
    if (wood) for (let x = wood[0]; x <= wood[1]; x++) for (let y = wood[2]; y <= wood[3]; y++) m.tiles[(50 + y) * 160 + 80 + x] = "forest";
    g.weather = { kind: "clear", daysLeft: 99 };
    const tm = JSON.stringify(g.armies.find((a) => a.type === "infantry" && a.battleRole !== "guard"));
    const put = (id, own, x, y, n, type, form, state) => Object.assign(JSON.parse(tm), { id, name: id, ownerId: own, x, y, strength: n, maxStrength: n, type: type || "infantry", formation: form || "eorin", state: state || "attack", facing: own === "p1" ? 0 : Math.PI, path: [], target: null, _gen: null, generalName: null, ammo: 100, morale: 80, fatigue: 0, training: 60, trail: [] });
    const T = specs.map((q, i) => put("t" + i, q[0], 80 + q[1], 50 + q[2], q[3], q[4], q[5], q[6]));
    g.armies = T.concat([put("z1", "p1", 3, 3, 3000, null, null, "defend"), put("z2", "p2", 150, 95, 3000, null, null, "defend")]);
    return { g, T };
  };
  const line = (x0, x1) => { const p = [], s = Math.sign(x1 - x0); for (let x = x0 + s; x !== x1 + s; x += s) p.push({ x: 80 + x, y: 50 }); return p; };
  const loss = (n, secs, build) => { let a = 0, b = 0; for (let k = 0; k < n; k++) { const { g, T } = build(), s0 = T.map((t) => t.strength); for (let i = 0; i < secs * 5; i++) g.tick(100); T.forEach((t, i) => { const d = s0[i] - (t.alive ? t.strength : 0); if (t.ownerId === "p1") a += d; else b += d; }); } return b / Math.max(1, a); };
  const front = loss(3, 45, () => { const r = field([["p1", -6, 0, 1500], ["p2", 6, 0, 3000]]); r.T[0].path = line(-6, 6); r.T[1].path = line(6, -6); return r; });
  const ambush = (form) => loss(4, 45, () => { const r = field([["p1", 0, -5, 1500, "infantry", "eorin", "defend"], ["p2", 12, 0, 3000, "infantry", form, "march"]], [-3, 3, -8, -4]); r.T[1].path = line(12, -20); r.T[0].lurk = true; r.T[0]._lurkT = -99; return r; });
  const amb = ambush("eorin"), round = ambush("bangwon");
  check("병력이 절반이면 정면 싸움은 진다", front < 0.8, front.toFixed(2));
  check("같은 절반 병력이라도 매복하면 크게 이긴다", amb > 3 && amb > front * 5, `정면 ${front.toFixed(2)} → 매복 ${amb.toFixed(2)}`);
  check("방원진은 매복 피해를 줄인다", round < amb, `${round.toFixed(2)} / ${amb.toFixed(2)}`);
  const raid = (t0) => loss(4, 45, () => { const r = field([["p1", -10, 0, 3000], ["p2", 4, 0, 3000, "infantry", "eorin", "defend"]]); r.T[0].path = line(-10, 4); r.g.simTime = t0; return r; });
  const day = raid(10), night = raid(bm.NIGHT_FROM);
  check("밤에 치면 낮보다 확실히 유리하다", night > day * 1.35, `낮 ${day.toFixed(2)} → 밤 ${night.toFixed(2)}`);
  {
    const { g, T } = field([["p1", 0, -5, 1500, "infantry", "eorin", "defend"], ["p2", 0, -2, 1500, "infantry", "eorin", "defend"], ["p1", 20, 20, 1000, "infantry", "eorin", "defend"]], [-3, 3, -8, -4]);
    check("평지에서는 매복할 수 없다", !applyOrder(g, "p1", { type: "tactic", kind: "lurk", armyId: "t2" }).ok);
    check("숲에서는 매복할 수 있다", applyOrder(g, "p1", { type: "tactic", kind: "lurk", armyId: "t0" }).ok && T[0].lurk);
    T[0]._lurkT = -99;
    check("매복한 부대는 세 칸 앞에서도 들키지 않는다", bm.isConcealed(g, T[0], "p2") && !bm.visibleEnemies(g, "p2").includes(T[0]));
    check("적에게 보낸 화면에도 없다", !g.viewFor("p2").armies.some((a) => a.id === "t0"));
  }
  {
    const { g, T } = field([["p1", 0, 0, 2000, "infantry", "eorin", "attack"], ["p2", 5, 0, 2500, "infantry", "eorin", "attack"]]);
    T[1].path = line(5, -10);
    const ok = applyOrder(g, "p1", { type: "tactic", kind: "feint", armyId: "t0" }).ok;
    for (let i = 0; i < 25; i++) g.tick(100);
    check("거짓 후퇴를 쫓는 적은 유인된다", ok && T[1]._luredT != null && T[0].state === "march", String(T[1]._luredT));
  }
  {
    const { g, T } = field([["p1", 0, 0, 1500, "cavalry", "eorin", "defend"], ["p2", 30, 0, 2000, "infantry", "eorin", "defend"]]);
    const d = g.tac.depots.find((q) => q.ownerId === "p2");
    check("적 군량고는 찾기 전에는 모른다", !g.viewFor("p1").tac.depots.some((q) => q.ownerId === "p2"));
    d.x = 80; d.y = 50; for (let i = 0; i < 70; i++) g.tick(100);
    check("군량고를 불태우면 적이 굶는다", d.burned && T[1].maxSupplyDays === 4 && T[1].supplyDays <= 3, JSON.stringify(d));
  }
  {
    const { g, T } = field([["p1", -20, 0, 1500, "infantry", "eorin", "defend"], ["p2", 5, 0, 1500, "cavalry", "eorin", "attack"]]);
    T[1].path = line(5, -12); g.tac.stakes.push({ id: "k1", ownerId: "p1", x: 80, y: 50 });
    for (let i = 0; i < 40; i++) g.tick(100);
    check("녹각에 걸린 기병은 병력을 잃는다", T[1].strength < 1450 && !g.tac.stakes.length, String(T[1].strength));
  }
  {
    const { g, T } = field([["p1", 0, 0, 1500, "infantry", "eorin", "defend"], ["p2", 14, 0, 1500, "infantry", "eorin", "defend"]]);
    const ok = applyOrder(g, "p1", { type: "tactic", kind: "decoy", x: 88, y: 50 }).ok, id = g.tac.decoys[0] && g.tac.decoys[0].id;
    const seen = bm.visibleEnemies(g, "p2").some((e) => e.id === id), wire = g.viewFor("p2");
    check("허수아비는 적에게 진짜 부대로 보인다", ok && seen && wire.armies.some((a) => a.id === id) && !wire.tac.decoys.length);
    T[1].x = 90; g.tick(100);
    check("다가가면 들통난다", !g.tac.decoys.length);
  }
  {
    const g = make(true), mine = g.armies.filter((a) => a.ownerId === "p1"), cav = mine.filter((a) => a.type === "cavalry"), side = g.tac.side.p1, X = (d) => (side > 0 ? d : 159 - d);
    for (let i = 0; i < 20; i++) g.tick(100);
    check("포진 중에는 시간이 멈춰 있다", g.simTime === 0 && g.viewFor("p1").tac.deploy > 0);
    const spot = (d0, d1, id) => { for (let d = d0; d <= d1; d++) for (let y = 3; y < 97; y++) if (g.map.tiles[y * 160 + X(d)] === id) return { x: X(d), y }; return null; };
    const at = spot(25, 40, "plain");
    check("포진 구역 안에는 배치된다", applyOrder(g, "p1", Object.assign({ type: "move", armyId: mine[1].id }, at)).ok && mine[1].x === at.x && mine[1].y === at.y);
    check("구역 밖 들판에는 못 세운다", !applyOrder(g, "p1", Object.assign({ type: "move", armyId: mine[1].id }, spot(50, 60, "plain"))).ok);
    const w = spot(45, 60, "forest"), w2 = w && { x: w.x, y: w.y };
    if (w) {
      check("별동대 하나는 앞쪽 숲에 숨길 수 있다", applyOrder(g, "p1", Object.assign({ type: "move", armyId: cav[0].id }, w)).ok && cav[0].lurk);
      w2.y = w.y; check("별동대는 하나뿐이다", !applyOrder(g, "p1", Object.assign({ type: "move", armyId: cav[1].id }, w2)).ok);
    }
    for (let i = 0; i < 5; i++) applyOrder(g, "p1", Object.assign({ type: "tactic", kind: "stake" }, { x: at.x, y: at.y + (i % 2 ? 1 : -1) * (3 + i * 3) }));
    check("녹각은 정해진 수만 놓는다", g.tac.stakes.length <= 4 && g.tac.left.p1.stakes === 4 - g.tac.stakes.length);
    applyOrder(g, "p1", { type: "tactic", kind: "ready" }); g.tick(100); const waiting = g.simTime === 0;
    applyOrder(g, "p2", { type: "tactic", kind: "ready" }); g.tick(100); g.tick(100);
    check("양쪽이 준비하면 개전한다", waiting && g.simTime > 0);
  }
}

// --- 화공 · 포위 · 대열 ------------------------------------------------------------
console.log("\n[화공·포위]");
{
  const { applyOrder } = require("../server/game.js"), F = require("../server/fire.js"), C = require("../server/conditions.js");
  // 한 가지 땅으로 덮은 전장. 바람은 dir 쪽으로 s 세기로 고정한다.
  const make = (tile, wx, s, dir) => {
    const g = createGame({ width: 160, height: 100, factions: [{ id: "p1", name: "a", color: "#f00" }, { id: "p2", name: "b", color: "#00f" }], mode: "battle" });
    g.map.tiles.fill(tile); g.map.elev.fill(0); g.cities = g.cities.filter((c) => c.isCapital); g.weather = { kind: wx, daysLeft: 99 }; g.tac.depots = [];
    const a = g.armies.find((q) => q.ownerId === "p1" && q.type === "archer"), b = g.armies.find((q) => q.ownerId === "p2" && q.strength === 3000);
    g.armies.length = 0; g.armies.push(a, b); Object.assign(a, { x: 72, y: 50, state: "defend", path: [], ammo: 0 }); Object.assign(b, { x: 80, y: 50, state: "defend", path: [] });
    Object.assign(g.fire, { kind: wx, turnT: 1e9, dir: dir || 0, want: dir || 0, s, wantS: s, wet: 0 });
    return { g, a, b, light: (x) => applyOrder(g, "p1", { type: "stratagem", kind: "fire", armyId: a.id, x: x == null ? 80 : x, y: 50 }) };
  };
  const burn = (tile, wx, s, secs) => { let n = 0, e = 0, w = 0; for (let k = 0; k < 4; k++) { const q = make(tile, wx, s); q.b.x = 150; q.light(); for (let i = 0; i < secs * 5; i++) q.g.tick(100); for (const i of [...q.g.fire.burnt, ...q.g.fire.cells.keys()]) { n++; const x = i % 160 - 80; e = Math.max(e, x); w = Math.max(w, -x); } } return { n: n / 4, e, w }; };
  check("비가 오면 불이 붙지 않는다", !make("forest", "rain", 0.4).light().ok);
  check("길에는 탈 것이 없다", !make("road", "clear", 0.4).light().ok);
  { const q = make("plain", "clear", 0.4), gold = q.g.empires.p1.gold, r = q.light(100); check("먼 곳에는 못 놓고 값도 치르지 않는다", !r.ok && q.g.empires.p1.gold === gold); }
  const blow = burn("plain", "wind", 0.95, 40), calm = burn("plain", "fog", 0.05, 40), wood = burn("forest", "clear", 0.35, 60), grass = burn("plain", "clear", 0.35, 60);
  check("바람이 부는 쪽으로 훨씬 멀리 번진다", blow.e > blow.w * 2, `${blow.e} / ${blow.w}`);
  check("강풍이면 더 넓게 탄다", blow.n > calm.n * 2, `${calm.n} → ${blow.n}`);
  check("숲은 풀밭보다 크게 탄다", wood.n > grass.n * 1.5, `${grass.n} → ${wood.n}`);
  { const q = make("plain", "wind", 0.95); for (let y = 0; y < 100; y++) for (let x = 84; x < 86; x++) q.g.map.tiles[y * 160 + x] = "road"; q.b.x = 150; q.light(); for (let i = 0; i < 300; i++) q.g.tick(100);
    check("길이 불길을 끊는다", ![...q.g.fire.burnt].some((i) => i % 160 > 85)); }
  { const q = make("forest", "clear", 0.35), s0 = q.b.strength, x0 = q.b.x; q.light(); for (let i = 0; i < 200; i++) q.g.tick(100);
    check("불길에 든 부대는 죽고, 스스로 피해 달아난다", q.b.strength < s0 * 0.97 && (q.b.x !== x0 || q.b.y !== 50), `${s0} → ${q.b.strength}`);
    q.g.weather.kind = "storm"; for (let i = 0; i < 150; i++) q.g.tick(100); check("폭풍우가 불을 끈다", q.g.fire.cells.size === 0); }
  { const q = make("forest", "clear", 0.5, Math.PI); q.b.x = 150; q.light(76); const s0 = q.a.strength; for (let i = 0; i < 200; i++) q.g.tick(100); check("바람을 안고 놓으면 제 편이 탄다", q.a.strength < s0, `${s0} → ${q.a.strength}`); }
  { const q = make("forest", "clear", 0.35); q.b.lurk = true; q.b._lurkT = -99; q.light(); for (let i = 0; i < 60; i++) q.g.tick(100); check("불은 숨은 매복을 드러낸다", !q.b.lurk); }
  { const q = make("forest", "clear", 0.35); q.light(); for (let i = 0; i < 40; i++) q.g.tick(100); const v = q.g.snapshot ? null : F.view(q.g); check("화면에 타는 칸과 바람이 간다", !v || (v.cells.length > 0 && !!v.name)); }
  check("트인 각도로 포위를 잰다", C.openGap([[0, 60]]) === 240 && C.openGap([[0, 60], [180, 60]]) === 60 && C.openGap([]) === 360);
  // 같은 4,000 대 4,000 — 한 덩어리로 치느냐, 나누어 에워싸느냐
  const siege = (dirs, form) => { let a = 0, b = 0, coh = 0; for (let k = 0; k < 3; k++) {
    const q = make("plain", "clear", 0.3), tm = JSON.stringify(q.b); q.g.armies.length = 0;
    const put = (id, own, x, y, n, st, f) => { const u = Object.assign(JSON.parse(tm), { id, name: id, ownerId: own, x, y, strength: n, maxStrength: n, state: st, formation: f || "eorin", _gen: null, morale: 80, fatigue: 0, supplyDays: 12 }); q.g.armies.push(u); return u; };
    const foe = put("t", "p2", 80, 50, 4000, "defend", form), us = dirs.map(([dx, dy], i) => { const u = put("u" + i, "p1", 80 + dx, 50 + dy, Math.round(4000 / dirs.length), "attack"); let x = dx, y = dy; u.path = []; while (x || y) { x -= Math.sign(x); y -= Math.sign(y); u.path.push({ x: 80 + x, y: 50 + y }); } u.facing = Math.atan2(-dy, -dx); return u; });
    put("z1", "p1", 3, 3, 3000, "defend"); put("z2", "p2", 150, 95, 3000, "defend");
    for (let i = 0; i < 225; i++) q.g.tick(100);
    a += 4000 - us.reduce((s, u) => s + u.strength, 0); b += 4000 - foe.strength; coh += foe.coh; } return { r: b / Math.max(1, a), coh: coh / 3 }; };
  const one = siege([[-8, 0]]), three = siege([[-8, 0], [0, 8], [0, -8]]), round4 = siege([[-8, 0], [8, 0], [0, 8], [0, -8]], "bangwon"), four = siege([[-8, 0], [8, 0], [0, 8], [0, -8]]);
  check("같은 병력이면 에워싸는 쪽이 크게 유리하다", three.r > one.r * 2 && four.r > three.r, `정면 ${one.r.toFixed(2)} · 3면 ${three.r.toFixed(2)} · 4면 ${four.r.toFixed(2)}`);
  check("에워싸인 부대는 대열이 무너진다", four.coh < 40 && one.coh > 70, `${one.coh.toFixed(0)} → ${four.coh.toFixed(0)}`);
  check("방원진은 포위를 훨씬 잘 버틴다", round4.r < four.r * 0.5, `${round4.r.toFixed(2)} / ${four.r.toFixed(2)}`);
  { const q = make("plain", "clear", 0.3); q.b.coh = 100; const whole = C.deal(q.g, q.b), t0 = C.take(q.g, q.b); q.b.coh = 10; check("이탈병은 덜 죽이고 더 죽는다", C.deal(q.g, q.b) < whole * 0.6 && C.take(q.g, q.b) > t0 * 1.5); }
  { const q = make("plain", "clear", 0.3), tm = JSON.stringify(q.a); q.g.armies.length = 1; q.g.armies[0] = q.b; const ids = [0, 1, 2].map((i) => { const u = Object.assign(JSON.parse(tm), { id: "s" + i, type: "infantry", x: 75, y: 47 + i * 3, strength: 2000 }); q.g.armies.push(u); return u; });
    q.b.strength = 3000; const r = applyOrder(q.g, "p1", { type: "tactic", kind: "surround", armyIds: ids.map((u) => u.id), x: 80, y: 50 });
    const ends = ids.map((u) => u.target && Math.atan2(u.target.y - 50, u.target.x - 80)); check("포위 명령은 부대마다 다른 방향을 맡긴다", r.ok && new Set(ends.map((e) => Math.round(e * 2))).size === 3, JSON.stringify([r.msg, ends])); }
}

// --- 병사 군집 (클라이언트) --------------------------------------------------------
console.log("\n[병사 군집]");
{
  const C = require("../public/js/crowd.js");
  const mk = (n, side, x0, w) => { const g = { n, x: new Float32Array(n), z: new Float32Array(n), y: new Float32Array(n), side, rad: 0.026, mass: 1, move: 0.05 }; for (let i = 0; i < n; i++) { g.x[i] = x0 + ((i * 0.618) % 1) * w; g.z[i] = ((i * 0.7548) % 1) * w; } g.px = g.x.slice(); g.pz = g.z.slice(); return g; };
  const over = (gs) => { let c = 0; const P = []; for (const g of gs) for (let i = 0; i < g.n; i++) P.push([g.x[i], g.z[i]]); for (let i = 0; i < P.length; i++) for (let j = i + 1; j < P.length; j++) if (Math.hypot(P[i][0] - P[j][0], P[i][1] - P[j][1]) < 0.035) c++; return c; };
  const a = mk(500, 0, 0, 1), b = mk(500, 1, 0.8, 1), gs = [a, b], before = over(gs);
  let most = 0;
  for (let k = 0; k < 150; k++) { for (const g of gs) { g.px.set(g.x); g.pz.set(g.z); } C.solve(gs, null); for (const g of gs) for (let i = 0; i < g.n; i++) most = Math.max(most, Math.hypot(g.x[i] - g.px[i], g.z[i] - g.pz[i])); }
  check("겹쳐 있던 병사들이 풀린다", before > 100 && over(gs) < before * 0.05, `${before} → ${over(gs)}`);
  check("한 프레임에 한 걸음보다 멀리 튀지 않는다", most <= 0.0501, most.toFixed(4));
  const c = mk(300, 0, 0, 0.6); for (let k = 0; k < 100; k++) { c.px.set(c.x); c.pz.set(c.z); C.solve([c], (x) => x > 0.62); }
  check("벼랑 안으로 밀려 들어가지 않는다", c.x.every((x) => x <= 0.62));
  const F = C.makeField(); C.buildField(F, [{ n: 500, x: b.x, z: b.z }], [-5, -5, 5, 5]); const s = C.sample(F, -2, 0.5);
  check("거리장이 적 쪽을 가리킨다", s.x > 0.8 && s.d > 1 && s.d < 4, JSON.stringify(s));
}

console.log("\n=== 결과: " + pass + " pass / " + fail + " fail ===");
process.exit(fail === 0 ? 0 : 1);
