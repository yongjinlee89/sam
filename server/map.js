"use strict";

// Terrain types and their properties.
// moveCost: turns of cost per tile (relative; pathfinding multiplier).
// defenseMod: combat defense multiplier when defender stands on this tile.
// attackMod: when attacking from this tile.
// visionMod: how far you can see from this tile (multiplier).
// supplyCost: extra food spoilage / supply burden multiplier on this tile.
const TERRAIN = {
  plain:    { id: "plain",    moveCost: 1.0, defenseMod: 1.00, attackMod: 1.00, visionMod: 1.00, supplyCost: 1.00, color: "#cdb079" },
  road:     { id: "road",     moveCost: 0.35, defenseMod: 0.90, attackMod: 1.00, visionMod: 1.00, supplyCost: 0.70, color: "#a89060" },
  forest:   { id: "forest",   moveCost: 1.6, defenseMod: 1.20, attackMod: 0.85, visionMod: 0.45, supplyCost: 1.10, color: "#3f6b3a" },
  hill:     { id: "hill",     moveCost: 1.5, defenseMod: 1.30, attackMod: 0.95, visionMod: 1.40, supplyCost: 1.05, color: "#9c7a4a" },
  mountain: { id: "mountain", moveCost: 6.5, defenseMod: 1.65, attackMod: 0.65, visionMod: 1.60, supplyCost: 1.50, color: "#6b5a44" },
  river:    { id: "river",    moveCost: 5.0, defenseMod: 0.70, attackMod: 0.55, visionMod: 1.10, supplyCost: 1.30, color: "#3b6fa0" },
  marsh:    { id: "marsh",    moveCost: 2.4, defenseMod: 0.85, attackMod: 0.70, visionMod: 0.80, supplyCost: 1.30, color: "#5a6a48" },
  city:     { id: "city",     moveCost: 0.9, defenseMod: 1.20, attackMod: 1.05, visionMod: 1.20, supplyCost: 0.70, color: "#8a8a8a" },
  // Impassable terrain — armies cannot enter these tiles. Pathfinding filters them out
  // (moveCost === Infinity → step skipped). Roads paved through map-gen overwrite them
  // so road segments still let traffic pass; the pure tiles remain barriers.
  peak:       { id: "peak",       moveCost: Infinity, defenseMod: 1.00, attackMod: 0.00, visionMod: 2.00, supplyCost: 1.50, color: "#3a322a" },
  deep_river: { id: "deep_river", moveCost: Infinity, defenseMod: 0.70, attackMod: 0.00, visionMod: 1.30, supplyCost: 1.50, color: "#1f4a72" },
};

function rngFromSeed(seed) {
  let s = seed >>> 0;
  return function () {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0xffffffff;
  };
}

// Generate a map whose major features mirror real Three Kingdoms-era China:
// - 黃河 (Yellow), 長江 (Yangtze), 渭水, 漢水, 淮河, 湘江, 贛江 — actual courses
// - 太行·秦嶺·大巴·巫山·大別·武夷·南嶺·陰山·燕山 — real ranges with peaks
// Forests and lesser hill clusters remain seed-randomized for variety. The
// map is normalized to a 200×130 grid (matches city placement coords) and
// scaled to whatever (width, height) the game is created with.
function generateMap(width, height, seed = 12345, factions = []) {
  const rand = rngFromSeed(seed);
  const tiles = new Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      tiles[y * width + x] = "plain";
    }
  }
  const sizeScale = (width * height) / 1000;

  // Normalized → tile-coord scaling (same basis as defaultCityList).
  const SX = width / 200, SY = height / 130;
  const nx = (n) => Math.max(0, Math.min(width  - 1, Math.round(n * SX)));
  const ny = (n) => Math.max(0, Math.min(height - 1, Math.round(n * SY)));

  // --- helper: lay a mountain ridge along normalized waypoints ------------
  // opts.peakProb: chance the ridge core tile is impassable peak
  // opts.thickness: half-width (in tiles) of the ridge core
  // opts.spread: extra hill/foothill ring beyond the core
  function drawRidgeNorm(waypoints, opts) {
    const peakProb = opts.peakProb ?? 0.4;
    const thickness = opts.thickness ?? 1;
    const spread = opts.spread ?? 1.5;
    for (let i = 1; i < waypoints.length; i++) {
      const ax = nx(waypoints[i-1][0]), ay = ny(waypoints[i-1][1]);
      const bx = nx(waypoints[i][0]),   by = ny(waypoints[i][1]);
      const segLen = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(1, Math.ceil(segLen));
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const cx = Math.round(ax + (bx - ax) * t);
        const cy = Math.round(ay + (by - ay) * t);
        const outerR = thickness + spread;
        for (let oy = -Math.ceil(outerR); oy <= Math.ceil(outerR); oy++) {
          for (let ox = -Math.ceil(outerR); ox <= Math.ceil(outerR); ox++) {
            const dist = Math.hypot(ox, oy);
            if (dist > outerR) continue;
            const px = cx + ox, py = cy + oy;
            if (px < 0 || py < 0 || px >= width || py >= height) continue;
            const cur = tiles[py * width + px];
            if (cur === "river" || cur === "deep_river" || cur === "city") continue;
            if (dist <= thickness * 0.55) {
              tiles[py * width + px] = rand() < peakProb ? "peak" : "mountain";
            } else if (dist <= thickness) {
              if (rand() < 0.85) tiles[py * width + px] = "mountain";
              else if (cur === "plain") tiles[py * width + px] = "hill";
            } else {
              if (cur === "plain" && rand() < 0.5) tiles[py * width + px] = "hill";
            }
          }
        }
      }
    }
  }

  // --- helper: lay a river along normalized waypoints ---------------------
  // opts.deepProb: chance to enter an impassable "deep_river" run (4–10 tiles)
  // opts.marshProb: chance per tile to dab marsh on one bank
  function drawRiverNorm(waypoints, opts) {
    const deepProb = opts.deepProb ?? 0.10;
    const marshProb = opts.marshProb ?? 0.20;
    let runDeep = 0;
    for (let i = 1; i < waypoints.length; i++) {
      const ax = nx(waypoints[i-1][0]), ay = ny(waypoints[i-1][1]);
      const bx = nx(waypoints[i][0]),   by = ny(waypoints[i][1]);
      const segLen = Math.hypot(bx - ax, by - ay);
      const steps = Math.max(1, Math.ceil(segLen));
      // Perpendicular unit vector for natural meander.
      const dxs = (bx - ax) / Math.max(0.001, segLen);
      const dys = (by - ay) / Math.max(0.001, segLen);
      const px = -dys, py = dxs;
      for (let s = 0; s <= steps; s++) {
        const t = s / steps;
        const wig = (rand() - 0.5) * 1.6;
        let cx = Math.round(ax + (bx - ax) * t + px * wig);
        let cy = Math.round(ay + (by - ay) * t + py * wig);
        if (cx < 0 || cy < 0 || cx >= width || cy >= height) continue;
        if (runDeep <= 0 && rand() < deepProb) runDeep = 4 + Math.floor(rand() * 7);
        const cur = tiles[cy * width + cx];
        if (cur !== "city") {
          tiles[cy * width + cx] = runDeep > 0 ? "deep_river" : "river";
        }
        if (runDeep > 0) runDeep--;
        if (rand() < marshProb) {
          const oy = rand() > 0.5 ? 1 : -1;
          const my = cy + oy;
          if (my >= 0 && my < height && tiles[my * width + cx] === "plain") {
            tiles[my * width + cx] = "marsh";
          }
        }
      }
    }
  }

  // === MOUNTAINS (real ranges) =============================================
  // 2026-05 third pass: cranked peakProb up so each range is a near-solid wall
  // of impassable peaks with only narrow gaps — armies have to funnel through
  // historical passes (函谷, 潼關, 劍閣, etc) instead of marching across open
  // mountains. Combined with thicker ridges (thickness 2-3), this creates real
  // strategic chokepoints. Player's complaint: "map too flat, attacks from
  // every direction" — this forces approach lanes.
  // 陰山 + 燕山 — northern frontier (匈奴 경계)
  drawRidgeNorm([[20,8],[50,9],[80,8],[110,9],[140,11],[175,9]], { peakProb: 0.55, thickness: 2, spread: 1.5 });
  // 太行山 — N–S spine separating 河北 from 山西 (huge barrier in real history)
  drawRidgeNorm([[88,16],[90,24],[91,32],[92,40],[91,48],[89,55]], { peakProb: 0.85, thickness: 2, spread: 1.2 });
  // 賀蘭·六盤 — 西北 변경
  drawRidgeNorm([[18,18],[22,28],[28,38]],                          { peakProb: 0.70, thickness: 2, spread: 1.2 });
  // 秦嶺 — E–W spine, 渭水와 漢水 사이의 주요 장벽 (most important barrier)
  drawRidgeNorm([[12,49],[28,47],[45,46],[60,48],[75,50]],          { peakProb: 0.92, thickness: 3, spread: 1.5 });
  // 大巴山 — 秦嶺 남쪽, 한중 분지의 남쪽 벽
  drawRidgeNorm([[28,60],[42,60],[58,62],[72,62]],                  { peakProb: 0.80, thickness: 2, spread: 1.2 });
  // 巫山 — 三峽, 蜀과 荊州 사이의 험준한 협곡 (impassable, one pass via Yangtze)
  drawRidgeNorm([[58,68],[64,69],[70,68],[75,69]],                  { peakProb: 0.92, thickness: 2, spread: 0.8 });
  // 大別山 — 形荊楊豫 접경
  drawRidgeNorm([[110,64],[120,66],[130,64]],                       { peakProb: 0.75, thickness: 2, spread: 1.3 });
  // 岷山·橫斷 — 蜀의 서쪽 한계 (서남이 험)
  drawRidgeNorm([[5,55],[8,65],[12,75],[10,85],[14,95]],            { peakProb: 0.85, thickness: 2, spread: 1.2 });
  // 武夷山 — 福建·江西 접경
  drawRidgeNorm([[160,98],[168,108],[170,118]],                     { peakProb: 0.80, thickness: 2, spread: 1.3 });
  // 南嶺 — 嶺南 입구 (장사·계양 남쪽)
  drawRidgeNorm([[88,118],[110,120],[130,120],[150,120],[170,118]], { peakProb: 0.65, thickness: 2, spread: 1.5 });
  // 雪峰山 — 형주 서남
  drawRidgeNorm([[78,95],[82,105],[85,115]],                        { peakProb: 0.65, thickness: 1, spread: 1.2 });

  // === FOREST patches ======================================================
  const forests = Math.max(8, Math.floor((10 + rand() * 8) * sizeScale * 0.5));
  for (let i = 0; i < forests; i++) {
    const cx = Math.floor(rand() * width);
    const cy = Math.floor(rand() * height);
    const r = 1 + Math.floor(rand() * 4);
    for (let y = cy - r; y <= cy + r; y++) {
      for (let x = cx - r; x <= cx + r; x++) {
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (Math.hypot(x - cx, y - cy) <= r && rand() < 0.7) {
          if (tiles[y*width+x] === "plain") tiles[y*width+x] = "forest";
        }
      }
    }
  }

  // === HILL patches (rolling hills in flat regions) =======================
  const hillPatches = Math.max(6, Math.floor(sizeScale * 0.4));
  for (let i = 0; i < hillPatches; i++) {
    const cx = Math.floor(rand() * width);
    const cy = Math.floor(rand() * height);
    const r = 1 + Math.floor(rand() * 2);
    for (let y = cy - r; y <= cy + r; y++) {
      for (let x = cx - r; x <= cx + r; x++) {
        if (x < 0 || y < 0 || x >= width || y >= height) continue;
        if (Math.hypot(x - cx, y - cy) <= r && rand() < 0.5) {
          if (tiles[y*width+x] === "plain") tiles[y*width+x] = "hill";
        }
      }
    }
  }

  // === RIVERS (real courses) ==============================================
  // 黃河 (Yellow): 蘭州→河套→Ordos 하구 굴곡→華北 평원→渤海. Simplified to
  // capture the 几 자형 흐름과 Ordos 우회.
  drawRiverNorm([[5,32],[20,30],[35,22],[58,18],[75,22],[80,32],[88,42],[105,40],[120,38],[138,32],[152,30]],
                { deepProb: 0.15, marshProb: 0.25 });
  // 渭水 — 隴西→關中→황하 합류 (潼關 부근)
  drawRiverNorm([[22,42],[38,42],[55,40],[72,40]],
                { deepProb: 0.05, marshProb: 0.10 });
  // 長江 (Yangtze): 蜀→三峽→江漢→江東→東海. Sichuan basin → Wuhan → 양주 → 동중국해.
  drawRiverNorm([[5,75],[18,76],[32,76],[48,73],[62,72],[72,72],[88,75],[105,76],[125,78],[148,80],[170,80],[188,82]],
                { deepProb: 0.20, marshProb: 0.30 });
  // 漢水 (Han): 漢中→襄陽→江夏 (장강 합류)
  drawRiverNorm([[50,55],[68,60],[82,66],[95,72],[105,76]],
                { deepProb: 0.10, marshProb: 0.20 });
  // 淮河 (Huai): 河南→安徽→江蘇 (황하·장강 사이)
  drawRiverNorm([[90,55],[110,56],[130,57],[150,58]],
                { deepProb: 0.05, marshProb: 0.18 });
  // 湘江 (Xiang): 영릉→장사→洞庭湖→장강 합류
  drawRiverNorm([[108,118],[108,108],[108,98],[108,85],[108,78]],
                { deepProb: 0.05, marshProb: 0.15 });
  // 贛江 (Gan): 강서 남부→예장→파양호→장강
  drawRiverNorm([[145,115],[148,103],[148,92],[148,82]],
                { deepProb: 0.05, marshProb: 0.15 });
  // 浙水/錢塘 — 강동 회계 부근
  drawRiverNorm([[178,110],[182,100],[185,93]],
                { deepProb: 0.03, marshProb: 0.10 });

  // Allow caller to pre-specify city coordinates (capitals + neutrals).
  // Each entry: { x, y, ownerId|null, name, isCapital }
  const allCities = (factions._cityList || []).slice();

  // Build a road graph by chaining nearest neighbors (MST-ish via greedy).
  if (allCities.length >= 2) {
    const connected = new Set();
    connected.add(0);
    while (connected.size < allCities.length) {
      let bestI = -1, bestJ = -1, bestD = Infinity;
      for (const i of connected) {
        for (let j = 0; j < allCities.length; j++) {
          if (connected.has(j)) continue;
          const a = allCities[i], b = allCities[j];
          const d = Math.hypot(a.x - b.x, a.y - b.y);
          if (d < bestD) { bestD = d; bestI = i; bestJ = j; }
        }
      }
      if (bestJ === -1) break;
      const a = allCities[bestI], b = allCities[bestJ];
      let x = a.x, y = a.y;
      while (x !== b.x || y !== b.y) {
        if (tiles[y * width + x] !== "city") tiles[y * width + x] = "road";
        if (x !== b.x && (y === b.y || rand() > 0.5)) x += x < b.x ? 1 : -1;
        else y += y < b.y ? 1 : -1;
      }
      connected.add(bestJ);
    }
  }

  // Place city tiles for all known cities. Demote impassable / heavy terrain in the
  // 1-tile ring so cities can't be hard-walled by peaks or deep river spawns.
  for (const c of allCities) {
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        const nx = c.x + ox, ny = c.y + oy;
        if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
        const t = tiles[ny * width + nx];
        if (t === "peak") tiles[ny * width + nx] = "mountain";
        else if (t === "deep_river") tiles[ny * width + nx] = "river";
        else if (t === "mountain") tiles[ny * width + nx] = "hill";
      }
    }
    tiles[c.y * width + c.x] = "city";
  }

  return { width, height, tiles };
}

function tileAt(map, x, y) {
  if (x < 0 || y < 0 || x >= map.width || y >= map.height) return null;
  return TERRAIN[map.tiles[y * map.width + x]];
}

function tileIdAt(map, x, y) {
  if (x < 0 || y < 0 || x >= map.width || y >= map.height) return null;
  return map.tiles[y * map.width + x];
}

module.exports = { TERRAIN, generateMap, tileAt, tileIdAt };
