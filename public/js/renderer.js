"use strict";

(function () {
const state = window.SAM;
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");

// === 수묵 고지도 팔레트 ====================================================
// 지도를 "게임 타일맵"이 아니라 "한지에 먹과 담채로 그린 군용 고지도"로 그린다.
// 바탕은 전부 종이 톤이고, 지형은 채도가 아니라 먹의 농담과 붓질로 구분한다.
// 세력 색(부대·성 깃발)만 진짜 채색으로 남겨 고지도 위 군세 표식처럼 도드라진다.
const TERRAIN_RGB = {
  plain:    [217, 201, 164],
  road:     [199, 179, 144],
  forest:   [170, 176, 146],
  hill:     [204, 188, 152],
  mountain: [188, 176, 152],
  river:    [163, 180, 184],
  marsh:    [186, 188, 158],
  city:     [206, 194, 168],
  // 통행 불가 지형은 먹을 더 올린다 — 어두울수록 "못 간다".
  peak:       [152, 144, 126],
  deep_river: [132, 154, 164],
};

// Default zoom 10 (was 7): the crowd dots, castle detail, general flags and
// battle effects all live at close zoom — start the player where the new
// content is actually visible.
state.camera = state.camera || { x: 0, y: 0, zoom: 10 };
if (state.camera.zoom > 30 || state.camera.zoom < 1) state.camera.zoom = 10;

// === Chunked terrain (2026-05 grand update) ===
// The ×5 map (900×560) can't be pre-rendered as one canvas (244MB at 11px/tile).
// Instead: a low-res base canvas (2px/tile, ~4MB) always available for the
// zoomed-out view, plus 32×32-tile detail chunks rendered lazily for the
// visible area and LRU-evicted. Max ~70 chunks ≈ 35MB.
const TILE_DETAIL_Z = 11;
const CHUNK = 32;             // tiles per chunk side
const CHUNK_LIMIT = 70;       // LRU cap
const CHUNK_BUILDS_PER_FRAME = 3;
let baseCanvas = null;        // whole map at 2px/tile
let baseBuiltKey = null;
const chunkCache = new Map(); // "cx,cy" → { canvas, used }
let chunkFrame = 0;

function resizeCanvas() {
  const dpr = window.devicePixelRatio || 1;
  canvas.width = window.innerWidth * dpr;
  canvas.height = window.innerHeight * dpr;
  canvas.style.width = window.innerWidth + "px";
  canvas.style.height = window.innerHeight + "px";
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
}
state.resizeCanvas = resizeCanvas;
window.addEventListener("resize", resizeCanvas);
resizeCanvas();

// 평면(2D) 투영. 3D 모드에서는 renderer3d.js 가 state.tileToScreen 을 원근 투영으로
// 바꿔 끼운다 — 이 파일의 그리기 코드도 반드시 아래 tileToScreen(위임판)을 거쳐야
// 라벨·선택 고리·명령 표시가 실제 모델 위에 정확히 얹힌다.
function flatTileToScreen(tx, ty) {
  const z = state.camera.zoom;
  const cx = window.innerWidth / 2;
  const cy = window.innerHeight / 2;
  return { x: cx + (tx - state.camera.x) * z, y: cy + (ty - state.camera.y) * z };
}
state.tileToScreen = flatTileToScreen;
function tileToScreen(tx, ty) { return state.tileToScreen(tx, ty); }

function screenToTile(sx, sy) {
  const z = state.camera.zoom;
  const cx = window.innerWidth / 2;
  const cy = window.innerHeight / 2;
  return { x: (sx - cx) / z + state.camera.x, y: (sy - cy) / z + state.camera.y };
}
state.screenToTile = screenToTile;

function factionColor(ownerId) {
  const f = (state.factions || []).find((ff) => ff.id === ownerId);
  return f?.color || "#999";
}
function factionRGB(ownerId) {
  return hexToRgb(factionColor(ownerId));
}
function hexToRgb(hex) {
  const m = hex.replace("#", "");
  return [parseInt(m.slice(0, 2), 16), parseInt(m.slice(2, 4), 16), parseInt(m.slice(4, 6), 16)];
}
function tileHash(x, y, salt) {
  let h = (x * 73856093) ^ (y * 19349663) ^ ((salt | 0) * 83492791);
  h = (h ^ (h >>> 13)) >>> 0;
  h = (h * 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0) / 0xffffffff;
}
function clampByte(v) { return v < 0 ? 0 : v > 255 ? 255 : v | 0; }

// 저주파 밸류 노이즈 (-0.5~0.5). 타일별 지글거림(tileHash)과 달리 수십 타일
// 단위로 천천히 변하는 지역 색조를 만든다 — 들판이 한 가지 색 벽지처럼 보이지
// 않게 하는 핵심. bilinear + smoothstep 보간이라 블록 경계가 보이지 않는다.
function macroNoise(x, y, scale, salt) {
  const gx = Math.floor(x / scale), gy = Math.floor(y / scale);
  let fx = x / scale - gx, fy = y / scale - gy;
  fx = fx * fx * (3 - 2 * fx);
  fy = fy * fy * (3 - 2 * fy);
  const a = tileHash(gx, gy, salt), b = tileHash(gx + 1, gy, salt);
  const c = tileHash(gx, gy + 1, salt), d = tileHash(gx + 1, gy + 1, salt);
  const top = a + (b - a) * fx;
  const bot = c + (d - c) * fx;
  return top + (bot - top) * fy - 0.5;
}

// 타일의 최종 배경색: 기본색 + 지역 색조(한난 교차) + 고도 음영 + 타일 노이즈.
const WATER_IDS = { river: 1, deep_river: 1 };
// 북서쪽에서 빛이 온다고 치고, 높은 지형의 남동쪽을 어둡게/북서면을 밝게 하는
// 가짜 hillshade. 평면 색칠이던 지도가 한 번에 "지형"으로 읽히는 가장 싼 트릭.
const ELEV = { peak: 3.2, mountain: 2.2, hill: 1.0, forest: 0.45, city: 0.3 };
function elevAt(tiles, w, x, y) {
  if (x < 0 || y < 0) return 0;
  return ELEV[tiles[y * w + x]] || 0;
}
function tileBaseRGB(tiles, w, x, y) {
  const tid = tiles[y * w + x];
  const base = TERRAIN_RGB[tid] || [60, 60, 60];
  const isWater = !!WATER_IDS[tid];
  const jitter = (tileHash(x, y, 7) - 0.5) * (isWater ? 6 : 12);
  // 지역 색조: m1 은 명암(습윤/건조), m2 는 한난(초지↔마른 들판).
  const m1 = macroNoise(x, y, 26, 5) * (isWater ? 6 : 15);
  const m2 = macroNoise(x, y, 41, 9) * (isWater ? 0 : 11);
  // 고도 음영: 북/서가 더 높으면 그늘, 내가 더 높으면 양지.
  let shade = 0;
  if (!isWater) {
    const e = ELEV[tid] || 0;
    const eN = elevAt(tiles, w, x, y - 1), eW = elevAt(tiles, w, x - 1, y);
    shade = (Math.max(0, eN - e) + Math.max(0, eW - e)) * -10
          + (Math.max(0, e - eN) + Math.max(0, e - eW)) * 5;
  }
  let r = base[0] + jitter + m1 + m2 + shade;
  let g = base[1] + jitter + m1 + m2 * 0.35 + shade;
  let b = base[2] + jitter + m1 - m2 * 0.7 + shade;
  // 들판 풀밭 패치: 황토 벌판 곳곳에 초지가 섞여야 "대륙"처럼 보인다.
  // 완만한 경계(k 램프)라 패치 가장자리가 자연스럽게 번진다.
  if (tid === "plain") {
    const m3 = macroNoise(x, y, 14, 13);
    if (m3 > 0.03) {
      // 초지는 담채(엷은 녹갈색 washes)로 — 종이 위 수채 느낌을 유지한다.
      const k = Math.min(1, (m3 - 0.03) * 4.5);
      r -= 24 * k; g -= 5 * k; b -= 18 * k;
    }
  }
  return [clampByte(r), clampByte(g), clampByte(b)];
}

// --- Base canvas (2px/tile, whole map) — cheap, always available ---
function ensureBaseCanvas(view) {
  const m = view.map;
  if (!m || !m.tiles) return;
  const key = m.width + "x" + m.height;
  if (baseBuiltKey === key && baseCanvas) return;
  const w = m.width, h = m.height, s = 2;
  const cv = document.createElement("canvas");
  cv.width = w * s; cv.height = h * s;
  const tx = cv.getContext("2d");
  const img = tx.createImageData(w * s, h * s);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      // 상세 청크와 같은 지역 색조 노이즈를 쓴다 — 줌 전환 때 색이 튀지 않는다.
      const [r, g, b] = tileBaseRGB(m.tiles, w, x, y);
      for (let sy = 0; sy < s; sy++) {
        let p = ((y * s + sy) * w * s + x * s) * 4;
        for (let sx = 0; sx < s; sx++) {
          img.data[p] = r; img.data[p + 1] = g; img.data[p + 2] = b; img.data[p + 3] = 255;
          p += 4;
        }
      }
    }
  }
  tx.putImageData(img, 0, 0);
  baseCanvas = cv;
  baseBuiltKey = key;
  chunkCache.clear();
}

// 3D 렌더러(renderer3d.js)는 이 2D 채색 결과물을 지형 텍스처로 그대로 입는다 —
// "먹으로 그린 지도가 입체로 일어선다"는 컨셉의 핵심 연결부.
state.__getBaseCanvas = (view) => { ensureBaseCanvas(view); return baseCanvas; };

// --- Detail chunk: 32×32 tiles at 11px/tile, rendered with the full art pass ---
function buildChunk(map, cxi, cyi) {
  const z = TILE_DETAIL_Z;
  const w = map.width, h = map.height;
  const x0 = cxi * CHUNK, y0 = cyi * CHUNK;
  const tw = Math.min(CHUNK, w - x0), th = Math.min(CHUNK, h - y0);
  if (tw <= 0 || th <= 0) return null;
  const cv = document.createElement("canvas");
  cv.width = tw * z; cv.height = th * z;
  const tx = cv.getContext("2d");
  tx.imageSmoothingEnabled = false;
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const mx = x0 + x, my = y0 + y;
      const tid = map.tiles[my * w + mx];
      const [r, g, b] = tileBaseRGB(map.tiles, w, mx, my);
      if (WATER_IDS[tid]) {
        // 물: 위가 밝고 아래가 깊은 세로 그라디언트 — 평면 단색보다 훨씬 물같다.
        const grad = tx.createLinearGradient(0, y * z, 0, (y + 1) * z);
        grad.addColorStop(0, `rgb(${clampByte(r + 9)},${clampByte(g + 10)},${clampByte(b + 11)})`);
        grad.addColorStop(1, `rgb(${clampByte(r - 8)},${clampByte(g - 7)},${clampByte(b - 5)})`);
        tx.fillStyle = grad;
      } else {
        tx.fillStyle = `rgb(${r},${g},${b})`;
      }
      tx.fillRect(x * z, y * z, z + 0.5, z + 0.5);
    }
  }

  // 지형 경계 블렌딩: 다른 지형과 접한 변에 이웃 색을 반투명 띠로 번지게 해
  // "타일 모자이크" 느낌을 지운다. 물-육지 경계에는 물가 포말선을 한 줄 더.
  const tidAt = (x, y) => (x >= 0 && y >= 0 && x < w && y < h) ? map.tiles[y * w + x] : null;
  const band = Math.max(2, z * 0.26);
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const mx = x0 + x, my = y0 + y;
      const tid = map.tiles[my * w + mx];
      const sx = x * z, sy = y * z;
      for (const [ddx, ddy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
        const nid = tidAt(mx + ddx, my + ddy);
        if (!nid || nid === tid) continue;
        // 도로는 자체 연결 아트가 있으니 번지게 하면 지저분해진다.
        if (tid === "road" || nid === "road") continue;
        const waterEdge = !!WATER_IDS[nid] !== !!WATER_IDS[tid];
        if (waterEdge && !WATER_IDS[tid]) {
          // 육지 쪽 물가: 젖은 모래 띠 + 흰 포말 라인.
          tx.fillStyle = "rgba(120,110,80,0.35)";
          if (ddy === -1) tx.fillRect(sx, sy, z, band);
          else if (ddy === 1) tx.fillRect(sx, sy + z - band, z, band);
          else if (ddx === -1) tx.fillRect(sx, sy, band, z);
          else tx.fillRect(sx + z - band, sy, band, z);
          tx.fillStyle = "rgba(225,235,240,0.35)";
          const fl = Math.max(1, z * 0.08);
          if (ddy === -1) tx.fillRect(sx, sy, z, fl);
          else if (ddy === 1) tx.fillRect(sx, sy + z - fl, z, fl);
          else if (ddx === -1) tx.fillRect(sx, sy, fl, z);
          else tx.fillRect(sx + z - fl, sy, fl, z);
        } else if (!waterEdge) {
          const nb = TERRAIN_RGB[nid] || [60, 60, 60];
          tx.fillStyle = `rgba(${nb[0]},${nb[1]},${nb[2]},0.22)`;
          if (ddy === -1) tx.fillRect(sx, sy, z, band);
          else if (ddy === 1) tx.fillRect(sx, sy + z - band, z, band);
          else if (ddx === -1) tx.fillRect(sx, sy, band, z);
          else tx.fillRect(sx + z - band, sy, band, z);
        }
      }
    }
  }

  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const mx = x0 + x, my = y0 + y;
      const tid = map.tiles[my * w + mx];
      const sx = x * z, sy = y * z;
      switch (tid) {
        case "forest":   drawForest(tx, sx, sy, z, mx, my); break;
        case "mountain": drawMountain(tx, sx, sy, z, mx, my, false); break;
        case "peak":     drawMountain(tx, sx, sy, z, mx, my, true); break;
        case "hill":     drawHill(tx, sx, sy, z, mx, my); break;
        case "river":    drawRiver(tx, sx, sy, z, mx, my, map); break;
        case "deep_river": drawRiver(tx, sx, sy, z, mx, my, map); break;
        case "marsh":    drawMarsh(tx, sx, sy, z, mx, my); break;
        case "road":     drawRoad(tx, sx, sy, z, mx, my, map); break;
        case "city":     drawCity(tx, sx, sy, z, mx, my); break;
        default:         drawPlain(tx, sx, sy, z, mx, my); break;
      }
    }
  }
  return cv;
}

function evictChunks() {
  if (chunkCache.size <= CHUNK_LIMIT) return;
  const entries = [...chunkCache.entries()].sort((a, b) => a[1].used - b[1].used);
  const drop = chunkCache.size - CHUNK_LIMIT;
  for (let i = 0; i < drop; i++) chunkCache.delete(entries[i][0]);
}

// --- Terrain art ---

function drawForest(tx, sx, sy, z, mx, my) {
  // 수묵 송림: 먹 줄기 + 층층이 갓을 쌓은 소나무. 짙은 먹/옅은 먹 두 농담을
  // 섞어 군집이 "붓으로 찍은 숲"으로 읽히게 한다.
  const num = 2 + Math.floor(tileHash(mx, my, 13) * 3);
  for (let i = 0; i < num; i++) {
    const px = sx + z * (0.14 + tileHash(mx * 9 + i, my * 7, 21) * 0.72);
    const py = sy + z * (0.10 + tileHash(mx * 11 + i, my * 5, 23) * 0.62);
    const ts = z * (0.26 + tileHash(mx * 3 + i, my * 4, 25) * 0.14);
    const dark = tileHash(mx * 13 + i, my * 17, 27) < 0.5;
    // 줄기 — 살짝 휜 붓선
    tx.strokeStyle = "rgba(58,46,34,0.85)";
    tx.lineWidth = Math.max(1, z * 0.05);
    tx.beginPath();
    tx.moveTo(px + ts * 0.06, py + ts * 1.0);
    tx.quadraticCurveTo(px + ts * 0.14, py + ts * 0.5, px, py + ts * 0.1);
    tx.stroke();
    // 수관 — 3단 갓 (위로 갈수록 좁게)
    tx.fillStyle = dark ? "rgba(52,66,50,0.92)" : "rgba(86,104,74,0.85)";
    for (let L = 0; L < 3; L++) {
      const ly = py + ts * (0.10 + L * 0.26);
      const lw2 = ts * (0.26 + L * 0.20);
      tx.beginPath();
      tx.ellipse(px, ly, lw2, ts * 0.15, 0, 0, Math.PI * 2);
      tx.fill();
    }
    // 옅은 종이빛 하이라이트
    tx.fillStyle = "rgba(236,228,204,0.16)";
    tx.beginPath();
    tx.ellipse(px - ts * 0.16, py + ts * 0.16, ts * 0.2, ts * 0.09, 0, 0, Math.PI * 2);
    tx.fill();
  }
}

function drawMountain(tx, sx, sy, z, mx, my, isPeak) {
  // 먹산(수묵 산수): 뒤 봉우리는 엷은 먹 번짐, 앞 봉우리는 짙은 먹.
  // 오른면은 종이빛을 받아 밝고, 왼면에는 준(皴) 붓질. 기슭은 안개로
  // 종이에 녹아들어 산줄기가 "떠 있는 산수화"처럼 이어진다.
  const vary = tileHash(mx, my, 36);
  // 산 타일 일부는 봉우리 없이 먹 번짐만 깔아 "능선 사이 골짜기"가 된다 —
  // 전부 같은 삼각형이면 산맥이 아니라 삼각형 밭처럼 보인다.
  if (!isPeak && vary < 0.24) {
    tx.fillStyle = "rgba(120,112,98,0.35)";
    tx.beginPath();
    tx.ellipse(sx + z * 0.5, sy + z * 0.72, z * 0.52, z * 0.3, 0, 0, Math.PI * 2);
    tx.fill();
    const mist0 = tx.createLinearGradient(0, sy + z * 0.5, 0, sy + z);
    mist0.addColorStop(0, "rgba(222,209,178,0)");
    mist0.addColorStop(1, "rgba(222,209,178,0.75)");
    tx.fillStyle = mist0;
    tx.fillRect(sx - z * 0.2, sy + z * 0.5, z * 1.4, z * 0.5);
    return;
  }
  const h1 = (isPeak ? 0.06 : 0.20) + (vary - 0.5) * 0.14;
  const p1x = sx + z * (0.40 + (tileHash(mx, my, 31) - 0.5) * 0.18);
  const p2x = sx + z * (0.74 + (tileHash(mx, my, 32) - 0.5) * 0.12);
  const baseY = sy + z * 0.98;

  // 뒤 봉우리 — 엷은 먹 (절반의 타일에만: 능선 겹침 변화)
  if (vary > 0.55 || isPeak) {
    tx.fillStyle = isPeak ? "rgba(104,100,94,0.60)" : "rgba(146,138,124,0.55)";
    tx.beginPath();
    tx.moveTo(p2x, sy + z * (h1 + 0.14));
    tx.lineTo(p2x + z * 0.34, baseY);
    tx.lineTo(p2x - z * 0.34, baseY);
    tx.closePath();
    tx.fill();
  }

  // 앞 봉우리 — 짙은 먹
  const peakY = sy + z * h1;
  tx.fillStyle = isPeak ? "rgba(46,44,42,0.95)" : "rgba(84,78,68,0.92)";
  tx.beginPath();
  tx.moveTo(p1x, peakY);
  tx.lineTo(p1x + z * 0.46, baseY);
  tx.lineTo(p1x - z * 0.40, baseY);
  tx.closePath();
  tx.fill();

  // 밝은 오른면 — 종이빛 담채
  tx.fillStyle = "rgba(232,221,196,0.30)";
  tx.beginPath();
  tx.moveTo(p1x, peakY);
  tx.lineTo(p1x + z * 0.46, baseY);
  tx.lineTo(p1x + z * 0.10, baseY);
  tx.closePath();
  tx.fill();

  // 설봉(통행 불가): 꼭대기에 종이빛 눈
  if (isPeak) {
    tx.fillStyle = "rgba(240,236,224,0.9)";
    tx.beginPath();
    tx.moveTo(p1x, peakY);
    tx.lineTo(p1x + z * 0.13, peakY + z * 0.17);
    tx.lineTo(p1x + z * 0.02, peakY + z * 0.14);
    tx.lineTo(p1x - z * 0.05, peakY + z * 0.18);
    tx.lineTo(p1x - z * 0.11, peakY + z * 0.16);
    tx.closePath();
    tx.fill();
  }

  // 준법 — 왼면의 마른 붓 사선
  tx.strokeStyle = "rgba(34,32,30,0.45)";
  tx.lineWidth = Math.max(1, z * 0.035);
  for (let i = 0; i < 3; i++) {
    const t0 = 0.3 + i * 0.22;
    tx.beginPath();
    tx.moveTo(p1x - z * 0.36 * t0, peakY + (baseY - peakY) * t0);
    tx.lineTo(p1x - z * 0.05, peakY + (baseY - peakY) * (t0 - 0.16));
    tx.stroke();
  }

  // 기슭 안개 — 종이로 녹아드는 띠
  const mist = tx.createLinearGradient(0, sy + z * 0.62, 0, baseY);
  mist.addColorStop(0, "rgba(222,209,178,0)");
  mist.addColorStop(1, "rgba(222,209,178,0.8)");
  tx.fillStyle = mist;
  tx.fillRect(sx - z * 0.2, sy + z * 0.62, z * 1.4, z * 0.38);
}

function drawHill(tx, sx, sy, z, mx, my) {
  // 담채 둔덕 + 등고선 붓질 두세 가닥 — 고지도의 구릉 표기법.
  const cx = sx + z * (0.5 + (tileHash(mx, my, 41) - 0.5) * 0.18);
  const cy = sy + z * 0.82;
  tx.fillStyle = "rgba(176,158,122,0.45)";
  tx.beginPath();
  tx.ellipse(cx, cy, z * 0.44, z * 0.30, 0, Math.PI, 2 * Math.PI);
  tx.fill();
  tx.strokeStyle = "rgba(96,84,62,0.6)";
  tx.lineWidth = Math.max(1, z * 0.045);
  for (let i = 0; i < 3; i++) {
    const k = 1 - i * 0.3;
    tx.beginPath();
    tx.ellipse(cx, cy - z * 0.02 * i, z * 0.42 * k, z * 0.28 * k, 0, Math.PI * 1.05, Math.PI * 1.95);
    tx.stroke();
  }
  // 양지 하이라이트
  tx.fillStyle = "rgba(236,226,200,0.25)";
  tx.beginPath();
  tx.ellipse(cx - z * 0.12, cy - z * 0.10, z * 0.2, z * 0.1, -0.4, 0, Math.PI * 2);
  tx.fill();
}

function drawRiver(tx, sx, sy, z, mx, my, map) {
  // 강은 타일 사슬이 아니라 이어진 붓 리본이어야 한다. 이웃 물 타일(대각 포함)
  // 중심으로 둥근 캡 스트로크를 그어 지그재그 격자 틈을 메운 뒤, 그 위에
  // 먹 물결을 얹는다.
  const w = map.width, h = map.height;
  const isW = (x, y) => x >= 0 && y >= 0 && x < w && y < h && !!WATER_IDS[map.tiles[y * w + x]];
  const ccx = sx + z * 0.5, ccy = sy + z * 0.5;
  tx.lineCap = "round";
  // 넓은 리본(옅은 물빛) → 중심선(깊은 물빛) 두 겹.
  for (const [width2, color] of [[0.72, "rgba(168,186,190,0.95)"], [0.34, "rgba(128,152,162,0.8)"]]) {
    tx.strokeStyle = color;
    tx.lineWidth = z * width2;
    let linked = false;
    for (const [ddx, ddy] of [[1, 0], [0, 1], [1, 1], [-1, 1]]) {
      if (!isW(mx + ddx, my + ddy)) continue;
      linked = true;
      tx.beginPath();
      tx.moveTo(ccx, ccy);
      tx.lineTo(ccx + ddx * z, ccy + ddy * z);
      tx.stroke();
    }
    if (!linked) {
      tx.beginPath();
      tx.arc(ccx, ccy, z * width2 * 0.5, 0, Math.PI * 2);
      tx.fillStyle = color;
      tx.fill();
    }
  }
  tx.lineCap = "butt";
  // 쪽빛 담채 위 먹 물결 — 수묵화의 강 표기. 반짝임은 실시간 글린트가 얹는다.
  tx.strokeStyle = "rgba(74,104,124,0.6)";
  tx.lineWidth = Math.max(1, z * 0.05);
  for (let i = 0; i < 2; i++) {
    const wy = sy + z * (0.30 + i * 0.40 + (tileHash(mx, my + i, 51) - 0.5) * 0.08);
    tx.beginPath();
    tx.moveTo(sx, wy);
    tx.bezierCurveTo(sx + z * 0.30, wy - z * 0.07, sx + z * 0.70, wy + z * 0.07, sx + z, wy);
    tx.stroke();
  }
  // 깊은 물 얼룩
  tx.fillStyle = "rgba(58,90,114,0.25)";
  tx.beginPath();
  tx.ellipse(sx + z * (0.4 + tileHash(mx, my, 53) * 0.2), sy + z * 0.6, z * 0.24, z * 0.12, 0, 0, Math.PI * 2);
  tx.fill();
  // 종이빛 잔물결 한 가닥
  tx.strokeStyle = "rgba(240,243,236,0.35)";
  tx.lineWidth = Math.max(1, z * 0.03);
  const hy2 = sy + z * (0.45 + (tileHash(mx, my, 55) - 0.5) * 0.2);
  tx.beginPath();
  tx.moveTo(sx + z * 0.25, hy2);
  tx.quadraticCurveTo(sx + z * 0.5, hy2 - z * 0.04, sx + z * 0.75, hy2);
  tx.stroke();
}

function drawMarsh(tx, sx, sy, z, mx, my) {
  // 물 얼룩 + 먹으로 그은 갈대 — 몇 획이면 늪이 된다.
  for (let i = 0; i < 3; i++) {
    const px = sx + z * (0.12 + tileHash(mx * 7 + i, my * 3, 61) * 0.76);
    const py = sy + z * (0.15 + tileHash(mx * 5 + i, my * 9, 63) * 0.72);
    tx.fillStyle = "rgba(112,132,132,0.30)";
    tx.beginPath();
    tx.ellipse(px, py, z * 0.14, z * 0.06, 0, 0, Math.PI * 2);
    tx.fill();
  }
  tx.strokeStyle = "rgba(74,84,52,0.8)";
  tx.lineWidth = Math.max(1, z * 0.04);
  for (let i = 0; i < 5; i++) {
    const px = sx + z * (0.1 + tileHash(mx * 4 + i, my * 6, 71) * 0.8);
    const py = sy + z * (0.25 + tileHash(mx * 8 + i, my * 2, 73) * 0.6);
    const hgt = z * (0.14 + tileHash(mx + i, my, 75) * 0.08);
    tx.beginPath();
    tx.moveTo(px, py + hgt);
    tx.quadraticCurveTo(px + hgt * 0.2, py + hgt * 0.4, px + hgt * 0.1, py);
    tx.stroke();
    // 이삭 끝 점
    tx.fillStyle = "rgba(74,84,52,0.8)";
    tx.fillRect(px + hgt * 0.06, py - z * 0.015, Math.max(1, z * 0.05), Math.max(1, z * 0.03));
  }
}

function drawRoad(tx, sx, sy, z, mx, my, map) {
  // Smarter road art: detect neighbors and draw a connected band.
  const w = map.width, h = map.height;
  const isRoad = (x, y) => x >= 0 && y >= 0 && x < w && y < h && (map.tiles[y * w + x] === "road" || map.tiles[y * w + x] === "city");
  const N = isRoad(mx, my - 1), S = isRoad(mx, my + 1);
  const E = isRoad(mx + 1, my), W = isRoad(mx - 1, my);
  const cx = sx + z * 0.5, cy = sy + z * 0.5;
  const band = z * 0.32;

  tx.fillStyle = "rgba(168,140,100,0.8)";
  if (E || W) tx.fillRect(sx, cy - band / 2, z, band);
  if (N || S) tx.fillRect(cx - band / 2, sy, band, z);
  if (!N && !S && !E && !W) {
    // isolated: small rect
    tx.fillRect(cx - band / 2, cy - band / 2, band, band);
  }

  // Center darker tracks
  tx.fillStyle = "rgba(104,80,52,0.4)";
  if (E || W) {
    tx.fillRect(sx, cy - band / 2 + band * 0.25, z, Math.max(1, band * 0.12));
    tx.fillRect(sx, cy + band / 2 - band * 0.37, z, Math.max(1, band * 0.12));
  }
  if (N || S) {
    tx.fillRect(cx - band / 2 + band * 0.25, sy, Math.max(1, band * 0.12), z);
    tx.fillRect(cx + band / 2 - band * 0.37, sy, Math.max(1, band * 0.12), z);
  }
}

function drawCity(tx, sx, sy, z, mx, my) {
  // Stone-block tile with tower in center
  const inset = z * 0.06;
  // Wall area
  tx.fillStyle = "rgba(205,193,168,0.7)";
  tx.fillRect(sx + inset, sy + inset, z - inset * 2, z - inset * 2);
  // Bricks
  const bw = z * 0.18, bh = z * 0.12;
  tx.strokeStyle = "rgba(96,84,66,0.5)";
  tx.lineWidth = 1;
  for (let yi = 0; yi < 5; yi++) {
    for (let xi = 0; xi < 5; xi++) {
      const ox = (yi % 2) * bw * 0.5;
      tx.strokeRect(
        sx + inset + xi * bw + ox,
        sy + inset + yi * bh,
        bw, bh
      );
    }
  }
  // Central tower
  const tw = z * 0.34, th = z * 0.42;
  tx.fillStyle = "rgba(124,112,92,0.92)";
  tx.fillRect(sx + (z - tw) / 2, sy + (z - th) / 2, tw, th);
  // Battlements
  tx.fillStyle = "rgba(72,62,48,0.95)";
  const merlons = 4;
  const mw = tw / (merlons * 2 - 1);
  for (let i = 0; i < merlons; i++) {
    tx.fillRect(
      sx + (z - tw) / 2 + i * mw * 2,
      sy + (z - th) / 2 - mw * 0.6,
      mw,
      mw * 0.6
    );
  }
  // Door
  tx.fillStyle = "rgba(40,30,20,0.9)";
  tx.fillRect(sx + z * 0.5 - z * 0.06, sy + (z - th) / 2 + th - z * 0.16, z * 0.12, z * 0.16);
}

function drawPlain(tx, sx, sy, z, mx, my) {
  // Grass speckles
  tx.fillStyle = "rgba(130,108,72,0.35)";
  for (let i = 0; i < 6; i++) {
    const px = sx + tileHash(mx * 5 + i, my * 7, 91) * z;
    const py = sy + tileHash(mx * 3 + i, my * 11, 93) * z;
    tx.fillRect(px, py, Math.max(1, z * 0.03), Math.max(1, z * 0.03));
  }
  // 풀밭 패치 위에는 풀 다발 — 배경색(tileBaseRGB)과 같은 노이즈를 샘플해
  // 초록 지역에서만 돋아난다.
  if (macroNoise(mx, my, 14, 13) > 0.05) {
    tx.strokeStyle = "rgba(104,118,64,0.6)";
    tx.lineWidth = Math.max(1, z * 0.05);
    for (let i = 0; i < 4; i++) {
      const gx2 = sx + z * (0.1 + tileHash(mx * 6 + i, my * 8, 101) * 0.8);
      const gy2 = sy + z * (0.2 + tileHash(mx * 2 + i, my * 9, 103) * 0.7);
      const gh = z * (0.10 + tileHash(mx + i, my, 105) * 0.08);
      tx.beginPath();
      tx.moveTo(gx2, gy2 + gh);
      tx.quadraticCurveTo(gx2 + gh * 0.3, gy2 + gh * 0.4, gx2 + gh * 0.15, gy2);
      tx.stroke();
    }
  }
  // 가끔 바위
  if (tileHash(mx, my, 107) < 0.035) {
    const rx2 = sx + tileHash(mx, my, 108) * z * 0.8 + z * 0.1;
    const ry2 = sy + tileHash(mx, my, 109) * z * 0.8 + z * 0.1;
    const rr = z * 0.10;
    tx.fillStyle = "rgba(30,25,20,0.4)";
    tx.beginPath(); tx.ellipse(rx2 + rr * 0.3, ry2 + rr * 0.4, rr, rr * 0.6, 0, 0, Math.PI * 2); tx.fill();
    tx.fillStyle = "rgb(128,118,104)";
    tx.beginPath(); tx.ellipse(rx2, ry2, rr, rr * 0.7, 0, 0, Math.PI * 2); tx.fill();
    tx.fillStyle = "rgba(190,182,166,0.7)";
    tx.beginPath(); tx.ellipse(rx2 - rr * 0.25, ry2 - rr * 0.2, rr * 0.45, rr * 0.3, 0, 0, Math.PI * 2); tx.fill();
  }
  // Occasional flower
  if (tileHash(mx, my, 95) < 0.12) {
    const fx = sx + tileHash(mx, my, 97) * z * 0.9;
    const fy = sy + tileHash(mx, my, 99) * z * 0.9;
    tx.fillStyle = "rgba(176,78,52,0.55)";
    tx.fillRect(fx, fy, Math.max(2, z * 0.05), Math.max(2, z * 0.05));
  }
}

// --- Crowd rendering -------------------------------------------------------
// Armies as individual soldier dots. Dot count is tiered by strength
// (병사수에 따른 세분화): up to ~3.6k men ≈ 1 dot per 120; beyond that 1 per
// 400 extra, capped at 80 dots. Deterministic per-army layout (id hash) so
// formations are stable frame-to-frame; only combat adds jitter.
const CROWD_BUDGET = 2800; // dots per frame across all armies
let crowdDots = 0;

function armySeed(id) {
  let hsh = 0;
  for (let i = 0; i < id.length; i++) hsh = ((hsh << 5) - hsh + id.charCodeAt(i)) | 0;
  return Math.abs(hsh);
}
function dotCountFor(strength) {
  if (strength <= 3600) return Math.max(4, Math.round(strength / 120));
  return Math.min(80, 30 + Math.round((strength - 3600) / 400));
}

// Returns the number of dots drawn (counts toward the frame budget).
function drawCrowd(ctx2, v, a, hx, hy, r, z, isMine, fr, fg, fb, moving, w, h) {
  const seed = armySeed(a.id);
  const n = dotCountFor(a.strength);
  const inCombat = !!a.inCombat;
  const dotR = Math.max(1.5, z * 0.15);
  const cav = a.type === "cavalry";
  // Two shades for texture: body color and a darker rank.
  const cMain = `rgb(${fr},${fg},${fb})`;
  const cDark = `rgb(${(fr * 0.62) | 0},${(fg * 0.62) | 0},${(fb * 0.62) | 0})`;

  // Build formation sample positions in tile space.
  const pts = [];
  if (moving) {
    // Column of march: dots strung along head→trail line, 2-3 abreast.
    const seq = [{ x: hx, y: hy }, { x: a.x, y: a.y }, ...(a.trail || [])];
    // Direction for lateral offset at the head.
    let dirX = 0, dirY = -1;
    if (seq.length >= 2) {
      const ddx = seq[0].x - seq[1].x, ddy = seq[0].y - seq[1].y;
      const dl = Math.hypot(ddx, ddy) || 1;
      dirX = ddx / dl; dirY = ddy / dl;
    }
    const perpX = -dirY, perpY = dirX;
    const colWidth = Math.max(0.35, r * 0.42);
    // Walk the sequence accumulating arc length; place dots evenly.
    const segs = [];
    let total = 0;
    for (let i = 1; i < seq.length; i++) {
      const L = Math.hypot(seq[i].x - seq[i - 1].x, seq[i].y - seq[i - 1].y);
      segs.push({ a: seq[i - 1], b: seq[i], L });
      total += L;
    }
    const colLen = Math.max(1.2, Math.min(total, r * 4));
    for (let i = 0; i < n; i++) {
      const t = (i / n) * colLen;
      // find segment at distance t
      let acc2 = 0, px = hx, py = hy;
      for (const sg of segs) {
        if (acc2 + sg.L >= t) {
          const k = sg.L > 0 ? (t - acc2) / sg.L : 0;
          px = sg.a.x + (sg.b.x - sg.a.x) * k;
          py = sg.a.y + (sg.b.y - sg.a.y) * k;
          break;
        }
        acc2 += sg.L;
      }
      const lat = (tileHash(seed + i, 3, 17) - 0.5) * 2 * colWidth;
      pts.push({ x: px + perpX * lat, y: py + perpY * lat });
    }
  } else if (a.state === "fortified" || a.state === "build") {
    // Square formation: ranks and files inside the fort footprint.
    const side = Math.ceil(Math.sqrt(n));
    const span = Math.max(0.8, r * 1.5);
    for (let i = 0; i < n; i++) {
      const row = (i / side) | 0, col = i % side;
      pts.push({
        x: hx + (col / Math.max(1, side - 1) - 0.5) * span,
        y: hy + (row / Math.max(1, side - 1) - 0.5) * span,
      });
    }
  } else {
    // Defensive ring/disk: denser center, radial spread.
    for (let i = 0; i < n; i++) {
      const ang = tileHash(seed + i, 5, 23) * Math.PI * 2;
      const rad = Math.sqrt(tileHash(seed + i, 9, 29)) * r;
      pts.push({ x: hx + Math.cos(ang) * rad, y: hy + Math.sin(ang) * rad * 0.85 });
    }
  }

  let drawn = 0;
  for (let i = 0; i < pts.length; i++) {
    let { x: px, y: py } = pts[i];
    if (inCombat) {
      px += (Math.random() - 0.5) * 0.30;
      py += (Math.random() - 0.5) * 0.30;
    }
    if (!isMine) {
      const tx2 = Math.round(px), ty2 = Math.round(py);
      if (tx2 < 0 || ty2 < 0 || tx2 >= w || ty2 >= h) continue;
      if ((v.vis[ty2 * w + tx2] || 0) !== 2) continue;
    }
    const ts = tileToScreen(px, py);
    ctx2.fillStyle = (i & 1) ? cDark : cMain;
    if (cav) {
      // Cavalry: short lance stroke — taller mark, reads as mounted.
      ctx2.fillRect(ts.x - dotR * 0.6, ts.y - dotR * 1.8, dotR * 1.2, dotR * 3.2);
    } else {
      ctx2.beginPath();
      ctx2.arc(ts.x, ts.y, dotR, 0, Math.PI * 2);
      ctx2.fill();
    }
    drawn++;
  }

  // Clash sparks: brief orange/yellow flashes scattered over the front line.
  if (inCombat) {
    const sparks = 2 + ((Math.random() * 3) | 0);
    for (let i = 0; i < sparks; i++) {
      const ang = Math.random() * Math.PI * 2;
      const rad = Math.random() * r * 0.9;
      const ts = tileToScreen(hx + Math.cos(ang) * rad, hy + Math.sin(ang) * rad);
      const sz = Math.max(1.5, z * 0.12) * (0.7 + Math.random() * 0.8);
      ctx2.fillStyle = Math.random() < 0.5 ? "rgba(255,200,80,0.9)" : "rgba(255,120,50,0.85)";
      ctx2.beginPath();
      ctx2.moveTo(ts.x, ts.y - sz);
      ctx2.lineTo(ts.x + sz * 0.5, ts.y);
      ctx2.lineTo(ts.x, ts.y + sz);
      ctx2.lineTo(ts.x - sz * 0.5, ts.y);
      ctx2.closePath();
      ctx2.fill();
    }
    // Dust/blood ground tint under the melee.
    const gs = tileToScreen(hx, hy);
    ctx2.fillStyle = "rgba(120,40,20,0.12)";
    ctx2.beginPath();
    ctx2.ellipse(gs.x, gs.y, r * z * 1.1, r * z * 0.6, 0, 0, Math.PI * 2);
    ctx2.fill();
  }
  return drawn;
}

// --- 부드러운 안개 캔버스 -----------------------------------------------
// 1px = 1타일. vis 버퍼(0 미탐험 / 1 탐험 / 2 가시)를 알파 채널로 변환해 두고,
// 매 프레임은 스무딩 확대 drawImage 한 번이면 끝난다.
let fogCanvas = null, fogCtx = null, fogImg = null, lastVisRef = null, fogMottle = null;

function ensureFogCanvas(v, w, h) {
  if (!v.vis) return;
  if (!fogCanvas || fogCanvas.width !== w || fogCanvas.height !== h) {
    fogCanvas = document.createElement("canvas");
    fogCanvas.width = w; fogCanvas.height = h;
    fogCtx = fogCanvas.getContext("2d");
    fogImg = fogCtx.createImageData(w, h);
    // 고지도 문법: 미탐험 지역은 "검은 어둠"이 아니라 "아직 그리지 않은 종이"다.
    // 색은 한 번만 깔고(종이색) 이후엔 알파만 갱신한다. 얼룩(mottle)은 위치
    // 고정 노이즈로 미리 계산해 두어 재굽기가 알파 쓰기만으로 끝나게 한다.
    const d = fogImg.data;
    fogMottle = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const p = i * 4;
        const warm = macroNoise(x, y, 23, 61) * 14;
        d[p] = clampByte(214 + warm); d[p + 1] = clampByte(200 + warm * 0.8); d[p + 2] = clampByte(170 + warm * 0.4);
        fogMottle[i] = (tileHash(x, y, 67) * 18) | 0;
      }
    }
    lastVisRef = null;
  }
  if (lastVisRef === v.vis) return;
  lastVisRef = v.vis;
  const d = fogImg.data;
  const vis = v.vis;
  const n = Math.min(vis.length, w * h);
  for (let i = 0; i < n; i++) {
    const vv = vis[i];
    d[i * 4 + 3] = vv === 2 ? 0 : vv === 1 ? 118 + (fogMottle[i] >> 1) : 232 + (fogMottle[i] >> 2);
  }
  fogCtx.putImageData(fogImg, 0, 0);
  state.__fogVersion = (state.__fogVersion || 0) + 1;
}
state.__getFogCanvas = (v, w, h) => { ensureFogCanvas(v, w, h); return fogCanvas; };

// --- 날씨 연출 -------------------------------------------------------------
// 서버의 오늘 날씨(view.weather.kind)를 화면 공간 파티클과 틴트로 보여준다.
// 행군이 느려진 "이유"가 화면에 보여야 수치가 체감이 된다. 전부 스크린 공간이라
// 줌/카메라와 무관하게 일정한 밀도를 유지하고, 파티클 수백 개 수준이라 싸다.
let wxParticles = [];
let wxKind = null;
let wxLightning = 0;      // 번개 플래시 잔여 ms (storm)
let wxLastT = 0;

function initWeatherParticles(kind) {
  wxKind = kind;
  wxParticles = [];
  const W = window.innerWidth, H = window.innerHeight;
  const mk = (n, f) => { for (let i = 0; i < n; i++) wxParticles.push(f()); };
  if (kind === "rain" || kind === "storm") {
    mk(kind === "storm" ? 220 : 140, () => ({
      x: Math.random() * W, y: Math.random() * H,
      len: 9 + Math.random() * 14,
      sp: 650 + Math.random() * 420,
      drift: kind === "storm" ? 210 + Math.random() * 120 : 40 + Math.random() * 50,
      a: 0.25 + Math.random() * 0.3,
    }));
  } else if (kind === "snow") {
    mk(150, () => ({
      x: Math.random() * W, y: Math.random() * H,
      r: 1 + Math.random() * 2.2,
      sp: 35 + Math.random() * 50,
      ph: Math.random() * Math.PI * 2,
      a: 0.4 + Math.random() * 0.45,
    }));
  } else if (kind === "fog") {
    // 떠다니는 큰 안개 뭉치 — 소수의 거대 타원이 천천히 흐른다.
    mk(7, () => ({
      x: Math.random() * W, y: Math.random() * H,
      rx: 180 + Math.random() * 320, ry: 60 + Math.random() * 120,
      sp: 8 + Math.random() * 14,
      a: 0.05 + Math.random() * 0.06,
    }));
  } else if (kind === "wind" || kind === "drought") {
    // 바람에 날리는 잎/흙먼지 줄기.
    mk(46, () => ({
      x: Math.random() * W, y: Math.random() * H,
      sp: 260 + Math.random() * 260,
      wob: Math.random() * Math.PI * 2,
      a: 0.22 + Math.random() * 0.25,
      leaf: Math.random() < (kind === "wind" ? 0.5 : 0.15),
    }));
  }
}

function drawWeatherFX(v) {
  const kind = v.weather && v.weather.kind;
  const now = performance.now();
  const dt = Math.min(0.1, (now - wxLastT) / 1000) || 0.016;
  wxLastT = now;
  if (kind !== wxKind) initWeatherParticles(kind);
  const W = window.innerWidth, H = window.innerHeight;
  const paused = (v.speed || 0) === 0;

  // 1) 전역 틴트 — 날씨의 공기색.
  const TINT = {
    rain:    "rgba(40,60,95,0.13)",
    storm:   "rgba(16,24,46,0.30)",
    snow:    "rgba(205,225,255,0.10)",
    fog:     "rgba(190,200,215,0.14)",
    drought: "rgba(255,160,60,0.09)",
    wind:    "rgba(225,215,170,0.05)",
  }[kind];
  if (TINT) {
    ctx.fillStyle = TINT;
    ctx.fillRect(0, 0, W, H);
  }

  // 2) 파티클.
  if (kind === "rain" || kind === "storm") {
    ctx.lineWidth = 1.3;
    ctx.lineCap = "round";
    for (const p of wxParticles) {
      if (!paused) {
        p.y += p.sp * dt;
        p.x += p.drift * dt;
        if (p.y > H + 20) { p.y = -20; p.x = Math.random() * W; }
        if (p.x > W + 20) p.x -= W + 40;
      }
      const slant = p.drift / p.sp;
      ctx.strokeStyle = `rgba(170,200,235,${p.a})`;
      ctx.beginPath();
      ctx.moveTo(p.x, p.y);
      ctx.lineTo(p.x - p.len * slant, p.y - p.len);
      ctx.stroke();
    }
    // 폭풍우 번개: 평균 ~6초에 한 번, 2단 플래시.
    if (kind === "storm" && !paused) {
      if (wxLightning <= 0 && Math.random() < dt / 6) wxLightning = 220;
      if (wxLightning > 0) {
        wxLightning -= dt * 1000;
        const ph = wxLightning > 110 ? (220 - wxLightning) / 110 : wxLightning / 110;
        ctx.fillStyle = `rgba(235,240,255,${0.32 * ph})`;
        ctx.fillRect(0, 0, W, H);
      }
    }
  } else if (kind === "snow") {
    ctx.fillStyle = "#fff";
    for (const p of wxParticles) {
      if (!paused) {
        p.ph += dt * 1.6;
        p.y += p.sp * dt;
        p.x += Math.sin(p.ph) * 22 * dt;
        if (p.y > H + 6) { p.y = -6; p.x = Math.random() * W; }
      }
      ctx.globalAlpha = p.a;
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  } else if (kind === "fog") {
    for (const p of wxParticles) {
      if (!paused) {
        p.x += p.sp * dt;
        if (p.x - p.rx > W) p.x = -p.rx;
      }
      const g = ctx.createRadialGradient(p.x, p.y, 0, p.x, p.y, p.rx);
      g.addColorStop(0, `rgba(205,212,225,${p.a})`);
      g.addColorStop(1, "rgba(205,212,225,0)");
      ctx.fillStyle = g;
      ctx.save();
      ctx.translate(p.x, p.y);
      ctx.scale(1, p.ry / p.rx);
      ctx.translate(-p.x, -p.y);
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
  } else if (kind === "wind" || kind === "drought") {
    for (const p of wxParticles) {
      if (!paused) {
        p.wob += dt * 3;
        p.x += p.sp * dt;
        p.y += Math.sin(p.wob) * 36 * dt;
        if (p.x > W + 10) { p.x = -10; p.y = Math.random() * H; }
      }
      if (p.leaf) {
        ctx.fillStyle = `rgba(150,160,70,${p.a})`;
        ctx.save();
        ctx.translate(p.x, p.y);
        ctx.rotate(p.wob);
        ctx.fillRect(-2.6, -1.3, 5.2, 2.6);
        ctx.restore();
      } else {
        ctx.strokeStyle = kind === "drought" ? `rgba(210,170,110,${p.a * 0.8})` : `rgba(200,195,170,${p.a * 0.7})`;
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.moveTo(p.x, p.y);
        ctx.quadraticCurveTo(p.x - 7, p.y - 2 + Math.sin(p.wob) * 2, p.x - 14, p.y);
        ctx.stroke();
      }
    }
  }
}

// --- 세력권 담채: 고지도의 "세력도" — 각 세력의 영역을 옅은 채색 wash 로.
// 가장 가까운 도시의 소유 세력이 그 땅의 주인 (서버의 Voronoi 시야와 같은 논리).
// 4타일 셀 해상도로 계산해 스무딩 확대 — 담채가 번지듯 퍼진다. 소유권이
// 바뀔 때만 재계산한다 (도시 id+owner 시그니처 비교).
const TERR_CELL = 4;
let terrCanvas = null, terrKey = "";
function ensureTerritory(v, w, h) {
  const cities = v.cities || [];
  let key = "";
  for (const c of cities) key += c.id + (c.ownerId || "") + ";";
  key += (state.factions || []).map((f) => f.color).join(",");
  if (terrKey === key && terrCanvas) return;
  terrKey = key;
  const gw = Math.ceil(w / TERR_CELL), gh = Math.ceil(h / TERR_CELL);
  if (!terrCanvas) terrCanvas = document.createElement("canvas");
  terrCanvas.width = gw; terrCanvas.height = gh;
  const g = terrCanvas.getContext("2d");
  const img = g.createImageData(gw, gh);
  const own = new Int16Array(gw * gh).fill(-1);
  // 셀마다 최근접 도시 탐색. 도시 ~113개 × 셀 ~31k = 수 ms, 소유권 변경 때만.
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const x = gx * TERR_CELL + TERR_CELL / 2, y = gy * TERR_CELL + TERR_CELL / 2;
      let bd = Infinity, bi = -1;
      for (let i = 0; i < cities.length; i++) {
        const c = cities[i];
        const d = (c.x - x) * (c.x - x) + (c.y - y) * (c.y - y);
        if (d < bd) { bd = d; bi = i; }
      }
      own[gy * gw + gx] = bi >= 0 && cities[bi].ownerId ? bi : -1;
    }
  }
  const rgbCache = new Map();
  const colorOf = (oid) => {
    let c = rgbCache.get(oid);
    if (!c) { c = factionRGB(oid); rgbCache.set(oid, c); }
    return c;
  };
  for (let i = 0; i < gw * gh; i++) {
    const bi = own[i];
    if (bi < 0) continue;
    const oid = cities[bi].ownerId;
    const [r, gc, b] = colorOf(oid);
    // 다른 세력(또는 중립)과 맞닿은 셀은 짙게 → 업스케일되며 국경선 띠가 된다.
    const gx = i % gw, gy = (i / gw) | 0;
    let border = false;
    const ownerAt = (xx, yy) => {
      if (xx < 0 || yy < 0 || xx >= gw || yy >= gh) return null;
      const bj = own[yy * gw + xx];
      return bj < 0 ? null : cities[bj].ownerId;
    };
    if (ownerAt(gx - 1, gy) !== oid || ownerAt(gx + 1, gy) !== oid
      || ownerAt(gx, gy - 1) !== oid || ownerAt(gx, gy + 1) !== oid) border = true;
    const pp = i * 4;
    img.data[pp] = r; img.data[pp + 1] = gc; img.data[pp + 2] = b;
    img.data[pp + 3] = border ? 68 : 18;
  }
  g.putImageData(img, 0, 0);
  state.__terrVersion = (state.__terrVersion || 0) + 1;
}
state.__getTerrCanvas = (v, w, h) => { ensureTerritory(v, w, h); return terrCanvas; };

// --- 종이 결(한지 섬유) 패턴: 한 번 구워 전체 지도 위에 낮은 알파로 반복.
let grainPattern = null;
function drawPaperGrain(dx, dy, wPx, hPx) {
  if (!grainPattern) {
    const c = document.createElement("canvas");
    c.width = c.height = 256;
    const g = c.getContext("2d");
    for (let i = 0; i < 1500; i++) {
      const a = 0.015 + Math.random() * 0.05;
      g.fillStyle = Math.random() < 0.55 ? `rgba(112,88,56,${a})` : `rgba(255,250,235,${a * 0.9})`;
      g.fillRect(Math.random() * 256, Math.random() * 256, Math.random() < 0.3 ? 2 : 1, 1);
    }
    g.strokeStyle = "rgba(118,94,60,0.06)";
    for (let i = 0; i < 46; i++) {
      const x = Math.random() * 256, y = Math.random() * 256;
      g.beginPath();
      g.moveTo(x, y);
      g.quadraticCurveTo(x + 9, y + 3, x + 20, y + 1 + Math.random() * 6);
      g.stroke();
    }
    grainPattern = ctx.createPattern(c, "repeat");
  }
  ctx.save();
  ctx.beginPath();
  ctx.rect(dx, dy, wPx, hPx);
  ctx.clip();
  ctx.fillStyle = grainPattern;
  ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);
  ctx.restore();
}

// --- 두루마리 틀: 지도 가장자리의 먹 테두리 + 안쪽 가는 선.
function drawScrollFrame(dx, dy, wPx, hPx) {
  ctx.strokeStyle = "rgba(58,44,26,0.85)";
  ctx.lineWidth = Math.max(2.5, Math.min(9, wPx * 0.003));
  ctx.strokeRect(dx, dy, wPx, hPx);
  ctx.strokeStyle = "rgba(128,102,64,0.45)";
  ctx.lineWidth = 1;
  ctx.strokeRect(dx + 5, dy + 5, wPx - 10, hPx - 10);
}

// --- 낙관(落款): 화면 우하단의 붉은 도장 — 고지도의 서명.
function drawSeal() {
  const sz = 44;
  const x = window.innerWidth - sz - 16, y = window.innerHeight - sz - 44;
  ctx.save();
  ctx.translate(x + sz / 2, y + sz / 2);
  ctx.rotate(-0.055);
  ctx.fillStyle = "rgba(156,42,30,0.72)";
  ctx.fillRect(-sz / 2, -sz / 2, sz, sz);
  ctx.strokeStyle = "rgba(244,234,214,0.55)";
  ctx.lineWidth = 2;
  ctx.strokeRect(-sz / 2 + 3.5, -sz / 2 + 3.5, sz - 7, sz - 7);
  ctx.fillStyle = "rgba(246,238,218,0.92)";
  ctx.font = "bold 16px serif";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("三", 0, -9);
  ctx.fillText("國", 0, 9);
  ctx.restore();
}

// --- 비네트: 가장자리를 살짝 어둡게 — 화면에 깊이가 생긴다. 리사이즈 때만 재생성.
let vignetteGrad = null, vignetteKey = "";
// 지략 표식: 포진 구역 · 군량고 · 녹각 · 허수아비 · 기습 연출
// 화공 상태: 타는 칸은 서버가 보내고, 꺼진 칸은 그을음으로 쌓아 둔다.
const unpack = (s) => { let n = 0; return s ? s.split(".").map((q) => (n += parseInt(q, 36))) : []; };
let fireSt = null;
state.fireState = (v) => {
  if (!v || !v.fire) { fireSt = null; return null; }
  if (!fireSt || fireSt.view !== v) fireSt = { view: v, enc: null, cells: [], burnt: new Set(unpack(v.scorch)), ver: (fireSt ? fireSt.ver : 0) + 1 };
  if (fireSt.enc !== v.fire.cells) {
    const now = unpack(v.fire.cells), set = new Set(now);
    for (const i of fireSt.cells) if (!set.has(i)) fireSt.burnt.add(i);
    fireSt.enc = v.fire.cells; fireSt.cells = now; fireSt.ver++;
  }
  return fireSt;
};
const FUEL_KO = { forest: ["숲", "크게 오래 탄다"], marsh: ["갈대밭", "확 타오른다"], plain: ["풀밭", "빠르게 훑고 지나간다"], hill: ["덤불 비탈", "위쪽으로 잘 오른다"], city: ["진영", "천천히 옮겨 붙는다"] };
function windArrow(x, y, ang, len, col) {       // 불길이 갈 방향
  const a = tileToScreen(x, y), b = tileToScreen(x + Math.cos(ang) * len, y + Math.sin(ang) * len), th = Math.atan2(b.y - a.y, b.x - a.x);
  ctx.strokeStyle = ctx.fillStyle = col; ctx.lineWidth = 4; ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
  ctx.beginPath(); ctx.moveTo(b.x + Math.cos(th) * 12, b.y + Math.sin(th) * 12); ctx.lineTo(b.x + Math.cos(th + 2.4) * 10, b.y + Math.sin(th + 2.4) * 10); ctx.lineTo(b.x + Math.cos(th - 2.4) * 10, b.y + Math.sin(th - 2.4) * 10); ctx.fill();
}
function drawFire(v, z) {
  const f = state.fireState(v); if (!f) return;
  const w = v.map.width;
  if (!state.use3D) {
    for (const i of f.burnt) { const s = tileToScreen(i % w, (i / w) | 0); ctx.fillStyle = "rgba(25,20,16,0.55)"; ctx.fillRect(s.x - z / 2, s.y - z / 2, z + 1, z + 1); }
    const t = performance.now() / 120;
    for (const i of f.cells) { const s = tileToScreen(i % w, (i / w) | 0); ctx.fillStyle = `rgba(255,${90 + 70 * Math.sin(t + i)},20,0.75)`; ctx.beginPath(); ctx.arc(s.x, s.y, z * (0.5 + 0.12 * Math.sin(t * 1.3 + i * 2)), 0, 7); ctx.fill(); }
  }
  // 화공을 겨누는 동안: 그 땅이 얼마나 타는지, 바람이 불길을 어디로 미는지 보여 준다.
  if (state.pendingOrder !== "strat:fire") return;
  const by = state.selected && v.armies.find((a) => a.id === state.selected.id), def = (v.stratagems || state.stratagems || {}).fire;
  const R = by ? (/archer|crossbow/.test(by.type) ? (def && def.shootRange) || 11 : (def && def.range) || 7) : 0;
  if (by) {      // 불을 놓을 수 있는 땅의 테두리
    ctx.beginPath();
    for (let k = 0; k <= 48; k++) { const s = tileToScreen(by.x + Math.cos(k / 24 * Math.PI) * R, by.y + Math.sin(k / 24 * Math.PI) * R); if (k) ctx.lineTo(s.x, s.y); else ctx.moveTo(s.x, s.y); }
    ctx.lineWidth = 2.5; ctx.strokeStyle = "rgba(255,150,50,0.9)"; ctx.setLineDash([9, 6]); ctx.stroke(); ctx.setLineDash([]);
  }
  if (!state.cursorTile) return;
  const c = state.cursorTile, kind = v.map.tiles[c.y * w + c.x], k = FUEL_KO[kind], dry = v.fire.dry, burnt = f.burnt.has(c.y * w + c.x), far = by && Math.hypot(c.x - by.x, c.y - by.y) > R + 0.5, ok = k && dry >= 0.3 && !burnt && !far;
  if (ok) windArrow(c.x, c.y, v.fire.a, 2 + v.fire.s * 6, "rgba(255,140,40,0.95)");
  const s = tileToScreen(c.x, c.y), txt = far ? "너무 멀다" : burnt ? "이미 탄 땅" : !k ? "탈 것이 없는 땅" : dry < 0.3 ? "젖어서 불이 붙지 않는다" : `${k[0]} — ${k[1]}`;
  ctx.font = "bold 13px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineWidth = 4;
  ctx.strokeStyle = "rgba(20,10,4,0.9)"; ctx.fillStyle = ok ? "#ffc070" : "#c8bca8"; ctx.strokeText(txt, s.x, s.y + 26); ctx.fillText(txt, s.x, s.y + 26);
}

function drawTactics(v, z) {
  const T = v.tac; if (!T) return;
  drawFire(v, z);
  const tag = (x, y, ch, fill, text, sub) => {
    const s = tileToScreen(x, y), r = Math.max(9, Math.min(15, z * 0.4)), cy = s.y - (state.use3D ? Math.max(10, z * 0.7) : 0);
    ctx.beginPath(); ctx.arc(s.x, cy, r, 0, Math.PI * 2); ctx.fillStyle = fill; ctx.fill();
    ctx.lineWidth = 1.5; ctx.strokeStyle = "rgba(255,240,205,0.9)"; ctx.stroke();
    ctx.fillStyle = "#fff4d8"; ctx.font = `bold ${Math.round(r * 1.15)}px serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle";
    ctx.fillText(ch, s.x, cy + 1);
    if (text && z > 9) { ctx.font = "bold 11px sans-serif"; ctx.lineWidth = 3; ctx.strokeStyle = "rgba(20,12,6,0.85)"; ctx.strokeText(text, s.x, cy + r + 9); ctx.fillStyle = sub || "#f3e2b8"; ctx.fillText(text, s.x, cy + r + 9); }
  };
  if (T.deploy) {
    const W = v.map.width, H = v.map.height;
    for (const [d, col, w] of [[T.zone, "rgba(255,214,120,0.95)", 3], [T.van, "rgba(140,220,150,0.75)", 2]]) {
      const x = T.side > 0 ? d + 0.5 : W - 1.5 - d;
      ctx.strokeStyle = col; ctx.lineWidth = w; ctx.setLineDash([10, 7]); ctx.beginPath();
      for (let y = 0; y < H; y += 2) { const s = tileToScreen(x, y); if (y) ctx.lineTo(s.x, s.y); else ctx.moveTo(s.x, s.y); }
      ctx.stroke(); ctx.setLineDash([]);
    }
  }
  for (const d of T.depots || []) {
    const mine = d.ownerId === v.you;
    tag(d.x, d.y, d.burned ? "焚" : "糧", d.burned ? "rgba(60,50,45,0.9)" : mine ? "rgba(60,110,60,0.95)" : "rgba(160,40,30,0.95)",
      d.burned ? "불탄 군량고" : d.burn > 0 ? `불타는 중 ${Math.round(d.burn * 100)}%` : mine ? "아군 군량고" : "적 군량고", d.burn > 0 && !d.burned ? "#ff9060" : null);
  }
  for (const s of T.stakes || []) if (T.deploy || z < 22 || !state.use3D) tag(s.x, s.y, "柵", s.ownerId === v.you ? "rgba(90,70,45,0.9)" : "rgba(140,45,30,0.9)");
  for (const d of T.decoys || []) tag(d.x, d.y, "虛", "rgba(80,70,120,0.92)", "허수아비");
  const now = performance.now();
  state.tacFx = (state.tacFx || []).filter((f) => now - f.t0 < 2600);
  for (const f of state.tacFx) {
    const k = (now - f.t0) / 2600, s = tileToScreen(f.x, f.y), pop = Math.min(1, k * 9), size = (f.kind === "depot" ? 30 : 22 + 12 * Math.min(1.4, f.k || 0)) * (1.6 - 0.6 * pop);
    ctx.globalAlpha = Math.min(1, (1 - k) * 2.2);
    ctx.font = `900 ${Math.round(size)}px serif`; ctx.textAlign = "center"; ctx.textBaseline = "middle"; ctx.lineWidth = 6;
    ctx.strokeStyle = "rgba(30,8,4,0.9)"; ctx.fillStyle = f.kind === "depot" ? "#ffb060" : f.bad ? "#ff6a50" : "#ffe08a";
    const t = f.kind === "depot" ? "군량 소실" : f.kind === "blaze" ? (f.bad ? "불길에 휩싸였다!" : "화공 적중!") : f.kind === "broken" ? (f.bad ? "진법 붕괴!" : "적진 붕괴!") : f.bad ? "기습당함!" : "기습 성공!", yy = s.y - 60 - k * 26;
    ctx.strokeText(t, s.x, yy); ctx.fillText(t, s.x, yy); ctx.globalAlpha = 1;
  }
}

function drawVignette() {
  const W = window.innerWidth, H = window.innerHeight;
  const key = W + "x" + H;
  if (vignetteKey !== key) {
    const r = Math.hypot(W, H) / 2;
    vignetteGrad = ctx.createRadialGradient(W / 2, H / 2, r * 0.58, W / 2, H / 2, r * 1.02);
    vignetteGrad.addColorStop(0, "rgba(0,0,0,0)");
    vignetteGrad.addColorStop(0.72, "rgba(72,46,18,0.10)");
    vignetteGrad.addColorStop(1, "rgba(52,32,12,0.42)");
    vignetteKey = key;
  }
  ctx.fillStyle = vignetteGrad;
  ctx.fillRect(0, 0, W, H);
}

// --- Main draw ---

function draw() {
  requestAnimationFrame(draw);
  crowdDots = 0;
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  if (state.gameView && state.drawMinimap) state.drawMinimap(state.gameView);
  if (!state.gameView) return;

  const v = state.gameView;
  const map = v.map;
  if (!map || !map.tiles) return;

  ensureBaseCanvas(v);
  if (!baseCanvas) return;

  const z = state.camera.zoom;
  const w = map.width, h = map.height;
  chunkFrame++;

  // World top-left in screen coords.
  const center = flatTileToScreen(w / 2, h / 2);
  state.labelRects = [];   // 이번 프레임의 부대/도시 표식 영역 (클릭 판정용)
  const wPx = w * z, hPx = h * z;
  const dx = Math.round(center.x - wPx / 2);
  const dy = Math.round(center.y - hPx / 2);
  // 3D 모드에서는 지형·안개·세력권·성곽·부대 몸체를 WebGL(renderer3d.js)이
  // 그리고, 이 2D 캔버스는 투명한 오버레이(라벨·깃발·전투 연출·날씨)만 맡는다.
  const flat = !state.use3D;

  if (flat) {
    // 지도 바깥 = 두루마리가 놓인 책상. 어두운 목재 톤이 종이를 띄워 준다.
    ctx.fillStyle = "#171109";
    ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);

    // Base layer: whole map at low res — covers zoomed-out views and chunk gaps.
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "low";
    ctx.drawImage(baseCanvas, dx, dy, wPx, hPx);
  }

  // Detail overlay: when zoomed in enough to appreciate it, draw the visible
  // 32-tile chunks at full art detail. Chunks build lazily (budgeted per frame)
  // and evict LRU so memory stays bounded on the ×5 map.
  if (flat && z >= 4.5) {
    const tl0 = screenToTile(0, 0);
    const br0 = screenToTile(window.innerWidth, window.innerHeight);
    const cx0 = Math.max(0, Math.floor((tl0.x - 1) / CHUNK));
    const cy0 = Math.max(0, Math.floor((tl0.y - 1) / CHUNK));
    const cx1 = Math.min(Math.ceil(w / CHUNK) - 1, Math.floor((br0.x + 1) / CHUNK));
    const cy1 = Math.min(Math.ceil(h / CHUNK) - 1, Math.floor((br0.y + 1) / CHUNK));
    let builds = 0;
    ctx.imageSmoothingEnabled = z <= TILE_DETAIL_Z;
    for (let cy = cy0; cy <= cy1; cy++) {
      for (let cx = cx0; cx <= cx1; cx++) {
        const key = cx + "," + cy;
        let entry = chunkCache.get(key);
        if (!entry && builds < CHUNK_BUILDS_PER_FRAME) {
          const canvas2 = buildChunk(map, cx, cy);
          if (canvas2) {
            entry = { canvas: canvas2, used: chunkFrame };
            chunkCache.set(key, entry);
            builds++;
          }
        }
        if (!entry) continue;
        entry.used = chunkFrame;
        const s0 = tileToScreen(cx * CHUNK, cy * CHUNK);
        const px = s0.x - z / 2, py = s0.y - z / 2;
        const cw = entry.canvas.width / TILE_DETAIL_Z * z;
        const chh = entry.canvas.height / TILE_DETAIL_Z * z;
        ctx.drawImage(entry.canvas, px, py, cw, chh);
      }
    }
    evictChunks();
  }

  // 물 반짝임: 보이는 물 타일 위에서 천천히 명멸하는 글린트. 타일 좌표 해시로
  // 위치·위상이 결정되므로 프레임 간 연속적이고(팝핑 없음), 격자 스트라이드
  // 샘플링이라 줌인 상태에서만 수천 번 미만의 조회로 끝난다.
  if (flat && z >= 5) {
    const tl2 = screenToTile(0, 0);
    const br2 = screenToTile(window.innerWidth, window.innerHeight);
    const gx0 = Math.max(0, Math.floor(tl2.x)), gy0 = Math.max(0, Math.floor(tl2.y));
    const gx1 = Math.min(w - 1, Math.ceil(br2.x)), gy1 = Math.min(h - 1, Math.ceil(br2.y));
    const tNow = Date.now();
    ctx.fillStyle = "#dff2ff";
    for (let ty = gy0; ty <= gy1; ty += 2) {
      for (let tx2 = gx0; tx2 <= gx1; tx2 += 2) {
        const tid = map.tiles[ty * w + tx2];
        if (tid !== "river" && tid !== "deep_river") continue;
        if (tileHash(tx2, ty, 78) > 0.22) continue;         // 일부 타일만 반짝임 후보
        if ((v.vis[ty * w + tx2] || 0) !== 2) continue;
        const ph = ((tNow / 1400) + tileHash(tx2, ty, 77) * 7) % 1;
        const al = Math.sin(Math.PI * ph);
        if (al < 0.08) continue;
        const s2 = tileToScreen(
          tx2 + (tileHash(tx2, ty, 79) - 0.5) * 0.8,
          ty + (tileHash(tx2, ty, 81) - 0.5) * 0.8
        );
        ctx.globalAlpha = al * 0.75;
        const gs2 = Math.max(1, z * 0.09);
        ctx.fillRect(s2.x - gs2 * 1.6, s2.y - gs2 * 0.4, gs2 * 3.2, gs2 * 0.8);
        ctx.fillRect(s2.x - gs2 * 0.4, s2.y - gs2 * 1.6, gs2 * 0.8, gs2 * 3.2);
      }
    }
    ctx.globalAlpha = 1;
  }

  // 세력권 담채 — 지형 위, 안개 아래. 누가 어디를 다스리는지 지도가 말해 준다.
  ensureTerritory(v, w, h);
  if (flat && terrCanvas) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "low";
    ctx.drawImage(terrCanvas, dx, dy, wPx, hPx);
  }

  // 계절 분위기 틴트 — subtle full-screen wash (가을 황금빛, 겨울 청백, 여름 양광).
  if (v.season) {
    const tints = [null, "rgba(255,235,150,0.05)", "rgba(215,130,40,0.08)", "rgba(150,172,215,0.13)"];
    const tint = tints[v.season.idx];
    if (tint) {
      ctx.fillStyle = tint;
      ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);
    }
  }

  // 안개(fog of war): 타일 1개 = 1픽셀짜리 오프스크린 캔버스에 알파로 굽고,
  // 화면에는 스무딩 확대로 1번만 drawImage 한다. 경계가 부드러운 그라디언트로
  // 번지고(그래픽), 예전의 "보이는 타일마다 fillRect" 루프도 사라진다(성능).
  // vis 는 스냅샷마다 새 Uint8Array 로 교체되므로 참조 비교만으로 재굽기를 감지.
  ensureFogCanvas(v, w, h);
  if (flat && fogCanvas) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "low";
    ctx.drawImage(fogCanvas, dx, dy, wPx, hPx);
  }

  if (flat) {
    // 종이 결은 지형과 안개(빈 종이) 모두를 덮는다 — 전부 같은 한지 위다.
    drawPaperGrain(dx, dy, wPx, hPx);
    drawScrollFrame(dx, dy, wPx, hPx);
  }

  // Cities: walled compound with corner towers, gates, moat, interior quarter +
  // flag + name + (siege progress bar if capturing). 2026-05: heavy detail pass.
  for (const c of v.cities || []) {
    const s = tileToScreen(c.x, c.y);
    const isVillage = !!c.minor;
    const compoundR = c.isCapital ? 2.2 : isVillage ? 1.05 : 1.7;
    const walls = (c.buildings && c.buildings.walls) || c.wallLevel || 0;
    const wallExtra = walls ? 0.4 + walls * 0.20 : 0;
    const cw = (compoundR + wallExtra) * z;

    if (flat) {
    // Compound shadow — 종이 위라 그림자는 연하게.
    ctx.fillStyle = "rgba(60,45,25,0.20)";
    ctx.beginPath();
    ctx.ellipse(s.x + 3, s.y + 5, cw * 1.05, cw * 0.55, 0, 0, Math.PI * 2);
    ctx.fill();

    // Moat ring for heavily-walled cities (walls ≥ 2) — a water-blue band.
    if (walls >= 2 && !isVillage) {
      ctx.strokeStyle = "rgba(60,110,160,0.55)";
      ctx.lineWidth = Math.max(2, cw * 0.10);
      ctx.strokeRect(s.x - cw * 1.18, s.y - cw * 1.18, cw * 2.36, cw * 2.36);
    }

    // Outer wall fill
    ctx.fillStyle = isVillage ? "rgba(152,132,102,0.88)" : "rgba(122,112,96,0.92)";
    ctx.fillRect(s.x - cw, s.y - cw, cw * 2, cw * 2);
    // Double wall ring at walls 3 (concentric inner line)
    if (walls >= 3) {
      ctx.strokeStyle = "rgba(40,36,30,0.9)";
      ctx.lineWidth = Math.max(1.5, cw * 0.06);
      ctx.strokeRect(s.x - cw * 0.78, s.y - cw * 0.78, cw * 1.56, cw * 1.56);
    }
    // Inner courtyard
    ctx.fillStyle = isVillage ? "rgba(216,202,174,0.85)" : "rgba(212,198,170,0.85)";
    const inset = Math.max(2, cw * 0.18);
    ctx.fillRect(s.x - cw + inset, s.y - cw + inset, cw * 2 - inset * 2, cw * 2 - inset * 2);

    if (!isVillage) {
      // Battlement merlons along all 4 walls
      const merlons = c.isCapital ? 7 : 5;
      const mw = (cw * 2) / (merlons * 2);
      ctx.fillStyle = "#4a4030";
      for (let i = 0; i < merlons; i++) {
        const off = i * mw * 2 + mw * 0.5;
        ctx.fillRect(s.x - cw + off, s.y - cw - mw * 0.7, mw, mw * 0.7);          // top
        ctx.fillRect(s.x - cw + off, s.y + cw, mw, mw * 0.7);                      // bottom
        ctx.fillRect(s.x - cw - mw * 0.7, s.y - cw + off, mw * 0.7, mw);           // left
        ctx.fillRect(s.x + cw, s.y - cw + off, mw * 0.7, mw);                      // right
      }
      // Corner towers — square bastions with darker caps, bigger with walls.
      const twr = Math.max(3, cw * (0.22 + walls * 0.03));
      ctx.fillStyle = "rgba(96,86,70,0.95)";
      for (const [ox, oy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        ctx.fillRect(s.x + ox * cw - twr / 2, s.y + oy * cw - twr / 2, twr, twr);
      }
      ctx.fillStyle = "rgba(56,48,38,0.95)";
      for (const [ox, oy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        ctx.fillRect(s.x + ox * cw - twr / 3, s.y + oy * cw - twr / 3, twr * 0.66, twr * 0.66);
      }
      // Gatehouses at 4 wall midpoints (arched dark opening + lintel)
      const gw = Math.max(3, cw * 0.20);
      ctx.fillStyle = "rgba(26,15,6,0.95)";
      ctx.fillRect(s.x - gw / 2, s.y + cw - gw * 0.7, gw, gw * 0.7);  // south gate
      ctx.fillRect(s.x - gw / 2, s.y - cw, gw, gw * 0.7);             // north gate
      ctx.fillRect(s.x - cw, s.y - gw / 2, gw * 0.7, gw);             // west gate
      ctx.fillRect(s.x + cw - gw * 0.7, s.y - gw / 2, gw * 0.7, gw);  // east gate
      // Interior quarter: small rooftops scale with built-up-ness (sum of levels)
      const b = c.buildings || {};
      const devel = (b.barracks || 0) + (b.market || 0) + (b.granary || 0) + (b.farm || 0) + (b.magistrate || 0);
      const houses = Math.min(8, 2 + devel);
      for (let i = 0; i < houses; i++) {
        const hx = s.x + (tileHash(c.x * 3 + i, c.y * 7, 111) - 0.5) * cw * 1.2;
        const hy = s.y + (tileHash(c.x * 5 + i, c.y * 11, 113) - 0.5) * cw * 1.2;
        const hw2 = Math.max(2, cw * 0.16);
        ctx.fillStyle = "rgba(96,62,40,0.9)";
        ctx.fillRect(hx - hw2 / 2, hy - hw2 / 3, hw2, hw2 * 0.66);
        ctx.fillStyle = "rgba(140,96,60,0.9)";
        ctx.beginPath();
        ctx.moveTo(hx - hw2 * 0.6, hy - hw2 / 3);
        ctx.lineTo(hx, hy - hw2 * 0.75);
        ctx.lineTo(hx + hw2 * 0.6, hy - hw2 / 3);
        ctx.closePath();
        ctx.fill();
      }
    }
    // Wall outlines
    ctx.strokeStyle = c.ownerId ? factionColor(c.ownerId) : "#777";
    ctx.lineWidth = c.isCapital ? 2 : 1.3;
    ctx.strokeRect(s.x - cw, s.y - cw, cw * 2, cw * 2);

    // Central keep — 처마 끝이 들린 기와지붕 전각. 수도는 2단 지붕 궁궐에
    // 세력색 용마루. "사각형 탑"이던 중심 건물이 동양 전각으로 읽힌다.
    const kw = cw * 0.55, kh = cw * 0.7;
    const eave = (cy0, rw, rh, fill) => {
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.moveTo(s.x - rw, cy0);
      ctx.quadraticCurveTo(s.x - rw * 0.5, cy0 - rh * 0.3, s.x - rw * 0.28, cy0 - rh);
      ctx.lineTo(s.x + rw * 0.28, cy0 - rh);
      ctx.quadraticCurveTo(s.x + rw * 0.5, cy0 - rh * 0.3, s.x + rw, cy0);
      ctx.quadraticCurveTo(s.x, cy0 + rh * 0.28, s.x - rw, cy0);
      ctx.closePath();
      ctx.fill();
    };
    // 몸체(벽)
    ctx.fillStyle = "rgba(188,172,142,0.95)";
    ctx.fillRect(s.x - kw * 0.42, s.y - kh * 0.08, kw * 0.84, kh * 0.52);
    ctx.strokeStyle = "rgba(70,58,42,0.7)";
    ctx.lineWidth = 1;
    ctx.strokeRect(s.x - kw * 0.42, s.y - kh * 0.08, kw * 0.84, kh * 0.52);
    // 기와지붕 (수도는 2단 + 세력색 상단)
    eave(s.y - kh * 0.05, kw * 0.78, kh * 0.36, "rgba(66,68,80,0.96)");
    if (c.isCapital) {
      const [pr, pg, pb] = factionRGB(c.ownerId);
      ctx.fillStyle = "rgba(188,172,142,0.95)";
      ctx.fillRect(s.x - kw * 0.26, s.y - kh * 0.62, kw * 0.52, kh * 0.26);
      eave(s.y - kh * 0.58, kw * 0.52, kh * 0.3, `rgba(${Math.min(255, pr + 30)},${pg},${pb},0.85)`);
    }
    // Door
    ctx.fillStyle = "#2a1c10";
    ctx.fillRect(s.x - kw * 0.12, s.y + kh * 0.18, kw * 0.24, kh * 0.26);

    // Flag at top of keep
    const flagH = cw * 0.55;
    const flagW = cw * 0.45;
    ctx.fillStyle = "#2a1f14";
    ctx.fillRect(s.x - 1, s.y - kh * (c.isCapital ? 0.88 : 0.45) - flagH * 0.9, 2, flagH);
    const poleTop = s.y - kh * (c.isCapital ? 0.88 : 0.45) - flagH * 0.9;
    ctx.fillStyle = c.ownerId ? factionColor(c.ownerId) : "#888";
    ctx.beginPath();
    ctx.moveTo(s.x + 1, poleTop);
    ctx.lineTo(s.x + 1 + flagW, poleTop + flagH * 0.18);
    ctx.lineTo(s.x + 1, poleTop + flagH * 0.35);
    ctx.closePath();
    ctx.fill();
    ctx.strokeStyle = "rgba(0,0,0,0.65)";
    ctx.lineWidth = 1;
    ctx.stroke();

    // Capital star
    if (c.isCapital) {
      ctx.fillStyle = "#ffd060";
      ctx.font = "bold " + Math.max(10, Math.min(14, z * 0.7)) + "px sans-serif";
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText("★", s.x + flagW + 4, poleTop + flagH * 0.15);
    }
    } // flat (성곽/전각/깃발 — 3D 는 WebGL 쪽 모델이 담당)

    // Name label
    const lbl = c.name + (c.population ? " (" + c.population + ")" : "");
    ctx.font = "bold " + (z >= 10 ? 11 : 10) + "px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const lw = ctx.measureText(lbl).width + 8;
    ctx.fillStyle = "rgba(243,235,213,0.94)";
    ctx.fillRect(s.x - lw / 2, s.y + cw + 2, lw, 14);
    ctx.strokeStyle = "rgba(90,70,45,0.55)";
    ctx.lineWidth = 1;
    ctx.strokeRect(s.x - lw / 2, s.y + cw + 2, lw, 14);
    ctx.fillStyle = c.ownerId ? factionColor(c.ownerId) : "#9a927e";
    ctx.fillRect(s.x - lw / 2, s.y + cw + 2, 3, 14);
    ctx.fillStyle = "#2a2014";
    ctx.fillText(lbl, s.x, s.y + cw + 4);

    // Capture progress bar (siege underway)
    if (c.captureProgressDays && c.captureRequiredDays) {
      const pct = Math.min(1, c.captureProgressDays / c.captureRequiredDays);
      if (pct > 0.02) {
        const bw = cw * 1.6, bh = 4;
        ctx.fillStyle = "rgba(0,0,0,0.85)";
        ctx.fillRect(s.x - bw / 2, s.y - cw - 16, bw, bh);
        ctx.fillStyle = "#ff5050";
        ctx.fillRect(s.x - bw / 2, s.y - cw - 16, bw * pct, bh);
      }
    }

    // Selection highlight
    if (state.selected && state.selected.kind === "city" && state.selected.id === c.id) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.strokeRect(s.x - cw - 3, s.y - cw - 3, cw * 2 + 6, cw * 2 + 6);
      ctx.setLineDash([]);
    }
  }

  // Supply lines.
  for (const sl of v.supplyLines || []) {
    if (!sl.connected || sl.path.length < 2) continue;
    ctx.beginPath();
    for (let i = 0; i < sl.path.length; i++) {
      const p = sl.path[i];
      const ss = tileToScreen(p.x, p.y);
      if (i === 0) ctx.moveTo(ss.x, ss.y);
      else ctx.lineTo(ss.x, ss.y);
    }
    ctx.strokeStyle = "rgba(128,92,36,0.5)";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([5, 4]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  // Spy markers.
  for (const sp of v.spies || []) {
    const s = tileToScreen(sp.x, sp.y);
    ctx.strokeStyle = "rgba(180,180,255,0.65)";
    ctx.lineWidth = 1;
    ctx.setLineDash([3, 3]);
    ctx.beginPath();
    ctx.arc(s.x, s.y, Math.max(6, z * 0.6), 0, Math.PI * 2);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  drawTactics(v, z);

  // 매복 표식. 서버는 내가 건 매복만 내려보내므로 여기 있는 건 전부 내 것이다.
  // 잔여 시간에 따라 점점 흐려져 "곧 풀린다"를 색으로 알 수 있게 한다.
  for (const amb of v.ambushes || []) {
    const s = tileToScreen(amb.x, amb.y);
    const life = Math.max(0, Math.min(1, amb.ttl / (4 * 60)));
    const alpha = 0.25 + life * 0.5;
    const r = Math.max(7, z * 0.7);
    ctx.save();
    ctx.strokeStyle = `rgba(120,220,140,${alpha})`;
    ctx.fillStyle = `rgba(60,140,80,${alpha * 0.28})`;
    ctx.lineWidth = 1.5;
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.arc(s.x, s.y, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.setLineDash([]);
    if (z > 8) {
      ctx.fillStyle = `rgba(190,255,200,${alpha + 0.2})`;
      ctx.font = `${Math.max(9, Math.round(z * 0.55))}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText("伏", s.x, s.y);
    }
    ctx.restore();
  }

  // Armies - render based on state. Marching = column trail. Defending = disk. Build = square.
  // 도시 타일 위에 앉은 수비대는 몸체를 그리지 않는다 — 공들여 그린 성곽을
  // 부대 도형이 통째로 덮어버리면 수도가 평생 안 보인다. 배너/깃발로 충분하다.
  const cityCoord = new Set();
  for (const c of v.cities || []) cityCoord.add(c.x + "," + c.y);
  for (const a of v.armies) {
    const r = Math.max(0.5, a.footprint);
    const ri = Math.ceil(r);
    const isMine = a.ownerId === v.you;
    const [fr, fg, fb] = factionRGB(a.ownerId);
    const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat") && a.path && a.path.length > 0;
    const onCity = !moving && cityCoord.has(a.x + "," + a.y);

    // Visual head with sub-tile interpolation.
    let hx = a.x, hy = a.y;
    if (moving) {
      const next = a.path[0];
      const mp = a.moveProgress || 0;
      hx = a.x + (next.x - a.x) * mp;
      hy = a.y + (next.y - a.y) * mp;
    }
    // 3D 는 부대 위치를 프레임 보간한다 — 표식도 같은 위치를 따라가야 어긋나지 않는다.
    const sp3 = !flat && state.armyRenderPos ? state.armyRenderPos(a.id) : null;
    if (sp3) { hx = sp3.x; hy = sp3.y; }
    const cs = tileToScreen(hx, hy);

    if (flat && !onCity) {
      // Soft drop shadow.
      ctx.fillStyle = "rgba(0,0,0,0.30)";
      ctx.beginPath();
      ctx.ellipse(cs.x + 2, cs.y + 4, r * z * 1.05, r * z * 0.55, 0, 0, Math.PI * 2);
      ctx.fill();
    }

    // === Crowd rendering (2026-05): when zoomed in, armies render as actual
    // soldier dots — count scaled by strength tiers, formation by state, lance
    // marks for cavalry, jitter + clash sparks in combat. Budgeted per frame;
    // beyond budget (or zoomed out) falls back to the cheap aggregate shapes.
    const wantCrowd = z >= 5 && crowdDots < CROWD_BUDGET;
    if (!flat || onCity) {
      // 3D: 부대 몸체는 WebGL 쪽 말뚝/군기둥이 담당.
      // 도시 수비대: 성곽을 가리지 않도록 몸체 생략. 성벽 위에 주둔 표식만.
    } else if (wantCrowd) {
      crowdDots += drawCrowd(ctx, v, a, hx, hy, r, z, isMine, fr, fg, fb, moving, w, h);
    } else if (moving) {
      // Column / 장사진: head + a.x,a.y + trail (head→tail order).
      const seq = [{ x: hx, y: hy }, { x: a.x, y: a.y }, ...(a.trail || [])];
      const totalArea = Math.PI * r * r;
      const beads = Math.max(2, Math.round(totalArea * 1.2));
      const samples = [];
      let acc = 0;
      const step = 0.85;
      let prev = seq[0];
      samples.push({ x: prev.x, y: prev.y });
      let totalLen = 0;
      for (let i = 1; i < seq.length && samples.length < beads + 2; i++) {
        const cur = seq[i];
        const segLen = Math.hypot(cur.x - prev.x, cur.y - prev.y);
        if (segLen <= 0.001) { prev = cur; continue; }
        let traveled = 0;
        while (traveled + (step - acc) <= segLen && samples.length < beads + 2) {
          const want = step - acc;
          traveled += want;
          totalLen += want;
          const t = traveled / segLen;
          samples.push({
            x: prev.x + (cur.x - prev.x) * t,
            y: prev.y + (cur.y - prev.y) * t,
          });
          acc = 0;
        }
        acc += segLen - traveled;
        prev = cur;
      }
      const headR = Math.max(0.55, r * 0.95) * z;
      // Render tail-to-head so head appears on top.
      for (let i = samples.length - 1; i >= 0; i--) {
        const sp = samples[i];
        const ts = tileToScreen(sp.x, sp.y);
        const fade = 1 - (i / Math.max(1, beads + 1));
        const radius = Math.max(2, headR * (0.4 + fade * 0.55));
        if (!isMine) {
          const tx = Math.round(sp.x), ty = Math.round(sp.y);
          if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
          if ((v.vis[ty * w + tx] || 0) !== 2) continue;
        }
        const alpha = 0.30 + fade * 0.55;
        ctx.fillStyle = `rgba(${fr},${fg},${fb},${alpha})`;
        ctx.beginPath();
        ctx.arc(ts.x, ts.y, radius, 0, Math.PI * 2);
        ctx.fill();
      }
    } else if (a.state === "build" || a.state === "fortified") {
      // Square fort.
      const sq = Math.max(8, r * z * 1.8);
      ctx.fillStyle = `rgba(${fr},${fg},${fb},0.85)`;
      ctx.fillRect(cs.x - sq / 2, cs.y - sq / 2, sq, sq);
      ctx.strokeStyle = `rgba(${fr},${fg},${fb},1)`;
      ctx.lineWidth = 2;
      ctx.strokeRect(cs.x - sq / 2, cs.y - sq / 2, sq, sq);
      const inset = sq * 0.20;
      ctx.fillStyle = "rgba(0,0,0,0.30)";
      ctx.fillRect(cs.x - sq / 2 + inset, cs.y - sq / 2 + inset, sq - inset * 2, sq - inset * 2);
    } else {
      // Defensive disk.
      for (let dyT = -ri; dyT <= ri; dyT++) {
        for (let dxT = -ri; dxT <= ri; dxT++) {
          const dist = Math.hypot(dxT, dyT);
          if (dist > r + 0.05) continue;
          const tx = a.x + dxT, ty = a.y + dyT;
          if (tx < 0 || ty < 0 || tx >= w || ty >= h) continue;
          if (!isMine && (v.vis[ty * w + tx] || 0) !== 2) continue;
          const ts = tileToScreen(tx, ty);
          const density = 1 - dist / (r + 1);
          const alpha = dist <= 0.5 ? 0.9 : 0.55 + density * 0.32;
          ctx.fillStyle = `rgba(${fr},${fg},${fb},${alpha})`;
          ctx.fillRect(Math.floor(ts.x - z / 2), Math.floor(ts.y - z / 2), Math.ceil(z) + 1, Math.ceil(z) + 1);
        }
      }
      // 먹 테두리 — 종이 지도 위 군세 표식처럼 또렷하게.
      ctx.strokeStyle = "rgba(42,32,20,0.5)";
      ctx.lineWidth = 1.2;
      ctx.beginPath();
      ctx.arc(cs.x, cs.y, (r + 0.35) * z, 0, Math.PI * 2);
      ctx.stroke();
    }

    // === 전투 현장 마커: 줌 레벨과 무관하게 잘 보이는 ⚔ + 연기 기둥 ===
    if (a.inCombat) {
      const t = Date.now();
      // 바닥 화염 글로우: 전장이 주황빛으로 일렁인다. 명멸 주기를 부대 id 로
      // 어긋나게 해 여러 전투가 같은 박자로 깜빡이지 않게 한다.
      if (flat) {
      const flick = 0.75 + 0.25 * Math.sin(t / 130 + (a.id.charCodeAt(1) || 0) * 1.7);
      const glowR = Math.max(14, r * z * 1.6);
      const glow = ctx.createRadialGradient(cs.x, cs.y, 0, cs.x, cs.y, glowR);
      glow.addColorStop(0, `rgba(255,150,50,${0.22 * flick})`);
      glow.addColorStop(0.55, `rgba(255,90,30,${0.10 * flick})`);
      glow.addColorStop(1, "rgba(255,80,20,0)");
      ctx.fillStyle = glow;
      ctx.beginPath();
      ctx.arc(cs.x, cs.y, glowR, 0, Math.PI * 2);
      ctx.fill();
      // Smoke puffs drifting upward.
      for (let i = 0; i < 3; i++) {
        const phase = ((t / 900) + i * 0.33) % 1;
        const sx2 = cs.x + Math.sin((t / 700) + i * 2.1) * z * 0.5;
        const sy2 = cs.y - phase * z * 2.2 - z * 0.4;
        const sr = (3 + phase * 7) * Math.max(0.6, z / 10);
        ctx.fillStyle = `rgba(90,80,70,${0.35 * (1 - phase)})`;
        ctx.beginPath();
        ctx.arc(sx2, sy2, sr, 0, Math.PI * 2);
        ctx.fill();
      }
      }
      // Crossed-swords badge with glow — pulses so the eye finds battles fast.
      const pulse = 0.85 + Math.sin(t / 180) * 0.15;
      const fs = Math.max(13, Math.min(26, z * 1.4)) * pulse;
      ctx.font = `bold ${fs}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.shadowColor = "rgba(255,80,30,0.9)";
      ctx.shadowBlur = 8;
      ctx.fillStyle = "#fff0d0";
      if (flat) ctx.fillText("⚔", cs.x, cs.y - r * z - fs * 0.5);
      ctx.shadowBlur = 0;
    }

    // === 군기(軍旗): waving faction banner on a pole — unit identity at a glance ===
    if (flat && z >= 6 && !moving) {
      const t2 = Date.now() / 250 + (a.id.charCodeAt(1) || 0);
      const poleH = z * 1.5;
      const px2 = cs.x - r * z * 0.5, py2 = cs.y - z * 0.3;
      ctx.strokeStyle = "rgba(40,30,20,0.9)";
      ctx.lineWidth = Math.max(1, z * 0.06);
      ctx.beginPath();
      ctx.moveTo(px2, py2);
      ctx.lineTo(px2, py2 - poleH);
      ctx.stroke();
      const fw = z * 0.9, fh = z * 0.5;
      const sway = Math.sin(t2) * fw * 0.18;
      ctx.fillStyle = `rgba(${fr},${fg},${fb},0.95)`;
      ctx.beginPath();
      ctx.moveTo(px2, py2 - poleH);
      ctx.quadraticCurveTo(px2 + fw * 0.5 + sway, py2 - poleH + fh * 0.15, px2 + fw + sway, py2 - poleH + fh * 0.3);
      ctx.lineTo(px2 + fw * 0.85 + sway, py2 - poleH + fh * 0.65);
      ctx.quadraticCurveTo(px2 + fw * 0.4 + sway * 0.6, py2 - poleH + fh * 0.5, px2, py2 - poleH + fh * 0.75);
      ctx.closePath();
      ctx.fill();
      ctx.strokeStyle = "rgba(0,0,0,0.5)";
      ctx.lineWidth = 0.8;
      ctx.stroke();
    }

    // Outline (selection) — 회전하는 점선 링 + 은은한 글로우 링.
    const isSel = (state.selected && state.selected.kind === "army" && state.selected.id === a.id)
      || (state.selectedGroup && state.selectedGroup.indexOf(a.id) >= 0);
    if (isSel && flat) {   // 3D 의 선택 고리는 지면에 눕힌 메시(renderer3d.js)가 담당
      const selR = r * z * 1.05;
      const tSel = Date.now();
      ctx.strokeStyle = "rgba(255,255,255,0.25)";
      ctx.lineWidth = 6;
      ctx.beginPath();
      ctx.arc(cs.x, cs.y, selR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2.5;
      ctx.setLineDash([9, 7]);
      ctx.lineDashOffset = -(tSel / 40) % 16;
      ctx.beginPath();
      ctx.arc(cs.x, cs.y, selR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineDashOffset = 0;
    }

    // 진형 방향 화살표 — 선택 중이거나 교전 중일 때 부대의 정면을 보여준다.
    // 측면/배후가 약점이 된 이상, 어느 쪽을 보고 있는지가 곧 생사다.
    if (isMine && (isSel || a.inCombat) && a.facing != null && z >= 4) {
      const fl = r + 1.5;
      const tip = tileToScreen(hx + Math.cos(a.facing) * fl, hy + Math.sin(a.facing) * fl);
      const base = tileToScreen(hx + Math.cos(a.facing) * (r * 0.6), hy + Math.sin(a.facing) * (r * 0.6));
      const ang = Math.atan2(tip.y - base.y, tip.x - base.x);
      const ah = Math.max(6, Math.min(16, z * 0.5));
      ctx.strokeStyle = a.inCombat ? "rgba(255,120,70,0.9)" : "rgba(255,235,170,0.85)";
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.moveTo(base.x, base.y);
      ctx.lineTo(tip.x, tip.y);
      ctx.stroke();
      ctx.fillStyle = ctx.strokeStyle;
      ctx.beginPath();
      ctx.moveTo(tip.x + Math.cos(ang) * ah, tip.y + Math.sin(ang) * ah);
      ctx.lineTo(tip.x + Math.cos(ang + 2.5) * ah * 0.7, tip.y + Math.sin(ang + 2.5) * ah * 0.7);
      ctx.lineTo(tip.x + Math.cos(ang - 2.5) * ah * 0.7, tip.y + Math.sin(ang - 2.5) * ah * 0.7);
      ctx.closePath();
      ctx.fill();
    }

    // Banner with strength label
    // 도시 주둔 부대는 배너를 성곽 위로 올려 성이 보이게 한다.
    // 3D 에서는 병사를 가리지 않도록 군기 높이 위로 띄운다.
    let by = onCity ? cs.y - Math.min(200, z * 2.6) : flat ? cs.y : cs.y - Math.max(16, Math.min(150, z * 1.3));
    const bw = Math.max(46, Math.min(z * r * 0.95, 110));
    const bh = z >= 12 ? 17 : 13;
    // 표식끼리 겹치면 위로 비켜 올린다 — 난전에서도 병력 숫자가 읽히게.
    if (!flat) for (let k = 0; k < 8; k++) {
      const hit = state.labelRects.find((q) => q.kind === "army" && Math.abs((q.x0 + q.x1) / 2 - cs.x) < (q.x1 - q.x0 + bw) / 2 + 14
        && by - bh / 2 - 14 < q.y1 - 3 && by + bh / 2 + 3 > q.y0);
      if (!hit) break;
      by = hit.y0 - bh / 2 - 2;
    }
    if (!flat && a.inCombat) {
      ctx.font = "bold 17px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillStyle = "#fff0d0"; ctx.shadowColor = "rgba(255,80,30,0.9)"; ctx.shadowBlur = 6;
      ctx.fillText("⚔", cs.x - bw / 2 - 12, by); ctx.shadowBlur = 0;
    }
    state.labelRects.push({ kind: "army", id: a.id, ownerId: a.ownerId,
      x0: cs.x - bw / 2 - 4, x1: cs.x + bw / 2 + 4, y0: by - bh / 2 - 16, y1: by + bh / 2 + 4 });
    ctx.fillStyle = "rgba(243,235,213,0.94)";
    ctx.fillRect(cs.x - bw / 2, by - bh / 2, bw, bh);
    ctx.strokeStyle = `rgb(${fr},${fg},${fb})`;
    ctx.lineWidth = 1.4;
    ctx.strokeRect(cs.x - bw / 2, by - bh / 2, bw, bh);

    const ix = cs.x - bw / 2 + 8;
    const iy = by;
    ctx.fillStyle = `rgb(${fr},${fg},${fb})`;
    if (a.fortLevel > 0 || a.state === "fortified" || a.state === "build") {
      ctx.fillRect(ix - 4, iy - 4, 8, 8);
    } else if (a.type === "cavalry") {
      ctx.beginPath();
      ctx.moveTo(ix, iy - 5); ctx.lineTo(ix + 5, iy + 4); ctx.lineTo(ix - 5, iy + 4);
      ctx.closePath(); ctx.fill();
    } else if (a.type === "archer" || a.type === "crossbow") {
      ctx.font = "bold 12px serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
      ctx.fillText(a.type === "archer" ? "弓" : "弩", ix, iy + 0.5);
    } else {
      ctx.beginPath(); ctx.arc(ix, iy, 4.5, 0, Math.PI * 2); ctx.fill();
    }
    // 손실 숫자가 표식 위로 떠오른다
    if (state.floatText && state.floatText.length) {
      const nowF = performance.now();
      state.floatText = state.floatText.filter((f) => nowF - f.t < 1300);
      for (const f of state.floatText) {
        if (f.id !== a.id) continue;
        const k = (nowF - f.t) / 1300;
        ctx.globalAlpha = 1 - k * k;
        ctx.font = "bold 14px sans-serif"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
        ctx.lineWidth = 3; ctx.strokeStyle = "rgba(20,10,5,0.85)";
        ctx.fillStyle = f.own ? "#ff6a50" : "#ffe08a";
        const fxx = cs.x + bw / 2 + 16 + f.j * 14, fy = by - k * 26;
        ctx.strokeText("-" + f.n, fxx, fy); ctx.fillText("-" + f.n, fxx, fy);
        ctx.globalAlpha = 1;
      }
    }
    // 2D 지도: 사격 궤적
    if (flat && a.shot) {
      const ts = tileToScreen(a.shot[0], a.shot[1]);
      ctx.setLineDash([5, 9]); ctx.lineDashOffset = -(Date.now() / 14) % 14;
      ctx.strokeStyle = "rgba(60,40,20,0.75)"; ctx.lineWidth = 1.4;
      ctx.beginPath(); ctx.moveTo(cs.x, cs.y);
      ctx.quadraticCurveTo((cs.x + ts.x) / 2, (cs.y + ts.y) / 2 - (a.type === "archer" ? z * 1.6 : 0), ts.x, ts.y);
      ctx.stroke(); ctx.setLineDash([]); ctx.lineDashOffset = 0;
    }

    ctx.fillStyle = "#241a0e";
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(formatStrength(a.strength), cs.x + 6, by);

    if (z >= 9 && (isMine || a.general)) {
      // 장수 깃발 + 상태: ★장수명 우선 표시 (장수 있는 부대는 적군도 표시).
      const parts = [];
      if (a.general) parts.push("★" + a.general);
      if (z >= 12 && a.formation) parts.push(a.forming ? "재정렬" : formLabel(a.formation));
      if (isMine && z >= 12) parts.push(stateLabel(a.state) + (a.fortLevel ? " ⛫" + a.fortLevel : ""));
      if (a.charging) parts.push("돌격!");
      if (a.lurk) parts.push("伏 매복"); else if (a.cover) parts.push("은신");
      if (parts.length) {
        const lbl = parts.join(" · ");
        ctx.font = a.general ? "bold 10px sans-serif" : "10px sans-serif";
        const lw = ctx.measureText(lbl).width + 8;
        ctx.fillStyle = "rgba(243,235,213,0.9)";
        ctx.fillRect(cs.x - lw / 2, by - bh / 2 - 14, lw, 12);
        ctx.fillStyle = a.general ? "#8a5410" : "#2a2014";
        ctx.fillText(lbl, cs.x, by - bh / 2 - 8);
      }
    }

    // 혼란: 기습에 당한 부대 (적·아군 모두 보인다)
    const woe = [a.blaze > 0.05 && "불길", a.shock > 0.1 && (a.shock >= 0.7 ? "대혼란" : "혼란"), a.enc >= 2 && (a.enc >= 3 ? "완전 포위" : "포위"), a.coh < 35 && "진법 붕괴"].filter(Boolean).slice(0, 2);
    if (woe.length) {
      const big = a.shock >= 0.7 || a.blaze > 0.05 || a.enc >= 3 || a.coh < 35, txt = woe.join(" · ");
      ctx.font = "bold 12px sans-serif"; const lw = ctx.measureText(txt).width + 10, yy = by + bh / 2 + 9;
      ctx.fillStyle = big ? "rgba(150,20,10,0.94)" : "rgba(170,90,10,0.92)"; ctx.fillRect(cs.x - lw / 2, yy - 8, lw, 16);
      ctx.fillStyle = "#fff0d0"; ctx.fillText(txt, cs.x, yy + 0.5);
    }

    // Path preview
    if (isMine && isSel && a.path && a.path.length) {
      ctx.beginPath();
      ctx.moveTo(cs.x, cs.y);
      for (const p of a.path) {
        const ps = tileToScreen(p.x, p.y);
        ctx.lineTo(ps.x, ps.y);
      }
      ctx.strokeStyle = "rgba(255,180,80,0.85)";
      ctx.lineWidth = 2;
      ctx.setLineDash([4, 3]);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Supply warning
    if (isMine && a.lastSupplyState) {
      if (a.lastSupplyState.interdicted || !a.lastSupplyState.connected) {
        ctx.fillStyle = a.lastSupplyState.interdicted ? "#ff5050" : "#ffaa00";
        ctx.beginPath();
        ctx.arc(cs.x + bw / 2 - 4, by - bh / 2 + 4, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Policy badge (auto-policy armies)
    if (isMine && a.policy && a.policy.kind !== "manual") {
      const px = cs.x - bw / 2 - 7;
      const py = by;
      ctx.fillStyle = "rgba(243,235,213,0.94)";
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#8a5410";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#7a480c";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const sym = a.policy.kind === "guard" ? "盾" :
                  a.policy.kind === "siege" ? "攻" :
                  a.policy.kind === "hunt"  ? "狩" : "委";
      ctx.fillText(sym, px, py + 0.5);
    }
  }

  // 날씨 연출(비/눈/안개/번개) → 비네트 → 배너 순서. 날씨는 월드 위에,
  // 배너·커서 같은 UI 는 그 위에 온다.
  drawWeatherFX(v);
  drawVignette();
  drawSeal();

  // 계절 전환 배너 — 중앙 대형 오버레이, 마지막 1초간 페이드아웃.
  if (state.seasonBanner) {
    const remain = state.seasonBanner.until - Date.now();
    if (remain <= 0) {
      state.seasonBanner = null;
    } else {
      const alpha = Math.min(1, remain / 1000);
      const cx2 = window.innerWidth / 2, cy2 = window.innerHeight * 0.22;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = `rgba(10,6,3,${0.55 * alpha})`;
      const bw2 = Math.min(520, window.innerWidth * 0.85);
      ctx.fillRect(cx2 - bw2 / 2, cy2 - 38, bw2, 76);
      ctx.strokeStyle = `rgba(233,199,121,${0.8 * alpha})`;
      ctx.lineWidth = 1.5;
      ctx.strokeRect(cx2 - bw2 / 2, cy2 - 38, bw2, 76);
      ctx.fillStyle = `rgba(240,217,153,${alpha})`;
      ctx.font = "bold 24px sans-serif";
      ctx.fillText(`${state.seasonBanner.icon} ${state.seasonBanner.title}`, cx2, cy2 - 12);
      ctx.fillStyle = `rgba(200,176,122,${alpha})`;
      ctx.font = "13px sans-serif";
      ctx.fillText(state.seasonBanner.sub, cx2, cy2 + 16);
    }
  }

  // Pending order cursor preview
  if (state.pendingOrder && state.cursorTile) {
    const t = state.cursorTile;
    const s = tileToScreen(t.x, t.y);
    ctx.strokeStyle = state.pendingOrder === "attack" ? "#ff5050" : "#ffd060";
    ctx.lineWidth = 2;
    ctx.setLineDash([5, 3]);
    ctx.strokeRect(s.x - z / 2, s.y - z / 2, z, z);
    ctx.setLineDash([]);
  }

  // 부대 선택 상자 (좌드래그) — RTS 표준 밴드 셀렉트.
  if (state.dragBox) {
    const b = state.dragBox;
    ctx.fillStyle = "rgba(255,230,160,0.10)";
    ctx.fillRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    ctx.strokeStyle = "rgba(255,230,160,0.9)";
    ctx.lineWidth = 1.5;
    ctx.setLineDash([6, 4]);
    ctx.strokeRect(b.x0, b.y0, b.x1 - b.x0, b.y1 - b.y0);
    ctx.setLineDash([]);
  }

  // 우클릭 명령 지점 표식 — 짧게 수축하는 링.
  if (state.orderMarker) {
    const remain = state.orderMarker.until - Date.now();
    if (remain <= 0) {
      state.orderMarker = null;
    } else {
      const m = state.orderMarker;
      const s = tileToScreen(m.x, m.y);
      const k = remain / 700;
      const rr = 8 + k * 26;
      ctx.strokeStyle = m.attack ? `rgba(255,80,50,${0.4 + k * 0.6})` : `rgba(255,220,120,${0.4 + k * 0.6})`;
      ctx.lineWidth = 2.5;
      ctx.beginPath();
      ctx.arc(s.x, s.y, rr, 0, Math.PI * 2);
      ctx.stroke();
      ctx.beginPath();
      ctx.arc(s.x, s.y, 3, 0, Math.PI * 2);
      ctx.fillStyle = ctx.strokeStyle;
      ctx.fill();
    }
  }
}

function formatStrength(n) {
  if (n >= 1000) return (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k";
  return String(n);
}
function stateLabel(s) {
  return ({
    march: "행군", defend: "수비", fortified: "주둔",
    build: "축성", attack: "공격", retreat: "후퇴", skirmish: "교란",
  })[s] || s;
}
function formLabel(f) {
  return ({ eorin: "어린진", hakik: "학익진", jangsa: "장사진", bangwon: "방원진" })[f] || f;
}

// On new game, drop terrain caches (base + chunks + minimap).
state.socket && state.socket.on && state.socket.on("game:start", () => {
  baseCanvas = null;
  baseBuiltKey = null;
  chunkCache.clear();
  miniBakedKey = null;
  miniBaked = null;
  terrKey = "";
  terrCanvas = null;
});

// --- Minimap ---
// Bakes a low-res terrain bitmap once per game; per-frame overlays cities, armies, and
// the current viewport rectangle on top.
const miniEl = document.getElementById("minimap");
const miniCtx = miniEl ? miniEl.getContext("2d") : null;
let miniBaked = null;
let miniBakedKey = null;

function bakeMinimapTerrain(map) {
  if (!miniEl || !map || !map.tiles) return;
  const w = map.width, h = map.height;
  const off = document.createElement("canvas");
  off.width = w; off.height = h;
  const octx = off.getContext("2d");
  const img = octx.createImageData(w, h);
  const tlist = map.tiles;
  for (let i = 0; i < w * h; i++) {
    const id = tlist[i];
    const rgb = TERRAIN_RGB[id] || TERRAIN_RGB.plain;
    img.data[i * 4]     = rgb[0];
    img.data[i * 4 + 1] = rgb[1];
    img.data[i * 4 + 2] = rgb[2];
    img.data[i * 4 + 3] = 255;
  }
  octx.putImageData(img, 0, 0);
  miniBaked = off;
  miniBakedKey = w + "x" + h;
}

let _miniLastDraw = 0;
function drawMinimap(view) {
  if (!miniEl || !miniCtx || !view || !view.map) return;
  // Throttle to ~6fps: the fog punch-out pass alone is ~30k operations on the
  // ×5 map, and redoing it at 60fps contributed to client-side stutter. The
  // minimap doesn't need more than a few updates per second.
  const now = Date.now();
  if (now - _miniLastDraw < 160) return;
  _miniLastDraw = now;
  const m = view.map;
  if (!m.tiles) return;
  if (miniBakedKey !== (m.width + "x" + m.height)) bakeMinimapTerrain(m);
  if (!miniBaked) return;
  const W = miniEl.width, H = miniEl.height;
  miniCtx.clearRect(0, 0, W, H);
  miniCtx.imageSmoothingEnabled = false;
  // Stretch baked map to minimap canvas.
  miniCtx.drawImage(miniBaked, 0, 0, W, H);

  const sx = W / m.width, sy = H / m.height;

  // Fog of war: 지금 보이지 않는 칸을 덮는다. 전장은 그늘로, 전국 지도는 빈 종이색으로.
  // (예전 방식은 지형까지 함께 뚫어 시야 안이 투명해졌다.)
  if (view.vis) {
    const v = view.vis;
    miniCtx.fillStyle = view.mode === "battle" ? "rgba(26,30,38,0.62)" : "rgba(196,182,150,0.72)";
    const step = Math.max(1, Math.floor(m.width / 200));
    for (let y = 0; y < m.height; y += step) {
      let run = -1;                       // 가로로 이어진 칸은 한 번에 칠한다
      for (let x = 0; x <= m.width; x += step) {
        const dark = x < m.width && v[y * m.width + x] !== 2;
        if (dark && run < 0) run = x;
        else if (!dark && run >= 0) {
          const x0 = Math.floor(run * sx), y0 = Math.floor(y * sy);
          miniCtx.fillRect(x0, y0, Math.floor(x * sx) - x0, Math.floor((y + step) * sy) - y0);
          run = -1;
        }
      }
      if (run >= 0) { const x0 = Math.floor(run * sx), y0 = Math.floor(y * sy); miniCtx.fillRect(x0, y0, W - x0, Math.floor((y + step) * sy) - y0); }
    }
  }

  // Cities — small colored squares on top.
  for (const c of view.cities || []) {
    const fx = c.x * sx, fy = c.y * sy;
    const r = c.isCapital ? 4 : 3;
    miniCtx.fillStyle = c.ownerId ? factionColor(c.ownerId) : "#aaa";
    miniCtx.fillRect(fx - r/2, fy - r/2, r, r);
    if (c.isCapital) {
      miniCtx.strokeStyle = "#fff";
      miniCtx.lineWidth = 1;
      miniCtx.strokeRect(fx - r/2 - 0.5, fy - r/2 - 0.5, r + 1, r + 1);
    }
  }
  // Armies — 1-2px dots colored by faction. Battles blink red so the player
  // can spot fighting anywhere on the ×5 map at a glance.
  const blink = (Date.now() / 350) % 2 < 1;
  for (const a of view.armies || []) {
    const fx = a.x * sx, fy = a.y * sy;
    miniCtx.fillStyle = factionColor(a.ownerId);
    const r = Math.max(2, Math.min(4, Math.sqrt(a.strength / 800)));
    miniCtx.beginPath();
    miniCtx.arc(fx, fy, r, 0, Math.PI * 2);
    miniCtx.fill();
    if (a.inCombat && blink) {
      miniCtx.strokeStyle = "#ff4030";
      miniCtx.lineWidth = 1.5;
      miniCtx.beginPath();
      miniCtx.arc(fx, fy, r + 2.5, 0, Math.PI * 2);
      miniCtx.stroke();
    }
  }

  // Viewport rectangle.
  const camTilesW = window.innerWidth / state.camera.zoom;
  const camTilesH = window.innerHeight / state.camera.zoom;
  const rx = (state.camera.x - camTilesW / 2) * sx;
  const ry = (state.camera.y - camTilesH / 2) * sy;
  miniCtx.strokeStyle = "rgba(255, 230, 160, 0.85)";
  miniCtx.lineWidth = 1.5;
  miniCtx.strokeRect(rx, ry, camTilesW * sx, camTilesH * sy);
}
state.drawMinimap = drawMinimap;

// Minimap click → recenter camera.
if (miniEl) {
  function miniRecenter(clientX, clientY) {
    const v = state.gameView; if (!v || !v.map) return;
    const rect = miniEl.getBoundingClientRect();
    const fx = (clientX - rect.left) / rect.width;
    const fy = (clientY - rect.top) / rect.height;
    state.camera.x = fx * v.map.width;
    state.camera.y = fy * v.map.height;
  }
  miniEl.addEventListener("mousedown", (e) => { e.stopPropagation(); miniRecenter(e.clientX, e.clientY); });
  miniEl.addEventListener("mousemove", (e) => { if (e.buttons & 1) { e.stopPropagation(); miniRecenter(e.clientX, e.clientY); } });
  miniEl.addEventListener("touchstart", (e) => {
    e.preventDefault(); e.stopPropagation();
    const t = e.touches[0]; if (t) miniRecenter(t.clientX, t.clientY);
  }, { passive: false });
  miniEl.addEventListener("touchmove", (e) => {
    e.preventDefault(); e.stopPropagation();
    const t = e.touches[0]; if (t) miniRecenter(t.clientX, t.clientY);
  }, { passive: false });
}

// Minimap is drawn each frame from inside draw() via state.drawMinimap.
// 백그라운드 탭에서는 rAF 가 멈추므로, 테스트/캡처용으로 한 프레임을 강제로
// 그릴 수 있게 노출해 둔다 (draw 는 자체적으로 다음 rAF 를 예약한다).
state.renderFrame = draw;
requestAnimationFrame(draw);
})();
