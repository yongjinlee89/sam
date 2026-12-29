"use strict";

// === 3D 렌더러 (Three.js) ===================================================
// 컨셉: "먹으로 그린 고지도가 입체 디오라마로 일어선다".
//  - 지형: 2D 렌더러가 구운 수묵 채색 캔버스를 그대로 텍스처로 입힌 높이 메시.
//    산맥은 실제로 솟고, 강은 파여 있고, 북서광 라이팅이 음영을 만든다.
//  - 숲: 포레스트 타일 위 인스턴스 소나무 수만 그루.
//  - 도시: 기와지붕 전각 + 세력기. 부대: 세력색 군세 말뚝 + 전투 발광.
//  - 안개/세력권: 2D 쪽에서 구운 캔버스를 그대로 드레이프(동일 지오메트리).
//  - 라벨·깃발·전투 이펙트·날씨·낙관은 기존 2D 캔버스가 투명 오버레이로 담당.
//    입력(input.js)은 tileToScreen/screenToTile 만 쓰므로, 여기서 투영/레이캐스트
//    버전으로 바꿔치우면 조작 코드는 한 줄도 몰라도 된다.
//
// 폴백: WebGL 불가 시 state.use3D=false 로 두면 기존 2D 경로가 전부 살아 있다.
// HUD 의 [2D/3D] 버튼으로 언제든 전환 가능.

(function () {
const state = window.SAM;
if (!window.THREE) { state.use3D = false; return; }

// --- WebGL 캔버스: 2D 오버레이 캔버스 아래에 깐다 ---------------------------
const overlay = document.getElementById("canvas");
const gl = document.createElement("canvas");
gl.id = "gl";
gl.style.cssText = "position:absolute;inset:0;width:100%;height:100%;pointer-events:none;";
overlay.parentNode.insertBefore(gl, overlay);

let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas: gl, antialias: true, preserveDrawingBuffer: true });
} catch (e) {
  console.warn("WebGL unavailable — staying 2D", e);
  state.use3D = false;
  gl.remove();
  return;
}
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1));

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x171109);
const camera = new THREE.PerspectiveCamera(50, 1, 1, 4000);

// 라이팅: 한지의 따뜻함 + 북서쪽 햇빛 (2D hillshade 와 같은 광원 방향).
scene.add(new THREE.HemisphereLight(0xfff4dc, 0x7a6a50, 0.72));
const sun = new THREE.DirectionalLight(0xffeecb, 0.5);
sun.position.set(-0.6, 1, -0.45);
scene.add(sun);

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);
resize();

// --- 월드 상태 --------------------------------------------------------------
let world = null;   // { key, groundGeo, heights, gw, gh, meshes... }
const armyPool = new Map();   // armyId → Group
const cityPool = new Map();   // cityId → { group, sig }
let fogTex = null, terrTex = null, baseTex = null;
let lastFogVer = -1, lastTerrVer = -1;

// 지형 고도 (타일 단위). 전부 "타일 폭 = 1" 세계 좌표.
const ELEV3D = { peak: 10, mountain: 6.4, hill: 2.2, forest: 0.5, city: 0.25 };
const H_STEP = 2;   // 2타일마다 정점 하나 (900×560 → 451×281 그리드)

function buildHeights(map) {
  const w = map.width, h = map.height;
  const gw = Math.floor(w / H_STEP) + 1, gh = Math.floor(h / H_STEP) + 1;
  let a = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const tx = Math.min(w - 1, gx * H_STEP), ty = Math.min(h - 1, gy * H_STEP);
      const tid = map.tiles[ty * w + tx];
      let e = ELEV3D[tid] || 0;
      if (tid === "river") e = -0.7;
      else if (tid === "deep_river") e = -1.1;
      a[gy * gw + gx] = e;
    }
  }
  // 두 번의 박스 블러 — 뾰족한 타일 기둥이 아니라 이어진 능선이 되게.
  for (let pass = 0; pass < 2; pass++) {
    const b = new Float32Array(gw * gh);
    for (let gy = 0; gy < gh; gy++) {
      for (let gx = 0; gx < gw; gx++) {
        let sum = 0, n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const x2 = gx + dx, y2 = gy + dy;
            if (x2 < 0 || y2 < 0 || x2 >= gw || y2 >= gh) continue;
            sum += a[y2 * gw + x2]; n++;
          }
        }
        b[gy * gw + gx] = sum / n;
      }
    }
    a = b;
  }
  return { heights: a, gw, gh };
}

function heightAt(x, y) {
  if (!world) return 0;
  const { heights, gw, gh } = world;
  const fx = Math.max(0, Math.min(gw - 1.001, x / H_STEP));
  const fy = Math.max(0, Math.min(gh - 1.001, y / H_STEP));
  const x0 = fx | 0, y0 = fy | 0;
  const kx = fx - x0, ky = fy - y0;
  const i = y0 * gw + x0;
  const top = heights[i] * (1 - kx) + heights[i + 1] * kx;
  const bot = heights[i + gw] * (1 - kx) + heights[i + gw + 1] * kx;
  return top * (1 - ky) + bot * ky;
}
state.__heightAt = (x, y) => heightAt(x, y);

// 공유 지오메트리(지형)에 드레이프되는 레이어 메시 생성기.
function drapeMesh(geo, tex, y, order, noDepth) {
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    map: tex, transparent: true, depthWrite: false, depthTest: !noDepth,
  }));
  m.position.y = y;
  m.renderOrder = order;
  return m;
}

function disposeWorld() {
  if (!world) return;
  scene.clear();
  scene.add(new THREE.HemisphereLight(0xfff4dc, 0x7a6a50, 0.72));
  const sun2 = new THREE.DirectionalLight(0xffeecb, 0.5);
  sun2.position.set(-0.6, 1, -0.45);
  scene.add(sun2);
  armyPool.clear();
  cityPool.clear();
  world = null;
}

function buildWorld(v) {
  const map = v.map;
  const w = map.width, h = map.height;
  disposeWorld();

  const { heights, gw, gh } = buildHeights(map);

  // 지형 메시: PlaneGeometry 를 눕히고 정점 높이를 심는다.
  const geo = new THREE.PlaneGeometry(w, h, gw - 1, gh - 1);
  geo.rotateX(-Math.PI / 2);
  geo.translate(w / 2, 0, h / 2);
  const pos = geo.attributes.position;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      pos.setY(gy * gw + gx, heights[gy * gw + gx]);
    }
  }
  pos.needsUpdate = true;
  geo.computeVertexNormals();

  baseTex = new THREE.CanvasTexture(state.__getBaseCanvas(v));
  baseTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const ground = new THREE.Mesh(geo, new THREE.MeshLambertMaterial({ map: baseTex }));
  ground.renderOrder = 0;
  scene.add(ground);

  // 세력권 담채 + 안개(빈 종이) 드레이프 — 2D 쪽 캔버스를 그대로 쓴다.
  terrTex = new THREE.CanvasTexture(state.__getTerrCanvas(v, w, h));
  fogTex = new THREE.CanvasTexture(state.__getFogCanvas(v, w, h));
  scene.add(drapeMesh(geo, terrTex, 0.16, 1));
  scene.add(drapeMesh(geo, fogTex, 0.34, 10, true));
  lastFogVer = -1; lastTerrVer = -1;

  // 숲: 인스턴스 소나무. 타일당 1그루, 해시 오프셋, 상한 45k.
  const forestTiles = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (map.tiles[y * w + x] === "forest") forestTiles.push(x + y * w);
    }
  }
  const step = Math.max(1, Math.ceil(forestTiles.length / 45000));
  const count = Math.ceil(forestTiles.length / step);
  if (count > 0) {
    const tree = new THREE.ConeGeometry(0.42, 1.7, 5);
    tree.translate(0, 0.85, 0);
    const treeMat = new THREE.MeshLambertMaterial({ color: 0x51664c });
    const inst = new THREE.InstancedMesh(tree, treeMat, count);
    const m4 = new THREE.Matrix4();
    const q = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);
    const col = new THREE.Color();
    let i2 = 0;
    for (let k = 0; k < forestTiles.length && i2 < count; k += step, i2++) {
      const idx = forestTiles[k];
      const tx = idx % w, ty = (idx / w) | 0;
      const h1 = ((tx * 73856093 ^ ty * 19349663) >>> 0) / 4294967295;
      const h2 = ((tx * 83492791 ^ ty * 1274126177) >>> 0) / 4294967295;
      const px = tx + 0.5 + (h1 - 0.5) * 0.8;
      const pz = ty + 0.5 + (h2 - 0.5) * 0.8;
      const sc = 0.75 + h1 * 0.7;
      q.setFromAxisAngle(up, h2 * Math.PI);
      m4.compose(new THREE.Vector3(px, heightAt(px, pz) - 0.05, pz), q, new THREE.Vector3(sc, sc * (0.85 + h2 * 0.5), sc));
      inst.setMatrixAt(i2, m4);
      // 짙은 먹/옅은 먹 두 농담.
      inst.setColorAt(i2, col.setHex(h2 < 0.45 ? 0x4a5f48 : 0x6d8160));
    }
    inst.instanceMatrix.needsUpdate = true;
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true;
    inst.renderOrder = 2;
    scene.add(inst);
  }

  world = { key: w + "x" + h, geo, heights, gw, gh, w, h };
}

// --- 도시: 기와지붕 전각 모델 ------------------------------------------------
const ROOF_SLATE = 0x424450;
function cityModel(c) {
  const g = new THREE.Group();
  const cap = !!c.isCapital, minor = !!c.minor;
  const R = cap ? 2.4 : minor ? 1.0 : 1.7;      // 성곽 반경 (타일)
  const fc = new THREE.Color(factionHex(c.ownerId));

  // 성벽 (낮은 사각 띠) + 안마당
  const wallH = cap ? 0.9 : minor ? 0.4 : 0.65;
  const wall = new THREE.Mesh(
    new THREE.BoxGeometry(R * 2, wallH, R * 2),
    new THREE.MeshLambertMaterial({ color: minor ? 0x97856a : 0x7d7260 })
  );
  wall.position.y = wallH / 2;
  g.add(wall);
  const yard = new THREE.Mesh(
    new THREE.BoxGeometry(R * 1.64, wallH, R * 1.64),
    new THREE.MeshLambertMaterial({ color: 0xd6c6a2 })
  );
  yard.position.y = wallH / 2 + 0.02;
  g.add(yard);

  // 중앙 전각: 몸체 + 사각 기와지붕(45° 돌린 사각뿔)
  const bodyH = cap ? 1.1 : 0.7;
  const body = new THREE.Mesh(
    new THREE.BoxGeometry(R * 0.8, bodyH, R * 0.8),
    new THREE.MeshLambertMaterial({ color: 0xbcac8e })
  );
  body.position.y = wallH + bodyH / 2;
  g.add(body);
  const roof = new THREE.Mesh(
    new THREE.ConeGeometry(R * 0.72, bodyH * 0.8, 4),
    new THREE.MeshLambertMaterial({ color: ROOF_SLATE })
  );
  roof.rotation.y = Math.PI / 4;
  roof.position.y = wallH + bodyH + bodyH * 0.4;
  g.add(roof);
  if (cap) {
    const roof2 = new THREE.Mesh(
      new THREE.ConeGeometry(R * 0.5, bodyH * 0.6, 4),
      new THREE.MeshLambertMaterial({ color: fc.clone().lerp(new THREE.Color(0x000000), 0.15) })
    );
    roof2.rotation.y = Math.PI / 4;
    roof2.position.y = wallH + bodyH + bodyH * 0.95;
    g.add(roof2);
  }

  // 깃대 + 세력기
  const poleH = R * 1.5 + bodyH;
  const pole = new THREE.Mesh(
    new THREE.CylinderGeometry(0.05, 0.05, poleH, 5),
    new THREE.MeshLambertMaterial({ color: 0x3a2c1c })
  );
  pole.position.y = poleH / 2 + wallH;
  g.add(pole);
  const flag = new THREE.Mesh(
    new THREE.PlaneGeometry(R * 0.9, R * 0.5),
    new THREE.MeshBasicMaterial({ color: fc, side: THREE.DoubleSide })
  );
  flag.position.set(R * 0.45, poleH + wallH - R * 0.28, 0);
  g.add(flag);
  return g;
}

function factionHex(ownerId) {
  const f = (state.factions || []).find((ff) => ff.id === ownerId);
  if (!f || !f.color) return 0x8a8274;
  return parseInt(f.color.replace("#", ""), 16);
}

function syncCities(v) {
  for (const c of v.cities || []) {
    const sig = (c.ownerId || "") + "|" + (c.isCapital ? 1 : 0);
    let e = cityPool.get(c.id);
    if (e && e.sig !== sig) {
      scene.remove(e.group);
      cityPool.delete(c.id);
      e = null;
    }
    if (!e) {
      const group = cityModel(c);
      group.position.set(c.x + 0.5, heightAt(c.x, c.y), c.y + 0.5);
      group.traverse((o) => { o.renderOrder = 20; });
      scene.add(group);
      cityPool.set(c.id, { group, sig });
    }
  }
}

// --- 부대: 세력색 군세 말뚝 (전투 시 발광) -----------------------------------
function armyModel(a) {
  const g = new THREE.Group();
  const col = factionHex(a.ownerId);
  const puck = new THREE.Mesh(
    new THREE.CylinderGeometry(1, 1.15, 0.5, 14),
    new THREE.MeshLambertMaterial({ color: col })
  );
  puck.position.y = 0.25;
  g.add(puck);
  const core = new THREE.Mesh(
    new THREE.ConeGeometry(0.45, 1.1, 8),
    new THREE.MeshLambertMaterial({ color: new THREE.Color(col).lerp(new THREE.Color(0x111111), 0.35) })
  );
  core.position.y = 0.9;
  g.add(core);
  g.userData = { puck, core, owner: a.ownerId };
  return g;
}

function syncArmies(v) {
  const seen = new Set();
  for (const a of v.armies || []) {
    seen.add(a.id);
    let g = armyPool.get(a.id);
    if (g && g.userData.owner !== a.ownerId) {
      scene.remove(g); armyPool.delete(a.id); g = null;
    }
    if (!g) {
      g = armyModel(a);
      g.traverse((o) => { o.renderOrder = 20; });
      armyPool.set(a.id, g);
      scene.add(g);
    }
    // 이동 보간 (2D 와 동일한 식)
    let hx = a.x, hy = a.y;
    const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat") && a.path && a.path.length > 0;
    if (moving) {
      const next = a.path[0];
      const mp = a.moveProgress || 0;
      hx = a.x + (next.x - a.x) * mp;
      hy = a.y + (next.y - a.y) * mp;
    }
    const r = Math.max(0.55, a.footprint * 0.8);
    g.position.set(hx + 0.5, heightAt(hx, hy), hy + 0.5);
    g.scale.set(r, 1, r);
    // 전투 중: 심지가 달아오른다 (2D 오버레이의 ⚔/연기와 합쳐짐)
    const em = g.userData.core.material.emissive;
    if (a.inCombat) {
      const k = 0.5 + 0.5 * Math.sin(Date.now() / 120);
      em.setRGB(0.55 + 0.3 * k, 0.18, 0.05);
    } else {
      em.setRGB(0, 0, 0);
    }
  }
  for (const [id, g] of armyPool) {
    if (!seen.has(id)) { scene.remove(g); armyPool.delete(id); }
  }
}

// --- 카메라: state.camera {x, y, zoom} 을 3D 로 해석 -------------------------
// zoom(px/tile) 의미를 유지: 화면 세로로 보이는 타일 수 ≈ innerHeight/zoom.
const TILT = 0.92;        // 지면에서 올려본 각 (rad) — RTS 쿼터뷰
function updateCamera(v) {
  const z = Math.max(1.2, state.camera.zoom);
  const dist = Math.max(16, Math.min(900, (window.innerHeight / z) * 1.25));
  const tx = state.camera.x, ty = state.camera.y;
  const hy = heightAt(tx, ty);
  camera.position.set(tx, hy + Math.sin(TILT) * dist, ty + Math.cos(TILT) * dist);
  camera.lookAt(tx, hy, ty);
}

// --- 입력 투영: input.js 가 쓰는 두 함수를 3D 버전으로 교체 ------------------
const _ray = new THREE.Raycaster();
const _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _v3 = new THREE.Vector3();
const flatTileToScreen = state.tileToScreen;
const flatScreenToTile = state.screenToTile;

function tileToScreen3D(tx, ty) {
  _v3.set(tx, heightAt(tx, ty) + 0.3, ty).project(camera);
  return {
    x: (_v3.x * 0.5 + 0.5) * window.innerWidth,
    y: (-_v3.y * 0.5 + 0.5) * window.innerHeight,
  };
}
function screenToTile3D(sx, sy) {
  _ray.setFromCamera({
    x: (sx / window.innerWidth) * 2 - 1,
    y: -(sy / window.innerHeight) * 2 + 1,
  }, camera);
  const hit = _ray.ray.intersectPlane(_plane, new THREE.Vector3());
  if (!hit) return { x: state.camera.x, y: state.camera.y };
  return { x: hit.x, y: hit.z };
}

// --- 모드 전환 ---------------------------------------------------------------
state.setUse3D = function (on) {
  state.use3D = !!on;
  gl.style.display = on ? "" : "none";
  state.tileToScreen = on ? tileToScreen3D : flatTileToScreen;
  state.screenToTile = on ? screenToTile3D : flatScreenToTile;
  const btn = document.getElementById("btnDim");
  if (btn) btn.textContent = on ? "2D" : "3D";
  try { localStorage.setItem("sam.use3d", on ? "1" : "0"); } catch (e) {}
};

// HUD 토글 버튼 (우측 블록 맨 앞에 끼워 넣는다)
(function addToggle() {
  const row = document.querySelector(".hud-block.right");
  if (!row) return;
  const btn = document.createElement("button");
  btn.id = "btnDim";
  btn.className = "ghost";
  btn.title = "2D/3D 전환";
  btn.onclick = () => state.setUse3D(!state.use3D);
  row.insertBefore(btn, row.firstChild);
})();

// --- 렌더 루프 ----------------------------------------------------------------
function frame() {
  requestAnimationFrame(frame);
  renderOnce();
}
function renderOnce() {
  if (!state.use3D) return;
  const v = state.gameView;
  if (!v || !v.map || !v.map.tiles) return;
  if (!world || world.key !== v.map.width + "x" + v.map.height) buildWorld(v);

  // 2D 쪽이 구운 캔버스가 갱신됐으면 GPU 텍스처도 갱신.
  state.__getFogCanvas(v, v.map.width, v.map.height);
  state.__getTerrCanvas(v, v.map.width, v.map.height);
  if (state.__fogVersion !== lastFogVer) { lastFogVer = state.__fogVersion; if (fogTex) fogTex.needsUpdate = true; }
  if (state.__terrVersion !== lastTerrVer) { lastTerrVer = state.__terrVersion; if (terrTex) terrTex.needsUpdate = true; }

  syncCities(v);
  syncArmies(v);
  updateCamera(v);
  renderer.render(scene, camera);
}
// 캡처/테스트용: 한 프레임 강제 렌더.
state.renderFrame3D = renderOnce;

// 새 게임 → 월드 재구축.
state.socket && state.socket.on && state.socket.on("game:start", () => { disposeWorld(); });

// 시작 모드: 저장된 선택 > WebGL 가능하면 3D.
let want3D = true;
try { want3D = localStorage.getItem("sam.use3d") !== "0"; } catch (e) {}
state.setUse3D(want3D);
frame();
})();
