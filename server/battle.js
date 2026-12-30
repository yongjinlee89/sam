"use strict";

// === 전투 모드(會戰) =========================================================
// 전국 모드가 "천하를 경영"한다면, 전투 모드는 한 번의 회전(會戰)만 떼어낸다.
// 내정·외교·징병이 없다. 주어진 병력으로 정찰하고, 진을 치고, 매복하고,
// 급습해서 적 본영을 함락하거나 적군을 전멸시키면 이긴다.
//
// 이 모듈은 전장 세팅만 담당한다 (지형 생성 · 본영/촌락 배치 · 초기 편제 ·
// 은신 판정). 규칙 분기는 game.js 가 game.battle 플래그로 한다.

const { TERRAIN } = require("./map");
const weatherMod = require("./weather");
const { tileElevations, tileSteepness } = require("../public/js/terrain-height");

function rngFromSeed(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

// 부드러운 값 노이즈 (격자 난수 + smoothstep 보간).
function makeNoise(rand, w, h, cell) {
  const gw = Math.ceil(w / cell) + 2, gh = Math.ceil(h / cell) + 2;
  const g = new Float32Array(gw * gh);
  for (let i = 0; i < g.length; i++) g[i] = rand();
  return (x, y) => {
    const fx = x / cell, fy = y / cell;
    const x0 = Math.floor(fx), y0 = Math.floor(fy);
    let kx = fx - x0, ky = fy - y0;
    kx = kx * kx * (3 - 2 * kx); ky = ky * ky * (3 - 2 * ky);
    const i = y0 * gw + x0;
    const top = g[i] * (1 - kx) + g[i + 1] * kx;
    const bot = g[i + gw] * (1 - kx) + g[i + gw + 1] * kx;
    return top * (1 - ky) + bot * ky;
  };
}

// 전장 생성. 반환: { map: {width,height,tiles}, sites: { camps:[{x,y}×2], villages:[{x,y,name}] } }
//
// 지형 설계 의도:
//  - 구릉/산: 고지 점령(시야·방어)과 우회로를 만든다. 봉우리는 통행 불가 → 길목.
//  - 숲: 은신처. 숲 속 부대는 3칸 안까지 다가와야 보인다 → 매복·기습의 무대.
//  - 산맥 두 줄기: 전장을 서/중/동 세 구획으로 가른다. 통로는 줄기마다 셋뿐 —
//    넓은 관도(官道) 하나와 좁고 굽은 협곡 둘. 협곡에서는 대군이 펼쳐질 수 없어
//    병력 우위가 줄고, 산비탈·숲에서 덮치는 매복에 취약하다 (isGorge).
//    두 산맥은 180° 회전 대칭이라 양 진영의 조건이 같다.
//  - 강(60%): 전장을 가르는 장애물. 여울 3곳 + 다리(도로) 1곳만 건널 수 있다.
//  - 촌락 3곳: 전진 보급 거점. 점령하면 보급원이 되고 시야가 열린다.
//  - 도로: 본영↔중앙 촌락. 빠르지만 뻔한 길 — 매복당하기 좋다.
function generateBattlefield(width, height, seed) {
  const rand = rngFromSeed(seed);
  const tiles = new Array(width * height).fill("plain");
  const inb = (x, y) => x >= 0 && y >= 0 && x < width && y < height;
  const get = (x, y) => (inb(x, y) ? tiles[y * width + x] : null);
  const set = (x, y, id) => { if (inb(x, y)) tiles[y * width + x] = id; };

  const elev = makeNoise(rand, width, height, 13);
  const elev2 = makeNoise(rand, width, height, 6);
  const wood = makeNoise(rand, width, height, 8);
  const wet = makeNoise(rand, width, height, 10);

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const e = elev(x, y) * 0.72 + elev2(x, y) * 0.28;
      if (e > 0.80) set(x, y, "peak");
      else if (e > 0.71) set(x, y, "mountain");
      else if (e > 0.62) set(x, y, "hill");
      else if (wood(x, y) > 0.60) set(x, y, "forest");
      else if (wet(x, y) > 0.83 && e < 0.42) set(x, y, "marsh");
    }
  }

  // 산맥과 협곡. 서쪽 산맥을 만들고 180° 돌려 동쪽에 복사한다.
  const ridgeC = width * 0.3, ridgeAmp = 3 + rand() * 2.5, ridgePh = rand() * 6.28;
  const ridgeX = (y) => ridgeC + Math.sin(y / 15 + ridgePh) * ridgeAmp;
  const HALF = 8;                                     // 산맥 반폭
  // 통로 셋: 순서를 섞어 관도가 북·중·남 어디든 올 수 있게.
  const slots = [0.2, 0.5, 0.8].map((f) => Math.round(height * (f + (rand() - 0.5) * 0.08)));
  const wide = Math.floor(rand() * 3);
  const passes = slots.map((y, i) => ({
    y, half: i === wide ? 4.5 : 1.6,
    amp: i === wide ? 1 : 2.5 + rand() * 2, ph: rand() * 6.28, freq: 3.2 + rand() * 1.2,
  }));
  const passY = (p, x) => p.y + Math.sin((x - ridgeC) / p.freq + p.ph) * p.amp;
  const put = (x, y, id) => { set(x, y, id); set(width - 1 - x, height - 1 - y, id); };
  for (let y = 0; y < height; y++) {
    const rx = ridgeX(y);
    for (let x = Math.floor(rx - HALF - 4); x <= rx + HALF + 4; x++) {
      const d = Math.abs(x - rx) + (elev2(x, y) - 0.5) * 3;
      let near = Infinity;                             // 가장 가까운 통로 벽까지의 거리
      for (const p of passes) near = Math.min(near, Math.abs(y - passY(p, x)) - p.half);
      if (near <= 0) {
        if (d <= HALF + 1) put(x, y, "plain");         // 협곡 바닥
      } else if (d <= HALF * 0.72) put(x, y, near < 1 ? "mountain" : "peak");
      else if (d <= HALF) put(x, y, "mountain");
      else if (d <= HALF + 2) put(x, y, "hill");
      else if (d <= HALF + 4 && near < 7 && near > 1) put(x, y, "forest");   // 협곡 어귀의 복병 숲
    }
  }

  // 강: 북→남으로 굽이치며 중앙부를 가른다.
  const hasRiver = rand() < 0.6;
  const riverX = new Int16Array(height).fill(-1);
  if (hasRiver) {
    const cx = width / 2 + (rand() - 0.5) * width * 0.12;
    const ph = rand() * 6.28, amp = 4 + rand() * 5, freq = 7 + rand() * 6;
    const drift = (rand() - 0.5) * 0.16;
    for (let y = 0; y < height; y++) {
      const rx = Math.round(cx + Math.sin(y / freq + ph) * amp + (y - height / 2) * drift);
      riverX[y] = rx;
      set(rx, y, "deep_river");
      set(rx + 1, y, "deep_river");
      // 강기슭은 평지/습지로 정리 (산이 강을 덮지 않게).
      for (const ox of [-1, 2]) {
        const t = get(rx + ox, y);
        if (t === "peak" || t === "mountain") set(rx + ox, y, "hill");
      }
    }
    // 여울 3곳: 건널 수 있지만 느리고(moveCost 5) 방어에 불리하다.
    for (const fy of [0.2, 0.5, 0.8]) {
      const y0 = Math.round(height * (fy + (rand() - 0.5) * 0.12));
      for (let dy = -1; dy <= 1; dy++) {
        const yy = y0 + dy;
        if (yy < 0 || yy >= height) continue;
        set(riverX[yy], yy, "river");
        set(riverX[yy] + 1, yy, "river");
      }
    }
  }

  // 본영: 서쪽/동쪽 끝. 세로 위치는 판마다 달라진다.
  const campA = { x: 13, y: Math.round(height * (0.3 + rand() * 0.4)) };
  const campB = { x: width - 14, y: Math.round(height * (0.3 + rand() * 0.4)) };
  // 촌락: 중앙 띠의 북·중·남. 강이 있으면 강에서 조금 떨어진 양안에 번갈아.
  const VILLAGE_NAMES = ["백마", "관도", "오소"];
  const villages = [0.18, 0.5, 0.82].map((fy, i) => {
    const y = Math.round(height * (fy + (rand() - 0.5) * 0.08));
    let x = Math.round(width / 2 + (rand() - 0.5) * width * 0.1);
    if (hasRiver) {
      const rx = riverX[Math.max(0, Math.min(height - 1, y))];
      x = rx + (i % 2 === 0 ? -6 : 7) + Math.round((rand() - 0.5) * 4);
    }
    x = Math.max(Math.round(width * 0.41), Math.min(Math.round(width * 0.59), x));
    return { x, y: Math.max(4, Math.min(height - 5, y)), name: VILLAGE_NAMES[i] };
  });

  // 본영 주변은 평지로 고른다 (집결지). 촌락 주변은 장애물만 걷어낸다.
  const clear = (cx, cy, r, soft) => {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (dx * dx + dy * dy > r * r) continue;
        const t = get(cx + dx, cy + dy);
        if (!t) continue;
        if (soft) {
          if (t === "peak" || t === "mountain" || t === "deep_river") set(cx + dx, cy + dy, "plain");
        } else {
          set(cx + dx, cy + dy, "plain");
        }
      }
    }
  };
  clear(campA.x, campA.y, 11, false);
  clear(campB.x, campB.y, 11, false);
  for (const v of villages) clear(v.x, v.y, 2, true);

  // 도로: 본영 → 중앙 촌락 → 반대편 본영. 강을 만나면 다리가 된다.
  const road = (a, b) => {
    let x = a.x, y = a.y;
    let guard = 0;
    while ((x !== b.x || y !== b.y) && guard++ < 2000) {
      set(x, y, "road");
      const dx = b.x - x, dy = b.y - y;
      if (dx !== 0 && (dy === 0 || rand() < Math.abs(dx) / (Math.abs(dx) + Math.abs(dy)))) x += Math.sign(dx);
      else y += Math.sign(dy);
    }
  };
  const mid = villages[1];
  // 간선은 관도(넓은 통로)를 지나고, 협곡에는 길이 나지 않는다.
  const wp = passes[wide];
  const gateW = [ridgeC - HALF - 5, ridgeC, ridgeC + HALF + 5].map((x) => ({ x: Math.round(x), y: Math.round(passY(wp, x)) }));
  const gateE = gateW.map((g) => ({ x: width - 1 - g.x, y: height - 1 - g.y })).reverse();
  const route = [campA, ...gateW, mid, ...gateE, campB];
  for (let i = 0; i + 1 < route.length; i++) road(route[i], route[i + 1]);
  // 북/남 촌락은 가까운 쪽 간선에 샛길로 잇는다.
  road(villages[0], { x: mid.x, y: Math.round((villages[0].y + mid.y) / 2) });
  road(villages[2], { x: mid.x, y: Math.round((villages[2].y + mid.y) / 2) });

  for (const s of [campA, campB, ...villages]) set(s.x, s.y, "city");

  const map = { width, height, tiles };
  map.steep = tileSteepness(map);
  map.elev = tileElevations(map);      // 타일별 높이 — 행군·교전·사격 거리에 쓴다
  return { map, sites: { camps: [campA, campB], villages } };
}

// 초기 편제. dx 는 "전방(적 방향)" 기준 — 동쪽 진영은 부호가 뒤집힌다.
//  중군은 본영을 지키고, 선봉·좌군·우군이 전열, 기병 둘이 양 날개의 눈과 칼.
const ROSTER = [
  { name: "중군",       type: "infantry", strength: 4000, dx: 0,  dy: 0,  role: "guard", camp: true },
  { name: "선봉",       type: "infantry", strength: 3000, dx: 11, dy: 0,  role: "attack" },
  { name: "좌군",       type: "infantry", strength: 2500, dx: 8,  dy: -7, role: "attack" },
  { name: "우군",       type: "infantry", strength: 2500, dx: 8,  dy: 7,  role: "attack" },
  { name: "궁병대",     type: "archer",   strength: 2000, dx: 6,  dy: -3, role: "attack" },
  { name: "노병대",     type: "crossbow", strength: 1500, dx: 6,  dy: 3,  role: "attack" },
  { name: "좌익 기병",  type: "cavalry",  strength: 1500, dx: 2,  dy: -12, role: "attack" },
  { name: "우익 기병",  type: "cavalry",  strength: 1500, dx: 2,  dy: 12,  role: "attack" },
];
const BOT_TROOP_MULT = { easy: 0.8, normal: 1.0, hard: 1.25, brutal: 1.5 };

// (x, y) 근처에서 부대를 세울 수 있는 타일을 찾는다 (통행 가능 + 도시 아님).
function findOpenTile(map, x, y, taken) {
  for (let r = 0; r <= 8; r++) {
    for (let dy = -r; dy <= r; dy++) {
      for (let dx = -r; dx <= r; dx++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const px = x + dx, py = y + dy;
        if (px < 1 || py < 1 || px >= map.width - 1 || py >= map.height - 1) continue;
        const id = map.tiles[py * map.width + px];
        const t = TERRAIN[id];
        if (!t || !isFinite(t.moveCost) || id === "city" || id === "river") continue;
        const k = py * map.width + px;
        if (taken.has(k)) continue;
        taken.add(k);
        return { x: px, y: py };
      }
    }
  }
  return { x, y };
}

// 은신 판정: 숲 속 부대는 관찰자 측 부대/척후가 가까이(≤ REVEAL_R) 와야 보인다.
// 교전 중이면 숨을 수 없다. buildView(플레이어 시야)와 봇 AI 가 같은 규칙을 쓴다.
const REVEAL_R = 3;
// 매복 대기(army.lurk) 중이면 숲뿐 아니라 구릉·산·늪에서도 숨고, 숲에서는 두 칸 앞까지 들키지 않는다.
const HIDE = { forest: 2, hill: 3, mountain: 3, marsh: 3 };
const LURK_SEC = 4;             // 자리를 잡고 몸을 숨기는 데 걸리는 시간
// 지금 선 자리와 태세만 놓고 볼 때 숨어 있는가 (적이 얼마나 가까운지는 따지지 않는다)
function inCover(game, army) {
  const at = army.y * game.map.width + army.x, id = game.map.tiles[at];
  if (game.fire && game.fire.burnt.has(at)) return false;         // 타 버린 숲에는 숨을 데가 없다
  return id === "forest" || !!(army.lurk && HIDE[id] && game.simTime - (army._lurkT || 0) >= LURK_SEC);
}
// 밤: 여섯 날마다 이틀. 시야가 준다.
const NIGHT_CYCLE = 360, NIGHT_FROM = 240;
const isNight = (game) => !!game.battle && !!game.tac && game.simTime % NIGHT_CYCLE >= NIGHT_FROM;
const dim = (game) => weatherMod.current(game).visionMul * (isNight(game) ? 0.7 : 1);
const citySight = (c) => (c.isCapital ? 16 : 11);
// 부대의 시야 반경. 화면과 봇이 같은 값을 쓴다.
function sight(game, a) {
  const t = TERRAIN[game.map.tiles[a.y * game.map.width + a.x]];
  return Math.max(2, Math.round((a.visionBase || 6) * ((t && t.visionMod) || 1) * dim(game)));
}

function isConcealed(game, army, viewerId) {
  if (!game.battle || !inCover(game, army)) return false;
  const id = game.map.tiles[army.y * game.map.width + army.x];
  const R = army.lurk && game.simTime - (army._lurkT || 0) >= LURK_SEC ? HIDE[id] : REVEAL_R;
  if (army._lastCombatT && game.simTime - army._lastCombatT < 6) return false;
  if (army._fireT != null && game.simTime - army._fireT < 6) return false;    // 화살이 날아온 곳은 들통난다
  for (const b of game.armies) {
    if (!b.alive || b.ownerId !== viewerId) continue;
    if (Math.max(Math.abs(b.x - army.x), Math.abs(b.y - army.y)) <= R) return false;
  }
  for (const s of game.spies) {
    if (s.ownerId !== viewerId) continue;
    if (Math.hypot(s.x - army.x, s.y - army.y) <= s.radius) return false;
  }
  return true;
}

// 협곡 판정: 마주 보는 두 방향이 모두 3칸 안에서 산벽으로 막힌 낮은 땅.
const WALL = { mountain: 1, peak: 1 };
function isGorge(map, x, y) {
  const at = (px, py) => (px < 0 || py < 0 || px >= map.width || py >= map.height ? null : map.tiles[py * map.width + px]);
  if (WALL[at(x, y)]) return false;
  const wall = (dx, dy) => {
    for (let r = 1; r <= 3; r++) if (WALL[at(x + dx * r, y + dy * r)]) return true;
    return false;
  };
  return (wall(0, 1) && wall(0, -1)) || (wall(1, 0) && wall(-1, 0));
}

// 산 사이에 끼어 부대 둘이 나란히 설 수 없는 곳 (넓은 관도까지 포함 — 폭 약 12칸 이하).
function isPass(map, x, y) {
  const wall = (dx, dy) => {
    for (let r = 1; r <= 6; r++) {
      const px = x + dx * r, py = y + dy * r;
      if (px < 0 || py < 0 || px >= map.width || py >= map.height) return false;
      if (WALL[map.tiles[py * map.width + px]]) return true;
    }
    return false;
  };
  return !!WALL[map.tiles[y * map.width + x]] || (wall(0, 1) && wall(0, -1)) || (wall(1, 0) && wall(-1, 0));
}

// 좁은 길목에서는 같은 자리에 겹쳐 서지 않고, 먼저 간 아군 뒤에 차례로 늘어선다:
// 도착점에 이미 아군이 있으면(또는 가는 중이면) 제 행군로를 그만큼 뒤에서 끊는다.
const QUEUE_GAP = 4.5;
function queueInPass(game, a, path) {
  if (!game.battle || !path.length) return path;
  const goal = path[path.length - 1];
  if (game.cityAt(goal.x, goal.y) || !isPass(game.map, goal.x, goal.y)) return path;
  const spots = [];
  for (const b of game.armies) {
    if (!b.alive || b === a || b.ownerId !== a.ownerId || b.state === "retreat") continue;
    spots.push(b.path && b.path.length ? b.path[b.path.length - 1] : b);
  }
  for (let n = path.length; n > 0; n--) {
    const e = path[n - 1];
    if (!spots.some((s) => Math.hypot(s.x - e.x, s.y - e.y) < QUEUE_GAP)) return path.slice(0, n);
  }
  return path;
}

// 관찰자(viewerId)가 실제로 볼 수 있는 적 부대 목록 — 봇 AI 용.
// 플레이어 시야 규칙(부대/본영 시야 반경 + 숲 은신)을 그대로 따른다: 봇도 속는다.
function visibleEnemies(game, viewerId) {
  const out = [];
  const mine = game.armies.filter((a) => a.alive && a.ownerId === viewerId);
  const myCities = game.cities.filter((c) => c.ownerId === viewerId);
  const eyes = mine.map((m) => [m, sight(game, m)]), camp = dim(game);
  // 허수아비도 진짜 적으로 보인다 — 가까이 가기 전에는 알 수 없다.
  for (const e of game.tac ? game.armies.concat(game.tac.decoys) : game.armies) {
    if (!e.alive || !game.isHostile(viewerId, e.ownerId)) continue;
    let seen = false;
    for (const [m, r] of eyes) {
      if (Math.hypot(m.x - e.x, m.y - e.y) <= r) { seen = true; break; }
    }
    if (!seen) {
      for (const c of myCities) {
        if (Math.hypot(c.x - e.x, c.y - e.y) <= Math.max(2, Math.round(citySight(c) * camp))) { seen = true; break; }
      }
    }
    if (!seen) {
      for (const s of game.spies) {
        if (s.ownerId === viewerId && Math.hypot(s.x - e.x, s.y - e.y) <= s.radius) { seen = true; break; }
      }
    }
    if (seen && !isConcealed(game, e, viewerId)) out.push(e);
  }
  return out;
}

module.exports = {
  generateBattlefield, ROSTER, BOT_TROOP_MULT, findOpenTile,
  isConcealed, inCover, HIDE, isNight, NIGHT_CYCLE, NIGHT_FROM, dim, sight, citySight, visibleEnemies, isGorge, isPass, queueInPass, REVEAL_R,
};
