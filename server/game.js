"use strict";

const { generateMap, tileAt } = require("./map");
const { findPath } = require("./pathfinding");
const { resolveBattle, tileFootprint } = require("./combat");
const spaceMod = require("./space");
const { traceSupply } = require("./supply");
const empireMod = require("./empire");
const policyMod = require("./policy");
const weatherMod = require("./weather");
const diploMod = require("./diplomacy");
const stratMod = require("./stratagem");
const formMod = require("./formation");
const battleMod = require("./battle");
const physics = require("./physics");
const rangedMod = require("./ranged");
const valorMod = require("./valor");
const tactics = require("./tactics");
const condMod = require("./conditions");
const fireMod = require("./fire");

const SEC_PER_DAY = 60;

function makeArmy({ id, ownerId, x, y, strength, type, name }) {
  return {
    id, ownerId, x, y,
    type: type || "infantry",
    name: name || "부대",
    strength: strength || 3000,
    maxStrength: strength || 3000,
    morale: 90, fatigue: 0, training: 65,
    supplyDays: 18, maxSupplyDays: 28,
    state: "defend", fortLevel: 0, fortBuildProgress: 0,
    // 진형과 방향 (2026-12 전투 개편). facing 은 라디안, 0 = 동쪽.
    formation: "eorin", facing: 0, formingUntil: 0,
    target: null, path: [], moveProgress: 0,
    visionBase: 7, alive: true,
    ammo: 100,          // 화살통 % (궁병·노병만 쓴다)
    // 계략 재사용 대기 (sim sec). 0 = 언제든 사용 가능.
    stratCdUntil: 0,
    lastSupplyState: { connected: true, interdicted: false, length: 0 },
    orderQueue: [],
    policy: { kind: "manual" },
  };
}

// Placement: real Three Kingdoms-era cities at approximate geographic positions.
// Coordinates given on a normalized 200x130 grid then scaled to actual map dimensions.
function defaultCityList(width, height, factions) {
  const SX = width / 200, SY = height / 130;
  const sx = (x) => Math.max(2, Math.min(width - 3, Math.round(x * SX)));
  const sy = (y) => Math.max(2, Math.min(height - 3, Math.round(y * SY)));

  // All cities start neutral; each faction is randomly assigned ONE capital below.
  // [norm_x, norm_y, name]
  const data = [
    // === 중원 (위·핵심) ===
    [85,  35, "낙양"],
    [105, 42, "허창"],
    [115, 22, "업"],

    // === 강남 (오) ===
    [175, 75, "건업"],
    [148, 80, "시상"],
    [142, 65, "합비"],

    // === 북방 변경 ===
    [160, 8,   "북평",  null, false],
    [185, 12,  "양평",  null, false],
    [125, 22,  "평원",  null, false],
    [85,  20,  "진양",  null, false],
    [70,  10,  "안문",  null, false],

    // === 서북 (위·서량) ===
    [25,  28,  "서량",  null, false],
    [40,  32,  "천수",  null, false],
    [55,  35,  "장안",  null, false],
    [70,  40,  "동관",  null, false],

    // === 촉 (서남, 사천 분지) ===
    [50,  55,  "한중",  null, false],
    [35,  62,  "검각",  null, false],
    [20,  72,  "성도",  null, false],
    [40,  82,  "강주",  null, false],
    [55,  78,  "영안",  null, false],

    // === 형주 (중남부) ===
    [85,  52,  "완",    null, false],
    [78,  60,  "신야",  null, false],
    [90,  65,  "양양",  null, false],
    [105, 75,  "강하",  null, false],
    [98,  85,  "강릉",  null, false],

    // === 동부 (서주·회남) ===
    [128, 45,  "서주",  null, false],
    [120, 50,  "소패",  null, false],
    [130, 60,  "수춘",  null, false],

    // === 남방 (장사·교주) ===
    [85,  100, "무릉",  null, false],
    [108, 110, "장사",  null, false],
    [120, 122, "계양",  null, false],

    // === 추가: 위·중원 (조조 세력 주변) ===
    [98,  38, "진류",  null, false],   // 조조 거병지
    [105, 36, "견성",  null, false],   // 동군 거점
    [113, 32, "복양",  null, false],   // 동
    [118, 44, "정도",  null, false],   // 산동 서
    [102, 55, "여남",  null, false],   // 회수 북
    [122, 50, "초",    null, false],   // 패국

    // === 추가: 청주·산동 ===
    [125, 32, "임치",  null, false],   // 청주 치소
    [135, 28, "북해",  null, false],
    [148, 30, "동래",  null, false],   // 산동 반도
    [138, 36, "낭야",  null, false],

    // === 추가: 회남·강회 ===
    [150, 52, "광릉",  null, false],   // 양주 북
    [138, 72, "여강",  null, false],

    // === 추가: 기주·옹량 ===
    [105, 25, "한단",  null, false],   // 기주
    [38,  25, "안정",  null, false],   // 옹주
    [15,  22, "무위",  null, false],   // 양주 서량
    [70,  50, "함곡",  null, false],   // 함곡관

    // === 추가: 익주(촉) ===
    [42,  65, "가맹",  null, false],   // 검각 옆
    [48,  70, "자동",  null, false],
    [60,  75, "부릉",  null, false],
    [15, 100, "운남",  null, false],   // 남중 변경
    [25,  92, "남중",  null, false],

    // === 추가: 형주 ===
    [85,  78, "방릉",  null, false],
    [75,  95, "영릉",  null, false],
    [115, 85, "무창",  null, false],   // 강하 동

    // === 추가: 오·강남 ===
    [185, 95, "회계",  null, false],   // 강동 본거지
    [180, 88, "오군",  null, false],
    [165, 85, "단양",  null, false],
    [140, 95, "예장",  null, false],   // 강서
    [150, 125, "교지", null, false],   // 영남 변경

    // === 추가: 빈 지역 채우기 (2026-05) — 북변·동해·서북·남령 ===
    [42,  13, "삭방",  null, false],   // 朔方 북변
    [95,  12, "상곡",  null, false],   // 上谷 유주 북부
    [140, 14, "어양",  null, false],   // 漁陽 유주
    [55,  22, "상당",  null, false],   // 上黨 병주 동남
    [165, 22, "요동",  null, false],   // 遼東 동북
    [10,  35, "돈황",  null, false],   // 敦煌 서북
    [22,  45, "농서",  null, false],   // 隴西
    [165, 52, "회음",  null, false],   // 淮陰
    [195, 50, "동해",  null, false],   // 東海 동해안
    [70,  82, "신릉",  null, false],   // 信陵
    [125, 100, "임상", null, false],   // 臨湘 — 장사 권역
    [165, 118, "광주", null, false],   // 廣州
    [190, 118, "합포", null, false],   // 合浦
    [25,  110, "건녕", null, false],   // 建寧 — 남중 변경
  ];

  // Strip any legacy owner/capital flags from row tuples — every city starts neutral.
  const cities = data.map(([x, y, name]) => ({
    x: sx(x),
    y: sy(y),
    ownerId: null,
    name,
    isCapital: false,
  }));

  // 2026-05 grand update: the map is now ×5 area, so the historical city set
  // leaves big empty stretches. Sprinkle procedural minor settlements (향/촌)
  // between them — small neutral towns that give expansion targets, supply
  // stops, and road-graph density. Deterministic-ish placement: jittered grid,
  // skip spots too close to an existing city.
  const MINOR_NAMES = [
    "평향", "녹문", "백수", "송양", "곡부", "임평", "오창", "낙평",
    "신정", "고당", "역양", "무양", "섭현", "노양", "기춘", "환릉",
    "양무", "내황", "안풍", "서평", "신채", "회릉", "용항", "당양",
    "이릉", "자귀", "임저", "맥성", "한진", "화용", "공안", "유강",
    "췌향", "백제", "낭중", "광한", "면죽", "낙현", "비현", "강양",
  ];
  let nameIdx = 0;
  const GRID = 14; // normalized-units grid pitch between candidate spots
  for (let gy = 10; gy < 125 && nameIdx < MINOR_NAMES.length; gy += GRID) {
    for (let gx = 8; gx < 195 && nameIdx < MINOR_NAMES.length; gx += GRID) {
      // Jitter inside the cell, deterministic per cell so reloads agree.
      const jx = gx + ((gx * 7 + gy * 13) % 9) - 4;
      const jy = gy + ((gx * 11 + gy * 5) % 9) - 4;
      const px = sx(jx), py = sy(jy);
      // Keep distance from real cities (in actual tiles, scaled).
      const minSep = Math.min(width, height) * 0.055;
      let tooClose = false;
      for (const c of cities) {
        if (Math.hypot(c.x - px, c.y - py) < minSep) { tooClose = true; break; }
      }
      if (tooClose) continue;
      // ~55% of candidate spots get a village (deterministic hash).
      if (((gx * 31 + gy * 17) % 100) < 45) continue;
      cities.push({ x: px, y: py, ownerId: null, name: MINOR_NAMES[nameIdx++], isCapital: false, minor: true });
    }
  }
  return cities;
}

// Pick n cities from the list that are pairwise at least minDist tiles apart.
// Falls back to filling with the closest-allowed if the spacing constraint can't be met.
function pickRandomCapitals(cityList, n, minDist) {
  const shuffled = cityList.slice().sort(() => Math.random() - 0.5);
  const picked = [];
  for (const c of shuffled) {
    if (picked.length >= n) break;
    let ok = true;
    for (const p of picked) {
      if (Math.hypot(p.x - c.x, p.y - c.y) < minDist) { ok = false; break; }
    }
    if (ok) picked.push(c);
  }
  if (picked.length < n) {
    for (const c of shuffled) {
      if (picked.includes(c)) continue;
      picked.push(c);
      if (picked.length >= n) break;
    }
  }
  return picked;
}

function createGame({ width, height, factions, botDifficulty, mode, deploy }) {
  const diff = ["easy", "normal", "hard", "brutal"].includes(botDifficulty) ? botDifficulty : "normal";
  // 전투 모드(會戰): 1대1, 작은 전장, 내정·외교 없음. 규칙 분기는 game.battle 로.
  const battle = mode === "battle";
  let cityList, map;
  if (battle) {
    const bf = battleMod.generateBattlefield(width, height, (Date.now() ^ Math.floor(Math.random() * 1e9)) >>> 0);
    map = bf.map;
    const order = Math.random() < 0.5 ? [0, 1] : [1, 0]; // 동/서 진영은 무작위
    cityList = [];
    factions.slice(0, 2).forEach((f, i) => {
      const c = bf.sites.camps[order[i]];
      f.home = { x: c.x, y: c.y };
      cityList.push({ x: c.x, y: c.y, ownerId: f.id, name: f.name + " 본영", isCapital: true });
    });
    for (const v of bf.sites.villages) {
      cityList.push({ x: v.x, y: v.y, ownerId: null, name: v.name, isCapital: false, minor: true });
    }
  } else {
    // Pre-compute city list (all neutral), then randomly assign one capital per faction.
    cityList = defaultCityList(width, height, factions);
    // Pick min-distance proportional to map size so 5 factions still fit.
    const mapDiag = Math.hypot(width, height);
    const minSep = Math.max(40, Math.floor(mapDiag / Math.max(2, factions.length + 0.5)));
    // Capitals only land on real historical cities — never procedural villages.
    const capitals = pickRandomCapitals(cityList.filter((c) => !c.minor), factions.length, minSep);
    factions.forEach((f, i) => {
      const c = capitals[i];
      if (!c) return;
      c.ownerId = f.id;
      c.isCapital = true;
      f.home = { x: c.x, y: c.y };
    });

    factions._cityList = cityList;
    map = generateMap(width, height, 42 + (Date.now() & 0xff), factions);
    delete factions._cityList;
  }

  const cities = cityList.map((c, i) =>
    empireMod.makeCity({ id: "c" + i, ownerId: c.ownerId, x: c.x, y: c.y, name: c.name, isCapital: c.isCapital, minor: c.minor })
  );

  // Empire pools per faction.
  const empires = {};
  for (const f of factions) {
    empires[f.id] = empireMod.makeEmpire(f.id, { bot: !!f.isBot, difficulty: diff });
  }

  // Supply nodes: every owned city.
  const supplyNodes = cities.filter((c) => c.ownerId).map((c) => ({ x: c.x, y: c.y, ownerId: c.ownerId, fromCity: c.id }));

  // Starting armies: each faction gets 1 small standing army at capital.
  const armies = [];
  let armyIdCounter = 1;
  function newId() { return "a" + (armyIdCounter++); }

  // Bot armies scale with difficulty so harder AIs feel pressure faster.
  const BOT_TROOP_MULT = { easy: 0.85, normal: 1.0, hard: 1.6, brutal: 2.4 };
  if (battle) {
    // 전투 모드: 양측이 같은 편제(중군·선봉·좌우군·양익 기병)로 시작한다.
    const taken = new Set();
    for (const f of factions) {
      const cap = cities.find((c) => c.ownerId === f.id && c.isCapital);
      if (!cap) continue;
      const dir = cap.x < width / 2 ? 1 : -1; // 적 방향
      const mult = f.isBot ? (battleMod.BOT_TROOP_MULT[diff] || 1.0) : 1.0;
      for (const r of battleMod.ROSTER) {
        const pos = r.camp
          ? { x: cap.x, y: cap.y }
          : battleMod.findOpenTile(map, cap.x + r.dx * dir, cap.y + r.dy * dir, taken);
        const a = makeArmy({
          id: newId(), ownerId: f.id, x: pos.x, y: pos.y,
          strength: Math.round(r.strength * mult), type: r.type, name: r.name,
        });
        a.supplyDays = 11; a.maxSupplyDays = 15;       // 짧은 회전 — 보급이 빨리 문제 된다
        a.visionBase = r.type === "cavalry" ? 17 : 13;   // 기병은 척후를 겸한다
        a.facing = dir > 0 ? 0 : Math.PI;
        a.formation = r.camp ? "bangwon" : "eorin";
        a.battleRole = r.role;
        if (r.camp) { a.state = "fortified"; a.fortLevel = 1; }
        armies.push(a);
      }
      // 내정이 없다: 군자금(계략·척후용)만 고정 지급, 자동화는 전부 끈다.
      const emp = empires[f.id];
      emp.gold = 500; emp.autoDelegate = false; emp.autoForm = false; emp.autoInternal = false;
    }
  } else {
    for (const f of factions) {
      const cap = cities.find((c) => c.ownerId === f.id && c.isCapital);
      if (!cap) continue;
      const mult = f.isBot ? (BOT_TROOP_MULT[diff] || 1.0) : 1.0;
      const baseStr = Math.round(3500 * mult);
      armies.push(Object.assign(
        makeArmy({ id: newId(), ownerId: f.id, x: cap.x, y: cap.y, strength: baseStr, type: "infantry", name: cap.name + " 수비대" }),
        { state: "fortified", fortLevel: 1 }
      ));
    }
  }

  const game = {
    map, factions, supplyNodes, armies, spies: [], events: [],
    simTime: 0, speed: battle ? 2 : 10, day: 1, won: null,
    eliminated: {}, // factionId → simTime when their last city fell
    cities, empires,
    botDifficulty: diff,
    // 전투 모드 플래그와 템포: 교전 사상 속도 ×3 (한 판이 수 분 안에 결판나게).
    battle, mode: battle ? "battle" : "campaign",
    combatRateMul: battle ? 3 : 1,
  };

  // 날씨 / 외교 / 계략 초기화.
  weatherMod.initWeather(game);
  diploMod.initDiplo(game);
  stratMod.initStratagems(game);

  // 적대 판정의 단일 창구. 전투·점령·보급차단·AI 표적 선정이 전부 이걸 거친다.
  // 중립(ownerId null) 도시는 누구에게나 적대로 남는다 — 외교 대상이 아니다.
  game.isHostile = function (a, b) {
    if (a === b) return false;
    if (!a || !b) return true;
    return !diploMod.areFriendly(game, a, b);
  };

  // O(1) city-by-coordinate lookup. City positions never change, only owners —
  // callers must still check .ownerId themselves. Replaces dozens of
  // "for (const c of game.cities) if (c.x === a.x && ...)" linear scans that
  // multiplied badly on the ×5 map (armies × cities per tick).
  game._cityByCoord = new Map();
  for (const c of cities) game._cityByCoord.set(c.y * width + c.x, c);
  game.cityAt = (x, y) => game._cityByCoord.get(y * width + x) || null;

  // Precompute the Voronoi territory map during loading rather than lazily in
  // the first snapshot — on 500k tiles the brute-force pass takes ~400ms and
  // would otherwise stall the first game tick.
  ensureVoronoi(game);

  // 장수 시스템: shared pool, 4 starting generals per faction; initial capital
  // guard armies get a commander immediately.
  empireMod.initGenerals(game);
  if (battle) {
    // 모든 부대에 장수가 붙도록 인재풀을 부대 수만큼 채운다.
    for (const f of factions) {
      let have = game.generals.filter((g) => g.ownerId === f.id).length;
      for (const g of game.generals) {
        if (have >= battleMod.ROSTER.length) break;
        if (!g.ownerId) { g.ownerId = f.id; have++; }
      }
    }
    pushEvent(game, null, "전투 개시 — 적 본영을 함락하거나 적군을 전멸시켜라");
  }
  for (const a of armies) {
    empireMod.assignGeneral(game, a, battle && a.battleRole !== "guard" ? "attack" : "guard");
  }

  if (battle && Math.random() < 0.5) armies.reverse();      // 같은 순간에 어느 편을 먼저 셈할지는 판마다 제비로 정한다
  if (battle) tactics.init(game, !!deploy);

  game.tick = function (realMs) {
    if (game.won) return;
    if (tactics.deploying(game)) { tactics.stepDeploy(game, realMs); return; }
    const dt = (realMs / 1000) * game.speed;
    if (dt <= 0) return;
    game.simTime += dt;
    const newDay = 1 + Math.floor(game.simTime / SEC_PER_DAY);
    const daysCrossed = newDay - game.day;
    game.day = newDay;

    policyMod.processArmyPolicies(game);
    stepArmies(game, dt);
    if (game.battle) { if (game.phase !== "deploy") spaceMod.step(game, dt, (a) => { const p = findPath(game.map, { x: a.x, y: a.y }, a.path[a.path.length - 1]); if (p) a.path = p; }); physics.trackSpeed(game, dt); tactics.step(game, dt, applyArmyDamage); }
    stepSupply(game);
    stepCombat(game, dt);
    rangedMod.stepRanged(game, dt, { applyDamage: applyArmyDamage, pushEvent, stepFacing: formMod.stepFacing });
    for (const a of game.armies) if (a.alive && a._underFireT === game.simTime) collapseCheck(game, a);
    stepSpies(game, dt);
    // 매복은 전투 직후에 판정한다 — 적이 막 진입한 타일에서 터져야 자연스럽다.
    stratMod.stepAmbushes(game, dt);
    // 전투 모드는 하루(60초)가 길다 — 봇 진형 판단을 10초마다 돌린다.
    if (game.battle && game.simTime - (game._autoFormT || 0) >= 10) {
      game._autoFormT = game.simTime;
      formMod.autoFormationTurn(game);
    }
    if (!game.battle) {
      empireMod.advanceBuildQueues(game, dt);
      // Continuous income/upkeep — credits gold/food/manpower proportionally per tick so
      // the HUD ticks up smoothly instead of jumping only at day boundaries.
      empireMod.stepEmpireEconomy(game, dt);
    }

    // Run daily logic once per day crossed (catches huge speed jumps).
    for (let d = 0; d < daysCrossed; d++) {
      // 날씨가 먼저다 — 오늘의 보급 소모/식량 생산이 이 결과를 읽는다.
      weatherMod.dailyWeatherTick(game, empireMod.seasonOf(game.day).idx,
        (text) => pushEvent(game, null, text));
      if (!game.battle) diploMod.dailyDiploTick(game);
      // AI/위임 부대 자동 진형 선택 (행군→장사진, 수비→방원진, 공세→어린/학익).
      formMod.autoFormationTurn(game);
      stepDailyTick(game);
      // 전투 모드엔 내정이 없다 — 징병·건설·민병·자동 합병 전부 건너뛴다.
      if (!game.battle) empireMod.dailyEmpireTick(game);
      empireMod.updateSiegeStatus(game);
      if (game.battle) continue;
      // Consolidation pass: small adjacent friendly armies of the same role
      // merge into the largest neighbor. Cuts army count → fewer per-tick
      // pathfinding/supply/policy passes → faster sim, also makes delegated
      // shards into something that can actually take a city.
      empireMod.autoMergeStep(game);
      // Threatened capitals rally free militia (500 inf, max once per 5 days
      // per capital). Defensive reward — gives a turtling/losing player a
      // concrete reactive buff so they can survive a siege long enough for
      // the besieger's supply to break.
      empireMod.capitalMilitiaTick(game);
    }

    empireMod.processCaptures(game, dt);
    checkWinCondition(game);
    if (game.events.length > 200) game.events = game.events.slice(-150);
  };

  game.setSpeed = function (s) { game.speed = s; };

  game._sentTilesTo = new Set();
  // 플레이어별 "마지막으로 보낸 것" 캐시. 델타 전송의 기준점이다.
  game._wire = new Map();

  // viewFor 는 이제 전체 스냅샷이 아니라 델타를 돌려준다. 첫 호출(또는 재접속·
  // 주기적 키프레임)에서만 full 스냅샷을 보낸다. 자세한 규칙은 diffView 주석 참고.
  // plain: 끝부분만 보내는 형식(pathD·trailD·시야 XOR)을 모르는 옛 화면에게 보낼 때
  game.viewFor = function (playerId, plain) {
    const sentTiles = game._sentTilesTo.has(playerId);
    const view = buildView(game, playerId, !sentTiles);
    if (!sentTiles) game._sentTilesTo.add(playerId);
    return diffView(game, playerId, view, !sentTiles, plain);
  };

  // 재접속 시 클라이언트 캐시가 비어 있으므로 델타 기준점도 함께 버린다.
  game.resetWireFor = function (playerId) {
    game._wire.delete(playerId);
    game._sentTilesTo.delete(playerId);
  };

  return game;
}

// --- Armies ---

// (x,y) 로 들어서면 교전 중인 아군과 대열이 겹치는가 (전투 모드 전용).
function crowdedByFriend(game, a, x, y) {
  for (const b of game.armies) {
    if (b === a || !b.alive || b.ownerId !== a.ownerId || b.state === "retreat") continue;
    if (b.path && b.path.length && !(b._lastCombatT != null && game.simTime - b._lastCombatT < 1.5) && !(b._heldT != null && game.simTime - b._heldT < 1)) continue;
    const o = spaceMod.overlap(game, a, x, y, b, b.x, b.y);
    if (o > 0.3 && o >= spaceMod.overlap(game, a, a.x, a.y, b, b.x, b.y)) return true;
  }
  return false;
}
// 목표에서 멀어지지 않으면서 비어 있는 옆 칸으로 한 걸음 — 포위로 이어진다.
function widenLine(game, a) {
  if (a._widenT != null && game.simTime - a._widenT < 1.2) return;
  a._widenT = game.simTime;
  // 앞이 아군으로 막혔으면 적의 옆으로 돌아 빈 면에 붙는다.
  const aim = a.path[a.path.length - 1];
  const foe = game.armies.filter((b) => b.alive && game.isHostile(a.ownerId, b.ownerId) && Math.hypot(b.x - aim.x, b.y - aim.y) < 4)
    .sort((p, q) => Math.hypot(p.x - aim.x, p.y - aim.y) - Math.hypot(q.x - aim.x, q.y - aim.y))[0];
  if (foe && !(a._flankT != null && game.simTime - a._flankT < 6)) {
    a._flankT = game.simTime;
    const R = physics.touchDist(game, a, foe) + 0.8, th = Math.atan2(a.y - foe.y, a.x - foe.x), us = game.armies.filter((b) => b !== a && b.alive && b.ownerId === a.ownerId && b.state !== "retreat");
    for (const da of [0.4, 0.7, 1, 1.3, 1.6, 2, 2.4].flatMap((d) => (a._flankS === -1 ? [-d, d] : [d, -d]))) {
      const x = Math.round(foe.x + Math.cos(th + da) * R), y = Math.round(foe.y + Math.sin(th + da) * R), t = tileAt(game.map, x, y);
      if (!t || !(t.moveCost < 4) || us.some((b) => { const p = b._flank && b.path && b.path.length ? b._flank : b; return spaceMod.overlap(game, a, x, y, b, p.x, p.y) > 0.6; })) continue;
      const go = findPath(game.map, { x: a.x, y: a.y }, { x, y }, { avoid: us.concat(foe).filter((b) => Math.hypot(b.x - a.x, b.y - a.y) < 14).map((b) => ({ x: b.x, y: b.y, r: 3, cost: 4 })) }), end = go && findPath(game.map, { x, y }, { x: foe.x, y: foe.y });
      if (!end || go.length > 26) continue;
      a._flank = { x, y }; a._flankS = Math.sign(da); a.path = go.concat(end); a.target = { x: foe.x, y: foe.y };
      return;
    }
  }
  const goal = a.path[a.path.length - 1], cur = Math.hypot(goal.x - a.x, goal.y - a.y);
  let best = null, bestD = cur + 0.5;
  for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
    const x = a.x + dx, y = a.y + dy, t = (dx || dy) && tileAt(game.map, x, y);
    if (!t || !(t.moveCost < 4) || (a._widenX === x && a._widenY === y)) continue;
    const d = Math.hypot(goal.x - x, goal.y - y);
    if (d < bestD && !crowdedByFriend(game, a, x, y)) { best = { x, y }; bestD = d; }
  }
  if (!best) return;
  const rest = findPath(game.map, best, goal);
  if (!rest) return;
  a._widenX = a.x; a._widenY = a.y;              // 바로 되돌아가지 않도록
  a.path = [best, ...rest.filter((q, i) => i > 0 || q.x !== best.x || q.y !== best.y)];
}

function stepArmies(game, dt) {
  const map = game.map;

  // Coordinate occupancy index, kept live as armies move below. Replaces the
  // per-tile-step "scan every army for a blocker" loop (O(moves × armies)).
  const okey = (x, y) => y * 100000 + x;
  const occ = new Map();
  for (const b of game.armies) {
    if (!b.alive) continue;
    const k = okey(b.x, b.y);
    let arr = occ.get(k);
    if (!arr) { arr = []; occ.set(k, arr); }
    arr.push(b);
  }
  // 우방 부대는 길을 막지 않는다 — 휴전/동맹 중인 세력의 군대와는 스쳐 지나간다.
  const enemyOnTile = (x, y, ownerId) => {
    const arr = occ.get(okey(x, y));
    if (!arr) return null;
    for (const b of arr) if (b.alive && game.isHostile(ownerId, b.ownerId)) return b;
    return null;
  };
  const occMove = (a, ox, oy) => {
    const arr = occ.get(okey(ox, oy));
    if (arr) { const idx = arr.indexOf(a); if (idx >= 0) arr.splice(idx, 1); }
    const k = okey(a.x, a.y);
    let arr2 = occ.get(k);
    if (!arr2) { arr2 = []; occ.set(k, arr2); }
    arr2.push(a);
  };

  // 이동 지능화 (2026-05): periodic march-time tactical check for delegated
  // armies. Scans a small window around the army (not the whole army list):
  //   - superior enemy ahead (>1.6× our strength) → reroute path AROUND them
  //     using the pathfinder's avoid-zone support
  //   - weak enemy nearby (<0.6×) while we're an expand/conquer army → snap
  //     opportunistic attack instead of letting them slip past
  const NAV_CHECK_INTERVAL = 5; // sim sec
  function navCheck(a) {
    if (game.simTime - (a._navT || -99) < NAV_CHECK_INTERVAL) return;
    a._navT = game.simTime;
    if (!a.path || a.path.length < 4) return;
    if (a.state === "retreat") return;
    const polKind = a.policy?.kind || "manual";
    // Scan an 11×11 window for the strongest enemy presence.
    let threat = null, prey = null;
    for (let dy = -5; dy <= 5; dy++) {
      for (let dx = -5; dx <= 5; dx++) {
        const arr = occ.get(okey(a.x + dx, a.y + dy));
        if (!arr) continue;
        for (const b of arr) {
          if (!b.alive || !game.isHostile(a.ownerId, b.ownerId)) continue;
          if (b.strength > a.strength * 1.6 && (!threat || b.strength > threat.strength)) threat = b;
          if (b.strength < a.strength * 0.6 && (!prey || b.strength > prey.strength)) prey = b;
        }
      }
    }
    // Opportunistic strike: only for delegated offensive armies, and only if
    // the prey is roughly on our way (within 4 tiles) — don't chase across the map.
    if (prey && (polKind === "expand" || polKind === "conquer")
        && Math.max(Math.abs(prey.x - a.x), Math.abs(prey.y - a.y)) <= 4
        && !(a._lastCombatT && game.simTime - a._lastCombatT < 6)) {
      const p = findPath(map, { x: a.x, y: a.y }, { x: prey.x, y: prey.y });
      if (p && p.length > 0) {
        a.path = p; a.target = { x: prey.x, y: prey.y };
        a.state = "attack"; a.moveProgress = 0;
        return;
      }
    }
    // Threat evasion: keep the same destination but route around the blob.
    // Manual armies are exempt — the player's click is law. Skip when the
    // destination is continental-distance away: a full re-A* across 300+
    // tiles per threatened army caused visible tick spikes; long-haul routes
    // get re-planned by the policy layer anyway.
    if (threat && polKind !== "manual" && a.state === "march") {
      const dest = a.path[a.path.length - 1];
      const destD = Math.max(Math.abs(dest.x - a.x), Math.abs(dest.y - a.y));
      if (destD <= 120) {
        const detour = findPath(map, { x: a.x, y: a.y }, dest, {
          avoid: [{ x: threat.x, y: threat.y, r: 6, cost: 12 }],
        });
        if (detour && detour.length > 0) { a.path = detour; a.moveProgress = 0; }
      }
    }
  }

  for (const a of game.armies) {
    if (!a.alive) continue;

    if (a.state === "build") {
      // 전투 모드에서는 "진 치기"가 전술 행동이다 — 하루 반이 아니라 반나절 남짓.
      a.fortBuildProgress += dt / (SEC_PER_DAY * (game.battle ? 0.6 : 1.5));
      if (a.fortBuildProgress >= 1) {
        a.fortBuildProgress = 0;
        a.fortLevel = Math.min(3, a.fortLevel + 1);
        a.state = "fortified";
        if (!game.supplyNodes.find((n) => n.x === a.x && n.y === a.y && n.ownerId === a.ownerId)) {
          game.supplyNodes.push({ x: a.x, y: a.y, ownerId: a.ownerId, fromArmy: a.id });
        }
        pushEvent(game, a.ownerId, `${a.name} 보루 ${a.fortLevel}단계 완성`);
      }
      continue;
    }

    if (a.state === "march" || a.state === "attack" || a.state === "retreat") {
      if (!a.path || a.path.length === 0) {
        if (a.state === "march" || (game.battle && a.state === "retreat")) a.state = "defend";
        continue;
      }
      navCheck(a);
      if (game.battle && tactics.frozen(game, a)) continue;
      if (rangedMod.holdsPosition(game, a)) continue;      // 사거리 확보 — 멈춰서 쏜다
      let remaining = dt;
      // Safety bound on tiles-per-tick. At high speed (e.g. 200×) a tick covers ~20 sim
      // seconds, which can be many tiles for a fast cavalry on roads — keep this generous.
      let safety = 64;
      while (remaining > 0 && safety-- > 0 && a.path.length > 0) {
        const next = a.path[0];
        const t = tileAt(map, next.x, next.y);
        if (!t) { a.path.shift(); continue; }

        // Tile-blocking: enemy on next tile blocks advance, force engagement from current tile.
        if (enemyOnTile(next.x, next.y, a.ownerId)) {
          a.moveProgress = 0;
          if (a.state === "march") a.state = "attack";
          break;
        }

        if (game.fire && fireMod.blocks(game, a, next.x, next.y, remaining)) { a.moveProgress = 0; break; }
        // 전투 모드: 전열이 맞닿으면 그 선에서 싸운다. 적진 속으로 걸어 들어가 겹치지 않는다.
        if (game.battle && a.state === "attack" && a._contactT != null && game.simTime - a._contactT < 0.6
            && Math.hypot(next.x - a._contactX, next.y - a._contactY) < Math.hypot(a.x - a._contactX, a.y - a._contactY)) {
          a.moveProgress = 0;
          break;
        }
        // 싸우는 아군 등 뒤로 포개 들어가지 않는다 — 옆으로 돌아 전열을 넓히거나, 예비대로 기다린다.
        if (game.battle) {
          const g = spaceMod.gate(game, a, next);
          if (g !== "go") {
            a.moveProgress = 0; a._heldT = game.simTime;
            if (g === "side") widenLine(game, a);
            else if (g === "stop") a.path = [];
            else if (g === "round") spaceMod.detour(game, a);
            else if ((a._waitS = (a._waitS || 0) + remaining) > 20) { a._waitS = 0; a._passUntil = game.simTime + 4; }      // 서로 기다리다 굳지 않게
            break;
          }
          a._waitS = 0;
        }

        const sizePenalty = 1 + Math.log10(Math.max(100, a.strength) / 1000) * 0.25;
        // Cavalry mobility ↑: 0.65 → 0.50 (50% faster than infantry instead of 35%).
        // Tournament data showed cavalry was border-line vs. its 3.4× gold cost;
        // the mobility edge now meaningfully cuts march+pursuit time, making the
        // gold premium worth paying for shock/conquer roles.
        const cavBonus = (a.type === "cavalry" ? 0.50 : 1.0) * (valorMod.isCharging(game, a) ? 0.72 : 1) * (game.battle ? tactics.slowMul(game, a) : 1);
        const stateMod = a.state === "retreat" ? 0.8 : 1.0;
        const fatigueDrag = 1 + (a.fatigue / 100) * 0.4;
        const supplyDrag = a.supplyDays < 0 ? 1.5 : 1.0;
        // 2026-05 grand update: base march 20 → 30 tiles/day. The map is ×5
        // area (~2.24× linear), so without a speed bump every campaign would
        // take 2.24× longer and starve armies en route. 1.5× speed nets out
        // to ~1.5× supply cost per campaign — longer logistics matter, but
        // crossing the map is still feasible.
        // 지력 높은 장수는 행군 효율 ↑ (병참·행군 계획). int 60 기준 ±0.2%/점.
        const genMarch = a._gen ? Math.max(0.85, 1 - (a._gen.int - 60) * 0.002) : 1.0;
        // 겨울 행군은 느리다 (진창·눈). 오늘의 날씨가 그 위에 한 번 더 곱해진다 —
        // 겨울(0.82)에 폭풍우(0.62)가 겹치면 행군 속도가 절반으로 떨어진다.
        const seasonMove = empireMod.seasonOf(game.day).moveMul;
        const weatherMove = weatherMod.current(game).moveMul;
        // 진형 보정: 장사진(종대) ×1.3, 방원진 ×0.68. 재정렬 중엔 ×0.6.
        const formMove = formMod.moveMulOf(a, game.simTime);
        const tilePerDay = 30 * seasonMove * weatherMove * formMove / (t.moveCost * sizePenalty * cavBonus * stateMod * fatigueDrag * supplyDrag * genMarch);
        // 전장에서는 한 걸음의 실제 길이(대각선·오르내린 높이)만큼 시간이 걸린다.
        const stepLen = map.elev ? physics.stepEffort(map, a.x, a.y, next.x, next.y, t.moveCost) / t.moveCost : 1;
        const tileSec = SEC_PER_DAY * stepLen / Math.max(0.001, tilePerDay);

        const need = (1 - a.moveProgress) * tileSec;
        if (remaining >= need) {
          // Push old position to trail.
          if (!a.trail) a.trail = [];
          a.trail.unshift({ x: a.x, y: a.y });
          const trailCap = Math.max(3, Math.ceil(tileFootprint(a.strength) * 5));
          if (a.trail.length > trailCap) a.trail.length = trailCap;

          a.moveProgress = 0;
          const prevX = a.x, prevY = a.y;
          a.x = next.x; a.y = next.y;
          // 행군 방향 = 부대의 정면. 교전 중 회전은 stepCombat 쪽이 맡는다.
          if (a.x !== prevX || a.y !== prevY) a.facing = Math.atan2(a.y - prevY, a.x - prevX);
          occMove(a, prevX, prevY);
          a.path.shift();
          remaining -= need;
          // 2026-05 fifth pass: march fatigue 0.4+sp*0.2 → 0.22+sp*0.12 (~45% less).
          a.fatigue = Math.min(100, a.fatigue + (0.22 + sizePenalty * 0.12) * need / SEC_PER_DAY * 24);
        } else {
          a.moveProgress += remaining / tileSec;
          a.fatigue = Math.min(100, a.fatigue + (0.22 + sizePenalty * 0.12) * remaining / SEC_PER_DAY * 24);
          remaining = 0;
        }
      }
      if (a.path.length === 0) {
        if (a.state === "attack" || a.state === "march" || a.state === "retreat") {
          // If we just landed on a non-friendly city (active siege), keep "attack"
          // so combat resolution and the AI scheduler treat us as committed rather
          // than idle. Otherwise drop to defend.
          const cityHere = game.cityAt(a.x, a.y);
          a.state = (cityHere && cityHere.ownerId !== a.ownerId) ? "attack" : "defend";
        }
      }
      continue;
    }

    // Resting/defending: recover fatigue. 2026-05 fifth pass: defend/fortified
    // recovery 1.6 → 3.0 (almost double), idle elsewhere 0.4 → 0.8. Garrison
    // refreshes in ~1.5 sim-days instead of 2.5.
    const rest = a.state === "defend" || a.state === "fortified" ? 3.0 : 0.8;
    a.fatigue = Math.max(0, a.fatigue - rest * dt / SEC_PER_DAY * 24);
  }
}

// --- Combat ---

function distance(a, b) {
  return Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
}
function engagementDistance(a, b) {
  const ra = tileFootprint(a.strength), rb = tileFootprint(b.strength);
  return Math.max(1, Math.ceil(ra + rb - 0.5));
}

// Spatial hash grid for army proximity queries. Rebuilt once per combat step;
// cell size 16 tiles. Replaces the O(n²) all-pairs scan in stepCombat, which
// at 600+ armies on the ×5 map burned ~180k distance checks per tick.
const GRID_CELL = 16;
function buildArmyGrid(armies, w) {
  const grid = new Map();
  for (let i = 0; i < armies.length; i++) {
    const a = armies[i];
    const key = Math.floor(a.x / GRID_CELL) + 4096 * Math.floor(a.y / GRID_CELL);
    let cell = grid.get(key);
    if (!cell) { cell = []; grid.set(key, cell); }
    cell.push(i);
  }
  return grid;
}

// 사기 붕괴 → 패주, 병력 0 → 전멸. 백병전과 사격이 같은 규칙을 쓴다.
function collapseCheck(game, u) {
  // Don't rout while still actively engaged unless very low. Threshold 12.
  const refuge = game.battle && game.cityAt(u.x, u.y);
  if (refuge && refuge.ownerId === u.ownerId && u.strength > 0 && u.morale < 12) {
    // 더 물러설 곳이 없는 거점 위에서는 달아나지 않고 끝까지 버틴다.
    u.morale = 12; u.path = [];
    if (u.state === "retreat" || u.state === "march" || u.state === "attack") u.state = "defend";
  }
  if (u.morale < 12 && u.state !== "retreat") {
    u.state = "retreat";
    valorMod.onRout(game, u);
    const ownCities = game.cities.filter((c) => c.ownerId === u.ownerId);
    if (ownCities.length) {
      const nearest = ownCities.reduce((best, c) => {
        const d = Math.max(Math.abs(c.x - u.x), Math.abs(c.y - u.y));
        return d < best.d ? { c, d } : best;
      }, { c: ownCities[0], d: Infinity }).c;
      const path = findPath(game.map, { x: u.x, y: u.y }, { x: nearest.x, y: nearest.y });
      if (path) u.path = path;
    }
    pushEvent(game, u.ownerId, `${u.name} 사기 붕괴! 후퇴`);
  }
  if (u.strength <= 0) {
    u.alive = false;
    u.strength = 0;
    empireMod.releaseGeneral(game, u, true); // 20% chance the general falls
    game.supplyNodes = game.supplyNodes.filter((n) => n.fromArmy !== u.id);
    pushEvent(game, u.ownerId, `${u.name} 전멸`);
  }
}

// 높이까지 넣은 두 지점의 거리. plan = 평면 거리.
function withHeight(game, a, b, plan) {
  const E = game.map.elev; if (!E) return plan;
  const w = game.map.width, dh = E[a.y * w + a.x] - E[b.y * w + b.x];
  return Math.sqrt(plan * plan + dh * dh);
}

const pushHooks = {
  pushEvent: (...q) => pushEvent(...q),
  repath: null,
};
function stepCombat(game, dt) {
  pushHooks.charging = (a) => valorMod.isCharging(game, a);
  pushHooks.repath = (a) => { const p = findPath(game.map, { x: a.x, y: a.y }, a.path[a.path.length - 1]); if (p) a.path = p; };
  game._combatTick = ((game._combatTick || 0) + 1) | 0;
  const armies = game.armies.filter((a) => a.alive);
  const grid = buildArmyGrid(armies, game.map.width);
  // Max footprint determines the largest possible engagement reach this tick.
  let maxFoot = 1;
  for (const a of armies) {
    const f = tileFootprint(a.strength);
    if (f > maxFoot) maxFoot = f;
  }

  // Collect engaged pairs via grid neighborhood query, then count how many
  // distinct enemies press each army (flanking input for resolveBattle).
  const pairs = [];
  const engagedBy = new Map(); // army index → count of enemies engaging it
  for (let i = 0; i < armies.length; i++) {
    const A = armies[i];
    const reach = game.battle ? 16 : Math.ceil(tileFootprint(A.strength) + maxFoot);
    const cx0 = Math.floor((A.x - reach) / GRID_CELL), cx1 = Math.floor((A.x + reach) / GRID_CELL);
    const cy0 = Math.floor((A.y - reach) / GRID_CELL), cy1 = Math.floor((A.y + reach) / GRID_CELL);
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const cell = grid.get(cx + 4096 * cy);
        if (!cell) continue;
        for (const j of cell) {
          if (j <= i) continue; // each pair once
          const B = armies[j];
          // 휴전/동맹 중인 세력끼리는 접촉해도 교전하지 않는다.
          if (!game.isHostile(A.ownerId, B.ownerId)) continue;
          // 전장: 두 대열의 앞줄이 실제로 맞닿아야 싸운다.
          const front = game.battle ? Math.max(1.5, physics.touchDist(game, A, B)) : 0;
          const d = withHeight(game, A, B, front ? Math.hypot(A.x - B.x, A.y - B.y) : distance(A, B));
          const eng = front ? front + 1 : engagementDistance(A, B);
          if (d > eng) continue;
          if (front ? d <= front + 0.3 : d <= Math.max(2, eng - 1)) {      // 전열 접촉
            A._contactT = B._contactT = game.simTime;
            A._contactX = B.x; A._contactY = B.y; B._contactX = A.x; B._contactY = A.y;
          }
          pairs.push([i, j]);
          engagedBy.set(i, (engagedBy.get(i) || 0) + 1);
          engagedBy.set(j, (engagedBy.get(j) || 0) + 1);
        }
      }
    }
  }

  const contacts = game.battle ? physics.stepContacts(game, armies, pairs, dt) : null;
  if (contacts) condMod.stepEnclose(armies, pairs, contacts);
  if (contacts) pairs.forEach(([i, j], n) => { if (contacts[n].t0 === game.simTime) tactics.onContact(game, armies[i], armies[j], applyArmyDamage); });
  let pairNo = -1;
  for (const [i, j] of pairs) {
    pairNo++;
    {
      const A = armies[i], B = armies[j];
      if (!A.alive || !B.alive) continue;

      let attacker = A, defender = B;
      if (B.state === "attack" && A.state !== "attack") { attacker = B; defender = A; }
      else if (A.state === "attack" && B.state !== "attack") { attacker = A; defender = B; }
      else {
        // 양쪽 태세가 같다(맞돌격 또는 조우전): 더 좋은 지형에 선 쪽이 수비.
        // 지형까지 같으면 틱마다 역할을 번갈아 준다 — 배열 순서가 늦은 쪽이 항상
        // 공격자(돌격·공세 보정 독식)가 되던 편향을 없앤다.
        const da = tileAt(game.map, A.x, A.y)?.defenseMod ?? 1;
        const db = tileAt(game.map, B.x, B.y)?.defenseMod ?? 1;
        if (db > da) { attacker = A; defender = B; }
        else if (da > db) { attacker = B; defender = A; }
        else if ((game._combatTick + i + j) & 1) { attacker = A; defender = B; }
        else { attacker = B; defender = A; }
      }

      // Defender on a friendly city tile gets that city's wall fort bonus + heavy
      // home-soil bonuses (resolveBattle reads defenderCity directly for those).
      const cityHere = game.cityAt(defender.x, defender.y);
      const defCity = cityHere && cityHere.ownerId === defender.ownerId ? cityHere : null;
      const cityFort = defCity ? empireMod.cityFortLevel(defCity) : 0;
      const fortBackup = defender.fortLevel;
      defender.fortLevel = Math.max(defender.fortLevel, cityFort);

      // Combat-reality inputs:
      //  - flankers: distinct enemy armies pressing the defender this tick.
      //    2+ attackers from multiple armies = encirclement pressure.
      //  - engagement age: per-army first-contact timestamp drives the charge
      //    phase (fresh shock) vs grind phase (sustained melee).
      const flankers = engagedBy.get(defender === A ? i : j) || 1;
      // 수비 측이 "지금 막" 교전에 들어갔는가 — 급습 판정에 쓴다.
      const defFresh = !defender._engageStartT || (game.simTime - (defender._lastCombatT || 0)) > 10;
      for (const u of [attacker, defender]) {
        if (!u._engageStartT || (game.simTime - (u._lastCombatT || 0)) > 10) {
          u._engageStartT = game.simTime;
        }
      }
      const result = resolveBattle(game.map, attacker, defender, dt, defCity, game, {
        flankers,
        attackerEngageAge: game.simTime - attacker._engageStartT,
        contact: contacts && contacts[pairNo],
      });
      defender.fortLevel = fortBackup;

      // 방향 전환 입력: 양쪽 모두 "가장 강한 상대" 쪽으로 돌아서려 한다.
      // 두 부대가 서로 다른 방향에서 물고 늘어지면 한쪽에는 반드시 측면을 내준다.
      for (const [u, foe] of [[attacker, defender], [defender, attacker]]) {
        if (u._threatTick !== game.simTime || foe.strength > (u._threatStr || 0)) {
          u._threatTick = game.simTime;
          u._threatStr = foe.strength;
          u._threatX = foe.x; u._threatY = foe.y;
          u._threatT = game.simTime;
        }
      }
      // 급습(急襲): 첫 접촉이 측면·배후로 들어왔거나, 숲에서 튀어나왔거나, 행군/축성
      // 중인 부대를 덮쳤다면 — 전열을 갖추기도 전에 맞은 것이다. 사기 충격 + 즉시 피해.
      if (!game.battle && defFresh && result.sector) {          // (전투 모드의 기습은 tactics.js)
        const fromWoods = tileAt(game.map, attacker.x, attacker.y)?.id === "forest";
        const caughtOff = defender.state === "march" || defender.state === "build";
        if (result.sector !== "front" || fromWoods || caughtOff) {
          // 협곡 매복: 산비탈이나 숲에서 골짜기 바닥의 부대를 덮치면 피해가 훨씬 크다.
          const hiTile = tileAt(game.map, attacker.x, attacker.y)?.id;
          const gorgeTrap = game.battle && (fromWoods || hiTile === "mountain" || hiTile === "hill")
            && battleMod.isGorge(game.map, defender.x, defender.y);
          const shock = (result.sector === "rear" ? 14 : result.sector === "flank" ? 10 : 7) + (gorgeTrap ? 8 : 0);
          defender.morale = Math.max(0, defender.morale - shock);
          applyArmyDamage(defender, defender.strength * (gorgeTrap ? 0.06 : 0.02));
          pushEvent(game, defender.ownerId, `${gorgeTrap ? "협곡에서 매복에 걸렸다" : "급습당했다"}! ${defender.name} 사기 -${shock}`);
          pushEvent(game, attacker.ownerId, `${attacker.name} ${gorgeTrap ? "협곡 매복 — " : ""}급습 성공!`);
          valorMod.stat(game, attacker.ownerId, gorgeTrap ? "gorge" : "raids");
        }
      }
      // 측면/배후 피습 전령 (저빈도).
      if (result.sector && result.sector !== "front" && Math.random() < 0.05) {
        pushEvent(game, defender.ownerId,
          `${defender.name} ${result.sector === "rear" ? "배후" : "측면"} 피습! (${formMod.formOf(defender).name})`);
      }

      // Apply float losses with per-unit accumulators (small per-tick losses build up correctly).
      const boost = (src, dst, raw) => (contacts ? tactics.capLoss(dst, raw * tactics.damageMul(game, src, dst), dt) : raw);
      const aDealt = applyArmyDamage(attacker, boost(defender, attacker, result.attLoss * valorMod.damageMul(game, defender, attacker)));
      const dDealt = applyArmyDamage(defender, boost(attacker, defender, result.defLoss * valorMod.damageMul(game, attacker, defender)));

      // Grudge accumulation — both sides remember who hit them. Bots use this to
      // mark "원수" 세력 and prioritize their cities for retaliation. Damage value
      // is the casualty count, so a big bloody battle creates a strong grudge.
      const empAtk = game.empires[attacker.ownerId];
      const empDef = game.empires[defender.ownerId];
      if (empDef && empDef.grudges) empDef.grudges[attacker.ownerId] = (empDef.grudges[attacker.ownerId] || 0) + dDealt;
      if (empAtk && empAtk.grudges) empAtk.grudges[defender.ownerId] = (empAtk.grudges[defender.ownerId] || 0) + aDealt;
      // 전공 통계 (황제탭 표시용).
      if (empAtk && empAtk.stats) { empAtk.stats.kills += dDealt; empAtk.stats.losses += aDealt; }
      if (empDef && empDef.stats) { empDef.stats.kills += aDealt; empDef.stats.losses += dDealt; }

      // Mark engagement for both sides (used to lock policy re-eval during combat).
      attacker._lastCombatT = game.simTime;
      defender._lastCombatT = game.simTime;

      // Throttled combat log (more visible at 12% chance per damage tick).
      if (!game.battle && (aDealt > 0 || dDealt > 0) && Math.random() < 0.12) {
        pushEvent(game, null, `전투: ${attacker.name}(-${aDealt}) vs ${defender.name}(-${dDealt})`);
      }

      for (const u of [attacker, defender]) {
        collapseCheck(game, u);
      }
      if (contacts) {
        physics.stepPush(game, A, B, contacts[pairNo], dt, pushHooks);
        for (const u of [A, B]) if (u._cover > 0.62 && !(game.simTime - (u._surroundT || -99) < 40)) {
          u._surroundT = game.simTime;
          pushEvent(game, u.ownerId, `${u.name} 포위당했다! 빠져나갈 틈이 없다`);
        }
      }
    }
  }
  // 교전 중인 부대는 제한된 속도로만 몸을 돌린다 (진형 turnMul).
  for (const a of armies) {
    if (a.alive && a._threatTick === game.simTime) formMod.stepFacing(a, dt);
  }
  game.armies = game.armies.filter((a) => a.alive);
}

// Damage accumulator: float losses build up across ticks, only integer hits unit.strength.
function applyArmyDamage(unit, raw) {
  if (raw <= 0) return 0;
  unit._dmgAccum = (unit._dmgAccum || 0) + raw;
  const integer = Math.floor(unit._dmgAccum);
  if (integer <= 0) return 0;
  unit._dmgAccum -= integer;
  unit.strength = Math.max(0, unit.strength - integer);
  return integer;
}

// --- Daily ---

// Staggered supply refresh (2026-06 stutter fix). Previously every army ran
// its supply BFS in the same day-boundary tick — at 10× speed that meant a
// multi-hundred-ms freeze every 6 real seconds. Each army still refreshes
// once per sim-day, but at its own offset so the cost spreads evenly.
function stepSupply(game) {
  for (const a of game.armies) {
    if (!a.alive) continue;
    if (a._nextSupplyT == null) {
      let hsh = 0;
      for (let i = 0; i < a.id.length; i++) hsh = (hsh * 31 + a.id.charCodeAt(i)) | 0;
      a._nextSupplyT = game.simTime + (Math.abs(hsh) % SEC_PER_DAY);
      continue;
    }
    if (game.simTime < a._nextSupplyT) continue;
    a._nextSupplyT = game.simTime + SEC_PER_DAY;

    const supply = traceSupply(game, a);
    // 군량은 등 뒤에서 와야 한다 — 보급로가 부대 정면(교전 방향)으로 들어오면
    // 수송대가 전선을 우회해야 하므로 보급 효율이 절반으로 떨어진다.
    const frontSupply = supply.connected
      && formMod.supplyEntrySector(a, supply.path) === "front";
    a.lastSupplyState = {
      connected: supply.connected, interdicted: supply.interdicted,
      length: supply.length, frontSupply,
    };
    // Cache the path so buildView doesn't re-BFS per snapshot — it reuses this.
    a.lastSupplyPath = supply.connected ? supply.path : [];

    if (supply.connected) {
      const refill = Math.max(0.3, 1.4 - supply.length * 0.03) * (frontSupply ? 0.5 : 1);
      a.supplyDays = Math.min(a.maxSupplyDays, a.supplyDays + refill);
      // 통솔 높은 장수가 이끄는 부대는 사기 회복이 빠르다 (+0.03/점, 60 기준).
      const genLead = a._gen ? Math.max(0, (a._gen.lead - 60) * 0.03) : 0;
      if (a.ammo != null) a.ammo = Math.min(100, a.ammo + (frontSupply ? 25 : 50));   // 수송대가 화살도 나른다
      if (a.supplyDays > 5) a.morale = Math.min(100, a.morale + 2.5 + genLead);
    } else {
      a.supplyDays -= 1;
      if (supply.interdicted && a.supplyDays <= 5) {
        pushEvent(game, a.ownerId, `${a.name} 보급선 차단! 군량 ${Math.max(0, Math.floor(a.supplyDays))}일치`);
      }
    }
  }
}

function stepDailyTick(game) {
  for (const a of game.armies) {
    if (!a.alive) continue;
    const onHomeNode = game.supplyNodes.find((n) => n.ownerId === a.ownerId
      && (game.battle ? Math.max(Math.abs(n.x - a.x), Math.abs(n.y - a.y)) <= 9 : n.x === a.x && n.y === a.y));      // 전장: 진영 둘레에서 쉬면 된다
    if (!onHomeNode) {
      // Marching/fighting armies eat through their pack rations faster than parked ones.
      // Winter campaigns burn supplies 30% faster (heating, spoilage, foraging fails).
      const moving = a.state === "march" || a.state === "attack" || a.state === "retreat";
      const seasonSupply = empireMod.seasonOf(game.day).supplyMul;
      const weatherSupply = weatherMod.current(game).supplyMul;
      a.supplyDays -= (moving ? 1.6 : 1.0) * seasonSupply * weatherSupply;
      // Siege drain: an army sitting on or adjacent to an enemy city eats extra
      // because foraging is denied (the city's hinterland is hostile to them).
      // Historically how sieges break — the besieger runs out of food before
      // the defender does. This makes "ride out the siege" a real defender play.
      const adjacentEnemyCity = game.cities.find((c) => {
        if (!c.ownerId || !game.isHostile(a.ownerId, c.ownerId)) return false;
        return Math.max(Math.abs(c.x - a.x), Math.abs(c.y - a.y)) <= 1;
      });
      if (adjacentEnemyCity) a.supplyDays -= 1.2;
    }

    if (a.supplyDays < 0) {
      a.morale = Math.max(0, a.morale - 3);  // was -6
      a.strength = Math.max(0, a.strength - Math.ceil(a.strength * (game.battle && a.supplyDays < -4 ? 0.12 : 0.01) - 0.5));     // 전장에서 오래 굶으면 흩어진다
      if (a.strength <= (game.battle ? 30 : 0)) {
        a.strength = 0;
        a.alive = false;
        empireMod.releaseGeneral(game, a, false); // starved out, general escapes
        pushEvent(game, a.ownerId, `${a.name} 굶어 와해`);
      }
    } else if (a.supplyDays >= 3 && a.morale < 95 && (a.state === "defend" || a.state === "fortified")) {
      a.morale = Math.min(100, a.morale + 3.5);  // garrison recovery 1.5 → 3.5/day
    }
    // 전투 모드: 본영·거점에 들어와 쉬는 부대는 빠르게 재정비된다 (군량 +2.5, 사기 +8).
    // 회전 한 판 안에서 "물러나 재편 후 재투입"이 실제 선택지가 되게 한다.
    if (game.battle && onHomeNode && (a.state === "defend" || a.state === "fortified")) {
      a.supplyDays = Math.min(a.maxSupplyDays, a.supplyDays + 2.5);
      a.morale = Math.min(100, a.morale + 8);
      if (a.ammo != null) a.ammo = 100;
    }
  }
  game.armies = game.armies.filter((a) => a.alive);
}

function stepSpies(game, dt) {
  for (const s of game.spies) s.ttl -= dt;
  game.spies = game.spies.filter((s) => s.ttl > 0);
}

// --- Win condition ---

function checkWinCondition(game) {
  // 전투 모드: 본영을 잃거나 전군이 궤멸하면 패배.
  if (game.battle) {
    for (const f of game.factions) {
      if (game.eliminated[f.id]) continue;
      const hasCamp = game.cities.some((c) => c.ownerId === f.id && c.isCapital);
      const hasArmy = game.armies.some((a) => a.alive && a.ownerId === f.id);
      if (!hasCamp || !hasArmy) {
        game.eliminated[f.id] = game.simTime;
        pushEvent(game, null, `${f.name} ${hasCamp ? "전군 궤멸" : "본영 함락"} — 패배`);
      }
    }
    if (!game.won) {
      const survivors = game.factions.filter((f) => !game.eliminated[f.id]);
      if (survivors.length === 1) {
        game.won = survivors[0].id;
        pushEvent(game, null, `${survivors[0].name} 승리!`);
      } else if (survivors.length === 0) {
        game.won = "draw";
      }
    }
    return;
  }
  // Step 1: any faction holding zero cities is marked eliminated (한 번만).
  for (const f of game.factions) {
    if (game.eliminated[f.id]) continue;
    const hasAnyCity = game.cities.some((c) => c.ownerId === f.id);
    if (!hasAnyCity) {
      game.eliminated[f.id] = game.simTime;
      pushEvent(game, null, `${f.name} 멸망`);
      // Clear any other empire's conquerTargetId pointing at this now-dead
      // faction. Otherwise their conquer-policy armies idle forever waiting
      // for a target faction that no longer has cities.
      for (const oid of Object.keys(game.empires)) {
        if (game.empires[oid].conquerTargetId === f.id) {
          game.empires[oid].conquerTargetId = null;
        }
      }
    }
  }
  // Step 2: if only one (or zero) faction has cities, the survivor wins.
  if (!game.won) {
    const survivors = game.factions.filter((f) => !game.eliminated[f.id]);
    if (survivors.length === 1) {
      game.won = survivors[0].id;
      pushEvent(game, null, `${survivors[0].name} 천하통일`);
    } else if (survivors.length === 0) {
      game.won = "draw";
    }
  }
}

function pushEvent(game, ownerId, text) {
  game.events.push({ t: game.simTime, day: game.day, ownerId, text });
}

// --- Orders ---

function applyOrder(game, playerId, order) {
  if (!order || typeof order !== "object") return;
  // 전투 모드에는 내정·외교가 없다.
  if (game.battle && /^(city:|empire:|diplo:)/.test(String(order.type))) {
    return { ok: false, msg: "전투 모드에서는 사용할 수 없습니다" };
  }
  if (tactics.deploying(game) && order.type !== "tactic" && order.type !== "formation") {
    if (order.type === "move" || order.type === "attack") return tactics.place(game, playerId, order);
    return { ok: false, msg: "포진 중에는 배치와 진형만 바꿀 수 있습니다" };
  }
  if (game.battle && order.armyId && /^(move|attack|defend|retreat|build)$/.test(order.type)) { const u = ownArmy(game, playerId, order.armyId); if (u) { u._ring = null; u._resume = null; } }
  switch (order.type) {
    case "tactic": return tactics.applyTactic(game, playerId, order);
    case "move": return orderMove(game, playerId, order);
    case "attack": return orderAttack(game, playerId, order);
    case "defend": return orderDefend(game, playerId, order);
    case "build": return orderBuild(game, playerId, order);
    case "retreat": return orderRetreat(game, playerId, order);
    case "split": return orderSplit(game, playerId, order);
    case "merge": return orderMerge(game, playerId, order);
    case "spy": return orderSpy(game, playerId, order);
    case "stance": return orderStance(game, playerId, order);
    case "formation": return orderFormation(game, playerId, order);
    // 계략
    case "valor": return valorMod.applyValor(game, playerId, order);
    case "stratagem": return stratMod.applyStratagem(game, playerId, order);
    // 외교
    case "diplo:propose": return diploMod.propose(game, playerId, order.toId, order);
    case "diplo:respond": return diploMod.respond(game, playerId, order.proposalId, !!order.accept);
    case "diplo:break": return diploMod.breakPact(game, playerId, order.toId);
    case "diplo:tribute": return diploMod.tribute(game, playerId, order.toId, order);
    // Empire orders
    case "city:enqueue": return orderCityEnqueue(game, playerId, order);
    case "city:cancel": return orderCityCancel(game, playerId, order);
    case "city:rally": return orderCityRally(game, playerId, order);
    case "city:form": return orderCityForm(game, playerId, order);
    case "empire:policy": return orderEmpirePolicy(game, playerId, order);
    case "empire:posture": return orderEmpirePosture(game, playerId, order);
    case "empire:delegate": return orderEmpireDelegate(game, playerId, order);
    case "empire:deploy": return orderEmpireDeploy(game, playerId, order);
    case "empire:moveCapital": return orderEmpireMoveCapital(game, playerId, order);
    case "army:policy": return orderArmyPolicy(game, playerId, order);
  }
}

function ownArmy(game, playerId, armyId) {
  const a = game.armies.find((aa) => aa.id === armyId && aa.alive);
  if (!a) return null;
  if (a.ownerId !== playerId) return null;
  return a;
}
function ownCity(game, playerId, cityId) {
  const c = game.cities.find((cc) => cc.id === cityId);
  if (!c || c.ownerId !== playerId) return null;
  return c;
}

function orderMove(game, playerId, { armyId, x, y }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  let goal = { x: Math.round(x), y: Math.round(y) };
  let path = findPath(game.map, { x: a.x, y: a.y }, goal);
  if (!path) return;
  if (game.battle && path.length) {
    const spot = battleMod.isPass(game.map, goal.x, goal.y) ? goal : spaceMod.freeSpot(game, a, goal);
    if (spot !== goal) { const p = findPath(game.map, { x: a.x, y: a.y }, spot); if (p) { path = p; goal = spot; } }
    if (path.length) { path = battleMod.queueInPass(game, a, path); goal = path[path.length - 1]; }
  }
  a.path = path; a.moveProgress = 0; a.target = goal; a.state = "march";
  if (path.length) a.facing = Math.atan2(path[0].y - a.y, path[0].x - a.x);
  policyMod.bumpToManual(a);
}

function orderFormation(game, playerId, { armyId, formation }) {
  const a = ownArmy(game, playerId, armyId);
  if (!a) return { ok: false, msg: "부대를 찾을 수 없습니다" };
  const f = formMod.FORMATIONS[formation];
  if (!f) return { ok: false, msg: "알 수 없는 진형" };
  if (a.formation === formation) return { ok: true };
  a.formation = formation;
  a.formingUntil = game.simTime + formMod.REFORM_SEC;
  return { ok: true, msg: `${a.name} → ${f.name} 재정렬 중` };
}
function orderAttack(game, playerId, { armyId, targetArmyId, x, y }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  let goal = null;
  if (targetArmyId) {
    const t = game.armies.find((aa) => aa.id === targetArmyId && aa.alive) || (game.tac && game.tac.decoys.find((d) => d.id === targetArmyId));
    if (t) goal = { x: t.x, y: t.y };
  } else if (Number.isFinite(x) && Number.isFinite(y)) {
    goal = { x: Math.round(x), y: Math.round(y) };
  }
  if (!goal) return;
  const path = findPath(game.map, { x: a.x, y: a.y }, goal);
  if (!path) return;
  a.path = path; a.moveProgress = 0; a.target = goal; a.state = "attack";
  const fp = path.length ? path[0] : goal;
  if (fp.x !== a.x || fp.y !== a.y) a.facing = Math.atan2(fp.y - a.y, fp.x - a.x);
  policyMod.bumpToManual(a);
}
function orderDefend(game, playerId, { armyId }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  a.state = a.fortLevel > 0 ? "fortified" : "defend";
  a.path = [];
  policyMod.bumpToManual(a);
}
function orderBuild(game, playerId, { armyId }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  if (a.fortLevel >= 3) return;
  a.state = "build"; a.path = [];
  policyMod.bumpToManual(a);
}
function orderRetreat(game, playerId, { armyId }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  const ownCities = game.cities.filter((c) => c.ownerId === playerId);
  if (!ownCities.length) return;
  const nearest = ownCities.reduce((best, c) => {
    const d = Math.max(Math.abs(c.x - a.x), Math.abs(c.y - a.y));
    return d < best.d ? { c, d } : best;
  }, { c: ownCities[0], d: Infinity }).c;
  const path = findPath(game.map, { x: a.x, y: a.y }, { x: nearest.x, y: nearest.y });
  if (!path) return;
  a.path = path; a.state = "retreat";
  policyMod.bumpToManual(a);
}
function orderSplit(game, playerId, { armyId, fraction }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  fraction = Math.max(0.1, Math.min(0.9, +fraction || 0.5));
  if (a.strength < 200) return;
  const splitStr = Math.floor(a.strength * fraction);
  if (splitStr < 100) return;
  a.strength -= splitStr; a.maxStrength -= splitStr;
  const id = "a" + Math.random().toString(36).slice(2, 7);
  const b = makeArmy({ id, ownerId: a.ownerId, x: a.x, y: a.y, strength: splitStr, type: a.type, name: a.name + "·분견" });
  b.ammo = a.ammo; b.morale = a.morale; b.training = a.training; b.supplyDays = a.supplyDays; b.fatigue = a.fatigue;
  game.armies.push(b);
}
function orderMerge(game, playerId, { armyId, intoId }) {
  const a = ownArmy(game, playerId, armyId);
  const b = ownArmy(game, playerId, intoId);
  if (!a || !b || a === b) return;
  if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) > 1) return;
  if (a.type !== b.type) return { ok: false, msg: "같은 병종끼리만 합칠 수 있습니다" };
  const tot = a.strength + b.strength;
  if (tot <= 0) return;
  if (a.ammo != null && b.ammo != null) b.ammo = (a.ammo * a.strength + b.ammo * b.strength) / tot;
  b.morale = (a.morale * a.strength + b.morale * b.strength) / tot;
  b.fatigue = (a.fatigue * a.strength + b.fatigue * b.strength) / tot;
  b.training = (a.training * a.strength + b.training * b.strength) / tot;
  b.supplyDays = Math.min(a.supplyDays, b.supplyDays);
  b.strength += a.strength; b.maxStrength += a.maxStrength;
  a.alive = false;
}
function orderSpy(game, playerId, { x, y }) {
  // Cost some gold from empire.
  const emp = game.empires[playerId];
  // 전투 모드의 척후: 더 싸고 넓다 — 숲에 숨은 적도 반경 안이면 드러난다.
  const cost = game.battle ? 30 : 50;
  if (!emp || emp.gold < cost) return { ok: false, msg: `군자금 부족 (${cost}G 필요)` };
  emp.gold -= cost;
  const id = "s" + Math.random().toString(36).slice(2, 7);
  game.spies.push({
    id, ownerId: playerId, x: Math.round(x), y: Math.round(y),
    ttl: game.battle ? 45 : 60, radius: game.battle ? 7 : 5,
  });
  pushEvent(game, playerId, `${game.battle ? "척후" : "세작"} 파견: (${Math.round(x)}, ${Math.round(y)})`);
}
function orderStance(game, playerId, { armyId, stance }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  if (["defend", "skirmish", "fortified"].includes(stance)) {
    a.state = stance === "fortified" && a.fortLevel === 0 ? "defend" : stance;
    a.path = [];
    // Player-issued stance is a direct command — drop any active delegation so the
    // policy ticker doesn't immediately re-march the army somewhere else.
    policyMod.bumpToManual(a);
  }
}

// City orders.
function orderCityEnqueue(game, playerId, { cityId, kind, key }) {
  const c = ownCity(game, playerId, cityId); if (!c) return;
  const emp = game.empires[playerId]; if (!emp) return;
  const r = empireMod.enqueueBuild(c, emp, kind, key);
  if (!r.ok) pushEvent(game, playerId, `${c.name}: ${r.error}`);
}
function orderCityCancel(game, playerId, { cityId, index }) {
  const c = ownCity(game, playerId, cityId); if (!c) return;
  const emp = game.empires[playerId]; if (!emp) return;
  empireMod.cancelBuildIndex(c, emp, index | 0);
}
function orderCityForm(game, playerId, { cityId, unitType, size, role }) {
  const c = ownCity(game, playerId, cityId); if (!c) return;
  const emp = game.empires[playerId]; if (!emp) return;
  const r = empireMod.enqueueFormation(c, emp, unitType, size | 0, role);
  if (!r.ok) pushEvent(game, playerId, `${c.name}: ${r.error}`);
}
function orderCityRally(game, playerId, { cityId, x, y }) {
  const c = ownCity(game, playerId, cityId); if (!c) return;
  if (Number.isFinite(x) && Number.isFinite(y)) c.rallyPoint = { x: Math.round(x), y: Math.round(y) };
  else c.rallyPoint = null;
}
function orderEmpirePolicy(game, playerId, { taxRate, conscription }) {
  const emp = game.empires[playerId]; if (!emp) return;
  if (taxRate && ["low", "medium", "high"].includes(taxRate)) emp.taxRate = taxRate;
  if (conscription && ["low", "medium", "high"].includes(conscription)) emp.conscription = conscription;
}
function orderEmpirePosture(game, playerId, { posture }) {
  const emp = game.empires[playerId]; if (!emp) return;
  if (["defensive", "expand", "aggressive"].includes(posture)) emp.posture = posture;
}
function orderEmpireDelegate(game, playerId, opts = {}) {
  const emp = game.empires[playerId]; if (!emp) return;
  const { autoDelegate, applyToAll, autoForm, autoFormCap,
          autoInternal, internalMode, roleRatios, conquerTargetId } = opts;
  if (typeof autoDelegate === "boolean") emp.autoDelegate = autoDelegate;
  if (typeof autoForm === "boolean") emp.autoForm = autoForm;
  if (typeof autoInternal === "boolean") emp.autoInternal = autoInternal;
  if (internalMode === "stable" || internalMode === "warprep") emp.internalMode = internalMode;
  if (Number.isFinite(autoFormCap)) emp.autoFormCap = Math.max(2, Math.min(64, autoFormCap | 0));
  if (conquerTargetId === null || conquerTargetId === "") {
    emp.conquerTargetId = null;
  } else if (typeof conquerTargetId === "string") {
    const f = game.factions.find((ff) => ff.id === conquerTargetId);
    if (f && f.id !== playerId) emp.conquerTargetId = conquerTargetId;
  }
  // Role ratios: validate + normalize so the three components sum to 1.
  if (roleRatios && typeof roleRatios === "object") {
    const g = Math.max(0, +roleRatios.guard   || 0);
    const e = Math.max(0, +roleRatios.expand  || 0);
    const c = Math.max(0, +roleRatios.conquer || 0);
    const sum = g + e + c;
    if (sum > 0) emp.roleRatios = { guard: g / sum, expand: e / sum, conquer: c / sum };
  }
  // Re-assign all current delegated armies to match new ratios. Strongest first → fill guard
  // up to its share, then expand, then conquer. Keeps manual armies untouched.
  if (applyToAll) {
    const own = game.armies.filter((aa) => aa.alive && aa.ownerId === playerId && aa.policy?.kind !== "manual");
    own.sort((a, b) => b.strength - a.strength);
    const totalStr = own.reduce((s, a) => s + a.strength, 0) || 1;
    const ratios = emp.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 };
    const targets = {
      guard:   totalStr * (ratios.guard   || 0),
      expand:  totalStr * (ratios.expand  || 0),
      conquer: totalStr * (ratios.conquer || 0),
    };
    const filled = { guard: 0, expand: 0, conquer: 0 };
    const cities = game.cities.filter((c) => c.ownerId === playerId);
    for (const a of own) {
      // Pick role with biggest remaining shortfall.
      let pickRole = "expand", pickShort = -Infinity;
      for (const r of ["guard", "expand", "conquer"]) {
        const sh = targets[r] - filled[r];
        if (sh > pickShort) { pickShort = sh; pickRole = r; }
      }
      filled[pickRole] += a.strength;
      if (pickRole === "guard" && cities.length) {
        const c = cities.reduce((best, cc) => {
          const dB = Math.max(Math.abs(best.x - a.x), Math.abs(best.y - a.y));
          const dC = Math.max(Math.abs(cc.x - a.x), Math.abs(cc.y - a.y));
          return dC < dB ? cc : best;
        }, cities[0]);
        policyMod.setArmyPolicy(a, { kind: "guard", cityId: c.id });
      } else if (pickRole === "conquer") {
        policyMod.setArmyPolicy(a, { kind: "conquer" });
      } else {
        policyMod.setArmyPolicy(a, { kind: "expand" });
      }
    }
  }
}
function orderEmpireDeploy(game, playerId, { amount, unitType }) {
  const r = empireMod.deployManpower(game, playerId, amount | 0, unitType);
  if (!r.ok && r.error) pushEvent(game, playerId, "동원 실패: " + r.error);
  else if (r.ok) pushEvent(game, playerId, `동원: ${r.queued}개 부대 (${r.deployed.toLocaleString()}명) 편성 시작`);
}
function orderEmpireMoveCapital(game, playerId, { cityId }) {
  const r = empireMod.moveCapital(game, playerId, cityId);
  if (!r.ok && r.error) pushEvent(game, playerId, "수도 이전 실패: " + r.error);
}

function orderArmyPolicy(game, playerId, { armyId, kind, cityId }) {
  const a = ownArmy(game, playerId, armyId); if (!a) return;
  if (!["manual", "guard", "expand", "siege", "hunt", "auto", "conquer"].includes(kind)) return;
  if ((kind === "guard" || kind === "siege") && !cityId) return;
  if (kind === "guard") {
    const c = game.cities.find((cc) => cc.id === cityId && cc.ownerId === playerId);
    if (!c) return;
  }
  if (kind === "siege") {
    const c = game.cities.find((cc) => cc.id === cityId);
    if (!c) return;
  }
  policyMod.setArmyPolicy(a, { kind, cityId });
}

// --- View ---

// RLE-encode a Uint8Array of small values (0/1/2 fog states). Fog is highly
// contiguous, so runs compress 500KB → typically 5-30KB. Format: header byte
// 1, then repeating records of [value u8, runLength u16le]. If RLE would be
// larger than raw (pathological checkerboard), fall back to header 0 + raw.
function rleEncode(buf) {
  const out = [];
  let i = 0;
  const n = buf.length;
  while (i < n) {
    const v = buf[i];
    let run = 1;
    while (i + run < n && buf[i + run] === v && run < 0xffff) run++;
    out.push(v, run & 0xff, (run >> 8) & 0xff);
    i += run;
  }
  if (out.length + 1 >= n) {
    const raw = Buffer.allocUnsafe(n + 1);
    raw[0] = 0;
    Buffer.from(buf.buffer, buf.byteOffset, n).copy(raw, 1);
    return raw;
  }
  const enc = Buffer.allocUnsafe(out.length + 1);
  enc[0] = 1;
  for (let k = 0; k < out.length; k++) enc[k + 1] = out[k];
  return enc;
}

// Palette-encode the static tile array (sent once per client). 500k tile-id
// strings as JSON is ~4MB; as palette + u8 indices it's ~500KB binary.
function encodeTiles(game) {
  if (game._tilesEncoded) return game._tilesEncoded;
  const tiles = game.map.tiles;
  const palette = [];
  const palIdx = new Map();
  const idx = Buffer.allocUnsafe(tiles.length);
  for (let i = 0; i < tiles.length; i++) {
    const id = tiles[i];
    let p = palIdx.get(id);
    if (p === undefined) { p = palette.length; palette.push(id); palIdx.set(id, p); }
    idx[i] = p;
  }
  game._tilesEncoded = { palette, idx };
  return game._tilesEncoded;
}

function buildView(game, playerId, includeTiles) {
  const map = game.map;
  const w = map.width, h = map.height;
  // Reuse a per-player vis buffer — allocating 500KB per snapshot per player
  // churned the GC hard on the ×5 map.
  if (!game._visBuffers) game._visBuffers = new Map();
  let vis = game._visBuffers.get(playerId);
  if (!vis || vis.length !== w * h) {
    vis = new Uint8Array(w * h);
    game._visBuffers.set(playerId, vis);
  } else {
    vis.fill(0);
  }
  // 전투 모드: 전장의 지형은 양측 모두 안다(1 = 지형만 보임). 숨는 것은 부대뿐이다.
  if (game.battle) vis.fill(1);

  // Voronoi territory vision (2026-05): divide the entire map into one cell per city
  // (nearest-city by Euclidean distance). Tiles whose nearest city is ours become visible.
  // A player owning an edge city automatically sees all the way to the map border, since
  // their cell extends to wherever the next-nearest city is. The cell map only depends
  // on city positions (which never change), so we compute it once per game and reuse.
  // 전투 모드에는 영지 시야가 없다 — 보이는 것은 내 부대와 본영이 실제로 보는 것뿐.
  // 그래서 정찰(기병·척후)이 의미를 갖고, 숲의 매복이 성립한다.
  if (!game.battle) {
    ensureVoronoi(game);
    const cellMap = game._voronoiCellMap;
    const cities = game.cities;
    const N = w * h;
    for (let i = 0; i < N; i++) {
      const idx = cellMap[i];
      if (idx < 0) continue;
      if (cities[idx].ownerId === playerId) vis[i] = 2;
    }
  }

  // Local army/city/spy vision still applies on top — gives detail in foreign territory
  // (army marching through enemy land) and slight halo around our cities.
  // 안개·폭풍우는 이 국지 시야를 직접 깎는다 (영지 시야는 그대로 — 자기 땅은 안다).
  const visionMul = game.battle ? battleMod.dim(game) : weatherMod.current(game).visionMul;
  // 동맹은 시야를 공유한다. 휴전만으로는 공유하지 않는다 — 동맹의 실질 보상.
  const shareVision = (ownerId) => ownerId === playerId || diploMod.areAllied(game, playerId, ownerId);
  for (const a of game.armies) {
    if (!a.alive || !shareVision(a.ownerId)) continue;
    const t = tileAt(map, a.x, a.y);
    const r = Math.max(2, Math.round((a.visionBase || 6) * (t?.visionMod || 1) * visionMul));
    fillCircle(vis, w, h, a.x, a.y, r, 2);
  }
  const ownCities = [];
  for (const c of game.cities) {
    if (!c.ownerId || !shareVision(c.ownerId)) continue;
    const cityVis = game.battle ? battleMod.citySight(c) : empireMod.cityVisionRadius(c);
    fillCircle(vis, w, h, c.x, c.y, Math.max(2, Math.round(cityVis * visionMul)), 2);
    if (c.ownerId === playerId) ownCities.push(c);
  }
  for (const s of game.spies) {
    if (s.ownerId !== playerId) continue;
    fillCircle(vis, w, h, s.x, s.y, s.radius, 2);
  }

  // Own-army coordinate set: lets serializeArmy answer "is one of our armies
  // adjacent to this enemy?" with 9 set lookups instead of scanning the whole
  // army list per enemy (was O(n²) per snapshot).
  const ownCoords = new Set();
  for (const a of game.armies) {
    if (a.alive && a.ownerId === playerId) ownCoords.add(a.y * 100000 + a.x);
  }
  const armiesView = [];
  for (const a of game.armies) {
    if (!a.alive) continue;
    if (a.ownerId === playerId) armiesView.push(serializeArmy(a, true, game, playerId, ownCoords));
    else if (vis[a.y * w + a.x] === 2) {
      // 숲에 숨은 적은 시야 안이어도 코앞(3칸)까지 가야 보인다 (전투 모드).
      if (game.battle && battleMod.isConcealed(game, a, playerId)) continue;
      armiesView.push(serializeArmy(a, false, game, playerId, ownCoords));
    }
  }

  // 허수아비: 적의 눈에는 진짜 부대다.
  if (game.tac) for (const d of game.tac.decoys) if (d.ownerId !== playerId && vis[d.y * w + d.x] === 2) armiesView.push(serializeArmy(d, false, game, playerId, null));

  // City view: own + visible (in fog).
  const citiesView = [];
  for (const c of game.cities) {
    const seen = vis[c.y * w + c.x] === 2;
    const mine = c.ownerId === playerId;
    if (!seen && !mine) {
      // Show name + position only if previously known? For simplicity show everything's location but hide strength.
      citiesView.push({
        id: c.id, name: c.name, x: c.x, y: c.y,
        ownerId: c.ownerId, isCapital: c.isCapital, minor: !!c.minor,
        wallLevel: c.buildings.walls,
        seen: false, mine: false,
      });
      continue;
    }
    const wallReq = c.isCapital ? (1.5 + (c.buildings?.walls || 0) * 2) : (1 + (c.buildings?.walls || 0) * 1.5);
    citiesView.push({
      id: c.id, name: c.name, x: c.x, y: c.y,
      ownerId: c.ownerId, isCapital: c.isCapital, minor: !!c.minor,
      population: c.population, maxPopulation: c.maxPopulation + c.buildings.granary * 4,
      buildings: { ...c.buildings },
      buildQueue: mine ? c.buildQueue.map((q) => ({
        kind: q.kind, key: q.key, label: q.label,
        progress: q.progressDays, total: q.days,
        type: q.type, size: q.size, role: q.role,
      })) : null,
      rallyPoint: mine ? c.rallyPoint : null,
      siegeDays: c.siegeDays,
      captureProgressDays: c.captureProgress / 60,
      captureRequiredDays: wallReq,
      happiness: mine ? c.happiness : null,
      storedFood: mine ? c.storedFood : null,
      seen: true, mine,
    });
  }

  // Daily income preview (gold/food/manpower per game day, after upkeep).
  // Used by the HUD so the player can see their net rate at a glance.
  let dGold = 0, dFood = 0, dMp = 0;
  if (game.empires[playerId]) {
    const empRef = game.empires[playerId];
    for (const c of game.cities) {
      if (c.ownerId !== playerId) continue;
      const p = empireMod.cityProduction(c);
      dFood += p.food;
      dGold += p.gold * (empireMod.TAX_MUL[empRef.taxRate] || 1.0);
      dMp += p.manpower * 0.055 * (empireMod.CONSCRIPT_MUL[empRef.conscription] || 1.0);
    }
    for (const a of game.armies) {
      if (!a.alive || a.ownerId !== playerId) continue;
      const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat");
      // Match stepEmpireEconomy: idle on a friendly city tile = effectively free.
      let onFriendlyCity = false;
      if (!moving) {
        const cc = game.cityAt(a.x, a.y);
        onFriendlyCity = !!(cc && cc.ownerId === playerId);
      }
      dFood -= a.strength * (moving ? 0.013 : (onFriendlyCity ? 0 : 0.0038));
      dGold -= a.strength * (moving ? 0.0050 : (onFriendlyCity ? 0.0010 : 0.0022));
    }
  }

  // Empire view (only own).
  const empView = game.empires[playerId] ? {
    gold: Math.round(game.empires[playerId].gold),
    food: Math.round(game.empires[playerId].food),
    manpower: Math.round(game.empires[playerId].manpower),
    goldPerDay: Math.round(dGold),
    foodPerDay: Math.round(dFood),
    manpowerPerDay: Math.round(dMp),
    taxRate: game.empires[playerId].taxRate,
    conscription: game.empires[playerId].conscription,
    posture: game.empires[playerId].posture,
    autoDelegate: !!game.empires[playerId].autoDelegate,
    autoForm: !!game.empires[playerId].autoForm,
    autoFormCap: game.empires[playerId].autoFormCap || 16,
    autoInternal: !!game.empires[playerId].autoInternal,
    internalMode: game.empires[playerId].internalMode || "stable",
    roleRatios: game.empires[playerId].roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 },
    conquerTargetId: game.empires[playerId].conquerTargetId || null,
    stats: game.empires[playerId].stats || { kills: 0, losses: 0, citiesTaken: 0 },
    overheadMul: +((game.empires[playerId]._overheadMul || 1).toFixed(2)),
    underdog: (game.empires[playerId]._underdogMul || 1) > 1,
    // 내 장수 명단: 지휘 중인 부대 id 포함 (출전 중/대기/회복 구분용).
    generals: (game.generals || [])
      .filter((g) => g.ownerId === playerId && g.alive)
      .map((g) => ({
        name: g.name, war: g.war, lead: g.lead, int: g.int,
        armyId: g.armyId,
        resting: game.simTime < g.readyAt,
      })),
  } : null;

  // Reuse cached supply state/path from stepDailyTick — re-BFS-ing 100k tiles every
  // snapshot per army was the single biggest tick cost. Daily tick refreshes the cache.
  const supplyLines = [];
  for (const a of game.armies) {
    if (!a.alive || a.ownerId !== playerId) continue;
    const cached = a.lastSupplyState || { connected: true, interdicted: false, length: 0 };
    supplyLines.push({
      armyId: a.id,
      connected: cached.connected,
      interdicted: cached.interdicted,
      length: cached.length,
      path: cached.connected ? (a.lastSupplyPath || []) : [],
    });
  }

  const tilesEnc = includeTiles ? encodeTiles(game) : null;
  return {
    you: playerId,
    // tiles go over the wire palette-encoded (one-time): client decodes back
    // into the string array the renderer expects.
    map: includeTiles
      ? { width: w, height: h, palette: tilesEnc.palette, tilesIdx: tilesEnc.idx }
      : { width: w, height: h },
    factions: game.factions.map((f) => ({ ...f, eliminated: !!game.eliminated[f.id] })),
    // 원본 그대로 넘긴다. 전체(RLE)로 보낼지 바뀐 칸만 보낼지는 diffView 가 정한다.
    vis: Buffer.from(vis.buffer, vis.byteOffset, vis.length),
    armies: armiesView,
    cities: citiesView,
    empire: empView,
    supplyNodes: game.supplyNodes.map((n) => ({ ...n })),
    supplyLines,
    spies: game.spies.filter((s) => s.ownerId === playerId).map((s) => ({ id: s.id, x: s.x, y: s.y, ttl: s.ttl })),
    day: game.day, simTime: game.simTime, speed: game.speed, won: game.won,
    season: empireMod.seasonOf(game.day),
    weather: weatherMod.weatherView(game),
    diplo: diploMod.diploView(game, playerId),
    // 매복은 건 쪽에게만 보인다 — 적에게 노출되면 함정이 아니다.
    ambushes: stratMod.ambushView(game, playerId),
    tac: game.battle ? tactics.view(game, playerId) : null,
    fire: fireMod.view(game),
    stratagems: game.battle && game.fire ? Object.assign({}, stratMod.STRATAGEMS, { fire: fireMod.ORDER }) : stratMod.STRATAGEMS,
    formations: formMod.FORMATIONS,
    mode: game.mode,
    youEliminated: !!game.eliminated[playerId],
    events: game.events.slice(-30),
    forces: valorMod.forcesView(game, playerId),
    report: valorMod.reportView(game, playerId),
  };
}

function serializeArmy(a, mine, game, playerId, ownCoords) {
  // Battle flag for client-side combat effects (clash sparks, dot jitter).
  const inCombat = !!(a._lastCombatT && game && (game.simTime - a._lastCombatT) < 4);
  if (mine) {
    return {
      id: a.id, ownerId: a.ownerId, x: a.x, y: a.y, type: a.type, name: a.name,
      strength: Math.round(a.strength), maxStrength: Math.round(a.maxStrength),
      morale: Math.round(a.morale), fatigue: Math.round(a.fatigue),
      training: Math.round(a.training), supplyDays: +a.supplyDays.toFixed(1),
      state: a.state, fortLevel: a.fortLevel, fortBuildProgress: +a.fortBuildProgress.toFixed(2),
      formation: a.formation, facing: Math.round((a.facing || 0) * 10) / 10,
      forming: (a.formingUntil || 0) > game.simTime,
      path: a.path.slice(0, 30), target: a.target,
      footprint: +tileFootprint(a.strength).toFixed(1),
      lastSupplyState: a.lastSupplyState,
      // 얕은 복사 — policy 객체는 정책 엔진이 제자리에서 고치기 때문에,
      // 참조를 그대로 실으면 델타 비교가 변화를 놓친다.
      policy: a.policy ? { ...a.policy } : { kind: "manual" },
      trail: a.trail ? a.trail.slice(0, 14) : [],
      moveProgress: +a.moveProgress.toFixed(2),
      inCombat,
      shot: rangedMod.firing(game, a), vol: a._volN,
      touch: game.battle && inCombat ? [Math.round((a._touch || 0) * 2) / 2, Math.round((a._cover || 0) * 20) * 5, physics.pinned(game, a) ? 1 : 0] : null,
      shock: Math.round((a._shk || 0) * 10) / 10,
      coh: Math.round((a.coh == null ? 100 : a.coh) / 5) * 5, enc: a._encN || 0,
      blaze: Math.round((a._blaze || 0) * 10) / 10,
      cond: game.battle ? tactics.conditions(game, a) : null,
      lurk: !!a.lurk, cover: !!(game.battle && battleMod.inCover(game, a)), feintAt: a._feintAt || 0,
      charging: valorMod.isCharging(game, a),
      chargeAt: a._chargeAt || 0,
      ammo: rangedMod.isRanged(a) ? Math.round(a.ammo == null ? 100 : a.ammo) : undefined,
      range: rangedMod.isRanged(a) ? rangedMod.rangeOf(game, a) : undefined,
      general: a.generalName || null,
      gen: a._gen || null,
      // 계략 재사용까지 남은 일수 (0 = 즉시 사용 가능).
      stratCd: Math.max(0, +(((a.stratCdUntil || 0) - game.simTime) / SEC_PER_DAY).toFixed(1)),
    };
  }
  // Enemy strength is shown at 100-soldier granularity normally — fine enough that
  // combat losses are visible tick-by-tick. When one of our armies is adjacent
  // (engaged in or about to engage in melee) we show the exact value so the player
  // can read the fight in real time.
  let step = 100;
  if (ownCoords) {
    for (let dy = -1; dy <= 1 && step === 100; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (ownCoords.has((a.y + dy) * 100000 + (a.x + dx))) { step = 1; break; }
      }
    }
  }
  const showStr = step === 1
    ? Math.round(a.strength)
    : Math.max(step, Math.round(a.strength / step) * step);
  return {
    id: a.id, ownerId: a.ownerId, x: a.x, y: a.y, type: a.type, name: "적군",
    strength: showStr, state: a.state, fortLevel: a.fortLevel,
    // 진형과 방향은 전장에서 눈으로 보이는 것 — 적이라도 그대로 노출한다.
    formation: a.formation, facing: Math.round((a.facing || 0) * 10) / 10,
    footprint: +tileFootprint(a.strength).toFixed(1),
    trail: a.trail ? a.trail.slice(0, 6) : [],
    moveProgress: +a.moveProgress.toFixed(2),
    inCombat,
    coh: Math.round((a.coh == null ? 100 : a.coh) / 5) * 5, enc: a._encN || 0,
    blaze: Math.round((a._blaze || 0) * 10) / 10,
    charging: valorMod.isCharging(game, a), shock: Math.round((a._shk || 0) * 10) / 10,
    shot: rangedMod.firing(game, a), vol: a._volN,
    general: a.generalName || null,
  };
}

function fillCircle(buf, w, h, cx, cy, r, val) {
  const r2 = r * r;
  for (let y = Math.max(0, cy - r); y <= Math.min(h - 1, cy + r); y++) {
    for (let x = Math.max(0, cx - r); x <= Math.min(w - 1, cx + r); x++) {
      const dx = x - cx, dy = y - cy;
      if (dx * dx + dy * dy <= r2) {
        const k = y * w + x;
        if (buf[k] < val) buf[k] = val;
      }
    }
  }
}

// Voronoi cell map (per-tile nearest-city index). Cities never move during a game,
// so this only needs to be computed once per game; ownership changes don't affect
// which cell a tile belongs to, only the colour. Cached on game._voronoiCellMap.
function ensureVoronoi(game) {
  if (game._voronoiCellMap) return;
  const w = game.map.width, h = game.map.height;
  const cells = game.cities;
  // Int16 covers up to 32k cities; we have <100. If somehow zero cities, leave a
  // sentinel-empty map so the lookup below skips harmlessly.
  const cellMap = new Int16Array(w * h);
  if (!cells.length) {
    cellMap.fill(-1);
    game._voronoiCellMap = cellMap;
    return;
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let best = 0, bd = Infinity;
      for (let i = 0; i < cells.length; i++) {
        const c = cells[i];
        const dx = x - c.x, dy = y - c.y;
        const d2 = dx * dx + dy * dy;
        if (d2 < bd) { bd = d2; best = i; }
      }
      cellMap[row + x] = best;
    }
  }
  game._voronoiCellMap = cellMap;
}

// 시야가 바뀐 칸만 보낸다: 지난번에 보낸 것과의 XOR 를 이어 붙인 길이로 적는다.
// 머리글 2, 그 뒤로 (길이 << 2 | 값) 을 7비트씩 끊어 쓴 수의 나열. 부대가 한 칸
// 걸으면 둥근 시야의 테두리만 바뀌므로 전체를 다시 보내는 것보다 훨씬 짧다.
function visDelta(prev, cur) {
  const out = [2], n = cur.length;
  for (let i = 0; i < n;) {
    const v = prev[i] ^ cur[i]; let j = i + 1;
    while (j < n && (prev[j] ^ cur[j]) === v) j++;
    if (!(v === 0 && j === n)) { let q = (j - i) * 4 + v; while (q > 127) { out.push(q % 128 + 128); q = Math.floor(q / 128); } out.push(q); }
    i = j;
  }
  return Buffer.from(out);
}

// === 델타 전송 =============================================================
// 스냅샷을 5Hz 로 통째로 보내면 플레이어 1명당 95~165 KB/s 가 나간다. 실측해
// 보면 그 중 절반 이상이 cities(113개 × 145B)인데, 도시는 대부분 아무것도
// 변하지 않는다. 그래서 "지난번에 보낸 것"을 플레이어별로 기억해 두고 바뀐
// 것만 보낸다. 클라이언트는 받은 조각을 캐시에 병합한다.
//
// 규칙:
//   - 항상 보냄: 스칼라(day/simTime/…), vis, empire  — 매 틱 변한다
//   - 바뀔 때만: factions, supplyNodes, spies, weather, season, ambushes
//   - diplo: 델타에서는 diploD 로 바뀐 필드와 바뀐 세력만 (키프레임은 diplo 전체)
//   - 개체 단위 델타: armies(필드 단위), cities(필드 단위), supplyLines
//   - events: 아직 안 보낸 것만 (게다가 남의 세력 전령은 애초에 빼고 보낸다)
//   - KEYFRAME_MS(실시간)마다 full 재동기화 — 클라이언트의 낙관적 업데이트가
//     서버와 어긋난 채로 굳는 것을 막는 안전장치. sim 시간으로 재면 게임 속도에
//     비례해 키프레임이 잦아져 델타의 이득이 사라진다 (실측: 10x 에서 전체
//     트래픽의 54%가 키프레임의 도시 목록이었다).
const KEYFRAME_MS = 60 * 1000;

// 항상 실어 보내는 값들. 전부 스칼라라 크기가 무시할 수준이다.
const ALWAYS_KEYS = ["you", "day", "simTime", "speed", "won", "youEliminated"];
// 통째로 비교해서 바뀌었을 때만 보내는 섹션.
const SECTION_KEYS = ["factions", "supplyNodes", "spies", "weather", "season", "ambushes", "forces", "report", "tac", "fire"];

// 구조 비교. 참조가 같거나 내용이 같으면 true. 새로 만든 객체를 비교하므로
// 할당 없이 재귀 비교하는 편이 JSON.stringify 보다 싸다.
function sameVal(a, b) {
  if (a === b) return true;
  if (a == null || b == null) return false;
  if (typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameVal(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const ka = Object.keys(a);
  if (ka.length !== Object.keys(b).length) return false;
  for (const k of ka) if (!sameVal(a[k], b[k])) return false;
  return true;
}

// 행군로와 지나온 자취: 한 칸 걸을 때마다 앞이 빠지거나 앞에 붙을 뿐이다.
// path  → pathD:  [앞에서 뺄 개수, 뒤에 붙을 점들...]
// trail → trailD: [앞에서부터 남길 개수, 앞에 붙을 점들...]
function shrinkLists(d, prev, cur) {
  const P = prev.path, C = cur.path, T = prev.trail, U = cur.trail;
  if (d.path && P && P.length && C.length) for (let k = 0; k <= Math.min(8, P.length - 1); k++) {
    const keep = P.length - k;
    if (keep > C.length || !sameVal(P[k], C[0]) || !sameVal(P.slice(k), C.slice(0, keep))) continue;
    delete d.path; d.pathD = [k, ...C.slice(keep)]; break;
  }
  if (d.trail && T && T.length && U.length) for (let k = 0; k <= Math.min(8, U.length - 1); k++) {
    const keep = Math.min(T.length, U.length - k);
    if (keep !== U.length - k || !sameVal(U[k], T[0]) || !sameVal(U.slice(k), T.slice(0, keep))) continue;
    delete d.trail; d.trailD = [keep, ...U.slice(0, k)]; break;
  }
  return d;
}

// 개체 하나의 변경 필드만 뽑아낸다. 처음 보는 개체면 통째로.
function entityDelta(cache, id, obj, idKey) {
  const prev = cache.get(id);
  cache.set(id, obj);
  if (!prev) return obj;
  let out = null;
  for (const k of Object.keys(obj)) {
    if (sameVal(obj[k], prev[k])) continue;
    if (!out) { out = {}; out[idKey] = id; }
    out[k] = obj[k];
  }
  return out;
}

// 외교: 국력 숫자가 자주 바뀌는데 이름·색·상태까지 전 세력을 다시 보내면
// 후반 트래픽의 대부분이 된다. 바뀐 세력의 바뀐 필드만 추린다.
function diploDelta(prev, cur) {
  let out = null;
  for (const k of Object.keys(cur)) {
    if (k === "rels" || sameVal(cur[k], prev[k])) continue;
    if (!out) out = {};
    out[k] = cur[k];
  }
  const old = new Map(prev.rels.map((r) => [r.id, r]));
  const rels = [];
  for (const r of cur.rels) {
    const d = entityDelta(old, r.id, r, "id");
    if (d) rels.push(d);
  }
  if (rels.length) { if (!out) out = {}; out.rels = rels; }
  return out;
}

// 전령에 순번을 매긴다. game.events 는 150개로 잘리므로 인덱스로는 추적이 안 되고,
// 각 이벤트가 자기 순번을 들고 있어야 "어디까지 보냈는지"를 기억할 수 있다.
function stampEvents(game) {
  if (game._evtSeq == null) game._evtSeq = 0;
  for (const e of game.events) if (e.seq === undefined) e.seq = ++game._evtSeq;
}

function newWireCache(simTime) {
  return {
    keyT: simTime,
    sections: {},                 // 섹션명 → 마지막으로 보낸 값
    vis: null,
    armies: new Map(),
    cities: new Map(),
    lines: new Map(),
    scalars: {},
    evtSeq: 0,
  };
}

function diffView(game, playerId, view, isFirst, plain) {
  stampEvents(game);
  let w = game._wire.get(playerId);
  const nowMs = Date.now();
  const keyframe = isFirst || !w || (nowMs - w.keyT) >= KEYFRAME_MS;
  if (keyframe) {
    w = newWireCache(nowMs);
    game._wire.set(playerId, w);
  }

  const out = {};
  let changed = false;

  // 스칼라: 값이 바뀐 것만. day/simTime 은 사실상 매번 바뀐다.
  for (const k of ALWAYS_KEYS) {
    if (keyframe || w.scalars[k] !== view[k]) {
      out[k] = view[k];
      w.scalars[k] = view[k];
      if (!keyframe && k !== "simTime") changed = true;
    }
  }
  // you 는 클라이언트가 스냅샷 필터에 쓰므로 항상 실어 보낸다 (4~10 바이트).
  out.you = view.you;

  if (keyframe) {
    // full: 클라이언트 캐시를 통째로 교체한다. 지도 타일은 최초 1회만 포함된다.
    Object.assign(out, view);
    out.full = true;
    if (game.fire) out.scorch = fireMod.scorch(game);
    for (const k of SECTION_KEYS) w.sections[k] = view[k];
    w.sections.stratagems = view.stratagems;
    w.sections.empire = view.empire;
    w.sections.diplo = view.diplo;
    w.vis = Buffer.from(view.vis);      // 원본 버퍼는 다음 틱에 다시 쓰이므로 베껴 둔다
    out.vis = rleEncode(view.vis);
    for (const a of view.armies) w.armies.set(a.id, a);
    for (const c of view.cities) w.cities.set(c.id, c);
    for (const l of view.supplyLines) w.lines.set(l.armyId, l);
    const evts = view.events.filter((e) => !e.ownerId || e.ownerId === playerId);
    out.events = evts.slice(-30);
    w.evtSeq = game._evtSeq;
    return out;
  }

  // 시야 마스크: memcmp 한 번이면 비교가 끝난다. 부대가 안 움직이면
  // 바뀌지 않으므로, 일시정지 중에는 이것만으로도 전송량이 0이 된다.
  if (!w.vis.equals(view.vis)) {
    out.vis = plain ? rleEncode(view.vis) : visDelta(w.vis, view.vis);
    view.vis.copy(w.vis);
    changed = true;
  }
  // 국고: 금/식량이 틱마다 1씩 오르므로 객체 비교로는 사실상 매번 재전송된다
  // (실측 62%). 필드 단위로 쪼개 바뀐 필드만 보낸다 — gold 하나 바뀌면 720B
  // 대신 {empire:{gold:x}} 십수 바이트만 나간다. 클라이언트는 Object.assign 병합.
  if (view.empire) {
    const prev = w.sections.empire;
    if (!prev) {
      out.empire = view.empire;
      changed = true;
    } else {
      let d = null;
      for (const k of Object.keys(view.empire)) {
        if (sameVal(view.empire[k], prev[k])) continue;
        if (!d) d = {};
        d[k] = view.empire[k];
      }
      if (d) { out.empire = d; changed = true; }
    }
    w.sections.empire = view.empire;
  }
  // map 은 첫 스냅샷에서만 타일이 실린다. 델타에 {width,height} 를 매번 넣으면
  // 클라이언트가 타일 배열(50만 칸)을 매번 다시 만들어 CPU 를 태운다.

  // 바뀐 섹션만.
  for (const k of SECTION_KEYS) {
    if (!sameVal(view[k], w.sections[k])) {
      out[k] = view[k];
      w.sections[k] = view[k];
      changed = true;
    }
  }

  const dip = diploDelta(w.sections.diplo, view.diplo);
  if (dip) { out.diploD = dip; changed = true; }
  w.sections.diplo = view.diplo;

  // 부대: 필드 단위 델타 + 사라진 부대 목록.
  const armyDeltas = [];
  const seen = new Set();
  for (const a of view.armies) {
    seen.add(a.id);
    const old = w.armies.get(a.id), d = entityDelta(w.armies, a.id, a, "id");
    if (d) armyDeltas.push(old && !plain ? shrinkLists(d, old, a) : d);
  }
  const gone = [];
  for (const id of w.armies.keys()) if (!seen.has(id)) gone.push(id);
  for (const id of gone) { w.armies.delete(id); w.lines.delete(id); }
  if (armyDeltas.length) { out.armies = armyDeltas; changed = true; }
  if (gone.length) { out.armiesGone = gone; changed = true; }

  // 도시: 대부분 아무것도 안 바뀐다 — 여기가 가장 크게 절약되는 지점.
  const cityDeltas = [];
  for (const c of view.cities) {
    const d = entityDelta(w.cities, c.id, c, "id");
    if (d) cityDeltas.push(d);
  }
  if (cityDeltas.length) { out.cities = cityDeltas; changed = true; }

  // 보급선: 경로는 하루 한 번만 다시 계산되므로 거의 안 바뀐다.
  const lineDeltas = [];
  for (const l of view.supplyLines) {
    const d = entityDelta(w.lines, l.armyId, l, "armyId");
    if (d) lineDeltas.push(d);
  }
  if (lineDeltas.length) { out.supplyLines = lineDeltas; changed = true; }

  // 전령: 아직 안 보낸 것만, 그리고 내 것만.
  const newEvents = [];
  for (const e of view.events) {
    if (e.seq <= w.evtSeq) continue;
    if (e.ownerId && e.ownerId !== playerId) continue;
    newEvents.push(e);
  }
  w.evtSeq = game._evtSeq;
  if (newEvents.length) { out.events = newEvents.slice(-40); changed = true; }

  // 아무것도 안 바뀌었으면 아예 보내지 않는다 (일시정지 중에는 트래픽 0).
  if (!changed) return null;
  return out;
}

module.exports = { createGame, applyOrder };
