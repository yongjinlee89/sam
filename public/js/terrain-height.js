"use strict";

// === 전장 지형의 높이 ========================================================
// 서버(행군 거리·교전 거리·사거리·시선)와 화면(3D 지형)이 함께 쓰는 단 하나의 식.
// 여기 숫자를 바꾸면 보이는 산과 규칙상의 산이 같이 바뀐다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SAMHeights = factory();
})(typeof self !== "undefined" ? self : this, function () {

// 전장용 고도: 타일마다 정점. 산은 거칠게 솟고, 걸을 수 있는 낮은 땅은 평평하게
// 눌러 산과의 경계가 완만한 비탈이 아니라 절벽이 되게 한다.
const ELEV_BATTLE = { peak: 6.4, mountain: 3.5, hill: 0.9, forest: 0.25, river: -0.8, deep_river: -1.25 };
function buildBattleHeights(map) {
  const w = map.width, h = map.height, gw = w + 1, gh = h + 1;
  const raw = new Float32Array(gw * gh), low = new Float32Array(gw * gh).fill(99);
  const rnd = (x, y) => { const q = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return q - Math.floor(q); };
  // 산기슭까지의 거리(타일). 걸을 수 있는 산비탈이 수직 벽이 되지 않도록 이 거리로 높인다.
  const rock = (i) => map.tiles[i] === "mountain" || map.tiles[i] === "peak";
  const dist = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) dist[i] = rock(i) ? 99 : 0;
  const relax = (x, y, ox, oy, c) => {
    const x2 = x + ox, y2 = y + oy;
    if (x2 < 0 || y2 < 0 || x2 >= w || y2 >= h) return;
    dist[y * w + x] = Math.min(dist[y * w + x], dist[y2 * w + x2] + c);
  };
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { relax(x, y, -1, 0, 1); relax(x, y, 0, -1, 1); relax(x, y, -1, -1, 1.4); relax(x, y, 1, -1, 1.4); }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) { relax(x, y, 1, 0, 1); relax(x, y, 0, 1, 1); relax(x, y, 1, 1, 1.4); relax(x, y, -1, 1, 1.4); }
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let sum = 0, n = 0;
    for (const [ox, oy] of [[-1, -1], [0, -1], [-1, 0], [0, 0]]) {
      const tx = Math.max(0, Math.min(w - 1, gx + ox)), ty = Math.max(0, Math.min(h - 1, gy + oy));
      const id = map.tiles[ty * w + tx];
      let e = ELEV_BATTLE[id] || 0;
      const dd = dist[ty * w + tx];
      if (id === "peak") e = Math.min(7.6, 1.5 + dd * 1.45) + rnd(tx, ty) * 1.5 + Math.sin(tx * 0.5 + ty * 0.8) * 0.6;
      else if (id === "mountain") e = Math.min(3.6, 0.55 + dd * 0.8) + rnd(tx, ty) * 0.25;
      else if (id !== "hill") low[gy * gw + gx] = Math.min(low[gy * gw + gx], e);
      sum += e; n++;
    }
    raw[gy * gw + gx] = sum / n;
  }
  const out = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let sum = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const x2 = gx + dx, y2 = gy + dy;
      if (x2 < 0 || y2 < 0 || x2 >= gw || y2 >= gh) continue;
      const k = dx || dy ? 1 : 4; sum += raw[y2 * gw + x2] * k; n += k;
    }
    const i = gy * gw + gx, b = low[i];
    out[i] = b < 99 ? b + (sum / n - b) * 0.38 : sum / n;
  }
  return { heights: out, gw, gh };
}

// 타일 한가운데의 높이 (삼각형 분할의 대각선 위 = 두 꼭짓점의 평균). 강바닥은 수면으로 친다.
function tileElevations(map) {
  const { heights, gw } = buildBattleHeights(map), w = map.width, h = map.height, out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    out[y * w + x] = Math.max(-0.22, (heights[y * gw + x + 1] + heights[(y + 1) * gw + x]) / 2);
  }
  return out;
}

// 타일 면의 가파르기 (높이 변화 / 거리). 1 = 45도.
function tileSteepness(map) {
  const { heights, gw } = buildBattleHeights(map), w = map.width, h = map.height, out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = heights[y * gw + x], b = heights[y * gw + x + 1], c = heights[(y + 1) * gw + x], d = heights[(y + 1) * gw + x + 1];
    out[y * w + x] = (Math.hypot(b - a, c - a) + Math.hypot(d - c, d - b)) / 2;
  }
  return out;
}

return { buildBattleHeights, tileElevations, tileSteepness };
});
