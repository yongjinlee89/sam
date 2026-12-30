"use strict";

// Empire = per-faction resource pool + policies.
// City   = on-map settlement that produces resources, recruits units, builds buildings.

const weatherMod = require("./weather");

const SEC_PER_DAY = 60;

// Building catalogue. cost[level-1] applies when starting that upgrade.
// 2026-05: bumped costs across the board and added manpower (인부) + food
// (현장 급식) consumption — upgrades shouldn't be a casual decision.
const BUILDINGS = {
  walls:      { name: "성벽",   maxLevel: 3, gold: [180, 450, 1100], mp: [200, 500, 1200], food: [60, 150, 350], days: [8, 14, 24] },
  barracks:   { name: "병영",   maxLevel: 3, gold: [150, 400, 900],  mp: [150, 400, 900],  food: [40, 100, 220], days: [7, 12, 20] },
  granary:    { name: "곳간",   maxLevel: 3, gold: [100, 280, 680],  mp: [80, 200, 480],   food: [20, 50, 120],  days: [6, 10, 16] },
  market:     { name: "시장",   maxLevel: 3, gold: [120, 350, 800],  mp: [60, 160, 380],   food: [30, 80, 180],  days: [7, 12, 18] },
  watchtower: { name: "망루",   maxLevel: 3, gold: [80, 240, 540],   mp: [100, 250, 600],  food: [20, 50, 120],  days: [5, 9, 14] },
  // 2026-05 grand update — two new internal-affairs buildings for depth:
  // 농지: cheap raw food production (vs granary's multiplier role). The early-
  //       game "I need food NOW" answer, and the starving empire's lifeline.
  // 관청: administration. Each level recovers happiness faster, lifts the
  //       happiness cap, and offsets imperial overhead (counts as +0.5 city of
  //       admin capacity per level) — the anti-snowball tax can be managed.
  farm:       { name: "농지",   maxLevel: 3, gold: [90, 240, 560],   mp: [120, 300, 700],  food: [0, 0, 0],      days: [5, 9, 15] },
  magistrate: { name: "관청",   maxLevel: 3, gold: [140, 380, 850],  mp: [80, 220, 520],   food: [30, 70, 160],  days: [6, 11, 18] },
};

const UNIT_TEMPLATES = {
  infantry: { name: "보병",   gold: 140, manpower: 800,  days: 3, type: "infantry", baseStr: 800,  visionBase: 6 },
  cavalry:  { name: "기병",   gold: 320, manpower: 500,  days: 5, type: "cavalry",  baseStr: 500,  visionBase: 8 },
};

// Per-soldier rates for parameterized formations.
// gold = goldPerSoldier × size; days = baseDays × sqrt(size/1000); manpower = size × manpowerMul
// 2026-05 round: training pace ~40% faster across the board so deploys finish quickly.
const FORM_RATES = {
  infantry: { name: "보병", goldPerSoldier: 0.18, manpowerMul: 1.00, baseDays: 2.4, type: "infantry", visionBase: 6 },
  cavalry:  { name: "기병", goldPerSoldier: 0.62, manpowerMul: 1.30, baseDays: 4.2, type: "cavalry",  visionBase: 8 },
  archer:   { name: "궁병", goldPerSoldier: 0.30, manpowerMul: 1.05, baseDays: 3.0, type: "archer",   visionBase: 8 },
  crossbow: { name: "노병", goldPerSoldier: 0.42, manpowerMul: 1.10, baseDays: 3.6, type: "crossbow", visionBase: 7 },
};
const ROLE_LABELS = {
  guard:   "수비군",
  expand:  "평정군",
  conquer: "공격군",
  // Backwards-compat alias for older saves / clients still saying "delegate".
  delegate: "평정군",
};

// === 장수 시스템 (2026-05) ==================================================
// Historical generals with 무력(war)/통솔(lead)/지력(int) stats. Each faction
// starts with 4; capturing cities recruits more from the shared pool. A general
// attached to an army buffs it in combat (see combat.js), marching (game.js),
// and morale recovery. Generals can fall in battle (20%) or escape and return
// to the pool after a recovery period.
const GENERAL_POOL = [
  { name: "관우", war: 97, lead: 95, int: 79 }, { name: "장비", war: 98, lead: 85, int: 45 },
  { name: "조운", war: 91, lead: 90, int: 76 }, { name: "마초", war: 97, lead: 88, int: 50 },
  { name: "황충", war: 93, lead: 86, int: 60 }, { name: "위연", war: 94, lead: 77, int: 68 },
  { name: "강유", war: 89, lead: 90, int: 88 }, { name: "왕평", war: 77, lead: 87, int: 74 },
  { name: "마대", war: 86, lead: 80, int: 62 }, { name: "엄안", war: 85, lead: 83, int: 68 },
  { name: "장료", war: 92, lead: 93, int: 78 }, { name: "장합", war: 89, lead: 90, int: 80 },
  { name: "서황", war: 90, lead: 88, int: 74 }, { name: "하후돈", war: 90, lead: 89, int: 60 },
  { name: "하후연", war: 91, lead: 85, int: 62 }, { name: "허저", war: 96, lead: 81, int: 40 },
  { name: "전위", war: 95, lead: 80, int: 38 }, { name: "악진", war: 87, lead: 84, int: 62 },
  { name: "우금", war: 79, lead: 86, int: 68 }, { name: "이전", war: 80, lead: 83, int: 75 },
  { name: "등애", war: 87, lead: 92, int: 89 }, { name: "종회", war: 73, lead: 86, int: 90 },
  { name: "방덕", war: 94, lead: 83, int: 60 }, { name: "학소", war: 78, lead: 89, int: 82 },
  { name: "만총", war: 70, lead: 85, int: 86 }, { name: "주유", war: 71, lead: 94, int: 96 },
  { name: "육손", war: 69, lead: 93, int: 95 }, { name: "여몽", war: 81, lead: 91, int: 89 },
  { name: "감녕", war: 94, lead: 82, int: 55 }, { name: "태사자", war: 93, lead: 84, int: 66 },
  { name: "손책", war: 92, lead: 90, int: 69 }, { name: "정보", war: 80, lead: 84, int: 70 },
  { name: "황개", war: 83, lead: 82, int: 65 }, { name: "주태", war: 89, lead: 80, int: 55 },
  { name: "문추", war: 91, lead: 76, int: 40 }, { name: "안량", war: 92, lead: 75, int: 42 },
  { name: "화웅", war: 90, lead: 78, int: 45 }, { name: "고순", war: 86, lead: 88, int: 65 },
  { name: "왕쌍", war: 89, lead: 76, int: 50 }, { name: "요화", war: 80, lead: 78, int: 58 },
];

// Initialize the shared general pool + starting rosters. Called from createGame.
function initGenerals(game) {
  const shuffled = GENERAL_POOL.map((g) => ({ ...g, ownerId: null, armyId: null, alive: true, readyAt: 0 }));
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = (Math.random() * (i + 1)) | 0;
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  game.generals = shuffled;
  // 4 starting generals per faction; high-difficulty bots field a deeper
  // bench (hard 5, brutal 6) — talent gravitates to power.
  let idx = 0;
  for (const f of game.factions) {
    let count = 4;
    if (f.isBot && game.botDifficulty === "hard") count = 5;
    else if (f.isBot && game.botDifficulty === "brutal") count = 6;
    for (let k = 0; k < count && idx < shuffled.length; k++) shuffled[idx++].ownerId = f.id;
  }
}

// Attach the best free general to an army (called on formation spawn).
// Offensive roles prefer 무력, guard prefers 통솔.
function assignGeneral(game, army, role) {
  if (!game.generals || army.strength < 800) return;
  let best = null, bestScore = -1;
  for (const g of game.generals) {
    if (!g.alive || g.ownerId !== army.ownerId || g.armyId) continue;
    if (game.simTime < g.readyAt) continue;
    const score = role === "guard" ? g.lead * 1.2 + g.war : g.war * 1.2 + g.lead;
    if (score > bestScore) { bestScore = score; best = g; }
  }
  if (!best) return;
  best.armyId = army.id;
  army.generalName = best.name;
  army._gen = { war: best.war, lead: best.lead, int: best.int };
}

// Release a general when their army dies/merges. 20% chance they fall with the
// army; survivors escape and become available again after 8 sim-days.
function releaseGeneral(game, army, combatDeath) {
  if (!game.generals || !army.generalName) return;
  const g = game.generals.find((gg) => gg.armyId === army.id);
  army.generalName = null;
  army._gen = null;
  if (!g) return;
  g.armyId = null;
  if (combatDeath && Math.random() < 0.20) {
    g.alive = false;
    pushEmpireEvent(game, g.ownerId, `장수 ${g.name} 전사`);
  } else {
    g.readyAt = game.simTime + 8 * SEC_PER_DAY;
  }
}

// Recruit one unowned general from the pool (city-capture reward).
function recruitGeneral(game, ownerId) {
  if (!game.generals) return null;
  const free = game.generals.filter((g) => g.alive && !g.ownerId);
  if (free.length === 0) return null;
  const g = free[(Math.random() * free.length) | 0];
  g.ownerId = ownerId;
  pushEmpireEvent(game, ownerId, `장수 등용: ${g.name} (무${g.war} 통${g.lead} 지${g.int})`);
  return g;
}

// === 계절 시스템 (2026-05) ==================================================
// 80-day year, 20 days per season. Affects food production (autumn harvest,
// winter scarcity), march speed (winter mud/snow), and field supply drain.
const SEASONS = [
  { name: "봄",   foodMul: 1.00, moveMul: 1.00, supplyMul: 1.0 },
  { name: "여름", foodMul: 1.10, moveMul: 1.00, supplyMul: 1.0 },
  { name: "가을", foodMul: 1.35, moveMul: 1.00, supplyMul: 1.0 },
  { name: "겨울", foodMul: 0.55, moveMul: 0.82, supplyMul: 1.3 },
];
function seasonOf(day) {
  const idx = Math.floor(((day - 1) % 80) / 20);
  return { idx, ...SEASONS[idx] };
}

const TAX_MUL = { low: 0.6, medium: 1.0, high: 1.55 };
const TAX_MORALE = { low: +0.4, medium: 0.0, high: -0.6 }; // morale boost/drag for owner armies/cities
const CONSCRIPT_MUL = { low: 0.5, medium: 1.0, high: 1.9 };
const CONSCRIPT_HAPPY = { low: +0.1, medium: 0.0, high: -0.4 };

// Difficulty profile for bot empires. 2026-05 third pass: headless tournament
// (sim/tournament.js, 12 games × 25 sim-min × 6 strategies) showed RUSH-style
// (70% conquer, warprep, high tax/conscript) scoring 2-3× better than turtle
// or balanced — aggressive expand+conquer races for neutral cities, which
// snowballs into more economy and more troops. Profile updates:
//   normal: was 0.35/0.40/0.25 stable → 0.20/0.30/0.50 warprep — neutral
//     normal is now a meaningful threat, not a sparring partner
//   hard:   was 0.15/0.35/0.50 → 0.10/0.20/0.70 — full RUSH pattern
//   brutal: already RUSH-like, kept
//   easy:   kept passive (player should win easy mode)
// 2026-05 sixth pass: CRITICAL FIX — goldMul/foodMul/mpMul only multiplied the
// STARTING stockpile (600g/300f/6000mp), so ten minutes in, hard and brutal
// bots had the exact same economy as normal. incomeMul now scales their
// CONTINUOUS income in stepEmpireEconomy — this is what difficulty actually
// means. formSizeMul scales auto-formation batch sizes so the extra economy
// turns into bigger waves, not just bigger treasuries.
const BOT_DIFFICULTY = {
  easy: {
    goldMul: 0.7, foodMul: 0.7, mpMul: 0.7,
    incomeMul: 0.85, formSizeMul: 1.0,
    autoFormCap: 10,
    roleRatios: { guard: 0.55, expand: 0.35, conquer: 0.10 },
    internalMode: "stable",
  },
  normal: {
    goldMul: 1.0, foodMul: 1.0, mpMul: 1.0,
    incomeMul: 1.0, formSizeMul: 1.0,
    autoFormCap: 16,
    roleRatios: { guard: 0.20, expand: 0.30, conquer: 0.50 },
    internalMode: "warprep",
  },
  hard: {
    goldMul: 1.8, foodMul: 1.8, mpMul: 1.8,
    incomeMul: 1.55, formSizeMul: 1.3,
    autoFormCap: 28,
    roleRatios: { guard: 0.10, expand: 0.20, conquer: 0.70 },
    internalMode: "warprep",
  },
  brutal: {
    goldMul: 3.0, foodMul: 2.8, mpMul: 3.2,
    incomeMul: 2.3, formSizeMul: 1.7,
    autoFormCap: 50,
    roleRatios: { guard: 0.05, expand: 0.20, conquer: 0.75 },
    internalMode: "warprep",
  },
};

function makeEmpire(factionId, opts = {}) {
  const isBot = !!opts.bot;
  const profile = isBot ? (BOT_DIFFICULTY[opts.difficulty] || BOT_DIFFICULTY.normal) : null;
  const goldMul = profile ? profile.goldMul : 1;
  const foodMul = profile ? profile.foodMul : 1;
  const mpMul = profile ? profile.mpMul : 1;
  return {
    id: factionId,
    gold: Math.round(600 * goldMul),
    food: Math.round(300 * foodMul),
    manpower: Math.round(6000 * mpMul),
    taxRate: "medium",
    conscription: isBot && (opts.difficulty === "hard" || opts.difficulty === "brutal") ? "high" : "medium",
    posture: profile && profile.internalMode === "warprep" ? "aggressive" : "expand",
    // Bots default to full delegation; humans get auto-internal ON by default
    // (정성스럽게 매 도시 건물을 누르지 않아도 발전한다) but keep autoDelegate /
    // autoForm OFF so the player decides when to start delegating combat.
    autoDelegate: !!isBot,
    autoForm: !!isBot,
    autoInternal: true,
    internalMode: profile ? profile.internalMode : "stable",
    roleRatios: profile ? { ...profile.roleRatios } : { guard: 0.4, expand: 0.4, conquer: 0.2 },
    // null = 공격 위임 부대가 모든 비우방을 자유롭게 공격. faction id가 들어가면 해당 세력만 공략.
    conquerTargetId: null,
    // 원수(grudge) 점수 — combat damage 받을 때마다 가해 세력에게 누적. 높을수록 그 세력이
    // 우선 표적. 시간 경과에 따라 천천히 감쇠 (dailyEmpireTick에서 ×0.97).
    grudges: {},
    // 전공 통계 — 황제탭 표시용.
    stats: { kills: 0, losses: 0, citiesTaken: 0 },
    // Tag stays available so AI tick can read it.
    isBot,
    botDifficulty: profile ? opts.difficulty : null,
    // Continuous economy multipliers (applied every tick in stepEmpireEconomy).
    _incomeMul: profile ? (profile.incomeMul || 1) : 1,
    _formSizeMul: profile ? (profile.formSizeMul || 1) : 1,
  };
}

function makeCity(opts) {
  return {
    id: opts.id,
    ownerId: opts.ownerId, // null = neutral
    x: opts.x, y: opts.y,
    name: opts.name,
    // minor = procedural village (향/촌): smaller, quicker to take, less yield.
    minor: !!opts.minor,
    population: opts.population || (opts.isCapital ? 12 : opts.minor ? 3 : 6),
    maxPopulation: opts.isCapital ? 30 : opts.minor ? 10 : 18,
    growthAccum: 0,
    happiness: 80,
    buildings: {
      walls: opts.isCapital ? 1 : 0,
      // Capitals start with a barracks so initial 동원 works without building first.
      barracks: opts.isCapital ? 1 : 0,
      granary: 0, market: 0, watchtower: 0,
      farm: 0, magistrate: 0,
    },
    buildQueue: [], // {kind:'building'|'unit', key, days, progressDays, label}
    rallyPoint: null,
    isCapital: !!opts.isCapital,
    storedFood: opts.isCapital ? 80 : 40,
    siegeDays: 0,
    captureProgress: 0, // sim seconds of unopposed enemy occupation
  };
}

function cityVisionRadius(city) {
  // Bumped 2026-05: wider base radius + capital bonus + stronger watchtower scaling so
  // owning cities meaningfully reveals the surrounding region.
  return 12 + (city.isCapital ? 3 : 0) + city.buildings.watchtower * 4;
}

// Combined city/empire defense bonus when defender stands on this city tile.
function cityFortLevel(city) {
  return city.buildings.walls; // 0..3, used as fortLevel multiplier (matches army.fortLevel meaning)
}

// Daily resource production per city (returns {gold, food, manpower}).
// Tuned upward in 2026-05 round so income is felt within a few real seconds at default
// speed; the per-tick economy drip below makes gauges visibly rise.
function cityProduction(city) {
  if (!city.ownerId) return { gold: 0, food: 0, manpower: 0 };
  const pop = city.population;
  const b = city.buildings;
  // 농지: flat food per pop per level — raw production that doesn't need the
  // granary multiplier to be useful. 곳간 stays the % multiplier + storage role.
  const food = pop * (1.00 + b.granary * 0.70 + (b.farm || 0) * 0.50) + (city.isCapital ? 10 : 0);
  // 관청: small tax-administration gold bonus (collection efficiency).
  const gold = pop * (2.50 + b.market * 1.20 + (b.magistrate || 0) * 0.35) + (city.isCapital ? 18 : 0);
  // 2026-05 fifth pass: manpower 50 → 100 per pop AND barracks bonus.
  const manpower = pop * 100 + (b.barracks || 0) * pop * 25;
  return { gold, food, manpower };
}

function cityPopGrowthDelta(city, foodSurplusFlag) {
  // City grows if granary supports it and food not under siege starvation.
  const cap = city.maxPopulation + city.buildings.granary * 4;
  if (city.population >= cap) return 0;
  if (!foodSurplusFlag) return 0;
  // Slow growth: ~1 pop per 8-12 days at avg conditions.
  return 1 / (10 - city.buildings.granary);
}

// Add an item to a city's build queue. Returns { ok, error } and deducts cost from empire.
function enqueueBuild(city, empire, kind, key) {
  if (city.ownerId !== empire.id) return { ok: false, error: "not your city" };
  let gold = 0, manpower = 0, food = 0, days = 0, label = "";

  if (kind === "building") {
    const def = BUILDINGS[key];
    if (!def) return { ok: false, error: "unknown building" };
    const currentLevel = city.buildings[key] || 0;
    const queued = city.buildQueue.filter((q) => q.kind === "building" && q.key === key).length;
    const targetLevel = currentLevel + queued + 1;
    if (targetLevel > def.maxLevel) return { ok: false, error: "max level" };
    gold = def.gold[targetLevel - 1];
    manpower = (def.mp && def.mp[targetLevel - 1]) || 0;
    food = (def.food && def.food[targetLevel - 1]) || 0;
    days = def.days[targetLevel - 1];
    label = def.name + " " + targetLevel + "단계";
  } else if (kind === "unit") {
    const def = UNIT_TEMPLATES[key];
    if (!def) return { ok: false, error: "unknown unit" };
    gold = def.gold;
    manpower = def.manpower;
    days = def.days;
    days = days * (1 - city.buildings.barracks * 0.10);
    label = def.name;
  } else {
    return { ok: false, error: "unknown kind" };
  }

  if (empire.gold < gold) return { ok: false, error: "황금 부족 (" + gold + " 필요)" };
  if (empire.manpower < manpower) return { ok: false, error: "장정 부족 (" + manpower + " 필요)" };
  if (empire.food < food) return { ok: false, error: "식량 부족 (" + food + " 필요)" };

  empire.gold -= gold;
  empire.manpower -= manpower;
  empire.food -= food;
  city.buildQueue.push({
    kind, key, days, progressDays: 0, label,
    refundGold: gold, refundManpower: manpower, refundFood: food,
  });
  return { ok: true };
}

// Form an army of arbitrary size with a specific type and role.
// role ∈ "guard" | "delegate" | "conquer"
// 보병 계열 안에서의 병종 추첨: 수비군은 성벽 위의 궁노를, 공격군은 보병을 선호한다.
function footType(role) {
  const r = Math.random(), k = role === "guard" ? 0.35 : role === "conquer" ? 0.18 : 0.15;
  return r < k * 0.6 ? "archer" : r < k ? "crossbow" : "infantry";
}

function enqueueFormation(city, empire, type, size, role) {
  if (city.ownerId !== empire.id) return { ok: false, error: "내 도시가 아닙니다" };
  const def = FORM_RATES[type];
  if (!def) return { ok: false, error: "병종 오류" };
  // No practical cap — empires can field 大軍 of 100k+. Cost scales linearly,
  // training time scales with sqrt(size) so big armies do take longer.
  size = Math.max(100, Math.min(200000, Math.round(size || 0)));
  if (role === "delegate") role = "expand"; // legacy alias
  if (!ROLE_LABELS[role]) role = "expand";

  const gold = Math.ceil(def.goldPerSoldier * size);
  const manpower = Math.ceil(def.manpowerMul * size);
  const days = +(def.baseDays * Math.sqrt(size / 1000)).toFixed(1);

  if (empire.gold < gold) return { ok: false, error: "황금 부족 (" + gold + " 필요)" };
  if (empire.manpower < manpower) return { ok: false, error: "장정 부족 (" + manpower + " 필요)" };

  empire.gold -= gold;
  empire.manpower -= manpower;
  city.buildQueue.push({
    kind: "formation",
    type, size, role, days,
    progressDays: 0,
    label: `${ROLE_LABELS[role]} ${def.name} ${size.toLocaleString()}`,
    refundGold: gold, refundManpower: manpower,
  });
  return { ok: true };
}

function cancelBuildIndex(city, empire, idx) {
  if (city.ownerId !== empire.id) return;
  if (idx < 0 || idx >= city.buildQueue.length) return;
  const item = city.buildQueue.splice(idx, 1)[0];
  // 70% refund on all spent resources.
  empire.gold += Math.round((item.refundGold || 0) * 0.7);
  empire.manpower += Math.round((item.refundManpower || 0) * 0.7);
  empire.food += Math.round((item.refundFood || 0) * 0.7);
}

// Advance build queues each tick (dt in sim seconds). Uses ctx for completion side effects.
function advanceBuildQueues(game, dt) {
  for (const c of game.cities) {
    if (!c.ownerId) continue;
    if (c.buildQueue.length === 0) continue;
    const item = c.buildQueue[0];

    // BUGFIX: under siege, freeze unit/formation production. Before this, a
    // city under capture would still complete its buildQueue, spawning a fresh
    // defender on the city tile which immediately reset captureProgress to 0
    // — making the last city of a faction effectively uncapturable. Now:
    //   - enemy ON city tile (active capture): freeze all production
    //   - enemy adjacent (within 1 tile, sieging the walls): 35% rate
    //   - building (walls/granary/etc) progress is unaffected for adjacent
    //     siege — defenders can still reinforce walls, but no new units.
    let onTileEnemy = false;
    let adjEnemy = false;
    for (const a of game.armies) {
      if (!a.alive || a.ownerId === c.ownerId) continue;
      const d = Math.max(Math.abs(a.x - c.x), Math.abs(a.y - c.y));
      if (d === 0 && a.strength >= 100) { onTileEnemy = true; break; }
      if (d === 1 && a.strength >= 300) adjEnemy = true;
    }
    const isUnit = (item.kind === "unit" || item.kind === "formation");
    if (onTileEnemy && isUnit) continue;            // freeze military production entirely
    let siegeMul = 1.0;
    if (adjEnemy && isUnit) siegeMul = 0.35;
    if (onTileEnemy) siegeMul = 0;                  // also freeze buildings if invaders in city

    // Production rate: bigger cities build faster; barracks helps units.
    // 2026-05: bumped base + barracks bonus so unit training feels snappy.
    const popMul = 0.85 + c.population * 0.06;
    const barracksBonus = isUnit ? (1 + c.buildings.barracks * 0.20) : 1;
    const speed = popMul * barracksBonus * siegeMul;
    item.progressDays += (dt / SEC_PER_DAY) * speed;
    if (item.progressDays >= item.days) {
      completeBuildItem(game, c, item);
      c.buildQueue.shift();
    }
  }
}

function completeBuildItem(game, city, item) {
  if (item.kind === "building") {
    city.buildings[item.key] = (city.buildings[item.key] || 0) + 1;
    pushEmpireEvent(game, city.ownerId, `${city.name}: ${item.label} 완성`);
  } else if (item.kind === "unit") {
    const def = UNIT_TEMPLATES[item.key];
    spawnUnitFromCity(game, city, def, item.key);
  } else if (item.kind === "formation") {
    spawnFormationFromCity(game, city, item);
  }
}

function spawnFormationFromCity(game, city, item) {
  const def = FORM_RATES[item.type];
  if (!def) return;
  const id = "a" + Math.random().toString(36).slice(2, 8);
  const army = {
    id,
    ownerId: city.ownerId,
    x: city.x, y: city.y,
    type: def.type,
    name: city.name + "·" + def.name + (item.size >= 5000 ? " 대군" : item.size >= 2000 ? " 본대" : ""),
    strength: item.size,
    maxStrength: item.size,
    morale: 90, fatigue: 0, training: 65,
    supplyDays: 18, maxSupplyDays: 28,
    state: "defend", fortLevel: 0, fortBuildProgress: 0,
    target: null, path: [], moveProgress: 0,
    visionBase: def.visionBase || 6, alive: true,
    lastSupplyState: { connected: true, interdicted: false, length: 0 },
    orderQueue: [],
    policy: { kind: "manual" },
  };
  game.armies.push(army);

  // Apply role + attach the best available general for the job.
  applyFormationRole(game, army, city, item.role);
  assignGeneral(game, army, item.role);

  pushEmpireEvent(game, city.ownerId,
    `${city.name}: ${ROLE_LABELS[item.role] || ""} ${def.name} ${item.size} 편성 완료` +
    (army.generalName ? ` — ${army.generalName} 지휘` : ""));
}

function applyFormationRole(game, army, city, role) {
  if (role === "guard") {
    army.policy = { kind: "guard", cityId: city.id };
    return;
  }
  if (role === "expand" || role === "delegate") {
    // 평정: free-roaming with empire-posture defaults; doExpand handles the dispatch.
    army.policy = { kind: "expand" };
    return;
  }
  if (role === "conquer") {
    // Restrict to designated 공격 대상 세력 if set; fall back to any non-friendly.
    const emp = game.empires[army.ownerId];
    const targetId = emp && emp.conquerTargetId;
    let targets = game.cities.filter((c) => game.isHostile(army.ownerId, c.ownerId));
    if (targetId) {
      const restricted = targets.filter((c) => c.ownerId === targetId);
      if (restricted.length > 0) targets = restricted;
      else {
        const neutrals = targets.filter((c) => !c.ownerId);
        if (neutrals.length > 0) targets = neutrals;
      }
    }
    if (targets.length === 0) {
      army.policy = { kind: "conquer" };
      return;
    }
    const tgt = targets.reduce((b, c) => {
      const dB = Math.max(Math.abs(b.x - army.x), Math.abs(b.y - army.y));
      const dC = Math.max(Math.abs(c.x - army.x), Math.abs(c.y - army.y));
      return dC < dB ? c : b;
    }, targets[0]);
    army.policy = { kind: "conquer", primaryCityId: tgt.id };
    const { findPath } = require("./pathfinding");
    const path = findPath(game.map, { x: army.x, y: army.y }, { x: tgt.x, y: tgt.y });
    if (path) { army.path = path; army.state = "attack"; army.target = { x: tgt.x, y: tgt.y }; }
  }
}

function spawnUnitFromCity(game, city, def, key) {
  const id = "a" + Math.random().toString(36).slice(2, 8);
  const army = {
    id,
    ownerId: city.ownerId,
    x: city.x, y: city.y,
    type: def.type,
    name: city.name + "·" + def.name,
    strength: def.baseStr,
    maxStrength: def.baseStr,
    morale: 90, fatigue: 0, training: 65,
    supplyDays: 18, maxSupplyDays: 28,
    state: "defend", fortLevel: 0, fortBuildProgress: 0,
    target: null, path: [], moveProgress: 0,
    visionBase: def.visionBase || 6, alive: true,
    lastSupplyState: { connected: true, interdicted: false, length: 0 },
    orderQueue: [],
    policy: { kind: "manual" },
  };
  game.armies.push(army);

  const empire = game.empires[city.ownerId];

  // Auto-delegation: assign a delegated role per empire.roleRatios shortfall.
  if (empire && empire.autoDelegate) {
    const own = game.armies.filter((aa) => aa.alive && aa.ownerId === city.ownerId);
    const role = pickUnderfilledRole(empire, own);
    if (role === "guard") {
      const cities = game.cities.filter((cc) => cc.ownerId === city.ownerId);
      const enemies = game.armies.filter((aa) => aa.alive && game.isHostile(city.ownerId, aa.ownerId));
      let target = city;
      if (cities.length && enemies.length) {
        target = cities.reduce((best, cc) => {
          const dB = enemies.reduce((m, e) => Math.min(m, Math.max(Math.abs(best.x - e.x), Math.abs(best.y - e.y))), Infinity);
          const dC = enemies.reduce((m, e) => Math.min(m, Math.max(Math.abs(cc.x - e.x), Math.abs(cc.y - e.y))), Infinity);
          return dC < dB ? cc : best;
        }, city);
      }
      army.policy = { kind: "guard", cityId: target.id };
      if (target.x !== army.x || target.y !== army.y) {
        const { findPath } = require("./pathfinding");
        const path = findPath(game.map, { x: army.x, y: army.y }, { x: target.x, y: target.y });
        if (path) { army.path = path; army.state = "march"; army.target = { x: target.x, y: target.y }; }
      }
    } else if (role === "conquer") {
      army.policy = { kind: "conquer" };
    } else {
      army.policy = { kind: "expand" };
    }
  } else if (city.rallyPoint) {
    // Manual rally
    const goal = city.rallyPoint;
    if (goal.x !== city.x || goal.y !== city.y) {
      army.target = goal;
      const { findPath } = require("./pathfinding");
      const path = findPath(game.map, { x: city.x, y: city.y }, goal);
      if (path) { army.path = path; army.state = "march"; }
    }
  }

  pushEmpireEvent(game, city.ownerId, `${city.name}: ${def.name} 모병 완료 (${def.baseStr}) [${policyTag(army.policy)}]`);
}

function pushEmpireEvent(game, ownerId, text) {
  game.events.push({ t: game.simTime, day: game.day, ownerId, text });
}
function policyTag(p) {
  if (!p) return "직접";
  return ({ manual: "직접", guard: "수비", expand: "평정", conquer: "공격",
           siege: "공략", hunt: "사냥", auto: "위임" })[p.kind] || p.kind;
}

// Daily empire tick - called from game stepDailyTick.
// Map an army policy to its delegated role bucket for ratio accounting.
function armyRoleBucket(a) {
  const k = a.policy?.kind || "manual";
  if (k === "guard") return "guard";
  if (k === "expand") return "expand";
  if (k === "conquer") return "conquer";
  if (k === "auto") return "expand"; // legacy auto behaves like expand
  return null; // manual / siege / hunt — not counted toward ratios
}

// Pick which role most needs reinforcement based on current strength distribution.
function pickUnderfilledRole(emp, myArmies) {
  const ratios = emp.roleRatios || { guard: 0.4, expand: 0.4, conquer: 0.2 };
  const totals = { guard: 0, expand: 0, conquer: 0 };
  let total = 0;
  for (const a of myArmies) {
    const b = armyRoleBucket(a);
    if (b) { totals[b] += a.strength; total += a.strength; }
  }
  if (total === 0) {
    // Pick the role with highest ratio when starting from zero.
    return Object.entries(ratios).sort((x, y) => y[1] - x[1])[0][0];
  }
  // Compute "shortfall" = target_share - actual_share. Pick max shortfall.
  let bestRole = "guard", bestShort = -Infinity;
  for (const r of ["guard", "expand", "conquer"]) {
    const target = ratios[r] || 0;
    const actual = totals[r] / total;
    const shortfall = target - actual;
    if (shortfall > bestShort) { bestShort = shortfall; bestRole = r; }
  }
  return bestRole;
}

// Auto-formation: when emp.autoForm is on, queue one new formation/day per empire.
// Role is chosen to fill the most under-represented slot vs roleRatios.
function autoFormDaily(game, playerId) {
  const emp = game.empires[playerId];
  if (!emp || !emp.autoForm) return;
  if (emp.food < 0) return;
  // 2026-05 fifth pass: bots felt weak — they hoarded mp because autoFormOne
  // capped batch size at 8000 even with 50k mp surplus. More passes/day so
  // surplus actually converts to armies. brutal: 5, hard: 3, normal: 2.
  const passes = emp.botDifficulty === "brutal" ? 5
               : emp.botDifficulty === "hard"   ? 3
               : emp.botDifficulty === "normal" ? 2
               : 1;
  for (let p = 0; p < passes; p++) autoFormOne(game, playerId);
}

function autoFormOne(game, playerId) {
  const emp = game.empires[playerId];
  if (!emp || !emp.autoForm) return;
  if (emp.food < 0) return;

  const myCities = [];
  for (const c of game.cities) if (c.ownerId === playerId) myCities.push(c);
  if (myCities.length === 0) return;

  const myArmies = [];
  for (const a of game.armies) if (a.alive && a.ownerId === playerId) myArmies.push(a);
  // No hard cap on army count — empires can grow as big as resources allow.
  // Only gate is the in-flight queue depth so we don't dump a hundred orders at once.
  let queuedFormations = 0;
  for (const c of myCities) for (const q of c.buildQueue) if (q.kind === "formation") queuedFormations++;
  if (queuedFormations >= 5) return;

  const candidates = myCities.filter((c) => {
    if (c.buildQueue.length >= 3) return false;
    const formsHere = c.buildQueue.filter((q) => q.kind === "formation").length;
    return formsHere === 0;
  });
  if (candidates.length === 0) return;
  // Prefer barracks-equipped cities (faster build) then biggest population.
  candidates.sort((a, b) => {
    const ba = a.buildings.barracks >= 1 ? 1 : 0;
    const bb = b.buildings.barracks >= 1 ? 1 : 0;
    if (ba !== bb) return bb - ba;
    return b.population - a.population;
  });
  const city = candidates[0];

  // Pick role (수비/평정/공격) by ratio shortfall.
  const role = pickUnderfilledRole(emp, myArmies);

  // Type bias by chosen role. Tournament data (CAV preset, +40% cavalry, was
  // top-3 of 6) confirmed that more cavalry → faster neutral capture → snowball.
  // Bumped conquer 0.45 → 0.60 and expand 0.25 → 0.40. Guard stays infantry —
  // cheap, walls love them.
  const r = Math.random();
  let unitType;
  if (role === "conquer")     unitType = r < 0.60 ? "cavalry" : footType(role);
  else if (role === "guard")  unitType = r < 0.10 ? "cavalry" : footType(role);
  else /* expand */           unitType = r < 0.40 ? "cavalry" : footType(role);

  // 2026-05 fifth pass: added 12k/18k tiers so resource-rich (brutal especially)
  // empires actually field 大軍. Before this, autoForm capped at 8k so a brutal
  // bot sitting on 80k mp couldn't translate it into shock force — they kept
  // accumulating mp while only fielding 8k units. Now they spawn proportional
  // batches up to 18k for the top tier.
  const baseSize = (emp.gold > 35000 && emp.manpower > 70000) ? 18000  // 거대 대군
             : (emp.gold > 20000 && emp.manpower > 40000) ? 12000  // 본진
             : (emp.gold > 12000 && emp.manpower > 25000) ? 8000
             : (emp.gold > 5000  && emp.manpower > 12000) ? 4000
             : (emp.gold > 1500  && emp.manpower > 3500)  ? 2000
             : (emp.gold > 700   && emp.manpower > 1500)  ? 1200
             : (emp.gold > 300   && emp.manpower > 900)   ? 800
             : 0;
  if (baseSize === 0) return;
  // Difficulty wave scaling: hard ×1.3, brutal ×1.7 — extra income becomes
  // bigger formations, not idle treasury.
  const size = Math.round(baseSize * (emp._formSizeMul || 1) / 100) * 100;

  const def = FORM_RATES[unitType];
  const goldNeed = Math.ceil(def.goldPerSoldier * size);
  const mpNeed = Math.ceil(def.manpowerMul * size);
  if (emp.gold < goldNeed || emp.manpower < mpNeed) return;

  enqueueFormation(city, emp, unitType, size, role);
}

// Auto-internal-affairs: when emp.autoInternal is on, each empire's cities auto-enqueue
// a building if they have a free slot, prioritized by internalMode:
//   "stable"  -> walls -> granary -> market -> watchtower -> barracks
//   "warprep" -> walls -> barracks -> watchtower -> market -> granary
function autoInternalDaily(game, playerId) {
  const emp = game.empires[playerId];
  if (!emp || !emp.autoInternal) return;
  // Food crisis override: if empire food is in deficit, granary jumps to top priority
  // regardless of internal mode. Otherwise we'd build barracks while starving.
  const starving = emp.food < 0 || (emp._foodShortage || 0) > 0;
  const order = starving
    ? ["farm", "granary", "walls", "market", "barracks", "watchtower", "magistrate"]
    : emp.internalMode === "warprep"
      ? ["walls", "barracks", "farm", "watchtower", "market", "granary", "magistrate"]
      : ["walls", "farm", "granary", "market", "magistrate", "watchtower", "barracks"];
  for (const c of game.cities) {
    if (c.ownerId !== playerId) continue;
    if (c.buildQueue.length >= 2) continue;
    // Don't stack two of the same building.
    const queuedBld = (k) => c.buildQueue.filter((q) => q.kind === "building" && q.key === k).length;
    let picked = null;
    for (const key of order) {
      const cap = c.isCapital && key === "walls" ? 3 : 3;
      const cur = (c.buildings[key] || 0) + queuedBld(key);
      if (cur >= cap) continue;
      // Skip granary if pop tiny; skip barracks if already 2 and not capital.
      if (key === "granary" && c.population < 5) continue;
      // Cost check (approx — enqueueBuild will validate).
      picked = key;
      break;
    }
    if (picked) enqueueBuild(c, emp, "building", picked);
  }
}

// Continuous economy tick — runs every game tick with `dt` sim seconds. Income and
// upkeep are accumulated proportionally so resource gauges visibly tick up at any
// speed rather than only landing in a chunk at each day boundary.
function stepEmpireEconomy(game, dt) {
  if (dt <= 0) return;
  const days = dt / SEC_PER_DAY;

  // Anti-snowball: count cities per faction, find the leader. Used for two
  // mechanics computed below:
  //   - Administrative overhead: empires beyond 8 cities suffer corruption /
  //     communication lag → -3% gold per excess city, capped at -50%.
  //   - Underdog catch-up: if you have <50% of the leader's cities, you get
  //     +30% gold/manpower/food (peasants flock to a unifying banner, etc).
  // Together these soften the "rich get richer" loop without removing it.
  const cityCount = {};
  let leaderCount = 0;
  for (const f of game.factions) cityCount[f.id] = 0;
  for (const c of game.cities) if (c.ownerId && cityCount[c.ownerId] != null) cityCount[c.ownerId]++;
  for (const k of Object.keys(cityCount)) if (cityCount[k] > leaderCount) leaderCount = cityCount[k];

  // 관청 admin capacity per faction: each magistrate level = +0.5 city the
  // empire can govern before overhead kicks in.
  const adminCap = {};
  for (const c of game.cities) {
    if (!c.ownerId || !c.buildings) continue;
    adminCap[c.ownerId] = (adminCap[c.ownerId] || 0) + (c.buildings.magistrate || 0) * 0.5;
  }

  for (const f of game.factions) {
    const emp = game.empires[f.id];
    if (!emp) continue;
    const own = cityCount[f.id] || 0;
    const overhead = Math.max(0, own - 8 - (adminCap[f.id] || 0));
    const overheadMul = Math.max(0.5, 1 - 0.03 * overhead);
    const ratio = leaderCount > 0 ? own / leaderCount : 1;
    const underdogMul = (ratio < 0.5 && leaderCount >= 4) ? 1.30 : 1.0;
    emp._overheadMul = overheadMul; // expose for HUD
    emp._underdogMul = underdogMul;

    const season = seasonOf(game.day);
    let goldIn = 0, foodIn = 0, mpIn = 0;
    for (const c of game.cities) {
      if (c.ownerId !== f.id) continue;
      // Low-happiness suppression — captured cities can't be milked while
      // smoldering. <10 → 20%, <25 → 50%, <50 → 85%, else full.
      const happy = c.happiness ?? 70;
      const happyMul = happy < 10 ? 0.20 : happy < 25 ? 0.50 : happy < 50 ? 0.85 : 1.0;
      const p = cityProduction(c);
      foodIn += p.food * happyMul * season.foodMul * weatherMod.current(game).foodMul;
      goldIn += p.gold * TAX_MUL[emp.taxRate] * happyMul;
      // mp coefficient 0.04 → 0.055 (+37%): combined with pop*100 (was pop*50),
      // net mp/day is ~2.7× faster than the original tuning.
      mpIn += p.manpower * 0.055 * CONSCRIPT_MUL[emp.conscription] * happyMul;
    }
    goldIn *= overheadMul * underdogMul;
    foodIn *= underdogMul;            // food not penalized by overhead (granaries scale locally)
    mpIn   *= underdogMul;            // manpower also affected by underdog only
    // 난이도 지속 수입 배율 — hard ×1.55, brutal ×2.3 (bots only; humans 1.0).
    const incMul = emp._incomeMul || 1;
    goldIn *= incMul; foodIn *= incMul; mpIn *= incMul;
    let upGold = 0, upFood = 0;
    for (const a of game.armies) {
      if (!a.alive || a.ownerId !== f.id) continue;
      const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat");
      const inCombat = a._lastCombatT && (game.simTime - a._lastCombatT) < 4;
      // Idle on a friendly city tile = fed by the city's stockpile, ~zero empire cost.
      // Idle in the field = small supply train cost. Moving/combat = full campaign cost.
      // O(1) coordinate lookup (game.cityAt) — the old per-army city scan was
      // armies × cities × factions per tick, brutal on the ×5 map.
      let onFriendlyCity = false;
      if (!moving) {
        const cc = game.cityAt ? game.cityAt(a.x, a.y) : null;
        onFriendlyCity = !!(cc && cc.ownerId === f.id);
      }
      // 2026-05 second pass: lowered active rates so a healthy empire can sustain
      // a 大軍 in the field. Moving 0.020 → 0.013, combat 0.028 → 0.019, idle field
      // 0.0055 → 0.0038. Idle on friendly city stays free.
      const foodPerK = inCombat ? 0.019 : moving ? 0.013 : (onFriendlyCity ? 0 : 0.0038);
      const goldPerK = inCombat ? 0.0080 : moving ? 0.0050 : (onFriendlyCity ? 0.0010 : 0.0022);
      upFood += a.strength * foodPerK;
      upGold += a.strength * goldPerK;
    }
    const netFood = (foodIn - upFood) * days;
    const netGold = (goldIn - upGold) * days;
    emp.food += netFood;
    emp.gold += netGold;
    emp.manpower += mpIn * days;

    // Food can NOT go negative. If we tried to go below zero, the deficit becomes
    // a hunger debt that propagates to the armies (they lose supplyDays faster)
    // and to cities (happiness/population in the daily handler).
    if (emp.food < 0) {
      const shortage = -emp.food;
      emp.food = 0;
      emp._foodShortage = (emp._foodShortage || 0) + shortage;
    } else if (emp._foodShortage && emp.food > 0) {
      // Surplus while we have outstanding hunger debt: pay it down.
      const pay = Math.min(emp.food, emp._foodShortage);
      emp.food -= pay;
      emp._foodShortage -= pay;
      if (emp._foodShortage < 0.001) emp._foodShortage = 0;
    }
    // Gold floor stays at -100 (debt mechanic for empires running deficits) since
    // the daily tick already penalizes morale when emp.gold < 0.
    if (emp.gold < -100) emp.gold = -100;
  }
}

// Daily-only effects: pop growth, food-surplus stockpile, starvation/bankruptcy events,
// and the auto-form / auto-internal scheduler. Resource flow itself moved to stepEmpireEconomy.
function dailyEmpireTick(game) {
  for (const f of game.factions) {
    const emp = game.empires[f.id];
    if (!emp) continue;
    // Decay grudges slowly so old grievances fade if the offender stops attacking.
    if (emp.grudges) {
      for (const k of Object.keys(emp.grudges)) {
        emp.grudges[k] *= 0.97;
        if (emp.grudges[k] < 50) delete emp.grudges[k];
      }
    }
    autoInternalDaily(game, f.id);
    autoFormDaily(game, f.id);

    const foodSurplus = emp.food > 0;
    const underdog = (emp._underdogMul || 1) > 1.0;
    for (const c of game.cities) {
      if (c.ownerId !== f.id) continue;
      const sup = c.siegeDays > 0;
      if (!sup && foodSurplus && emp.food > c.population) {
        // Underdog catch-up: losing faction's cities also breed faster, not
        // just earn more — gives a real comeback path (more pop → more
        // production → more troops). +50% growth rate when underdog.
        const popGrowth = cityPopGrowthDelta(c, foodSurplus) * (underdog ? 1.5 : 1.0);
        c.growthAccum += popGrowth;
        if (c.growthAccum >= 1) {
          c.growthAccum -= 1;
          c.population = Math.min(c.maxPopulation + c.buildings.granary * 4, c.population + 1);
          pushEmpireEvent(game, f.id, `${c.name}: 인구 ${c.population}`);
        }
      }
      if (foodSurplus) c.storedFood = Math.min(200, c.storedFood + 1);

      // 2026-05 fifth pass: rebellion mechanic, RELAXED. Previous tuning made
      // captured cities flip back to neutral too often when stacked with food
      // shortage or siege pressure. Now it's a true edge case — only triggers
      // when a city has been deeply neglected (happiness < 8) for 12+ days
      // AND no nearby garrison (3-tile radius, 150+ troops). Capitals immune.
      if (!c.isCapital && c.happiness < 8) {
        let garrisoned = false;
        for (const a of game.armies) {
          if (!a.alive || a.ownerId !== f.id) continue;
          if (Math.max(Math.abs(a.x - c.x), Math.abs(a.y - c.y)) <= 3 && a.strength >= 150) {
            garrisoned = true; break;
          }
        }
        if (garrisoned) {
          c._revoltDays = 0;
          c.happiness = Math.min(100, c.happiness + 2); // garrison calms quickly
        } else {
          c._revoltDays = (c._revoltDays || 0) + 1;
          // Need 12 days of severe neglect before any revolt chance, then 8%/day.
          if (c._revoltDays >= 12 && Math.random() < 0.08) {
            pushEmpireEvent(game, f.id, `${c.name} 반란 — 중립화`);
            pushEmpireEvent(game, null, `${c.name}에서 반란 발생, 중립으로 돌아감`);
            c.ownerId = null;
            c.buildQueue = [];
            c._revoltDays = 0;
            c.happiness = 50;
            for (let i = game.supplyNodes.length - 1; i >= 0; i--) {
              if (game.supplyNodes[i].fromCity === c.id) game.supplyNodes.splice(i, 1);
            }
          }
        }
      } else {
        c._revoltDays = 0;
        // Faster happiness recovery (0.4 → 1.5/day). Captured cities settle
        // in ~3 weeks of peaceful rule instead of being permanently grumpy.
        // 관청 adds +0.5 recovery and +4 cap per level — invest in governance
        // and a city becomes both productive and revolt-proof.
        const mag = (c.buildings && c.buildings.magistrate) || 0;
        const occupationDays = c._occupationDays != null
          ? (game.simTime - c._occupationDays) / SEC_PER_DAY : Infinity;
        const cap = (occupationDays < 10 ? 65 : 75) + mag * 4;
        const rec = 1.5 + mag * 0.5;
        if (c.happiness < cap) c.happiness = Math.min(cap, c.happiness + rec);
      }
    }

    // Hunger penalty when the empire ran a food deficit since last daily tick.
    // emp.food is floored at 0 in stepEmpireEconomy; the unmet demand is tracked
    // in emp._foodShortage. While that debt exists, cities lose happiness and
    // population, and armies lose extra supply days.
    if (emp._foodShortage > 0) {
      // 2026-05 second pass: starvation now bites for real. Cities lose 9 happy
      // per day (was 4) with 50% chance of losing pop (was 25%); armies burn
      // 3.5 supplyDays/day (was 1.5) and lose morale 4/day on top — supplyFactor
      // tanks them to ~45% combat power within a few days of debt.
      for (const c of game.cities) {
        if (c.ownerId !== f.id) continue;
        c.happiness = Math.max(0, c.happiness - 9);
        if (Math.random() < 0.5 && c.population > 1) c.population -= 1;
      }
      for (const a of game.armies) {
        if (!a.alive || a.ownerId !== f.id) continue;
        a.supplyDays = Math.max(-8, a.supplyDays - 3.5);
        a.morale = Math.max(0, a.morale - 2);  // was -4, food shortage less brutal on morale
      }
      // Debt decays slower (5→3) so a serious shortage actually persists for
      // multiple days of pain rather than washing out in one tick.
      emp._foodShortage = Math.max(0, emp._foodShortage - 3);
    }
    if (emp.gold < 0) {
      for (const a of game.armies) {
        if (a.ownerId === f.id) a.morale = Math.max(0, a.morale - 1.5);
      }
    }

    // Adaptive role rebalancing for bots — delegation IQ upgrade. The fixed
    // ratios set at game start no longer fit late-game; we slide them based
    // on observable conditions:
    //   - Many neutrals left → favor expand (claim free real estate)
    //   - We're the leader and others are weak → favor conquer (finish them)
    //   - We're underdog (≤50% of leader's cities) → favor guard (survive,
    //     let big-empire overhead and underdog catch-up rebuild us)
    //   - Most other cases → drift back toward profile baseline
    // Shift is small per day (10%) so behavior remains stable.
    if (emp.isBot) adaptiveRoleShift(game, f.id);
  }
}

function adaptiveRoleShift(game, fid) {
  const emp = game.empires[fid];
  if (!emp || !emp.roleRatios) return;
  if (emp._stratLock) return; // tournament harness pins fixed ratios for testing
  let mine = 0, leader = 0, neutrals = 0;
  for (const c of game.cities) {
    if (!c.ownerId) { neutrals++; continue; }
    if (c.ownerId === fid) mine++;
  }
  for (const k of Object.keys(game.empires || {})) {
    let n = 0;
    for (const c of game.cities) if (c.ownerId === k) n++;
    if (n > leader) leader = n;
  }
  const totalCities = game.cities.length || 1;
  const neutralFrac = neutrals / totalCities;
  const myShare = leader > 0 ? mine / leader : 1;

  // Target ratios based on phase. Sum must be 1.
  let tg, te, tc;
  if (neutralFrac > 0.35) {
    // Early game — lots of neutrals. Race for them.
    tg = 0.15; te = 0.55; tc = 0.30;
  } else if (myShare >= 1.0 && neutralFrac < 0.15) {
    // We are leader, few neutrals — crush rivals.
    tg = 0.08; te = 0.12; tc = 0.80;
  } else if (myShare < 0.5) {
    // Underdog — circle the wagons. Anti-snowball underdog buffs do the rest.
    tg = 0.55; te = 0.25; tc = 0.20;
  } else {
    // Mid game balanced.
    tg = 0.20; te = 0.30; tc = 0.50;
  }
  // Slide 10% toward target each day.
  const r = emp.roleRatios;
  r.guard   = (r.guard   || 0) * 0.9 + tg * 0.1;
  r.expand  = (r.expand  || 0) * 0.9 + te * 0.1;
  r.conquer = (r.conquer || 0) * 0.9 + tc * 0.1;
  const sum = r.guard + r.expand + r.conquer;
  if (sum > 0) { r.guard /= sum; r.expand /= sum; r.conquer /= sum; }
}

// Capture rule: enemy occupies city tile and no defender. Walls give time + attrition.
// Required: 1 + walls * 1.5 sim days (60 sim sec/day). Each day attacker loses to wall fire.
const SEC_PER_DAY_LOCAL = 60;
function processCaptures(game, dt) {
  // One coordinate-bucketed pass over armies instead of cities × armies filters.
  const byCoord = new Map();
  for (const a of game.armies) {
    if (!a.alive) continue;
    const k = a.y * 100000 + a.x;
    let arr = byCoord.get(k);
    if (!arr) { arr = []; byCoord.set(k, arr); }
    arr.push(a);
  }
  for (const c of game.cities) {
    const occupants = byCoord.get(c.y * 100000 + c.x) || [];
    if (occupants.length === 0) {
      // No one here - reset siege timer slowly.
      c.captureProgress = Math.max(0, c.captureProgress - (dt || 0) * 0.5);
      continue;
    }
    const defender = c.ownerId ? occupants.find((a) => a.ownerId === c.ownerId) : null;
    const attacker = occupants.find((a) => game.isHostile(a.ownerId, c.ownerId));
    if (defender || !attacker) {
      // Defender present (or only neutral occupant) - reset.
      c.captureProgress = 0;
      continue;
    }

    // Unopposed enemy on city tile: walls slow capture.
    const walls = c.buildings ? c.buildings.walls : 0;
    const requiredDays = c.isCapital ? (1.5 + walls * 2) : (1 + walls * 1.5);
    const requiredSec = requiredDays * SEC_PER_DAY_LOCAL;
    c.captureProgress += (dt || 0);

    // Capture attrition. Even a wall-less neutral hamlet has militia + civilians who
    // resist; walls add proper counter-fire on top. Population scales the baseline so
    // a sleepy village doesn't shred a large army, and a big metropolis hurts.
    // 2026-05: neutral cities now bite harder. They tend to have walls=0, so the old
    // baseline alone made them feel free to take — bumped baseline ×3.5 plus a flat
    // militia rate that only applies to neutrals (organised resistance from townsmen).
    const isNeutral = !c.ownerId;
    const popFactor = Math.max(0.5, Math.min(2.8, c.population / 8));
    const baselineRate = (isNeutral ? 0.0014 : 0.0004) * popFactor;
    const wallRate = 0.0006 * walls;
    const militiaRate = isNeutral ? 0.0012 : 0;       // unwalled neutral still hurts
    const dmgPerSec = attacker.strength * (baselineRate + wallRate + militiaRate);
    const dmg = dmgPerSec * (dt || 0);
    if (dmg > 0) {
      // Accumulate fractional damage and only deduct whole soldiers, so strength
      // stays an integer.
      attacker._captureDmgAccum = (attacker._captureDmgAccum || 0) + dmg;
      const whole = Math.floor(attacker._captureDmgAccum);
      if (whole > 0) {
        attacker._captureDmgAccum -= whole;
        attacker.strength = Math.max(0, attacker.strength - whole);
      }
      if (attacker.strength <= 0) {
        attacker.alive = false;
        releaseGeneral(game, attacker, true);
        const reason = walls > 0 ? "성벽 화살" : "수성 저항";
        pushEmpireEvent(game, attacker.ownerId, `${attacker.name} ${reason}에 와해 (${c.name})`);
        c.captureProgress = 0;
        continue;
      }
    }

    if (c.captureProgress >= requiredSec) {
      const previousOwner = c.ownerId;
      c.ownerId = attacker.ownerId;
      c.population = Math.max(2, Math.floor(c.population * 0.7));
      c.buildQueue = [];
      c.siegeDays = 0;
      // Capture happiness hit relaxed: -30 → -15. Starts at ~55 (was ~40),
      // well above the new revolt threshold (<8), so a captured city in
      // peacetime is safe even without immediate garrison.
      c.happiness = Math.max(40, (c.happiness || 70) - 15);
      c.captureProgress = 0;
      c._occupationDays = game.simTime;  // start the 10-day settling clock
      c._revoltDays = 0;
      // Conqueror's state had been locked to "attack" while sieging; flip back to
      // defend so the AI scheduler picks them up for the next campaign rather than
      // leaving them frozen on the now-friendly tile.
      attacker.state = "defend";
      attacker.path = [];
      attacker.target = null;

      pushEmpireEvent(game, null, `${c.name} 점령됨 (${factionName(game, previousOwner) || "중립"} → ${factionName(game, c.ownerId)})`);

      // 전공 기록 + 장수 등용: every 3rd captured city attracts a new general
      // to the conqueror's banner (talent flocks to the rising power).
      const conqEmp = game.empires[c.ownerId];
      if (conqEmp) {
        if (!conqEmp.stats) conqEmp.stats = { kills: 0, losses: 0, citiesTaken: 0 };
        conqEmp.stats.citiesTaken++;
        if (conqEmp.stats.citiesTaken % 3 === 0) recruitGeneral(game, c.ownerId);
      }

      game.supplyNodes = game.supplyNodes.filter((n) => !(n.x === c.x && n.y === c.y));
      game.supplyNodes.push({ x: c.x, y: c.y, ownerId: c.ownerId, fromCity: c.id });
    }
  }
}

function factionName(game, id) {
  const f = game.factions.find((ff) => ff.id === id);
  return f ? f.name : null;
}

// Auto-merge daily pass. Tiny shards drag the simulation (each army runs
// pathfinding, supply BFS, vision, policy, render) without contributing combat
// power — consolidating them speeds up the tick AND makes delegated armies
// actually win fights instead of arriving in trickles. Rules:
//   - same owner, same unit type, same policy.kind (so we don't fold a 공격
//     into a 수비 by accident)
//   - within 1 tile (chebyshev), both alive
//   - source is "small" (< 1200) — anything bigger keeps its independence
//   - target wasn't in combat in the last 6 sim sec (don't yank reinforcements
//     mid-engagement; that's what the policy ticker does deliberately)
//   - resulting army stays under MAX_MERGED so we don't roll up 100k blobs in
//     one pass
//   - manual policy is skipped (player is steering it directly)
function autoMergeStep(game) {
  const SMALL_THRESHOLD = 1200;
  const MERGE_RADIUS = 1;
  const MAX_MERGED = 30000;
  const RECENT_COMBAT_SEC = 6;
  const recent = (a) => a._lastCombatT && (game.simTime - a._lastCombatT) < RECENT_COMBAT_SEC;

  const byFaction = {};
  for (const a of game.armies) {
    if (!a.alive) continue;
    if (a.state === "retreat" || a.state === "build") continue;
    if (recent(a)) continue;
    (byFaction[a.ownerId] = byFaction[a.ownerId] || []).push(a);
  }
  let mergedCount = 0;
  for (const ownerId of Object.keys(byFaction)) {
    const armies = byFaction[ownerId];
    // Sort smallest-first so leaf shards get absorbed before mid-size units do.
    armies.sort((a, b) => a.strength - b.strength);
    for (const small of armies) {
      if (!small.alive) continue;
      if (small.strength >= SMALL_THRESHOLD) continue;
      const polKind = small.policy?.kind || "manual";
      if (polKind === "manual") continue;
      let best = null, bestSize = -1;
      for (const target of armies) {
        if (target === small || !target.alive) continue;
        if (target.type !== small.type) continue;
        const tKind = target.policy?.kind || "manual";
        if (tKind !== polKind) continue;
        // Guard armies must share the same cityId so we don't yank one city's
        // garrison to another's.
        if (polKind === "guard" && target.policy?.cityId !== small.policy?.cityId) continue;
        const dist = Math.max(Math.abs(small.x - target.x), Math.abs(small.y - target.y));
        if (dist > MERGE_RADIUS) continue;
        if (target.strength + small.strength > MAX_MERGED) continue;
        if (target.strength > bestSize) { best = target; bestSize = target.strength; }
      }
      if (!best) continue;
      const tot = best.strength + small.strength;
      best.morale = (best.morale * best.strength + small.morale * small.strength) / tot;
      best.fatigue = (best.fatigue * best.strength + small.fatigue * small.strength) / tot;
      best.training = (best.training * best.strength + small.training * small.strength) / tot;
      best.supplyDays = Math.min(best.supplyDays, small.supplyDays);
      best.strength = tot;
      best.maxStrength += small.maxStrength;
      // General handoff: if the absorbing army is unled, the small army's
      // general takes command of the combined force; otherwise they step back
      // into the pool (no death roll — merging isn't a defeat).
      if (small.generalName && !best.generalName && game.generals) {
        const g = game.generals.find((gg) => gg.armyId === small.id);
        if (g) {
          g.armyId = best.id;
          best.generalName = small.generalName;
          best._gen = small._gen;
          small.generalName = null; small._gen = null;
        }
      } else if (small.generalName) {
        releaseGeneral(game, small, false);
      }
      small.alive = false;
      mergedCount++;
    }
  }
  return mergedCount;
}

// Capital militia. When an enemy is within 2 tiles of any of your capitals,
// the populace rises and we spawn a free 500-strong infantry militia at the
// capital — once per ~5 sim-days per capital. Concrete defensive payoff: a
// turtle player gets emergency reinforcements when invaded, so they CAN ride
// out a siege long enough for the besieger's supply (above) to break.
function capitalMilitiaTick(game) {
  for (const c of game.cities) {
    if (!c.ownerId) continue;
    const radius = c.isCapital ? 2 : 1;
    const cooldown = c.isCapital ? 5 : 6;
    if (game.simTime - (c._lastMilitiaT || -1000) < cooldown * SEC_PER_DAY) continue;
    if (!c.isCapital && (c.happiness ?? 70) < 50) continue;
    // BUGFIX: skip militia spawn if an enemy is actively on the city tile
    // (siege underway). Otherwise the militia immediately resets captureProgress
    // and the attacker can never finish — last cities become uncapturable. Once
    // they're inside the gates, the populace can't repel them anymore.
    let onTileEnemy = false;
    let threatened = false;
    for (const e of game.armies) {
      if (!e.alive || !game.isHostile(c.ownerId, e.ownerId)) continue;
      if (e.x === c.x && e.y === c.y && e.strength >= 200) { onTileEnemy = true; break; }
      if (Math.max(Math.abs(e.x - c.x), Math.abs(e.y - c.y)) <= radius && e.strength >= 300) {
        threatened = true;
      }
    }
    if (onTileEnemy) continue;
    if (!threatened) continue;
    // Per-city total militia cap (5 spawns lifetime per city) — the population
    // pool isn't infinite. Last city of a dying faction can't be saved forever.
    if ((c._militiaCount || 0) >= 5) continue;
    c._militiaCount = (c._militiaCount || 0) + 1;
    c._lastMilitiaT = game.simTime;
    const id = "m" + Math.random().toString(36).slice(2, 7);
    // Militia size — sixth pass dial-back. Was 800-2000 capital / 400-1000
    // non-capital, made defense too punishing. Now 600-1400 / 300-700.
    const baseMilitia = c.isCapital ? 600 : 300;
    const popBonus = Math.max(0, c.population - 6) * (c.isCapital ? 40 : 25);
    const militiaSize = Math.min(c.isCapital ? 1400 : 700, baseMilitia + popBonus);
    game.armies.push({
      id,
      ownerId: c.ownerId,
      x: c.x, y: c.y,
      type: "infantry",
      name: c.name + "·민병",
      strength: militiaSize, maxStrength: militiaSize,
      morale: 95, fatigue: 0, training: 55,
      supplyDays: 12, maxSupplyDays: 16,
      state: "fortified", fortLevel: 1, fortBuildProgress: 0,
      target: null, path: [], moveProgress: 0,
      visionBase: 5, alive: true,
      lastSupplyState: { connected: true, interdicted: false, length: 0 },
      orderQueue: [],
      policy: { kind: "guard", cityId: c.id },
    });
    pushEmpireEvent(game, c.ownerId, `${c.name} 민병 봉기 (+${militiaSize})`);
  }
}

// Track which cities are under siege (enemy adjacent + supply cut).
function updateSiegeStatus(game) {
  for (const c of game.cities) {
    if (!c.ownerId) { c.siegeDays = 0; continue; }
    let besieged = false;
    for (const a of game.armies) {
      if (!a.alive || !game.isHostile(c.ownerId, a.ownerId)) continue;
      const dx = Math.abs(a.x - c.x), dy = Math.abs(a.y - c.y);
      if (dx <= 1 && dy <= 1) { besieged = true; break; }
    }
    if (besieged) {
      c.siegeDays = (c.siegeDays || 0) + 1;
      c.storedFood = Math.max(0, c.storedFood - 2);
      if (c.storedFood <= 0) {
        c.population = Math.max(1, c.population - 1);
        c.happiness = Math.max(0, c.happiness - 3);
      }
    } else {
      c.siegeDays = 0;
    }
  }
}

// Empire-wide manpower deployment. Player picks an amount of reservists (예비군) to
// mobilize; server splits across own cities into roughly 1500–2500-strong formations,
// auto-picks unit type by role bias, and assigns each unit a role per the empire's
// roleRatios (only when autoDelegate is on; otherwise all default to "guard" at home).
//
// Returns { ok, deployed, queued, error? }.
function deployManpower(game, playerId, amount, forceUnitType) {
  const emp = game.empires[playerId];
  if (!emp) return { ok: false, error: "제국이 없습니다" };

  const myCities = game.cities.filter((c) => c.ownerId === playerId);
  if (myCities.length === 0) return { ok: false, error: "도시가 없습니다" };

  amount = Math.max(0, Math.min(emp.manpower, amount | 0));
  if (amount < 400) return { ok: false, error: "병력이 너무 적습니다 (최소 400)" };

  // Forced unit type from UI ("infantry"/"cavalry") or null/"mixed" for role-based pick.
  const forcedType = Object.prototype.hasOwnProperty.call(FORM_RATES, forceUnitType || "") ? forceUnitType : null;

  // Chunk size adapts to amount. Small deploys spread across a few squad-size
  // units; large deploys (大軍) consolidate into massive formations.
  let chunkSize;
  if (amount <= 2000)       chunkSize = Math.max(500, Math.min(1000, amount));
  else if (amount <= 6000)  chunkSize = 2000;
  else if (amount <= 15000) chunkSize = 3500;
  else if (amount <= 30000) chunkSize = 5000;
  else if (amount <= 60000) chunkSize = 8000;
  else                      chunkSize = 12000;

  // Sort cities by (has-barracks first, then population) so equipped cities take priority
  // but unequipped ones still get used if needed.
  const cities = myCities.slice().sort((a, b) => {
    const ba = a.buildings.barracks >= 1 ? 1 : 0;
    const bb = b.buildings.barracks >= 1 ? 1 : 0;
    if (ba !== bb) return bb - ba;
    return b.population - a.population;
  });

  // Track ratio shortfalls during this deploy so chunks fan out across roles.
  const myArmies = game.armies.filter((a) => a.alive && a.ownerId === playerId).slice();
  let cityIdx = 0;
  let queued = 0;
  let deployed = 0;
  let safety = 64;
  // mpBudget = manpower the player wanted to spend. We track it separately from
  // the empire's pool because cavalry consumes 1.3 mp per soldier and we need to
  // honor that while staying within the player's chosen budget.
  let mpBudget = amount;

  while (mpBudget >= 500 && safety-- > 0) {
    // Round-robin city pick that skips full queues.
    let picked = null;
    for (let i = 0; i < cities.length; i++) {
      const c = cities[(cityIdx + i) % cities.length];
      if (c.buildQueue.length < 3) {
        picked = c;
        cityIdx = (cityIdx + i + 1) % cities.length;
        break;
      }
    }
    if (!picked) break;

    // Role: from ratios shortfall when delegated; else "guard" so the unit garrisons home.
    const role = emp.autoDelegate ? pickUnderfilledRole(emp, myArmies) : "guard";

    // Type: forced from UI (보병/기병) or role-biased random for "mixed".
    let unitType;
    if (forcedType) {
      unitType = forcedType;
    } else {
      const cavalryProb = role === "conquer" ? 0.45 : role === "guard" ? 0.10 : 0.25;
      unitType = Math.random() < cavalryProb ? "cavalry" : footType(role);
    }

    const def = FORM_RATES[unitType];
    const mpPer = def.manpowerMul; // 1.0 inf, 1.3 cav
    // Soldier count this chunk: bounded by chunk cap AND by the mp budget remaining.
    let sz = Math.min(chunkSize, Math.floor(mpBudget / mpPer));
    if (sz < 500) break;

    // Affordability check on gold; if cavalry can't be afforded, fall back to infantry
    // (unless user explicitly forced cavalry — then stop instead of swapping).
    const gNeed = Math.ceil(def.goldPerSoldier * sz);
    if (emp.gold < gNeed) {
      if (forcedType || unitType === "infantry") break;
      // Auto-fallback infantry size (recompute against infantry mp).
      const infDef = FORM_RATES.infantry;
      const infSz = Math.min(chunkSize, Math.floor(mpBudget / infDef.manpowerMul));
      if (emp.gold < Math.ceil(infDef.goldPerSoldier * infSz)) break;
      const r = enqueueFormation(picked, emp, "infantry", infSz, role);
      if (!r.ok) break;
      queued++;
      deployed += infSz;
      mpBudget -= Math.ceil(infDef.manpowerMul * infSz);
      myArmies.push({ alive: true, ownerId: playerId, strength: infSz, policy: { kind: role === "guard" ? "guard" : role } });
      continue;
    }

    const r = enqueueFormation(picked, emp, unitType, sz, role);
    if (!r.ok) break;
    queued++;
    deployed += sz;
    mpBudget -= Math.ceil(mpPer * sz);
    myArmies.push({ alive: true, ownerId: playerId, strength: sz, policy: { kind: role === "guard" ? "guard" : role } });
  }

  return { ok: queued > 0, deployed, queued };
}

// Move the empire's capital to one of the player's other cities. The old capital
// becomes a normal city; the new capital takes on capital perks (extra production,
// wider vision via cityVisionRadius's capital bonus, harder to capture). Buildings
// and population stay with their cities — only the role flag and faction.home move.
function moveCapital(game, playerId, cityId) {
  const emp = game.empires[playerId];
  if (!emp) return { ok: false, error: "제국이 없습니다" };
  const target = game.cities.find((c) => c.id === cityId && c.ownerId === playerId);
  if (!target) return { ok: false, error: "내 도시가 아닙니다" };
  if (target.isCapital) return { ok: false, error: "이미 수도입니다" };
  const old = game.cities.find((c) => c.ownerId === playerId && c.isCapital);
  // Cost: 500 gold + 200 manpower (administrative move). Reject if can't afford.
  const goldCost = 500, mpCost = 200;
  if (emp.gold < goldCost) return { ok: false, error: `황금 부족 (${goldCost} 필요)` };
  if (emp.manpower < mpCost) return { ok: false, error: `장정 부족 (${mpCost} 필요)` };
  // Cooldown: prevent rapid hopping. 30 sim days between moves.
  if (emp.lastCapitalMove != null && (game.simTime - emp.lastCapitalMove) < 30 * SEC_PER_DAY) {
    return { ok: false, error: "최근 이전 직후 — 30일 후 가능" };
  }
  // Don't allow if target is under siege — "moving the throne into a war zone".
  if (target.siegeDays > 0 || target.captureProgress > 0) {
    return { ok: false, error: "포위 중인 도시로는 이전 불가" };
  }

  emp.gold -= goldCost;
  emp.manpower -= mpCost;
  emp.lastCapitalMove = game.simTime;

  if (old) {
    old.isCapital = false;
    // The old capital loses some happiness — civilians upset by demotion.
    old.happiness = Math.max(0, (old.happiness || 70) - 12);
  }
  target.isCapital = true;
  target.happiness = Math.min(100, (target.happiness || 70) + 8);
  // Capital perk: bump small but real defenses if the city has none yet.
  if ((target.buildings.walls || 0) < 1) target.buildings.walls = 1;
  if ((target.buildings.barracks || 0) < 1) target.buildings.barracks = 1;

  // Update faction.home so retreat / spawn / AI logic that reads it points to the new capital.
  const f = game.factions.find((ff) => ff.id === playerId);
  if (f) f.home = { x: target.x, y: target.y };

  pushEmpireEvent(game, playerId,
    old ? `수도 이전: ${old.name} → ${target.name}` : `수도 지정: ${target.name}`);
  return { ok: true };
}

module.exports = {
  footType,
  BUILDINGS, UNIT_TEMPLATES, FORM_RATES, ROLE_LABELS,
  TAX_MUL, CONSCRIPT_MUL,
  makeEmpire, makeCity, cityVisionRadius, cityFortLevel,
  cityProduction, enqueueBuild, enqueueFormation, cancelBuildIndex,
  advanceBuildQueues, stepEmpireEconomy, dailyEmpireTick,
  processCaptures, updateSiegeStatus, autoMergeStep, capitalMilitiaTick,
  deployManpower, moveCapital,
  initGenerals, assignGeneral, releaseGeneral, recruitGeneral, seasonOf,
};
