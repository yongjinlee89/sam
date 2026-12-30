"use strict";

// === 병사 군집 물리 ===========================================================
// 병사 하나하나가 부피를 가진 입자다. 부대는 물처럼 흐르고, 압축되지 않으며, 섞이지 않는다.
//  1) 가고 싶은 곳(대열의 제자리, 백병전에서는 가장 가까운 적)을 향해 걷고
//  2) 옆 사람과 겹치면 무게에 따라 서로 밀려나며 (압력)
//  3) 둘레의 전우와 걸음을 맞춘다 (점성).
// 모든 거리는 비탈을 따라 잰 3차원 거리다 — 산에서는 같은 걸음에 평면상 덜 나아간다.
// 렌더러와 무관한 순수 계산이라 node 에서도 시험할 수 있다.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SAMCrowd = factory();
})(typeof self !== "undefined" ? self : this, function () {

const HASH = 1 << 16, MASK = HASH - 1, CELL = 0.115;
const start = new Int32Array(HASH + 2);
let cap = 0, X, Z, Y, SX, SZ, R, W, G, QX, QZ, OX, OZ, KEY, IDX, NN;
function reserve(n) {
  if (n <= cap) return;
  cap = Math.ceil(n * 1.3);
  const f = () => new Float32Array(cap);
  X = f(); Z = f(); Y = f(); SX = f(); SZ = f(); R = f(); W = f();          // 자리, 이번 걸음, 반지름, 무게
  QX = f(); QZ = f(); OX = f(); OZ = f();                                    // 밀려난 양, 둘레 전우의 걸음 합
  NN = new Uint16Array(cap); G = new Int16Array(cap); KEY = new Int32Array(cap); IDX = new Int32Array(cap);
}
const hashOf = (cx, cz) => ((cx * 73856093) ^ (cz * 19349663)) & MASK;
const HX = [0, 1, -1, 0, 1], HZ = [0, 0, 1, 1, 1];      // 이웃 칸의 절반만 훑으면 한 짝을 한 번씩 만난다

// groups: [{ n, x, z, y, px, pz, side, rad, mass, still, asleep, move }]
//   x,z = 걸음을 옮긴 뒤 자리, px,pz = 이번 프레임 처음 자리, rad = 몸 반지름, mass = 무게,
//   still = 밀리지 않음(진지), asleep = 가만히 선 부대(남을 막기만 한다), move = 낼 수 있는 거리
// blocked(x, z): 설 수 없는 곳(절벽·강). 반환: 겹쳐 있던 짝의 수
function solve(groups, blocked) {
  let N = 0;
  for (const g of groups) N += g.n;
  if (!N) return 0;
  reserve(N);
  // 칸 순서로 정렬해 담는다 — 이웃이 메모리에서도 이웃이 되어 훨씬 빠르다
  start.fill(0);
  let k = 0;
  for (const g of groups) for (let i = 0; i < g.n; i++) { const c = KEY[k++] = hashOf(Math.floor(g.x[i] / CELL), Math.floor(g.z[i] / CELL)); start[c + 2]++; }
  for (let c = 2; c < HASH + 2; c++) start[c] += start[c - 1];
  k = 0;
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi], r = g.rad, w = g.still || g.asleep ? 1e6 : g.mass;
    for (let i = 0; i < g.n; i++) {
      const q = start[KEY[k++] + 1]++;                    // 끝나면 start[c] 가 c 칸의 시작
      X[q] = g.x[i]; Z[q] = g.z[i]; Y[q] = g.y[i]; SX[q] = g.x[i] - g.px[i]; SZ[q] = g.z[i] - g.pz[i];
      R[q] = r; W[q] = w; G[q] = gi; IDX[q] = i; QX[q] = QZ[q] = OX[q] = OZ[q] = 0; NN[q] = 0;
    }
  }
  const nG = groups.length, sideOf = groups.map((g) => g.side), sleep = groups.map((g) => (g.asleep ? 1 : 0));
  const foeK = new Float32Array(nG * nG); for (let a = 0; a < nG; a++) for (let b = 0; b < nG; b++) foeK[a * nG + b] = sideOf[a] !== sideOf[b] ? 1.25 : 1;
  let touching = 0;
  for (let i = 0; i < N; i++) {
    const xi = X[i], zi = Z[i], yi = Y[i], ri = R[i], wi0 = W[i], gi = G[i], cx = Math.floor(xi / CELL), cz = Math.floor(zi / CELL), slp = sleep[gi];
    let qx = 0, qz = 0, ox = 0, oz = 0, nn = 0;
    for (let h = 0; h < 5; h++) {
      const c = hashOf(cx + HX[h], cz + HZ[h]);
      for (let j = h ? start[c] : i + 1, e = start[c + 1]; j < e; j++) {
        const dx = X[j] - xi; if (dx > 0.13 || dx < -0.13) continue;
        const dz = Z[j] - zi, d2 = dx * dx + dz * dz, gj = G[j];
        const want = (ri + R[j]) * foeK[gi * nG + gj];
        if (d2 >= want * want || (slp && sleep[gj])) continue;
        if (gi === gj) { ox += SX[j]; oz += SZ[j]; nn++; OX[j] += SX[i]; OZ[j] += SZ[i]; NN[j]++; }      // 점성
        const dy = Y[j] - yi, d3 = Math.sqrt(d2 + dy * dy);
        if (d3 >= want) continue;
        touching++;
        const d = Math.sqrt(d2); let ux, uz;
        if (d > 1e-4) { ux = dx / d; uz = dz / d; } else { const t = (i * 2.399963) % 6.2831853; ux = Math.cos(t); uz = Math.sin(t); }
        const over = (want - d3) * 0.5, wj = W[j], a = over * wj / (wi0 + wj), b = over - a;
        qx -= ux * a; qz -= uz * a; QX[j] += ux * b; QZ[j] += uz * b;
      }
    }
    QX[i] += qx; QZ[i] += qz; OX[i] += ox; OZ[i] += oz; NN[i] += nn;
  }
  for (let i = 0; i < N; i++) {
    const g = groups[G[i]]; if (g.still || g.asleep) continue;
    const a = IDX[i], px = g.px[a], pz = g.pz[a], m = NN[i];
    let sx = SX[i], sz = SZ[i];
    if (m > 2) { sx += (OX[i] / m - sx) * 0.18; sz += (OZ[i] / m - sz) * 0.18; }
    sx += QX[i]; sz += QZ[i];
    const L = Math.sqrt(sx * sx + sz * sz), lim = g.move;
    if (L > lim) { sx *= lim / L; sz *= lim / L; }
    if (L > 1e-5 && blocked && blocked(px + sx, pz + sz) && !blocked(px, pz)) {      // 벼랑·강에 막히면 결을 따라 미끄러진다
      if (!blocked(px + sx, pz)) sz = 0; else if (!blocked(px, pz + sz)) sx = 0; else sx = sz = 0;
    }
    g.x[a] = px + sx; g.z[a] = pz + sz;
  }
  return touching;
}

// --- 적까지의 거리장 ----------------------------------------------------------
// 편마다 "가장 가까운 적까지의 거리"를 격자에 구해 둔다. 병사는 그 비탈을 내려가며
// 적에게 다가선다 — 앞이 막히면 옆으로 흘러 자연히 적의 옆구리를 감싼다.
const FC = 0.16, FMAX = 240;
function makeField() { return { d: new Float32Array(FMAX * FMAX), c: new Uint16Array(FMAX * FMAX), x0: 0, z0: 0, w: 0, h: 0, ok: false }; }
// foes: [{ n, x, z, stride }], box: [x0, z0, x1, z1]
function buildField(F, foes, box) {
  F.x0 = box[0]; F.z0 = box[1];
  const w = F.w = Math.min(FMAX, Math.ceil((box[2] - box[0]) / FC) + 1), h = F.h = Math.min(FMAX, Math.ceil((box[3] - box[1]) / FC) + 1);
  const D = F.d, S = w * h; F.ok = false;
  for (let i = 0; i < S; i++) D[i] = 99;
  // 둘레에 적이 여럿 모인 곳만 전선으로 친다 — 고립된 낙오병 하나에 수백이 몰려들지 않게.
  const C = F.c; C.fill(0, 0, S);
  let any = 0;
  for (const f of foes) for (let i = 0; i < f.n; i += f.stride || 1) {
    const cx = ((f.x[i] - F.x0) / FC) | 0, cz = ((f.z[i] - F.z0) / FC) | 0;
    if (cx > 0 && cz > 0 && cx < w - 1 && cz < h - 1) C[cz * w + cx]++;
  }
  for (let need = 9; need > 0 && !any; need -= 8) for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x; if (!C[i]) continue;
    const m = C[i] + C[i - 1] + C[i + 1] + C[i - w] + C[i + w] + C[i - w - 1] + C[i - w + 1] + C[i + w - 1] + C[i + w + 1];
    if (m >= need) { D[i] = 0; any++; }
  }
  F.ok = any > 0;
  if (!F.ok) return;
  const s = FC, g = FC * 1.4142;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x; let v = D[i]; if (v === 0) continue;
    if (x > 0 && D[i - 1] + s < v) v = D[i - 1] + s;
    if (y > 0) { if (D[i - w] + s < v) v = D[i - w] + s; if (x > 0 && D[i - w - 1] + g < v) v = D[i - w - 1] + g; if (x < w - 1 && D[i - w + 1] + g < v) v = D[i - w + 1] + g; }
    D[i] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x; let v = D[i]; if (v === 0) continue;
    if (x < w - 1 && D[i + 1] + s < v) v = D[i + 1] + s;
    if (y < h - 1) { if (D[i + w] + s < v) v = D[i + w] + s; if (x < w - 1 && D[i + w + 1] + g < v) v = D[i + w + 1] + g; if (x > 0 && D[i + w - 1] + g < v) v = D[i + w - 1] + g; }
    D[i] = v;
  }
}
// 거리와 적 쪽 방향(단위 벡터). 격자 밖이면 99.
const S = { d: 99, x: 0, z: 0 };
function sample(F, x, z) {
  const fx = (x - F.x0) / FC - 0.5, fz = (z - F.z0) / FC - 0.5, ix = Math.floor(fx), iz = Math.floor(fz), w = F.w;
  if (!F.ok || ix < 1 || iz < 1 || ix > w - 3 || iz > F.h - 3) { S.d = 99; return S; }
  const kx = fx - ix, kz = fz - iz, i = iz * w + ix, D = F.d;
  const a = D[i], b = D[i + 1], c = D[i + w], e = D[i + w + 1];
  S.d = (a * (1 - kx) + b * kx) * (1 - kz) + (c * (1 - kx) + e * kx) * kz;
  let gx = (D[i + 2] - D[i - 1] + D[i + w + 2] - D[i + w - 1]), gz = (D[i + 2 * w] - D[i - w] + D[i + 2 * w + 1] - D[i - w + 1]);
  const L = Math.sqrt(gx * gx + gz * gz);
  if (L > 1e-4) { S.x = -gx / L; S.z = -gz / L; } else S.x = S.z = 0;
  return S;
}

return { solve, makeField, buildField, sample, FC, FMAX };
});
