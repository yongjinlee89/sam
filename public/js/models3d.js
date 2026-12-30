"use strict";

// === 3D 모델·재질 ============================================================
// 외부 에셋 없이 코드로 빚는 병사/군마/나무. renderer3d.js 가 window.SAM3D 로 쓴다.
//
// 병사 정점 속성:
//   aCol  (vec3)  부위 고유색 (선형 공간)
//   aMat  (vec4)  x=세력색 물들임, y=금속성, z=말 털색 여부, w=관절 번호
//   aPiv  (vec2)  관절 회전축 (x, y)
// 관절: 0 고정 · 1/2 왼/오른다리 · 3 왼팔(방패) · 4 오른팔(창) · 5~8 말 다리
//       9 말 머리/꼬리 · 10 기수 창
// 로컬 축: +x 정면, +y 위, +z 오른쪽. 키 1.0 기준으로 만들고 배치할 때 축척한다.

(function () {
if (!window.THREE) return;
const THREE = window.THREE;
// 색을 물리적으로 섞기 위한 선형 워크플로 (r149: 버전에 따라 속성 이름이 다르다).
if (THREE.ColorManagement) {
  THREE.ColorManagement.legacyMode = false;
  THREE.ColorManagement.enabled = true;
}

const _c = new THREE.Color();
const V = (x, y, z) => new THREE.Vector3(x, y, z);

function merge(parts) {
  let total = 0;
  const flat = parts.map(([g, o]) => {
    const ng = g.index ? g.toNonIndexed() : g;
    total += ng.attributes.position.count;
    return [ng, o];
  });
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3);
  const col = new Float32Array(total * 3), mat = new Float32Array(total * 4), piv = new Float32Array(total * 2);
  let o = 0;
  for (const [g, p] of flat) {
    const n = g.attributes.position.count;
    pos.set(g.attributes.position.array, o * 3);
    nor.set(g.attributes.normal.array, o * 3);
    _c.set(p.c);
    for (let i = o; i < o + n; i++) {
      col[i * 3] = _c.r; col[i * 3 + 1] = _c.g; col[i * 3 + 2] = _c.b;
      mat[i * 4] = p.t || 0; mat[i * 4 + 1] = p.m || 0; mat[i * 4 + 2] = p.coat || 0; mat[i * 4 + 3] = p.j || 0;
      piv[i * 2] = p.px || 0; piv[i * 2 + 1] = p.py || 0;
    }
    o += n;
  }
  const out = new THREE.BufferGeometry();
  out.setAttribute("position", new THREE.BufferAttribute(pos, 3));
  out.setAttribute("normal", new THREE.BufferAttribute(nor, 3));
  out.setAttribute("aCol", new THREE.BufferAttribute(col, 3));
  out.setAttribute("aMat", new THREE.BufferAttribute(mat, 4));
  out.setAttribute("aPiv", new THREE.BufferAttribute(piv, 2));
  return out;
}

// --- 기본 도형 도우미 ---------------------------------------------------------
let SEG = 1;      // 1 보다 작으면 같은 모델을 적은 면으로 빚는다 (중간 거리용)
const sg = (n, min) => Math.max(min, Math.round(n * SEG));
function cyl(rt, rb, h, seg, x, y, z, open) {
  const g = new THREE.CylinderGeometry(rt, rb, h, sg(seg, 3), 1, !!open);
  g.translate(x, y, z); return g;
}
function ell(rx, ry, rz, x, y, z, ws, hs, thetaLen) {
  const g = new THREE.SphereGeometry(1, sg(ws || 10, 4), sg(hs || 8, 3), 0, Math.PI * 2, 0, thetaLen || Math.PI);
  g.scale(rx, ry, rz); g.translate(x, y, z); return g;
}
function bx(w, h, d, x, y, z) {
  const g = new THREE.BoxGeometry(w, h, d); g.translate(x, y, z); return g;
}
// 두 점을 잇는 원통 (팔·다리·창대).
function limb(a, b, ra, rb, seg) {
  const d = b.clone().sub(a), L = d.length();
  const g = new THREE.CylinderGeometry(rb, ra, L, sg(seg || 7, 3));
  g.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(V(0, 1, 0), d.normalize()));
  g.translate((a.x + b.x) / 2, (a.y + b.y) / 2, (a.z + b.z) / 2);
  return g;
}

const SKIN = 0xb98a63, IRON = 0x8d8f92, IRON_D = 0x5d6064, LEATHER = 0x4a3323, CLOTH = 0xd8d2c6,
  WOOD = 0x6b4a2c, BLACK = 0x17130f, PLUME = 0xa8221a, TROUSER = 0x4b4336;

// --- 상반신 (보병/기수 공용). dy 만큼 올려 붙인다 ------------------------------
function upperBody(dy, armor) {
  const P = [];
  const add = (g, o) => { g.translate(0, dy, 0); P.push([g, o]); };
  // 갑찰을 층층이 겹친 몸통: 아래로 벌어진 띠를 포개 비늘 갑옷의 결을 만든다.
  for (let i = 0; i < 5; i++) {
    const y = 0.545 + i * 0.05, w = 0.098 + i * 0.006;
    const g = cyl(w * 0.97, w * 1.12, 0.062, 12, 0, y, 0, true);
    g.scale(0.82, 1, 1.18);
    add(g, { c: i % 2 ? armor : IRON_D, m: 0.7, t: i % 2 ? 0.55 : 0.1 });
  }
  const chest = ell(0.098, 0.05, 0.14, 0, 0.765, 0, 12, 6); add(chest, { c: armor, m: 0.6, t: 0.6 });
  add(cyl(0.112, 0.112, 0.03, 12, 0, 0.525, 0), { c: BLACK, m: 0.1 });            // 허리띠
  add(bx(0.02, 0.035, 0.05, 0.112, 0.525, 0), { c: 0xb08d3c, m: 0.9 });           // 띠쇠
  // 갑옷 치마(슬갑) — 앞뒤좌우 네 폭
  for (let i = 0; i < 4; i++) {
    const g = new THREE.CylinderGeometry(0.115, 0.165, 0.15, 5, 1, true, i * Math.PI / 2 + 0.12, Math.PI / 2 - 0.24);
    g.translate(0, 0.445, 0);
    add(g, { c: LEATHER, m: 0.25, t: 0.25 });
  }
  add(cyl(0.1, 0.15, 0.2, 12, 0, 0.42, 0, true), { c: CLOTH, t: 1 });             // 전포 자락
  // 목·머리·수염
  add(cyl(0.035, 0.042, 0.06, 8, 0, 0.815, 0), { c: SKIN });
  add(cyl(0.055, 0.075, 0.035, 10, 0, 0.8, 0), { c: CLOTH, t: 1 });               // 목수건
  add(ell(0.055, 0.066, 0.052, 0.004, 0.88, 0, 10, 8), { c: SKIN });
  add(ell(0.012, 0.014, 0.01, 0.06, 0.878, 0, 5, 4), { c: SKIN });                // 코
  const beard = new THREE.ConeGeometry(0.028, 0.07, 6); beard.rotateX(Math.PI);
  beard.translate(0.042, 0.825, 0); add(beard, { c: BLACK });
  // 투구: 반구 + 챙 + 목가리개 + 꼭지 + 붉은 술
  add(ell(0.067, 0.075, 0.066, 0, 0.9, 0, 12, 6, Math.PI / 2), { c: armor, m: 0.95 });
  add(cyl(0.069, 0.075, 0.016, 12, 0.004, 0.9, 0), { c: IRON_D, m: 0.9 });
  const neck = new THREE.CylinderGeometry(0.066, 0.092, 0.075, 10, 1, true, Math.PI * 1.08, Math.PI * 0.84);
  neck.translate(0, 0.863, 0); add(neck, { c: IRON_D, m: 0.7, t: 0.15 });
  add(cyl(0.006, 0.014, 0.05, 6, 0, 0.995, 0), { c: IRON, m: 0.95 });
  add(ell(0.02, 0.034, 0.02, -0.008, 1.03, 0, 7, 5), { c: PLUME, t: 0.35 });
  add(ell(0.017, 0.045, 0.014, -0.036, 1.005, 0, 6, 5), { c: PLUME, t: 0.35 });
  // 견갑 두 겹
  for (const s of [-1, 1]) {
    add(ell(0.062, 0.05, 0.055, 0, 0.775, s * 0.145, 9, 5, Math.PI / 2), { c: 0xc4c2bc, m: 0.5, t: 0.85 });
    const p2 = cyl(0.05, 0.066, 0.05, 9, 0, 0.752, s * 0.155, true); add(p2, { c: IRON_D, m: 0.8, t: 0.2 });
  }
  return P;
}

// --- 보병 ---------------------------------------------------------------------
function infantryGeo() {
  const P = upperBody(0, IRON);
  for (const s of [-1, 1]) {                          // 다리 (왼 = -z)
    const o = (c, e) => Object.assign({ c, j: s < 0 ? 1 : 2, py: 0.44 }, e);
    P.push([limb(V(0, 0.45, s * 0.052), V(0.012, 0.24, s * 0.06), 0.052, 0.042), o(TROUSER)]);
    P.push([limb(V(0.012, 0.25, s * 0.06), V(-0.004, 0.06, s * 0.062), 0.041, 0.032), o(LEATHER)]);
    P.push([ell(0.07, 0.032, 0.036, 0.024, 0.03, s * 0.062, 8, 5), o(BLACK)]);
  }
  // 왼팔 + 방패
  const L = (c, e) => Object.assign({ c, j: 3, py: 0.76 }, e);
  P.push([limb(V(0, 0.755, -0.15), V(0.03, 0.62, -0.185), 0.036, 0.032), L(CLOTH, { t: 1 })]);
  P.push([limb(V(0.03, 0.62, -0.185), V(0.13, 0.6, -0.13), 0.031, 0.026), L(LEATHER, { m: 0.2 })]);
  P.push([ell(0.026, 0.026, 0.026, 0.14, 0.6, -0.125, 6, 5), L(SKIN)]);
  const face = (w, h, r, c, e) => {                   // 휜 장방형 방패 판
    const g = new THREE.CylinderGeometry(r, r, h, 9, 1, true, Math.PI / 2 - w / 2, w);
    g.translate(0.18 - r, 0.53, -0.115); P.push([g, L(c, e)]);
  };
  face(1.35, 0.46, 0.2, 0xe0d6c4, { t: 0.95 });
  face(1.42, 0.03, 0.203, IRON_D, { m: 0.8 });
  for (const yy of [0.225, -0.225]) {
    const g = new THREE.CylinderGeometry(0.204, 0.204, 0.022, 9, 1, true, Math.PI / 2 - 0.69, 1.38);
    g.translate(0.18 - 0.2, 0.53 + yy, -0.115); P.push([g, L(IRON_D, { m: 0.8 })]);
  }
  P.push([ell(0.022, 0.045, 0.045, 0.182, 0.53, -0.115, 8, 6), L(0xb08d3c, { m: 0.9 })]);
  // 오른팔 + 창
  const R = (c, e) => Object.assign({ c, j: 4, py: 0.76 }, e);
  P.push([limb(V(0, 0.755, 0.15), V(0.0, 0.62, 0.19), 0.036, 0.032), R(CLOTH, { t: 1 })]);
  P.push([limb(V(0.0, 0.62, 0.19), V(0.11, 0.62, 0.17), 0.031, 0.026), R(LEATHER, { m: 0.2 })]);
  P.push([ell(0.027, 0.027, 0.027, 0.12, 0.62, 0.17, 6, 5), R(SKIN)]);
  P.push([limb(V(0.12, 0.04, 0.17), V(0.12, 1.42, 0.17), 0.0095, 0.0095, 6), R(WOOD)]);
  const tip = new THREE.ConeGeometry(0.024, 0.13, 4); tip.scale(1, 1, 0.45); tip.translate(0.12, 1.48, 0.17);
  P.push([tip, R(0xd5d8da, { m: 1 })]);
  P.push([ell(0.022, 0.04, 0.022, 0.12, 1.385, 0.17, 6, 5), R(PLUME, { t: 0.3 })]);
  // 허리에 찬 칼
  P.push([limb(V(0.06, 0.53, -0.125), V(-0.17, 0.36, -0.15), 0.012, 0.01, 6), { c: BLACK, m: 0.2 }]);
  return merge(P);
}

// --- 궁병·노병: 방패와 창 대신 활/쇠뇌, 등에 화살통 ----------------------------
function missileGeo(crossbow) {
  const P = upperBody(0, crossbow ? 0x7d8084 : 0x6d5236);
  for (const s of [-1, 1]) {
    const o = (c, e) => Object.assign({ c, j: s < 0 ? 1 : 2, py: 0.44 }, e);
    P.push([limb(V(0, 0.45, s * 0.052), V(0.012, 0.24, s * 0.06), 0.052, 0.042), o(TROUSER)]);
    P.push([limb(V(0.012, 0.25, s * 0.06), V(-0.004, 0.06, s * 0.062), 0.041, 0.032), o(CLOTH, { t: 0.6 })]);
    P.push([ell(0.07, 0.032, 0.036, 0.024, 0.03, s * 0.062, 8, 5), o(BLACK)]);
  }
  const L = (c, e) => Object.assign({ c, j: 11, py: 0.76 }, e), R = (c, e) => Object.assign({ c, j: 12, py: 0.76 }, e);
  P.push([limb(V(0, 0.755, -0.14), V(0.17, 0.75, -0.11), 0.036, 0.03), L(CLOTH, { t: 1 })]);
  P.push([limb(V(0.17, 0.75, -0.11), V(0.33, 0.755, -0.05), 0.03, 0.025), L(LEATHER)]);
  P.push([ell(0.026, 0.026, 0.026, 0.34, 0.755, -0.045, 6, 5), L(SKIN)]);
  P.push([limb(V(0, 0.755, 0.14), V(-0.06, 0.75, 0.2), 0.036, 0.032), R(CLOTH, { t: 1 })]);
  P.push([limb(V(-0.06, 0.75, 0.2), V(0.05, 0.765, 0.02), 0.03, 0.025), R(LEATHER)]);
  P.push([ell(0.026, 0.026, 0.026, 0.06, 0.765, 0.0, 6, 5), R(SKIN)]);
  if (crossbow) {
    P.push([bx(0.46, 0.03, 0.035, 0.24, 0.765, -0.02), L(WOOD)]);
    P.push([bx(0.05, 0.07, 0.03, 0.1, 0.73, -0.02), L(0xb08d3c, { m: 0.9 })]);
    for (const s of [-1, 1]) {
      P.push([limb(V(0.44, 0.77, -0.02), V(0.36, 0.77, -0.02 + s * 0.24), 0.014, 0.008, 5), L(WOOD)]);
      P.push([limb(V(0.36, 0.77, -0.02 + s * 0.24), V(0.16, 0.77, -0.02), 0.003, 0.003, 3), L(0xe8e0cc)]);
    }
  } else {
    let prev = null;                                    // 반곡궁의 휜 몸
    for (let i = 0; i <= 8; i++) {
      const t = i / 4 - 1, p = V(0.36 - 0.13 * t * t + (Math.abs(t) > 0.9 ? 0.03 : 0), 0.755 + t * 0.4, -0.045);
      if (prev) P.push([limb(prev, p, 0.012, 0.012, 5), L(WOOD)]);
      prev = p;
    }
    P.push([limb(V(0.26, 0.36, -0.045), V(0.26, 1.15, -0.045), 0.003, 0.003, 3), L(0xe8e0cc)]);
  }
  // 화살통과 깃
  P.push([limb(V(-0.13, 0.52, 0.06), V(-0.17, 0.84, -0.05), 0.04, 0.046, 8), { c: LEATHER, t: 0.3 }]);
  for (let i = 0; i < 5; i++) P.push([limb(V(-0.165 + (i % 2) * 0.02, 0.83, -0.05 + i * 0.012), V(-0.18 + (i % 2) * 0.025, 0.93, -0.085 + i * 0.016), 0.006, 0.011, 4), { c: 0xe6dcc4 }]);
  P.push([limb(V(0.06, 0.53, -0.125), V(-0.17, 0.36, -0.15), 0.012, 0.01, 6), { c: BLACK, m: 0.2 }]);
  return merge(P);
}
function missileLow(crossbow) {
  return merge([
    [cyl(0.1, 0.15, 0.42, 5, 0, 0.36, 0), { c: CLOTH, t: 1 }],
    [cyl(0.12, 0.11, 0.3, 5, 0, 0.66, 0), { c: LEATHER, t: 0.4 }],
    [cyl(0.03, 0.08, 0.2, 5, 0, 0.92, 0), { c: IRON, m: 0.7 }],
    [crossbow ? bx(0.3, 0.03, 0.4, 0.28, 0.76, 0) : bx(0.03, 0.75, 0.03, 0.3, 0.75, -0.05), { c: WOOD, j: 11, py: 0.76 }],
  ]);
}

// --- 기병 ---------------------------------------------------------------------
function cavalryGeo() {
  const P = [];
  const H = (g, e) => P.push([g, Object.assign({ c: 0xffffff, coat: 1 }, e)]);
  // 군마: 가슴·배·엉덩이를 겹친 몸
  H(ell(0.2, 0.15, 0.125, 0.2, 0.62, 0, 12, 9));
  H(ell(0.26, 0.145, 0.13, 0.0, 0.61, 0, 12, 9));
  H(ell(0.19, 0.165, 0.135, -0.22, 0.635, 0, 12, 9));
  const HD = (g, e) => P.push([g, Object.assign({ c: 0xffffff, coat: 1, j: 9, px: 0.32, py: 0.68 }, e)]);
  HD(limb(V(0.29, 0.66, 0), V(0.47, 0.93, 0), 0.105, 0.062, 9));
  HD(ell(0.075, 0.062, 0.05, 0.495, 0.955, 0, 9, 7));
  HD(limb(V(0.5, 0.95, 0), V(0.625, 0.84, 0), 0.052, 0.036, 8));
  HD(ell(0.038, 0.036, 0.034, 0.63, 0.836, 0, 7, 5), { c: 0x6a5a50 });
  for (const s of [-1, 1]) {
    const e = new THREE.ConeGeometry(0.016, 0.06, 5); e.translate(0.465, 1.03, s * 0.028); HD(e);
    HD(ell(0.008, 0.01, 0.006, 0.525, 0.965, s * 0.046, 5, 4), { c: BLACK, coat: 0 });
  }
  for (let i = 0; i < 6; i++) {                       // 갈기
    const t = i / 5;
    HD(bx(0.05, 0.075, 0.02, 0.28 + t * 0.17, 0.79 + t * 0.21, 0), { c: BLACK, coat: 0 });
  }
  HD(bx(0.135, 0.012, 0.09, 0.56, 0.9, 0), { c: LEATHER, coat: 0 });   // 굴레
  // 꼬리
  P.push([limb(V(-0.39, 0.7, 0), V(-0.5, 0.36, 0), 0.03, 0.012, 6), { c: BLACK }]);
  // 다리 넷: 앞왼5 앞오6 뒤왼7 뒤오8
  let j = 5;
  for (const [lx, back] of [[0.24, 0], [-0.26, 1]]) for (const s of [-1, 1]) {
    const o = { j, px: lx, py: 0.56 };
    const kx = lx + (back ? -0.035 : 0.015);
    H(limb(V(lx, 0.58, s * 0.075), V(kx, 0.3, s * 0.078), back ? 0.066 : 0.052, 0.03, 7), o);
    H(limb(V(kx, 0.31, s * 0.078), V(lx + 0.0, 0.06, s * 0.078), 0.028, 0.02, 6), o);
    P.push([cyl(0.024, 0.034, 0.05, 7, lx + 0.008, 0.025, s * 0.078), { c: BLACK, ...o }]);
    j++;
  }
  // 마갑·안장깔개 (세력색)
  P.push([ell(0.17, 0.152, 0.142, -0.02, 0.632, 0, 12, 6, Math.PI * 0.62), { c: CLOTH, t: 1 }]);
  P.push([cyl(0.128, 0.15, 0.13, 10, 0.27, 0.6, 0, true), { c: LEATHER, m: 0.35, t: 0.35 }]);
  P.push([bx(0.17, 0.05, 0.13, -0.02, 0.79, 0), { c: LEATHER }]);
  P.push([bx(0.03, 0.09, 0.12, -0.11, 0.82, 0), { c: LEATHER }]);
  // 기수
  for (const p of upperBody(0.36, 0x9a9ca0)) P.push(p);
  for (const s of [-1, 1]) {
    P.push([limb(V(0.0, 0.8, s * 0.07), V(0.1, 0.64, s * 0.165), 0.05, 0.04), { c: TROUSER }]);
    P.push([limb(V(0.1, 0.65, s * 0.165), V(0.045, 0.45, s * 0.17), 0.038, 0.03), { c: LEATHER, m: 0.2 }]);
    P.push([ell(0.06, 0.026, 0.03, 0.07, 0.43, s * 0.17, 7, 5), { c: BLACK }]);
  }
  P.push([limb(V(0, 1.115, -0.15), V(0.05, 0.98, -0.18), 0.036, 0.032), { c: CLOTH, t: 1 }]);   // 고삐 쥔 팔
  P.push([limb(V(0.05, 0.98, -0.18), V(0.19, 0.94, -0.06), 0.03, 0.025), { c: LEATHER }]);
  P.push([ell(0.026, 0.026, 0.026, 0.195, 0.94, -0.055, 6, 5), { c: SKIN }]);
  const R = (c, e) => Object.assign({ c, j: 10, py: 1.1 }, e);
  P.push([limb(V(0, 1.115, 0.15), V(-0.02, 0.98, 0.19), 0.036, 0.032), R(CLOTH, { t: 1 })]);
  P.push([limb(V(-0.02, 0.98, 0.19), V(0.09, 0.97, 0.2), 0.03, 0.026), R(LEATHER)]);
  P.push([ell(0.027, 0.027, 0.027, 0.1, 0.97, 0.2, 6, 5), R(SKIN)]);
  P.push([limb(V(-0.16, 0.43, 0.2), V(0.46, 1.73, 0.2), 0.0105, 0.0105, 6), R(WOOD)]);          // 비스듬히 든 장창
  const tip = new THREE.ConeGeometry(0.026, 0.16, 4); tip.scale(1, 1, 0.45);
  tip.rotateZ(-Math.atan2(0.62, 1.3)); tip.translate(0.49, 1.8, 0.2);
  P.push([tip, R(0xd5d8da, { m: 1 })]);
  P.push([ell(0.026, 0.045, 0.026, 0.44, 1.68, 0.2, 6, 5), R(PLUME, { t: 0.3 })]);
  // 등 뒤로 흐르는 전포
  const cape = new THREE.CylinderGeometry(0.13, 0.2, 0.36, 7, 2, true, Math.PI * 1.22, Math.PI * 0.56);
  cape.translate(-0.02, 0.96, 0); P.push([cape, { c: CLOTH, t: 1 }]);
  return merge(P);
}

// --- 원경용 저폴리 (같은 속성, 같은 셰이더) -------------------------------------
// --- 초소형: 한 명이 화면에서 몇 픽셀일 때. 1만 명을 그려도 가볍다 (20면 안팎) ----
function spike(w, h, d, x, y, z) {         // 밑면 없는 사각뿔대 대신 쓰는 사각뿔
  const g = new THREE.ConeGeometry(0.7071, h, 4, 1, true).rotateY(Math.PI / 4);
  g.scale(w, 1, d); g.translate(x, y + h / 2, z); return g;
}
function mini(type) {
  if (type === "cavalry") return merge([
    [spike(0.95, 0.75, 0.3, 0, 0.12, 0), { c: 0xffffff, coat: 1 }],
    [spike(0.16, 0.45, 0.14, 0.46, 0.62, 0), { c: 0xffffff, coat: 1 }],
    [spike(0.3, 0.8, 0.36, -0.02, 0.68, 0), { c: CLOTH, t: 1 }],
    [spike(0.14, 0.2, 0.16, 0, 1.2, 0), { c: IRON, m: 0.6 }],
    [spike(0.05, 1.35, 0.05, 0.1, 0.55, 0.2), { c: WOOD, j: 10, py: 1.1 }],
  ]);
  const P = [
    [spike(0.34, 0.95, 0.4, 0, 0, 0), { c: CLOTH, t: 1 }],
    [spike(0.2, 0.26, 0.22, 0, 0.78, 0), { c: IRON, m: 0.6 }],
  ];
  if (type === "infantry") {
    P.push([spike(0.07, 0.55, 0.3, 0.15, 0.25, -0.08), { c: 0xb09a80, t: 0.88 }]);
    P.push([spike(0.05, 1.5, 0.05, 0.12, 0, 0.18), { c: WOOD, j: 4, py: 0.76 }]);
  } else P.push([spike(0.05, 0.75, type === "archer" ? 0.05 : 0.4, 0.24, 0.35, -0.05), { c: WOOD, j: 11, py: 0.76 }]);
  return merge(P);
}
// 대열 사이사이에 꽂힌 작은 부대기
function pennantGeo() {
  return merge([
    [cyl(0.02, 0.03, 3.0, 4, 0, 1.5, 0), { c: WOOD }],
    [bx(0.02, 0.95, 0.62, 0, 2.45, 0.33), { c: 0xffffff, t: 1 }],
    [bx(0.026, 0.1, 0.62, 0, 2.93, 0.33), { c: 0xe2c065 }],
  ]);
}

function infantryLow() {
  return merge([
    [cyl(0.09, 0.13, 0.42, 5, 0, 0.36, 0), { c: 0x8a7a6c, t: 0.9 }],
    [cyl(0.12, 0.1, 0.3, 5, 0, 0.66, 0), { c: 0x6a6460, m: 0.4, t: 0.35 }],
    [cyl(0.03, 0.08, 0.2, 5, 0, 0.92, 0), { c: IRON, m: 0.7 }],
    [bx(0.03, 0.4, 0.22, 0.17, 0.53, -0.1), { c: 0x9c8468, t: 0.85 }],
    [bx(0.022, 1.45, 0.022, 0.12, 0.75, 0.17), { c: WOOD, j: 4, py: 0.76 }],
  ]);
}
function cavalryLow() {
  return merge([
    [bx(0.8, 0.27, 0.24, 0, 0.62, 0), { c: 0xffffff, coat: 1 }],
    [bx(0.16, 0.4, 0.1, 0.44, 0.83, 0), { c: 0xffffff, coat: 1 }],
    [bx(0.07, 0.5, 0.2, 0.25, 0.25, 0), { c: 0xffffff, coat: 1 }],
    [bx(0.07, 0.5, 0.2, -0.27, 0.25, 0), { c: 0xffffff, coat: 1 }],
    [cyl(0.12, 0.15, 0.44, 5, 0, 0.98, 0), { c: CLOTH, t: 1 }],
    [cyl(0.03, 0.08, 0.2, 5, 0, 1.28, 0), { c: IRON, m: 0.7 }],
    [limb(V(-0.16, 0.43, 0.2), V(0.49, 1.8, 0.2), 0.014, 0.014, 3), { c: WOOD, j: 10, py: 1.1 }],
  ]);
}

// --- 병사 재질: 부대마다 하나 (세력색·동작 유니폼), 셰이더 프로그램은 공유 ------
const uTime = { value: 0 };
const VERT_DECL = `
attribute vec3 aCol; attribute vec4 aMat; attribute vec2 aPiv;
uniform float uTime, uMarch, uFight, uPhase, uShoot, uDraw, uCav, uH; uniform vec2 uFoe; uniform vec3 uTint;
varying vec3 vCol; varying float vMetal;
float sHash(vec2 p){ return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }
`;
const VERT_POSE = `
float iH = 0.5;
#ifdef USE_INSTANCING
  // 개인차(0~1)는 키 차이에 실려 온다 — 움직여도, 모델 단계가 바뀌어도 그대로다.
  iH = clamp((length(instanceMatrix[0].xyz) / uH - 0.92) / 0.16, 0.0, 1.0);
#endif
// 이 병사가 지금 걷는 정도 — 선 사람은 서 있고 걷는 사람만 발을 놀린다.
float mch = uMarch;
#ifdef USE_INSTANCING
  mch = clamp(instanceMatrix[1].w * 1e6, 0.0, 1.0);
#endif
float jn = aMat.w;
float ph = uPhase + iH * 1.4;   // 실제 이동 거리로 도는 걸음 위상 — 발이 미끄러지지 않는다
float ft = uTime * (3.2 + iH * 2.0) + iH * 6.283;
// 앞줄(적 쪽)은 창을 내지르고, 뒷줄은 창을 세운 채 밀며 기다린다.
float front = 1.0;
#ifdef USE_INSTANCING
  front = clamp(instanceMatrix[0].w * 1e6, 0.0, 1.0);      // 이 병사가 적과 맞닿은 정도 (군집 물리가 정한다)
#endif
float act = uFight * front;
// 두 가지 공격: 찌르기 / 치켜들었다 내려치기. 사이사이 막고 휘청인다.
float hit = pow(max(0.0, sin(ft)), 3.0) * act;
float chop = step(0.55, fract(iH * 5.7)) * (1.0 - uCav), cyc = fract(ft / 6.2832);
float wind = smoothstep(0.02, 0.42, cyc) * (1.0 - smoothstep(0.46, 0.56, cyc)) * chop * act;
float reel = pow(max(0.0, sin(uTime * 0.9 + iH * 57.0)), 10.0) * act;
// 활: 1.7초 주기로 당겼다(0→1) 놓는다. 대열이 거의 함께 쏜다.
float dr = fract(uDraw + iH * 0.16);
float drawn = smoothstep(0.1, 0.62, dr) * (1.0 - smoothstep(0.70, 0.74, dr)) * uShoot;
float ja = 0.0;
if (jn > 0.5 && jn < 1.5) ja = sin(ph) * 0.55 * mch - 0.22 * uFight;
else if (jn < 2.5 && jn > 1.5) ja = -sin(ph) * 0.55 * mch + 0.3 * uFight;
else if (jn < 3.5 && jn > 2.5) ja = -sin(ph) * 0.10 * mch + 0.12 * uFight;
else if (jn < 4.5 && jn > 3.5) ja = sin(ph) * 0.06 * mch - (1.15 + 0.2 * hit - 1.05 * wind) * act;
else if (jn < 5.5 && jn > 4.5) ja = sin(ph) * 0.62 * mch + hit * 0.5;
else if (jn < 6.5 && jn > 5.5) ja = sin(ph + 0.9) * 0.62 * mch + hit * 0.35;
else if (jn < 7.5 && jn > 6.5) ja = -sin(ph) * 0.55 * mch;
else if (jn < 8.5 && jn > 7.5) ja = -sin(ph + 0.9) * 0.55 * mch;
else if (jn < 9.5 && jn > 8.5) ja = sin(ph + 1.2) * 0.08 * mch + sin(uTime * 0.9 + iH * 20.0) * 0.05;
else if (jn < 10.5 && jn > 9.5) ja = -(0.75 + 0.15 * hit - 0.9 * wind) * act;
else if (jn < 11.5 && jn > 10.5) ja = -0.95 * (1.0 - uShoot) + uShoot * 0.22 + sin(ph) * 0.1 * mch;
else if (jn > 11.5) ja = -0.75 * (1.0 - uShoot) + uShoot * 0.12;
float jc = cos(ja), js = sin(ja);
mat2 jr = mat2(jc, js, -js, jc);
`;
function patchSoldier(shader, u, depth) {
  Object.assign(shader.uniforms, u, { uTime });
  shader.vertexShader = VERT_DECL + shader.vertexShader
    .replace("#include <beginnormal_vertex>", VERT_POSE + `
      #include <beginnormal_vertex>
      objectNormal.xy = jr * objectNormal.xy;`)
    .replace("#include <begin_vertex>", (depth ? VERT_POSE : "") + `
      #include <begin_vertex>
      transformed.xy = jr * (transformed.xy - aPiv) + aPiv;
      if ((jn > 3.5 && jn < 4.5) || (jn > 9.5 && jn < 10.5)) transformed.x += hit * 0.26;
      if (jn > 11.5) transformed.x += (1.0 - drawn) * 0.17 * uShoot;
      // 파고들었다 물러서는 발놀림
      transformed.x += hit * 0.12 + sin(uTime * 1.3 + iH * 40.0) * 0.09 * act - reel * 0.16;
      if (uCav < 0.5) { float le = -0.20 * hit + 0.14 * wind + 0.24 * reel; float lc = cos(le), lz = sin(le); transformed.xy = vec2(lc * transformed.x - lz * transformed.y, lz * transformed.x + lc * transformed.y); }
      transformed.z += sin(uTime * 0.9 + iH * 71.0) * 0.07 * act;
      // 군마는 앞발을 들고 치받는다
      if (uCav > 0.5) { float ra = pow(max(0.0, sin(ft * 0.6 + 1.0)), 6.0) * 0.38 * act; float rc = cos(ra), rs = sin(ra);
        vec2 rp = transformed.xy - vec2(-0.26, 0.05); transformed.xy = vec2(rc * rp.x - rs * rp.y, rs * rp.x + rc * rp.y) + vec2(-0.26, 0.05); }
      transformed.y += abs(sin(ph)) * 0.022 * mch;
      ` + (depth ? "" : `
      vec3 coat = iH < 0.3 ? vec3(0.13, 0.055, 0.025) : iH < 0.55 ? vec3(0.05, 0.028, 0.018)
        : iH < 0.75 ? vec3(0.24, 0.13, 0.06) : iH < 0.9 ? vec3(0.018, 0.016, 0.015) : vec3(0.42, 0.40, 0.37);
      vec3 bc = mix(aCol, aCol * coat, aMat.z);
      vCol = mix(bc, bc * uTint, aMat.x) * (0.82 + 0.36 * fract(iH * 7.13));
      vMetal = aMat.y;
      #ifdef USE_INSTANCING
      { // 멀리서는 앞모습(갑옷)에도 세력색이 배어 어느 편인지 한눈에 보인다
        float farK = smoothstep(5.0, 13.0, distance(cameraPosition, (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz));
        vCol = mix(vCol, uTint * (0.5 + 0.9 * dot(bc, vec3(0.3, 0.55, 0.15))), farK * 0.65 * (1.0 - aMat.x)); vMetal *= 1.0 - farK * 0.8; }
      #endif`));
}
function soldierMaterial(colorHex) {
  const tint = new THREE.Color(colorHex);
  const u = { uTint: { value: tint }, uMarch: { value: 0 }, uFight: { value: 0 }, uPhase: { value: 0 },
    uShoot: { value: 0 }, uDraw: { value: 0 }, uCav: { value: 0 }, uH: { value: 1 }, uFoe: { value: new THREE.Vector2(1, 0) } };
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.9, metalness: 0, side: THREE.DoubleSide });
  m.onBeforeCompile = (sh) => {
    patchSoldier(sh, u, false);
    sh.fragmentShader = "varying vec3 vCol; varying float vMetal;\n" + sh.fragmentShader
      .replace("#include <color_fragment>", "diffuseColor.rgb *= vCol;")
      .replace("#include <roughnessmap_fragment>", "float roughnessFactor = mix(0.92, 0.36, vMetal);")
      .replace("#include <metalnessmap_fragment>", "float metalnessFactor = vMetal * 0.75;");
  };
  m.customProgramCacheKey = () => "sam-soldier";
  const d = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, side: THREE.DoubleSide });
  d.onBeforeCompile = (sh) => patchSoldier(sh, u, true);
  d.customProgramCacheKey = () => "sam-soldier-depth";
  return { mat: m, depth: d, u, dispose() { m.dispose(); d.dispose(); } };
}

// --- 군기: 바람에 나부끼는 천 + 성씨 -------------------------------------------
const bannerTexCache = new Map();
function bannerTexture(colorHex, glyph) {
  const key = colorHex + glyph;
  if (bannerTexCache.has(key)) return bannerTexCache.get(key);
  const c = document.createElement("canvas"); c.width = 128; c.height = 192;
  const x = c.getContext("2d");
  const base = "#" + colorHex.toString(16).padStart(6, "0");
  x.fillStyle = base; x.fillRect(0, 0, 128, 192);
  const g = x.createLinearGradient(0, 0, 128, 0);
  g.addColorStop(0, "rgba(0,0,0,.35)"); g.addColorStop(0.3, "rgba(255,255,255,.08)"); g.addColorStop(1, "rgba(0,0,0,.22)");
  x.fillStyle = g; x.fillRect(0, 0, 128, 192);
  x.strokeStyle = "#e2c065"; x.lineWidth = 7; x.strokeRect(9, 9, 110, 174);
  x.fillStyle = "#f6ecd2"; x.beginPath(); x.arc(64, 92, 44, 0, 7); x.fill();
  x.fillStyle = "#1a120b"; x.font = "900 62px 'Noto Serif KR','Batang',serif";
  x.textAlign = "center"; x.textBaseline = "middle"; x.fillText(glyph, 64, 95);
  const t = new THREE.CanvasTexture(c); t.encoding = THREE.sRGBEncoding; t.anisotropy = 4;
  bannerTexCache.set(key, t); return t;
}
function bannerMesh(colorHex, glyph, w, h) {
  const geo = new THREE.PlaneGeometry(w, h, 8, 4); geo.translate(-w / 2, 0, 0);
  const mat = new THREE.MeshStandardMaterial({ map: bannerTexture(colorHex, glyph), side: THREE.DoubleSide, roughness: 0.95 });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.vertexShader = "uniform float uTime;\n" + sh.vertexShader.replace("#include <begin_vertex>", `
      #include <begin_vertex>
      float bk = -position.x;
      transformed.z += sin(bk * 6.0 - uTime * 5.0) * 0.12 * bk;
      transformed.y -= bk * bk * 0.10;`);
  };
  mat.customProgramCacheKey = () => "sam-banner";
  return new THREE.Mesh(geo, mat);
}

// --- 나무 ---------------------------------------------------------------------
function jitter(g, k, seed) {
  // 같은 자리의 정점은 같은 만큼 움직여야 면이 찢어지지 않는다 → 좌표 해시.
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const h = (a) => { const s = Math.sin(Math.round(x * 90) * 12.9 + Math.round(y * 90) * 78.2 + Math.round(z * 90) * 37.7 + a + seed) * 43758.5; return s - Math.floor(s) - 0.5; };
    p.setXYZ(i, x + h(1) * k, y + h(2) * k, z + h(3) * k);
  }
  const o = g.index ? g.toNonIndexed() : g; o.computeVertexNormals(); return o;
}
function treeMerge(parts) {
  const g = merge(parts.map(([g, c]) => [g, { c }]));
  g.setAttribute("color", g.attributes.aCol);
  for (const k of ["aCol", "aMat", "aPiv"]) g.deleteAttribute(k);
  return g;
}
function pineGeo(detail, nt) {
  const seg = detail ? 9 : 5, P = [[cyl(0.03, 0.06, 0.6, 5, 0, 0.3, 0), 0x4a3524]];
  const tiers = nt || (detail ? 5 : 2);
  for (let i = 0; i < tiers; i++) {
    const t = i / tiers, r = 0.44 * (1 - t * 0.78), h = detail ? 0.5 : 0.95;
    const c = new THREE.ConeGeometry(r, h, seg); c.translate(0, 0.52 + t * 1.25 + h * 0.2, 0);
    P.push([detail ? jitter(c, 0.09, i * 7) : c, i % 2 ? 0x3c5230 : 0x33482b]);
  }
  return treeMerge(P);
}
function broadGeo() {
  const P = [[cyl(0.035, 0.06, 0.6, 6, 0, 0.3, 0), 0x574331]];
  const blobs = [[0, 1.0, 0, 0.36], [0.24, 0.82, 0.08, 0.26], [-0.2, 0.86, 0.16, 0.27], [-0.04, 0.8, -0.25, 0.26]];
  blobs.forEach(([x, y, z, r], i) => {
    const g = new THREE.IcosahedronGeometry(r, 1); g.scale(1, 0.85, 1); g.translate(x, y, z);
    const jg = jitter(g, 0.1, i * 13), jp = jg.attributes.position, jn = jg.attributes.normal;
    for (let k = 0; k < jp.count; k++) {      // 덩어리 중심에서 퍼지는 법선 → 각진 면이 사라진다
      const n = V(jp.getX(k) - x, (jp.getY(k) - y) * 1.2, jp.getZ(k) - z).normalize();
      jn.setXYZ(k, n.x, n.y, n.z);
    }
    P.push([jg, [0x566a34, 0x4a5e2e, 0x62743a, 0x506432][i]]);
  });
  return treeMerge(P);
}

const GEO = {
  infantry: [infantryGeo(), infantryLow()], cavalry: [cavalryGeo(), cavalryLow()],
  archer: [missileGeo(false), missileLow(false)], crossbow: [missileGeo(true), missileLow(true)],
};
SEG = 0.45;
GEO.infantry.push(infantryGeo()); GEO.cavalry.push(cavalryGeo()); GEO.archer.push(missileGeo(false)); GEO.crossbow.push(missileGeo(true));
SEG = 1;
for (const t in GEO) GEO[t].push(mini(t));
window.SAM3D = {
  uTime,
  unitGeo: (type, near) => (GEO[type] || GEO.infantry)[near ? 0 : 1],
  // 0 초소형 · 1 저폴리 · 2 중간 · 3 정밀
  lodGeo: (type, l) => { const g = GEO[type] || GEO.infantry; return g[[3, 1, 2, 0][l]]; },
  PENNANT: pennantGeo(),
  soldierMaterial, bannerMesh, pineGeo, broadGeo,
};
})();
