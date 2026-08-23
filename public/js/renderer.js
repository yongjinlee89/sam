"use strict";

(function () {
const state = window.SAM;
const canvas = document.getElementById("canvas");
const ctx = canvas.getContext("2d");

const TERRAIN_RGB = {
  plain:    [198, 170, 110],
  road:     [165, 138, 90],
  forest:   [54, 92, 50],
  hill:     [156, 122, 74],
  mountain: [110, 95, 78],
  river:    [54, 110, 162],
  marsh:    [82, 100, 68],
  city:     [142, 138, 130],
  // Impassable variants — visually distinct (darker mountain, deeper blue) so the
  // player can read which tiles armies cannot enter.
  peak:       [58, 50, 42],
  deep_river: [31, 74, 114],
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

function tileToScreen(tx, ty) {
  const z = state.camera.zoom;
  const cx = window.innerWidth / 2;
  const cy = window.innerHeight / 2;
  return { x: cx + (tx - state.camera.x) * z, y: cy + (ty - state.camera.y) * z };
}
state.tileToScreen = tileToScreen;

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
      const base = TERRAIN_RGB[m.tiles[y * w + x]] || [60, 60, 60];
      const v = (tileHash(x, y, 7) - 0.5) * 10;
      const r = clampByte(base[0] + v), g = clampByte(base[1] + v), b = clampByte(base[2] + v);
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
      const base = TERRAIN_RGB[tid] || [60, 60, 60];
      const v = (tileHash(mx, my, 7) - 0.5) * 12;
      tx.fillStyle = `rgb(${clampByte(base[0] + v)},${clampByte(base[1] + v)},${clampByte(base[2] + v)})`;
      tx.fillRect(x * z, y * z, z + 0.5, z + 0.5);
    }
  }
  for (let y = 0; y < th; y++) {
    for (let x = 0; x < tw; x++) {
      const mx = x0 + x, my = y0 + y;
      const tid = map.tiles[my * w + mx];
      const sx = x * z, sy = y * z;
      switch (tid) {
        case "forest":   drawForest(tx, sx, sy, z, mx, my); break;
        case "mountain": drawMountain(tx, sx, sy, z, mx, my); break;
        case "peak":     drawMountain(tx, sx, sy, z, mx, my); break;
        case "hill":     drawHill(tx, sx, sy, z, mx, my); break;
        case "river":    drawRiver(tx, sx, sy, z, mx, my); break;
        case "deep_river": drawRiver(tx, sx, sy, z, mx, my); break;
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
  const num = 2 + Math.floor(tileHash(mx, my, 13) * 3);
  for (let i = 0; i < num; i++) {
    const px = sx + z * (0.18 + tileHash(mx * 9 + i, my * 7, 21) * 0.64);
    const py = sy + z * (0.18 + tileHash(mx * 11 + i, my * 5, 23) * 0.64);
    const r = z * (0.13 + tileHash(mx * 3 + i, my * 4, 25) * 0.07);
    // Shadow
    tx.fillStyle = "rgba(15,30,18,0.55)";
    tx.beginPath();
    tx.arc(px + r * 0.25, py + r * 0.35, r * 1.0, 0, Math.PI * 2);
    tx.fill();
    // Canopy
    tx.fillStyle = "#2d5a2a";
    tx.beginPath();
    tx.arc(px, py, r, 0, Math.PI * 2);
    tx.fill();
    // Highlight
    tx.fillStyle = "rgba(120,170,90,0.55)";
    tx.beginPath();
    tx.arc(px - r * 0.3, py - r * 0.35, r * 0.45, 0, Math.PI * 2);
    tx.fill();
  }
}

function drawMountain(tx, sx, sy, z, mx, my) {
  const p1x = sx + z * (0.32 + (tileHash(mx, my, 31) - 0.5) * 0.12);
  const p2x = sx + z * (0.66 + (tileHash(mx, my, 32) - 0.5) * 0.10);

  // Back peak
  tx.fillStyle = "rgba(70,55,40,0.85)";
  tx.beginPath();
  tx.moveTo(p2x, sy + z * 0.18);
  tx.lineTo(sx + z * 0.97, sy + z * 0.95);
  tx.lineTo(p2x - z * 0.30, sy + z * 0.95);
  tx.closePath();
  tx.fill();

  // Front peak
  tx.fillStyle = "rgba(95,80,60,0.95)";
  tx.beginPath();
  tx.moveTo(p1x, sy + z * 0.24);
  tx.lineTo(p1x + z * 0.45, sy + z * 0.95);
  tx.lineTo(p1x - z * 0.32, sy + z * 0.95);
  tx.closePath();
  tx.fill();

  // Snow cap on front peak
  tx.fillStyle = "rgba(232,228,212,0.85)";
  tx.beginPath();
  tx.moveTo(p1x, sy + z * 0.24);
  tx.lineTo(p1x + z * 0.16, sy + z * 0.42);
  tx.lineTo(p1x + z * 0.04, sy + z * 0.40);
  tx.lineTo(p1x - z * 0.04, sy + z * 0.42);
  tx.lineTo(p1x - z * 0.13, sy + z * 0.42);
  tx.closePath();
  tx.fill();

  // Shadow side
  tx.fillStyle = "rgba(0,0,0,0.20)";
  tx.beginPath();
  tx.moveTo(p1x, sy + z * 0.24);
  tx.lineTo(p1x - z * 0.32, sy + z * 0.95);
  tx.lineTo(p1x, sy + z * 0.95);
  tx.closePath();
  tx.fill();
}

function drawHill(tx, sx, sy, z, mx, my) {
  const cx = sx + z * (0.5 + (tileHash(mx, my, 41) - 0.5) * 0.18);
  const cy = sy + z * 0.85;
  // Base
  tx.fillStyle = "rgba(115,86,52,0.55)";
  tx.beginPath();
  tx.ellipse(cx, cy, z * 0.45, z * 0.34, 0, Math.PI, 2 * Math.PI);
  tx.fill();
  // Highlight on top
  tx.fillStyle = "rgba(195,165,115,0.45)";
  tx.beginPath();
  tx.ellipse(cx - z * 0.10, cy - z * 0.06, z * 0.30, z * 0.20, 0, Math.PI, 2 * Math.PI);
  tx.fill();
  // Tiny grass tufts
  tx.fillStyle = "rgba(70,90,40,0.6)";
  for (let i = 0; i < 3; i++) {
    const tx2 = cx + (tileHash(mx + i, my, 43) - 0.5) * z * 0.5;
    const ty2 = cy - z * 0.12 - tileHash(mx, my + i, 44) * z * 0.1;
    tx.fillRect(tx2, ty2, Math.max(1, z * 0.04), Math.max(1, z * 0.06));
  }
}

function drawRiver(tx, sx, sy, z, mx, my) {
  // 2 wave lines
  tx.strokeStyle = "rgba(155,195,225,0.55)";
  tx.lineWidth = Math.max(1, z * 0.05);
  for (let i = 0; i < 2; i++) {
    const wy = sy + z * (0.30 + i * 0.40 + (tileHash(mx, my + i, 51) - 0.5) * 0.08);
    tx.beginPath();
    tx.moveTo(sx, wy);
    tx.bezierCurveTo(
      sx + z * 0.30, wy - z * 0.06,
      sx + z * 0.70, wy + z * 0.06,
      sx + z, wy
    );
    tx.stroke();
  }
  // Deeper-blue patch
  tx.fillStyle = "rgba(30,75,125,0.30)";
  tx.beginPath();
  tx.ellipse(sx + z * (0.4 + tileHash(mx, my, 53) * 0.2), sy + z * 0.6, z * 0.22, z * 0.12, 0, 0, Math.PI * 2);
  tx.fill();
}

function drawMarsh(tx, sx, sy, z, mx, my) {
  for (let i = 0; i < 4; i++) {
    const px = sx + z * (0.12 + tileHash(mx * 7 + i, my * 3, 61) * 0.76);
    const py = sy + z * (0.12 + tileHash(mx * 5 + i, my * 9, 63) * 0.76);
    tx.fillStyle = "rgba(40,55,28,0.55)";
    tx.beginPath();
    tx.ellipse(px, py, z * 0.10, z * 0.05, 0, 0, Math.PI * 2);
    tx.fill();
  }
  // Reed pixels
  tx.fillStyle = "rgba(120,140,80,0.65)";
  for (let i = 0; i < 6; i++) {
    const px = sx + tileHash(mx * 4 + i, my * 6, 71) * z * 0.95;
    const py = sy + tileHash(mx * 8 + i, my * 2, 73) * z * 0.95;
    tx.fillRect(px, py, Math.max(1, z * 0.05), Math.max(1, z * 0.12));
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

  tx.fillStyle = "rgba(135,108,68,0.85)";
  if (E || W) tx.fillRect(sx, cy - band / 2, z, band);
  if (N || S) tx.fillRect(cx - band / 2, sy, band, z);
  if (!N && !S && !E && !W) {
    // isolated: small rect
    tx.fillRect(cx - band / 2, cy - band / 2, band, band);
  }

  // Center darker tracks
  tx.fillStyle = "rgba(80,55,30,0.45)";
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
  tx.fillStyle = "rgba(120,118,110,0.6)";
  tx.fillRect(sx + inset, sy + inset, z - inset * 2, z - inset * 2);
  // Bricks
  const bw = z * 0.18, bh = z * 0.12;
  tx.strokeStyle = "rgba(50,46,40,0.55)";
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
  tx.fillStyle = "rgba(80,76,68,0.92)";
  tx.fillRect(sx + (z - tw) / 2, sy + (z - th) / 2, tw, th);
  // Battlements
  tx.fillStyle = "rgba(40,38,34,0.95)";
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
  tx.fillStyle = "rgba(140,118,72,0.55)";
  for (let i = 0; i < 6; i++) {
    const px = sx + tileHash(mx * 5 + i, my * 7, 91) * z;
    const py = sy + tileHash(mx * 3 + i, my * 11, 93) * z;
    tx.fillRect(px, py, Math.max(1, z * 0.03), Math.max(1, z * 0.03));
  }
  // Occasional flower
  if (tileHash(mx, my, 95) < 0.12) {
    const fx = sx + tileHash(mx, my, 97) * z * 0.9;
    const fy = sy + tileHash(mx, my, 99) * z * 0.9;
    tx.fillStyle = "rgba(220,200,90,0.75)";
    tx.fillRect(fx, fy, Math.max(2, z * 0.06), Math.max(2, z * 0.06));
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
  const center = tileToScreen(w / 2, h / 2);
  const wPx = w * z, hPx = h * z;
  const dx = Math.round(center.x - wPx / 2);
  const dy = Math.round(center.y - hPx / 2);
  // Base layer: whole map at low res — covers zoomed-out views and chunk gaps.
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "low";
  ctx.drawImage(baseCanvas, dx, dy, wPx, hPx);

  // Detail overlay: when zoomed in enough to appreciate it, draw the visible
  // 32-tile chunks at full art detail. Chunks build lazily (budgeted per frame)
  // and evict LRU so memory stays bounded on the ×5 map.
  if (z >= 4.5) {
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

  // 계절 분위기 틴트 — subtle full-screen wash (가을 황금빛, 겨울 청백, 여름 양광).
  if (v.season) {
    const tints = [null, "rgba(255,240,170,0.04)", "rgba(255,185,80,0.07)", "rgba(175,200,255,0.10)"];
    const tint = tints[v.season.idx];
    if (tint) {
      ctx.fillStyle = tint;
      ctx.fillRect(0, 0, window.innerWidth, window.innerHeight);
    }
  }

  // Fog overlay per tile (visible portion). On the ×5 map a fully zoomed-out
  // viewport spans ~500k tiles, so fog samples coarser as you zoom out — the
  // step quads are visually identical at those zoom levels.
  const tl = screenToTile(0, 0);
  const br = screenToTile(window.innerWidth, window.innerHeight);
  const fogStep = z < 1.5 ? 4 : z < 3 ? 2 : 1;
  const x0 = Math.max(0, Math.floor(tl.x / fogStep) * fogStep - fogStep);
  const y0 = Math.max(0, Math.floor(tl.y / fogStep) * fogStep - fogStep);
  const x1 = Math.min(w - 1, Math.ceil(br.x) + 1);
  const y1 = Math.min(h - 1, Math.ceil(br.y) + 1);

  for (let y = y0; y <= y1; y += fogStep) {
    for (let x = x0; x <= x1; x += fogStep) {
      const vis = v.vis[y * w + x] || 0;
      if (vis === 2) continue;
      const s = tileToScreen(x, y);
      ctx.fillStyle = vis === 0 ? "rgba(8,4,2,0.86)" : "rgba(8,4,2,0.42)";
      const px = z * fogStep;
      ctx.fillRect(Math.floor(s.x - z / 2), Math.floor(s.y - z / 2), Math.ceil(px) + 1, Math.ceil(px) + 1);
    }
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

    // Compound shadow
    ctx.fillStyle = "rgba(0,0,0,0.32)";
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
    ctx.fillStyle = isVillage ? "rgba(96,84,62,0.8)" : "rgba(70,66,58,0.85)";
    ctx.fillRect(s.x - cw, s.y - cw, cw * 2, cw * 2);
    // Double wall ring at walls 3 (concentric inner line)
    if (walls >= 3) {
      ctx.strokeStyle = "rgba(40,36,30,0.9)";
      ctx.lineWidth = Math.max(1.5, cw * 0.06);
      ctx.strokeRect(s.x - cw * 0.78, s.y - cw * 0.78, cw * 1.56, cw * 1.56);
    }
    // Inner courtyard
    ctx.fillStyle = isVillage ? "rgba(150,132,100,0.7)" : "rgba(140,130,110,0.7)";
    const inset = Math.max(2, cw * 0.18);
    ctx.fillRect(s.x - cw + inset, s.y - cw + inset, cw * 2 - inset * 2, cw * 2 - inset * 2);

    if (!isVillage) {
      // Battlement merlons along all 4 walls
      const merlons = c.isCapital ? 7 : 5;
      const mw = (cw * 2) / (merlons * 2);
      ctx.fillStyle = "#1a1410";
      for (let i = 0; i < merlons; i++) {
        const off = i * mw * 2 + mw * 0.5;
        ctx.fillRect(s.x - cw + off, s.y - cw - mw * 0.7, mw, mw * 0.7);          // top
        ctx.fillRect(s.x - cw + off, s.y + cw, mw, mw * 0.7);                      // bottom
        ctx.fillRect(s.x - cw - mw * 0.7, s.y - cw + off, mw * 0.7, mw);           // left
        ctx.fillRect(s.x + cw, s.y - cw + off, mw * 0.7, mw);                      // right
      }
      // Corner towers — square bastions with darker caps, bigger with walls.
      const twr = Math.max(3, cw * (0.22 + walls * 0.03));
      ctx.fillStyle = "rgba(52,48,42,0.95)";
      for (const [ox, oy] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
        ctx.fillRect(s.x + ox * cw - twr / 2, s.y + oy * cw - twr / 2, twr, twr);
      }
      ctx.fillStyle = "rgba(30,26,22,0.95)";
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

    // Central keep (palace roof for capitals)
    const kw = cw * 0.55, kh = cw * 0.7;
    ctx.fillStyle = "rgba(60,55,48,0.95)";
    ctx.fillRect(s.x - kw / 2, s.y - kh / 2, kw, kh);
    if (c.isCapital) {
      // Palace: tiered roof in faction color tint
      const [pr, pg, pb] = factionRGB(c.ownerId);
      ctx.fillStyle = `rgba(${pr},${pg},${pb},0.55)`;
      ctx.beginPath();
      ctx.moveTo(s.x - kw * 0.75, s.y - kh / 2);
      ctx.lineTo(s.x, s.y - kh * 0.95);
      ctx.lineTo(s.x + kw * 0.75, s.y - kh / 2);
      ctx.closePath();
      ctx.fill();
    }
    // Door
    ctx.fillStyle = "#1a0f06";
    ctx.fillRect(s.x - kw * 0.18, s.y + kh * 0.15, kw * 0.36, kh * 0.35);

    // Flag at top of keep
    const flagH = cw * 0.55;
    const flagW = cw * 0.45;
    ctx.fillStyle = "#2a1f14";
    ctx.fillRect(s.x - 1, s.y - kh / 2 - flagH * 0.9, 2, flagH);
    ctx.fillStyle = c.ownerId ? factionColor(c.ownerId) : "#888";
    ctx.beginPath();
    ctx.moveTo(s.x + 1, s.y - kh / 2 - flagH * 0.9);
    ctx.lineTo(s.x + 1 + flagW, s.y - kh / 2 - flagH * 0.72);
    ctx.lineTo(s.x + 1, s.y - kh / 2 - flagH * 0.55);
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
      ctx.fillText("★", s.x + flagW + 4, s.y - kh / 2 - flagH * 0.75);
    }

    // Name label
    const lbl = c.name + (c.population ? " (" + c.population + ")" : "");
    ctx.font = "bold " + (z >= 10 ? 11 : 10) + "px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const lw = ctx.measureText(lbl).width + 8;
    ctx.fillStyle = "rgba(20,12,6,0.92)";
    ctx.fillRect(s.x - lw / 2, s.y + cw + 2, lw, 14);
    ctx.fillStyle = c.ownerId ? factionColor(c.ownerId) : "#cdcdcd";
    ctx.fillRect(s.x - lw / 2, s.y + cw + 2, 3, 14);
    ctx.fillStyle = "#f0d999";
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
    ctx.strokeStyle = "rgba(255,220,120,0.45)";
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
  for (const a of v.armies) {
    const r = Math.max(0.5, a.footprint);
    const ri = Math.ceil(r);
    const isMine = a.ownerId === v.you;
    const [fr, fg, fb] = factionRGB(a.ownerId);
    const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat") && a.path && a.path.length > 0;

    // Visual head with sub-tile interpolation.
    let hx = a.x, hy = a.y;
    if (moving) {
      const next = a.path[0];
      const mp = a.moveProgress || 0;
      hx = a.x + (next.x - a.x) * mp;
      hy = a.y + (next.y - a.y) * mp;
    }
    const cs = tileToScreen(hx, hy);

    // Soft drop shadow.
    ctx.fillStyle = "rgba(0,0,0,0.30)";
    ctx.beginPath();
    ctx.ellipse(cs.x + 2, cs.y + 4, r * z * 1.05, r * z * 0.55, 0, 0, Math.PI * 2);
    ctx.fill();

    // === Crowd rendering (2026-05): when zoomed in, armies render as actual
    // soldier dots — count scaled by strength tiers, formation by state, lance
    // marks for cavalry, jitter + clash sparks in combat. Budgeted per frame;
    // beyond budget (or zoomed out) falls back to the cheap aggregate shapes.
    const wantCrowd = z >= 5 && crowdDots < CROWD_BUDGET;
    if (wantCrowd) {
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
    }

    // === 전투 현장 마커: 줌 레벨과 무관하게 잘 보이는 ⚔ + 연기 기둥 ===
    if (a.inCombat) {
      const t = Date.now();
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
      // Crossed-swords badge with glow — pulses so the eye finds battles fast.
      const pulse = 0.85 + Math.sin(t / 180) * 0.15;
      const fs = Math.max(13, Math.min(26, z * 1.4)) * pulse;
      ctx.font = `bold ${fs}px sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.shadowColor = "rgba(255,80,30,0.9)";
      ctx.shadowBlur = 8;
      ctx.fillStyle = "#fff0d0";
      ctx.fillText("⚔", cs.x, cs.y - r * z - fs * 0.5);
      ctx.shadowBlur = 0;
    }

    // === 군기(軍旗): waving faction banner on a pole — unit identity at a glance ===
    if (z >= 6 && !moving) {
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

    // Outline (selection)
    const isSel = state.selected && state.selected.kind === "army" && state.selected.id === a.id;
    if (isSel) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.arc(cs.x, cs.y, r * z * 1.05, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Banner with strength label
    const bw = Math.max(46, Math.min(z * r * 0.95, 110));
    const bh = z >= 12 ? 17 : 13;
    ctx.fillStyle = "rgba(20,12,6,0.92)";
    ctx.fillRect(cs.x - bw / 2, cs.y - bh / 2, bw, bh);
    ctx.strokeStyle = `rgb(${fr},${fg},${fb})`;
    ctx.lineWidth = 1;
    ctx.strokeRect(cs.x - bw / 2, cs.y - bh / 2, bw, bh);

    const ix = cs.x - bw / 2 + 8;
    const iy = cs.y;
    ctx.fillStyle = `rgb(${fr},${fg},${fb})`;
    if (a.fortLevel > 0 || a.state === "fortified" || a.state === "build") {
      ctx.fillRect(ix - 4, iy - 4, 8, 8);
    } else if (a.type === "cavalry") {
      ctx.beginPath();
      ctx.moveTo(ix, iy - 5); ctx.lineTo(ix + 5, iy + 4); ctx.lineTo(ix - 5, iy + 4);
      ctx.closePath(); ctx.fill();
    } else {
      ctx.beginPath(); ctx.arc(ix, iy, 4.5, 0, Math.PI * 2); ctx.fill();
    }

    ctx.fillStyle = "#f0d999";
    ctx.font = "bold 11px sans-serif";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(formatStrength(a.strength), cs.x + 6, cs.y);

    if (z >= 9 && (isMine || a.general)) {
      // 장수 깃발 + 상태: ★장수명 우선 표시 (장수 있는 부대는 적군도 표시).
      const parts = [];
      if (a.general) parts.push("★" + a.general);
      if (isMine && z >= 12) parts.push(stateLabel(a.state) + (a.fortLevel ? " ⛫" + a.fortLevel : ""));
      if (parts.length) {
        const lbl = parts.join(" · ");
        ctx.font = a.general ? "bold 10px sans-serif" : "10px sans-serif";
        const lw = ctx.measureText(lbl).width + 8;
        ctx.fillStyle = "rgba(0,0,0,0.7)";
        ctx.fillRect(cs.x - lw / 2, cs.y - bh / 2 - 14, lw, 12);
        ctx.fillStyle = a.general ? "#ffd060" : "#fff";
        ctx.fillText(lbl, cs.x, cs.y - bh / 2 - 8);
      }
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
        ctx.arc(cs.x + bw / 2 - 4, cs.y - bh / 2 + 4, 3, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    // Policy badge (auto-policy armies)
    if (isMine && a.policy && a.policy.kind !== "manual") {
      const px = cs.x - bw / 2 - 7;
      const py = cs.y;
      ctx.fillStyle = "rgba(20,12,6,0.92)";
      ctx.beginPath();
      ctx.arc(px, py, 7, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = "#ffd060";
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = "#ffd060";
      ctx.font = "bold 9px sans-serif";
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const sym = a.policy.kind === "guard" ? "盾" :
                  a.policy.kind === "siege" ? "攻" :
                  a.policy.kind === "hunt"  ? "狩" : "委";
      ctx.fillText(sym, px, py + 0.5);
    }
  }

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

// On new game, drop terrain caches (base + chunks + minimap).
state.socket && state.socket.on && state.socket.on("game:start", () => {
  baseCanvas = null;
  baseBuiltKey = null;
  chunkCache.clear();
  miniBakedKey = null;
  miniBaked = null;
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

  // Fog of war: dim tiles that are not currently visible.
  if (view.vis) {
    const v = view.vis;
    miniCtx.fillStyle = "rgba(8, 6, 4, 0.55)";
    // Cheap shading: draw a translucent fog over the whole map, then punch holes for
    // visible tiles. We approximate by sampling every few tiles for speed on big maps.
    miniCtx.fillRect(0, 0, W, H);
    const step = Math.max(1, Math.floor(m.width / 200));
    miniCtx.globalCompositeOperation = "destination-out";
    for (let y = 0; y < m.height; y += step) {
      for (let x = 0; x < m.width; x += step) {
        if (v[y * m.width + x] === 2) {
          miniCtx.fillRect(x * sx, y * sy, sx * step, sy * step);
        }
      }
    }
    miniCtx.globalCompositeOperation = "source-over";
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
requestAnimationFrame(draw);
})();
