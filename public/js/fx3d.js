"use strict";

// === 전장 연출 ===============================================================
// 흙먼지·불꽃(파티클), 화살 비, 쓰러진 병사. renderer3d.js 가 SAM3D.makeFX 로 만든다.
// 전부 고정 크기 풀이라 전투가 아무리 커져도 메모리와 비용이 늘지 않는다.

(function () {
if (!window.THREE || !window.SAM3D) return;
const THREE = window.THREE, M3 = window.SAM3D;

const MAX_P = 6500, MAX_ARROW = 2600, MAX_BODY = 900;
const K = 0.19;            // 병사 축척 (renderer3d 의 INF_H 와 같은 비율)
const rnd = (a, b) => a + Math.random() * (b - a);

const arrowGeo = (() => {
  // 대 + 촉 + 깃 (길이 0.5, +x 방향)
  const g = [
    new THREE.BoxGeometry(0.46, 0.03, 0.03),
    new THREE.ConeGeometry(0.035, 0.1, 4).rotateZ(-Math.PI / 2).translate(0.26, 0, 0),
    new THREE.BoxGeometry(0.1, 0.06, 0.008).translate(-0.2, 0, 0),
    new THREE.BoxGeometry(0.1, 0.008, 0.06).translate(-0.2, 0, 0),
  ].map((x) => (x.index ? x.toNonIndexed() : x));
  const cols = [[0.32, 0.2, 0.1], [0.5, 0.5, 0.52], [0.85, 0.82, 0.75], [0.85, 0.82, 0.75]];
  const n = g.reduce((s, x) => s + x.attributes.position.count, 0);
  const p = new Float32Array(n * 3), m = new Float32Array(n * 3), c = new Float32Array(n * 3);
  let o = 0;
  g.forEach((x, k) => {
    const cnt = x.attributes.position.count;
    p.set(x.attributes.position.array, o * 3); m.set(x.attributes.normal.array, o * 3);
    for (let i = o; i < o + cnt; i++) c.set(cols[k], i * 3);
    o += cnt;
  });
  const out = new THREE.BufferGeometry();
  for (let i = 0; i < p.length; i++) p[i] *= 0.6;
  out.setAttribute("position", new THREE.BufferAttribute(p, 3));
  out.setAttribute("normal", new THREE.BufferAttribute(m, 3));
  out.setAttribute("color", new THREE.BufferAttribute(c, 3));
  return out;
})();

M3.makeFX = function (heightAt) {
  const root = new THREE.Group();

  // --- 파티클: 0 흙먼지, 1 불꽃, 2 핏빛 흙, 3 불길, 4 연기 ---
  const P = [];
  for (let i = 0; i < MAX_P; i++) P.push({ life: 0, max: 1, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, size: 1, kind: 0 });
  let pHead = 0;
  const pg = new THREE.BufferGeometry();
  const pPos = new THREE.BufferAttribute(new Float32Array(MAX_P * 3), 3);
  const pDat = new THREE.BufferAttribute(new Float32Array(MAX_P * 3), 3);   // 크기, 불투명도, 종류
  pg.setAttribute("position", pPos); pg.setAttribute("aDat", pDat);
  const pm = new THREE.ShaderMaterial({
    transparent: true, depthWrite: false,
    uniforms: { uScale: { value: 800 } },
    vertexShader: `attribute vec3 aDat; varying float vA; varying float vK; uniform float uScale;
      void main(){ vA = aDat.y; vK = aDat.z; vec4 mv = modelViewMatrix * vec4(position, 1.0);
        gl_Position = projectionMatrix * mv; gl_PointSize = aDat.y <= 0.0 ? 0.0 : min(220.0, aDat.x * uScale / -mv.z); }`,
    fragmentShader: `varying float vA; varying float vK;
      void main(){ vec2 q = gl_PointCoord - 0.5; float r = length(q) * 2.0; if (r > 1.0) discard;
        if (vK < 0.5) { float a = pow(1.0 - r, 1.4) * vA; gl_FragColor = vec4(0.70, 0.60, 0.44, a); }
        else if (vK < 1.5) { float a = pow(1.0 - r, 2.0) * vA; gl_FragColor = vec4(1.0, 0.86, 0.5, a); }
        else if (vK < 2.5) { float a = (1.0 - r) * vA; gl_FragColor = vec4(0.32, 0.07, 0.04, a); }
        else if (vK < 3.5) { float up = 1.0 - gl_PointCoord.y; float wd = mix(0.34, 0.03, pow(up, 0.8)); float a = smoothstep(wd, wd * 0.15, abs(q.x + 0.05 * sin(up * 9.0 + vA * 14.0))) * smoothstep(0.0, 0.18, up) * smoothstep(1.0, 0.55, up);
          vec3 c = mix(vec3(0.85, 0.13, 0.01), vec3(1.0, 0.74, 0.22), clamp(a * 1.2 - up * 0.75, 0.0, 1.0)); gl_FragColor = vec4(c, a * min(1.0, vA * 2.0)); }
        else { float a = pow(1.0 - r, 1.2) * vA; gl_FragColor = vec4(0.17, 0.155, 0.15, a); } }`,
  });
  const points = new THREE.Points(pg, pm);
  points.frustumCulled = false; points.renderOrder = 25;
  root.add(points);
  function emit(kind, x, y, z, vx, vy, vz, size, life) {
    const p = P[pHead]; pHead = (pHead + 1) % MAX_P;
    p.kind = kind; p.x = x; p.y = y; p.z = z; p.vx = vx; p.vy = vy; p.vz = vz; p.size = size; p.life = p.max = life;
  }

  // --- 화살 ---
  const arrows = [];
  for (let i = 0; i < MAX_ARROW; i++) arrows.push({ t: -1, T: 1, stick: 0 });
  let aHead = 0;
  const aInst = new THREE.InstancedMesh(arrowGeo, new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.8 }), MAX_ARROW);
  aInst.frustumCulled = false; aInst.castShadow = true; aInst.renderOrder = 21;
  root.add(aInst);
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), q2 = new THREE.Quaternion(), v = new THREE.Vector3(), v2 = new THREE.Vector3(), one = new THREE.Vector3(1, 1, 1);
  const X = new THREE.Vector3(1, 0, 0), Y = new THREE.Vector3(0, 1, 0), Z = new THREE.Vector3(0, 0, 1);
  const ZERO = new THREE.Matrix4().makeScale(0, 0, 0);
  for (let i = 0; i < MAX_ARROW; i++) aInst.setMatrixAt(i, ZERO);

  // --- 쓰러진 병사: 세력·병종별 고리 버퍼 ---
  const bodies = new Map();
  function bodyPool(hex, type) {
    const key = hex + type;
    let b = bodies.get(key);
    if (b) return b;
    const sm = M3.soldierMaterial(hex);
    const inst = new THREE.InstancedMesh(M3.lodGeo(type, 1), sm.mat, MAX_BODY);
    sm.u.uH.value = type === "cavalry" ? 0.14 : 0.15;
    inst.frustumCulled = false; inst.receiveShadow = true; inst.renderOrder = 18;
    for (let i = 0; i < MAX_BODY; i++) inst.setMatrixAt(i, ZERO);
    b = { inst, sm, type, head: 0, list: [] };
    for (let i = 0; i < MAX_BODY; i++) b.list.push({ life: 0 });
    bodies.set(key, b); root.add(inst);
    return b;
  }

  return {
    root,
    dust(x, z, n, spread, size) {
      for (let i = 0; i < n; i++) {
        const px = x + rnd(-spread, spread), pz = z + rnd(-spread, spread);
        emit(0, px, heightAt(px, pz) + 0.1, pz, rnd(-0.25, 0.25), rnd(0.12, 0.45), rnd(-0.25, 0.25), size * rnd(0.6, 1.3), rnd(1.1, 2.4));
      }
    },
    spark(x, z, n) {
      for (let i = 0; i < n; i++) emit(1, x + rnd(-0.12, 0.12), heightAt(x, z) + rnd(0.08, 0.16), z + rnd(-0.12, 0.12),
        rnd(-0.5, 0.5), rnd(0.2, 0.8), rnd(-0.5, 0.5), rnd(0.018, 0.04), rnd(0.12, 0.3));
    },
    // 타는 땅 한 칸: 넘실대는 불길과, 바람에 쓸려 가는 연기
    flame(x, z, wx, wz, size) {
      const px = x + rnd(-0.5, 0.5), pz = z + rnd(-0.5, 0.5);
      emit(3, px, heightAt(px, pz) + 0.1 * size, pz, wx * 0.45 + rnd(-0.08, 0.08), rnd(0.15, 0.6) * size, wz * 0.45 + rnd(-0.08, 0.08), size * rnd(0.55, 1.25), rnd(0.35, 0.85));
    },
    smoke(x, z, wx, wz, size) {
      const px = x + rnd(-0.4, 0.4), pz = z + rnd(-0.4, 0.4);
      emit(4, px, heightAt(px, pz) + 0.6 * size, pz, wx + rnd(-0.12, 0.12), rnd(0.35, 0.7), wz + rnd(-0.12, 0.12), size * rnd(0.9, 1.6), rnd(2.6, 5));
    },
    hit(x, z) {
      for (let i = 0; i < 2; i++) emit(2, x, heightAt(x, z) + 0.09, z, rnd(-0.2, 0.2), rnd(0.1, 0.4), rnd(-0.2, 0.2), rnd(0.02, 0.05), rnd(0.2, 0.4));
    },
    // 한 발. lob: 곡사 높이(타일), 0 에 가까우면 직사.
    arrow(x0, z0, x1, z1, lob, delay, slow) {
      const a = arrows[aHead]; aHead = (aHead + 1) % MAX_ARROW;
      const D = Math.hypot(x1 - x0, z1 - z0);
      a.x0 = x0; a.z0 = z0; a.y0 = heightAt(x0, z0) + 0.6 * K; a.x1 = x1; a.z1 = z1; a.y1 = heightAt(x1, z1) + 0.02;
      a.lob = lob; a.T = (lob > 0.8 ? 0.55 + D * 0.085 : 0.16 + D * 0.045) * (slow || 1);      // 서버의 비행 시간과 같다
      a.t = -delay; a.stick = rnd(3, 7); a.on = true; a.landed = false;
    },
    fallen(hex, type, x, z, yaw) {
      const b = bodyPool(hex, type), i = b.head; b.head = (b.head + 1) % MAX_BODY;
      const s = b.list[i]; s.life = s.max = rnd(50, 80); s.sc = (type === "cavalry" ? 0.14 : 0.15) * rnd(0.93, 1.07); s.x = x; s.z = z; s.yaw = yaw + rnd(-0.9, 0.9);
      s.roll = (Math.random() < 0.5 ? 1 : -1) * rnd(1.35, 1.6); s.t = 0; s.cav = type === "cavalry"; s.fwd = !s.cav && Math.random() < 0.5; s.i = i;
      this.hit(x, z);
    },
    update(dt, pxScale, close) {
      for (const [k, b] of bodies) { const g = M3.lodGeo(b.type, close ? 2 : 1); if (b.inst.geometry !== g) b.inst.geometry = g; }
      pm.uniforms.uScale.value = pxScale;
      for (let i = 0; i < MAX_P; i++) {
        const p = P[i];
        if (p.life > 0) {
          p.life -= dt;
          p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
          if (p.kind > 2) p.vy *= 1 - dt * 0.25; else if (p.kind) p.vy -= 5 * dt; else { p.vx *= 1 - dt * 0.8; p.vz *= 1 - dt * 0.8; }
        }
        const k = Math.max(0, p.life / p.max);
        pPos.setXYZ(i, p.x, p.y, p.z);
        const sz = p.kind === 0 ? p.size * (1.7 - k * 0.9) : p.kind === 3 ? p.size * (0.45 + 0.55 * k) : p.kind === 4 ? p.size * (2.6 - 1.8 * k) : p.size;
        const al = p.life <= 0 ? 0 : p.kind === 0 ? 0.34 * Math.min(1, (1 - k) * 6) * k : p.kind === 1 || p.kind === 3 ? k : p.kind === 4 ? 0.42 * Math.min(1, (1 - k) * 5) * k : 0.8 * k;
        pDat.setXYZ(i, sz, al, p.kind);
      }
      pPos.needsUpdate = pDat.needsUpdate = true;

      for (let i = 0; i < MAX_ARROW; i++) {
        const a = arrows[i];
        if (!a.on) continue;
        a.t += dt;
        if (a.t < 0) { aInst.setMatrixAt(i, ZERO); continue; }
        const f = Math.min(1, a.t / a.T);
        if (f >= 1) {
          if (!a.landed) { a.landed = true; if (Math.random() < 0.35) this.dust(a.x1, a.z1, 1, 0.03, 0.12); }
          a.stick -= dt;
          if (a.stick <= 0) { a.on = false; aInst.setMatrixAt(i, ZERO); continue; }
          if (a.done) continue;
        }
        a.done = f >= 1;
        v.set(a.x0 + (a.x1 - a.x0) * f, a.y0 + (a.y1 - a.y0) * f + a.lob * 4 * f * (1 - f), a.z0 + (a.z1 - a.z0) * f);
        v2.set(a.x1 - a.x0, a.y1 - a.y0 + a.lob * 4 * (1 - 2 * f), a.z1 - a.z0).normalize();
        aInst.setMatrixAt(i, m4.compose(v, q.setFromUnitVectors(X, v2), one));
      }
      aInst.instanceMatrix.needsUpdate = true;

      for (const b of bodies.values()) {
        let dirty = false;
        for (const s of b.list) {
          if (s.life <= 0) continue;
          s.life -= dt; s.t += dt;
          if (s.life <= 0) { b.inst.setMatrixAt(s.i, ZERO); dirty = true; continue; }
          if (s.t > 0.8 && s.life > 4) { if (s.still) continue; s.still = true; } else s.still = false;
          const fall = Math.min(1, s.t / 0.55), e = fall * fall, sink = s.life < 4 ? (4 - s.life) * 0.03 : 0;
          q.setFromAxisAngle(Y, s.yaw).multiply(q2.setFromAxisAngle(s.fwd ? Z : X, s.roll * e));
          const sc = s.sc;
          b.inst.setMatrixAt(s.i, m4.compose(v.set(s.x, heightAt(s.x, s.z) + 0.02 * e - sink, s.z), q, v2.set(sc, sc, sc)));
          dirty = true;
        }
        if (dirty) b.inst.instanceMatrix.needsUpdate = true;
      }
    },
    clear() {
      for (const p of P) p.life = 0;
      for (let i = 0; i < MAX_ARROW; i++) { arrows[i].on = false; aInst.setMatrixAt(i, ZERO); }
      for (const b of bodies.values()) { root.remove(b.inst); b.inst.dispose(); b.sm.dispose(); }
      bodies.clear();
    },
  };
};
})();
