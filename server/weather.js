"use strict";

// === 날씨 시스템 ============================================================
// 계절(empire.js SEASONS)이 "그 시기의 평균"을 정한다면, 날씨는 "오늘 하루"의
// 변동성을 담당한다. 계절별 확률표에서 2~5일짜리 기상을 뽑고, 그 기간 동안
// 행군 속도 / 시야 / 보급 소모 / 식량 생산 / 계략(화공·매복) 성공률에 곱해진다.
//
// 설계 원칙:
//  - 곱셈 보정만 사용한다. 어떤 날씨도 명령을 "금지"하지 않고, 대가를 바꾼다.
//  - 계절 보정과 곱해지므로 겨울+눈처럼 겹치면 정말로 행군이 마비된다
//    (겨울 moveMul 0.82 × 눈 0.68 = 0.56 → 행군 속도 반토막).
//  - fireMul 0 은 화공 자체를 무효화한다 (폭풍우에 불을 지를 수는 없다).

const WEATHER = {
  clear: {
    id: "clear", name: "맑음", icon: "☀",
    moveMul: 1.00, visionMul: 1.00, supplyMul: 1.00, foodMul: 1.00,
    fireMul: 1.15, ambushMul: 1.00,
    desc: "행군·시야 정상. 화공에 유리",
  },
  rain: {
    id: "rain", name: "비", icon: "🌧",
    moveMul: 0.80, visionMul: 0.82, supplyMul: 1.10, foodMul: 1.05,
    fireMul: 0.15, ambushMul: 1.10,
    desc: "진창길로 행군 −20%, 화공 거의 불가",
  },
  storm: {
    id: "storm", name: "폭풍우", icon: "⛈",
    moveMul: 0.62, visionMul: 0.55, supplyMul: 1.25, foodMul: 0.90,
    fireMul: 0.00, ambushMul: 1.25,
    desc: "행군 −38%, 시야 −45%, 화공 불가",
  },
  fog: {
    id: "fog", name: "안개", icon: "🌫",
    moveMul: 0.92, visionMul: 0.45, supplyMul: 1.00, foodMul: 1.00,
    fireMul: 0.60, ambushMul: 1.55,
    desc: "시야 −55%. 매복이 가장 잘 통하는 날",
  },
  snow: {
    id: "snow", name: "눈", icon: "🌨",
    moveMul: 0.68, visionMul: 0.78, supplyMul: 1.35, foodMul: 0.85,
    fireMul: 0.05, ambushMul: 1.05,
    desc: "행군 −32%, 군량 소모 +35%",
  },
  drought: {
    id: "drought", name: "가뭄", icon: "🌵",
    moveMul: 1.05, visionMul: 1.05, supplyMul: 1.15, foodMul: 0.72,
    fireMul: 1.90, ambushMul: 0.90,
    desc: "식량 −28%. 마른 들판 — 화공 위력 최대",
  },
  wind: {
    id: "wind", name: "강풍", icon: "🌬",
    moveMul: 0.95, visionMul: 0.95, supplyMul: 1.00, foodMul: 0.95,
    fireMul: 1.60, ambushMul: 0.95,
    desc: "바람을 타고 불길이 번진다 — 화공 +60%",
  },
};

// 계절 index(0 봄 / 1 여름 / 2 가을 / 3 겨울)별 날씨 확률. 합은 1.0.
const SEASON_TABLE = [
  [["clear", 0.45], ["rain", 0.28], ["fog", 0.15], ["wind", 0.08], ["storm", 0.04]],
  [["clear", 0.38], ["rain", 0.24], ["drought", 0.16], ["storm", 0.14], ["wind", 0.08]],
  [["clear", 0.44], ["rain", 0.18], ["fog", 0.16], ["wind", 0.14], ["drought", 0.08]],
  [["clear", 0.34], ["snow", 0.34], ["fog", 0.14], ["wind", 0.12], ["rain", 0.06]],
];

function rollKind(seasonIdx) {
  const table = SEASON_TABLE[seasonIdx] || SEASON_TABLE[0];
  let r = Math.random();
  for (const [kind, p] of table) {
    r -= p;
    if (r <= 0) return kind;
  }
  return table[table.length - 1][0];
}

function initWeather(game) {
  game.weather = { kind: "clear", daysLeft: 3 };
}

// 현재 날씨의 보정값 묶음. game.weather 가 없는 경우(구 세이브/테스트)에도
// 안전하게 맑음으로 취급한다 — 호출부마다 null 검사를 흩뿌리지 않기 위함.
function current(game) {
  const w = game && game.weather;
  return WEATHER[(w && w.kind) || "clear"] || WEATHER.clear;
}

// 하루에 한 번 호출. 남은 일수를 깎고 0이 되면 다음 기상을 뽑는다.
// 같은 날씨가 연달아 나오면 "지속"으로 처리해 전령이 도배되지 않게 한다.
function dailyWeatherTick(game, seasonIdx, pushEvent) {
  if (!game.weather) initWeather(game);
  const w = game.weather;
  w.daysLeft -= 1;
  if (w.daysLeft > 0) return;
  const prev = w.kind;
  w.kind = rollKind(seasonIdx);
  w.daysLeft = 2 + ((Math.random() * 4) | 0); // 2~5일
  if (w.kind !== prev && typeof pushEvent === "function") {
    const def = WEATHER[w.kind];
    pushEvent(`${def.icon} ${def.name} — ${def.desc}`);
  }
}

function weatherView(game) {
  const def = current(game);
  return {
    kind: def.id, name: def.name, icon: def.icon, desc: def.desc,
    daysLeft: game.weather ? game.weather.daysLeft : 0,
    moveMul: def.moveMul, visionMul: def.visionMul,
    supplyMul: def.supplyMul, foodMul: def.foodMul,
    fireMul: def.fireMul, ambushMul: def.ambushMul,
  };
}

module.exports = { WEATHER, initWeather, current, dailyWeatherTick, weatherView };
