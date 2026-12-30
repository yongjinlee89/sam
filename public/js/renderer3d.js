"use strict";

// === 3D 렌더러 (Three.js) ===================================================
// 컨셉: "먹으로 그린 고지도가 입체 디오라마로 일어선다".
//  - 지형: 2D 렌더러가 구운 수묵 채색 캔버스를 그대로 텍스처로 입힌 높이 메시.
//  - 숲: 포레스트 타일 위 인스턴스 소나무 수만 그루. 강: 반투명 수면.
//  - 도시: 성벽·망루·성문·기와지붕 전각 + 세력기.
//  - 부대: 병사 인스턴스 군집. 병력 규모 = 병사 수(볼륨), 진형 = 대열 모양,
//    facing = 대열 방향. 장사진은 길고 가는 종대, 학익진은 초승달, 방원진은
//    동심원, 어린진은 쐐기로 실제로 그려진다.
//  - 안개/세력권: 2D 쪽에서 구운 캔버스를 그대로 드레이프(동일 지오메트리).
//  - 라벨·깃발·전투 이펙트·날씨·낙관은 기존 2D 캔버스가 투명 오버레이로 담당.
//
// 좌표 규약: 타일 (x, y) 의 중심 = 월드 (x+0.5, y+0.5). 텍스처에서 타일 x 는
// [x, x+1] 을 덮으므로, 모델·라벨 투영·클릭 판정 전부 +0.5 중심 기준으로 통일한다.
//
// 폴백: WebGL 불가 시 state.use3D=false 로 두면 기존 2D 경로가 전부 살아 있다.

(function () {
const state = window.SAM;
if (!window.THREE || !window.SAM3D) { state.use3D = false; return; }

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
// 실사 톤: 선형 조명 → 필름 톤매핑 → sRGB, 태양 그림자.
renderer.outputEncoding = THREE.sRGBEncoding;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
const M3 = window.SAM3D;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x171109);
const camera = new THREE.PerspectiveCamera(50, 1, 0.5, 4000);

// 하늘 반사광: 갑옷·창날의 금속 광택은 비칠 환경이 있어야 산다.
(function makeEnv() {
  const env = new THREE.Scene();
  const sky = new THREE.Mesh(
    new THREE.SphereGeometry(50, 24, 12),
    new THREE.ShaderMaterial({
      side: THREE.BackSide,
      vertexShader: "varying vec3 d; void main(){ d = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position,1.0); }",
      fragmentShader: `varying vec3 d; void main(){
        vec3 n = normalize(d);
        vec3 c = n.y > 0.0 ? mix(vec3(0.85,0.80,0.70), vec3(0.28,0.42,0.68), pow(n.y, 0.55)) : mix(vec3(0.42,0.36,0.26), vec3(0.12,0.10,0.07), -n.y);
        c += vec3(9.0,7.6,5.4) * pow(max(0.0, dot(n, normalize(vec3(-0.6,0.8,-0.45)))), 90.0);
        gl_FragColor = vec4(c, 1.0); }`,
    }));
  env.add(sky);
  const pm = new THREE.PMREMGenerator(renderer);
  scene.environment = pm.fromScene(env, 0.02).texture;
  pm.dispose();
})();

// 라이팅: 오후의 낮은 해(북서) + 하늘빛. 그림자 절두체는 매 프레임 카메라 시선점을
// 따라다닌다 (updateSun) — 지도 전체를 덮으면 그림자가 뭉개진다.
let sun = null;
function addLights() {
  scene.add(new THREE.HemisphereLight(0xcfdcf2, 0x6b5a3c, 0.42));
  sun = new THREE.DirectionalLight(0xffe2b4, 2.3);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.bias = -0.0006;
  sun.shadow.normalBias = 0.03;
  scene.add(sun);
  scene.add(sun.target);
}
addLights();
function updateSun(tx, hy, ty, dist) {
  const ext = Math.max(9, Math.min(130, dist * 0.95));
  // 텍셀 단위로 스냅 — 카메라를 움직일 때 그림자 가장자리가 자글거리지 않게.
  const st = ext * 2 / 2048 * 8;
  const sx = Math.round(tx / st) * st, sz = Math.round(ty / st) * st;
  sun.target.position.set(sx, hy, sz);
  sun.position.set(sx - 0.62 * 120, hy + 0.78 * 120, sz - 0.42 * 120);
  const c = sun.shadow.camera;
  if (Math.abs(c.right - ext) > ext * 0.04) {
    c.left = c.bottom = -ext; c.right = c.top = ext; c.near = 5; c.far = 320;
    c.updateProjectionMatrix();
  }
}

function resize() {
  const w = window.innerWidth, h = window.innerHeight;
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
}
window.addEventListener("resize", resize);
resize();

// --- 월드 상태 --------------------------------------------------------------
let world = null;   // { key, geo, heights, gw, gh, w, h }
const armyPool = new Map();   // armyId → { group, inst, sig, ring, cur }
const cityPool = new Map();   // cityId → { group, sig }
const cityRadius = new Map(); // "x,y" → 성곽 반경 (주둔 부대 배치용)
let fogTex = null, terrTex = null, baseTex = null;
let lastFogVer = -1, lastTerrVer = -1;

// 지형 고도 (타일 단위). 전부 "타일 폭 = 1" 세계 좌표.
const ELEV3D = { peak: 10, mountain: 6.4, hill: 2.2, forest: 0.5, city: 0.25 };
const ELEV_MAX = 10.5, ELEV_MIN = -1.3;
let H_STEP = 2;   // 2타일마다 정점 하나 (전장은 1 — 협곡 벽이 서야 한다)

// 전장용 고도: 타일마다 정점. 산은 거칠게 솟고, 걸을 수 있는 낮은 땅은 평평하게
// 눌러 산과의 경계가 완만한 비탈이 아니라 절벽이 되게 한다.
const ELEV_BATTLE = { peak: 6.4, mountain: 3.5, hill: 1.3, forest: 0.25, river: -0.8, deep_river: -1.25 };
function buildBattleHeights(map) {
  const w = map.width, h = map.height, gw = w + 1, gh = h + 1;
  const raw = new Float32Array(gw * gh), low = new Float32Array(gw * gh).fill(99);
  const rnd = (x, y) => { const q = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return q - Math.floor(q); };
  for (let gy = 0; gy < gh; gy++) for (let gx = 0; gx < gw; gx++) {
    let sum = 0, n = 0;
    for (const [ox, oy] of [[-1, -1], [0, -1], [-1, 0], [0, 0]]) {
      const tx = Math.max(0, Math.min(w - 1, gx + ox)), ty = Math.max(0, Math.min(h - 1, gy + oy));
      const id = map.tiles[ty * w + tx];
      let e = ELEV_BATTLE[id] || 0;
      if (id === "peak") e += rnd(tx, ty) * 2.6 + Math.sin(tx * 0.5 + ty * 0.8) * 0.9;
      else if (id === "mountain") e += rnd(tx, ty) * 1.2;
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
    out[i] = b < 99 ? b + (sum / n - b) * 0.22 : sum / n;
  }
  return { heights: out, gw, gh };
}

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

// 월드 좌표 (wx, wz) 의 지면 높이.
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
state.__heightAt = (x, y) => heightAt(x + 0.5, y + 0.5);

// 공유 지오메트리(지형)에 드레이프되는 레이어 메시 생성기.
function drapeMesh(geo, tex, y, order, noDepth) {
  const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
    map: tex, transparent: true, depthWrite: false, depthTest: !noDepth, toneMapped: false,
  }));
  m.position.y = y;
  m.renderOrder = order;
  return m;
}

function disposeWorld() {
  if (!world) return;
  for (const e of armyPool.values()) freeArmy(e);
  scene.clear();
  addLights();
  armyPool.clear();
  cityPool.clear();
  cityRadius.clear();
  world = null;
}

function buildWorld(v) {
  const map = v.map;
  const w = map.width, h = map.height;
  disposeWorld();

  H_STEP = v.mode === "battle" ? 1 : 2;
  const { heights, gw, gh } = v.mode === "battle" ? buildBattleHeights(map) : buildHeights(map);

  // 지형 메시: PlaneGeometry 를 눕히고 정점 높이를 심는다.
  const geo = new THREE.PlaneGeometry((gw - 1) * H_STEP, (gh - 1) * H_STEP, gw - 1, gh - 1);
  geo.rotateX(-Math.PI / 2);
  geo.translate((gw - 1) * H_STEP / 2, 0, (gh - 1) * H_STEP / 2);
  // 텍스처는 맵 전체(w×h)를 덮는다 — 그리드가 맵보다 조금 클 수 있어 UV 를 보정.
  const uv = geo.attributes.uv;
  const pos = geo.attributes.position;
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      const i = gy * gw + gx;
      pos.setY(i, heights[i]);
      uv.setXY(i, Math.min(1, gx * H_STEP / w), 1 - Math.min(1, gy * H_STEP / h));
    }
  }
  pos.needsUpdate = true;
  uv.needsUpdate = true;
  geo.computeVertexNormals();

  const battle = v.mode === "battle";
  baseTex = new THREE.CanvasTexture(state.__getBaseCanvas(v));
  baseTex.encoding = THREE.sRGBEncoding;
  baseTex.anisotropy = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  fogTex = new THREE.CanvasTexture(state.__getFogCanvas(v, w, h));
  const ground = new THREE.Mesh(geo, groundMaterial(map, battle));
  ground.receiveShadow = true;
  ground.renderOrder = 0;
  scene.add(ground);

  // 수면: 파인 강바닥 위를 덮는 반투명 물. 지면(≥0) 아래라 육지에선 가려진다.
  const water = new THREE.Mesh(
    new THREE.PlaneGeometry(w, h),
    new THREE.MeshStandardMaterial({ color: 0x4f6f70, roughness: 0.12, metalness: 0.1, transparent: true, opacity: 0.72, depthWrite: false })
  );
  water.rotation.x = -Math.PI / 2;
  water.position.set(w / 2, -0.22, h / 2);
  water.renderOrder = 1;
  scene.add(water);

  // 세력권 담채 + 안개(빈 종이) 드레이프 — 2D 쪽 캔버스를 그대로 쓴다.
  terrTex = new THREE.CanvasTexture(state.__getTerrCanvas(v, w, h));
  terrTex.encoding = fogTex.encoding = THREE.sRGBEncoding;
  const terr = drapeMesh(geo, terrTex, 0.16, 1);
  const fog = drapeMesh(geo, fogTex, 0.34, 10, true);
  if (battle) {
    // 전장에는 영토색이 필요 없고, 시야 밖은 '빈 종이' 대신 옅은 그늘로 가라앉힌다.
    terr.visible = false;
    // (겹쳐 그리는 막은 산 능선에서 띠가 지므로, 지면·나무 셰이더가 직접 어두워진다)
    fog.visible = false;
    // 전장 바깥으로 이어지는 들판 — 세상이 검은 낭떠러지로 끝나지 않게.
    const skirt = new THREE.Mesh(new THREE.PlaneGeometry(1600, 1600),
      new THREE.MeshStandardMaterial({ color: 0x5d5f3b, roughness: 1 }));
    skirt.rotation.x = -Math.PI / 2;
    skirt.position.set(w / 2, -1.45, h / 2);
    scene.add(skirt);
    scene.background = new THREE.Color(0x8c9488);
    scene.fog = new THREE.Fog(0x8c9488, 90, 420);
  } else {
    scene.background = new THREE.Color(0x171109);
    scene.fog = null;
  }
  scene.add(terr);
  scene.add(fog);
  lastFogVer = -1; lastTerrVer = -1;

  world = { key: w + "x" + h, geo, heights, gw, gh, w, h };

  // 숲: 소나무와 활엽수를 섞은 인스턴스. 작은 전장은 타일당 여러 그루로 빽빽하게,
  // 대륙 지도는 저폴리로 한 그루씩 (상한 45k).
  const forestTiles = [];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (map.tiles[y * w + x] === "forest") forestTiles.push(x + y * w);
    }
  }
  const dense = forestTiles.length < 7000;
  const per = !dense ? 1 : forestTiles.length > 3500 ? 2 : 3;
  const step = Math.max(1, Math.ceil(forestTiles.length / 45000));
  const slots = [[], []];     // [소나무, 활엽수]
  const hsh = (a, b, c) => { const q = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453; return q - Math.floor(q); };
  for (let k = 0; k < forestTiles.length; k += step) {
    const tx = forestTiles[k] % w, ty = (forestTiles[k] / w) | 0;
    for (let j = 0; j < per; j++) {
      const px = tx + 0.5 + (hsh(tx, ty, j) - 0.5) * 1.1, pz = ty + 0.5 + (hsh(ty, tx, j + 9) - 0.5) * 1.1;
      // 수종은 군락을 이룬다.
      const grove = Math.sin(tx * 0.21 + ty * 0.13) + Math.sin(ty * 0.29 - tx * 0.07) + (hsh(tx, ty, j + 3) - 0.5) * 1.6;
      slots[grove > 0.15 ? 1 : 0].push([px, pz, hsh(tx, ty, j + 5)]);
    }
  }
  const treeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 1, envMapIntensity: 0.5 });
  const treeFog = fogTex;
  treeMat.onBeforeCompile = (sh) => {
    sh.uniforms.uFog = { value: treeFog };
    sh.uniforms.uFogK = { value: battle ? 0.5 : 0 };
    sh.uniforms.uSize = { value: new THREE.Vector2(w, h) };
    sh.vertexShader = "varying vec3 vOp; varying vec2 vFuv; uniform vec2 uSize;\n" + sh.vertexShader
      .replace("#include <begin_vertex>", `#include <begin_vertex>
        vOp = position + instanceMatrix[3].xyz;
        vFuv = vec2(instanceMatrix[3].x / uSize.x, 1.0 - instanceMatrix[3].z / uSize.y);`);
    // 잎 뭉치: 매끈한 덩어리 표면을 잘게 부순다 (명암 + 법선 흔들기).
    sh.fragmentShader = `varying vec3 vOp; varying vec2 vFuv; uniform sampler2D uFog; uniform float uFogK;
      float lh(vec3 p){ p = fract(p * 0.3183 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
      float ln(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.0-2.0*f);
        return mix(mix(mix(lh(i),lh(i+vec3(1,0,0)),f.x),mix(lh(i+vec3(0,1,0)),lh(i+vec3(1,1,0)),f.x),f.y),
                   mix(mix(lh(i+vec3(0,0,1)),lh(i+vec3(1,0,1)),f.x),mix(lh(i+vec3(0,1,1)),lh(i+vec3(1,1,1)),f.x),f.y),f.z); }
      ` + sh.fragmentShader
      .replace("#include <color_fragment>", `#include <color_fragment>
        float lf = ln(vOp * 17.0) * 0.65 + ln(vOp * 39.0) * 0.35;
        diffuseColor.rgb *= 0.35 + lf * 1.25;
        diffuseColor.rgb *= 1.0 - uFogK * texture2D(uFog, vFuv).a;`)
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
        normal = normalize(normal + (vec3(ln(vOp * 21.0), ln(vOp * 21.0 + 9.0), ln(vOp * 21.0 + 19.0)) - 0.5) * 1.5);`);
  };
  const geos = dense ? [M3.pineGeo(true), M3.broadGeo()] : [M3.pineGeo(false), M3.pineGeo(false)];
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const tp = new THREE.Vector3(), ts = new THREE.Vector3(), col = new THREE.Color();
  slots.forEach((list, kind) => {
    if (!list.length) return;
    const inst = new THREE.InstancedMesh(geos[kind], treeMat, list.length);
    list.forEach(([px, pz, r], i) => {
      const sc = (kind && dense ? 0.95 : 0.8) + r * 0.6;
      q.setFromAxisAngle(up, r * 40);
      m4.compose(tp.set(px, heightAt(px, pz) - 0.05, pz), q, ts.set(sc, sc * (0.9 + (r * 7 % 1) * 0.35), sc));
      inst.setMatrixAt(i, m4);
      const l = 0.75 + (r * 13 % 1) * 0.5;
      inst.setColorAt(i, col.setRGB(l * (0.95 + (r * 29 % 1) * 0.2), l, l * 0.92));
    });
    inst.castShadow = dense;
    inst.receiveShadow = dense;
    inst.frustumCulled = false;
    inst.renderOrder = 2;
    scene.add(inst);
  });
}

// 지면 재질: 가까이서는 풀·흙·바위 결이 살아 있는 실사 지표, 멀리서는 수묵 고지도.
// uReal(0~1) 을 카메라 거리로 조절한다. 전장(전투 모드)은 항상 실사.
const GROUND_RGB = {
  plain: [122, 124, 72], road: [150, 126, 90], forest: [70, 80, 44], hill: [120, 112, 70],
  mountain: [112, 103, 86], peak: [140, 135, 126], river: [92, 86, 64], deep_river: [70, 70, 58],
  marsh: [84, 92, 60], city: [142, 122, 92],
};
const uReal = { value: 1 };
let groundBattle = false;
function groundMaterial(map, battle) {
  groundBattle = battle;
  const w = map.width, h = map.height;
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  const x = c.getContext("2d"), im = x.createImageData(w, h);
  for (let i = 0; i < w * h; i++) {
    const rgb = GROUND_RGB[map.tiles[i]] || GROUND_RGB.plain;
    im.data[i * 4] = rgb[0]; im.data[i * 4 + 1] = rgb[1]; im.data[i * 4 + 2] = rgb[2]; im.data[i * 4 + 3] = 255;
  }
  x.putImageData(im, 0, 0);
  const tex = new THREE.CanvasTexture(c);
  tex.encoding = THREE.sRGBEncoding; tex.generateMipmaps = false; tex.minFilter = THREE.LinearFilter;
  const mat = new THREE.MeshStandardMaterial({ map: baseTex, roughness: 1, metalness: 0, envMapIntensity: 0.55 });
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uSplat = { value: tex };
    sh.uniforms.uFog = { value: fogTex };
    sh.uniforms.uFogK = { value: battle ? 0.5 : 0 };
    sh.uniforms.uReal = uReal;
    sh.uniforms.uSize = { value: new THREE.Vector2(w, h) };
    sh.vertexShader = "varying vec3 vWp; varying vec3 vWn;\n" + sh.vertexShader
      .replace("#include <begin_vertex>", "#include <begin_vertex>\n vWp = position; vWn = normal;");
    sh.fragmentShader = `varying vec3 vWp; varying vec3 vWn;
      uniform sampler2D uSplat, uFog; uniform float uReal, uFogK; uniform vec2 uSize;
      float gh(vec2 p){ p = fract(p * vec2(0.1031, 0.1137)); p += dot(p, p.yx + 33.33); return fract((p.x + p.y) * p.x * 17.0); }
      float gn(vec2 p){ vec2 i = floor(p), f = fract(p); f = f*f*(3.0-2.0*f);
        return mix(mix(gh(i), gh(i+vec2(1,0)), f.x), mix(gh(i+vec2(0,1)), gh(i+vec2(1,1)), f.x), f.y); }
      float fb(vec2 p){ return gn(p)*0.5 + gn(p*2.13+7.1)*0.27 + gn(p*4.7+3.3)*0.15 + gn(p*9.9)*0.08; }
      ` + sh.fragmentShader
      .replace("#include <map_fragment>", `#include <map_fragment>
        vec2 wp = vWp.xz;
        float gd = length(vViewPosition);
        float fine = 1.0 - smoothstep(18.0, 75.0, gd);
        vec2 warp = vec2(gn(wp * 0.9), gn(wp * 0.9 + 40.0)) * 1.6 - 0.8;
        vec2 suv = (wp + warp) / uSize; suv.y = 1.0 - suv.y;
        vec3 real = texture2D(uSplat, suv).rgb;
        float big = fb(wp * 0.22), mid = fb(wp * 1.7);
        real *= 0.62 + big * 0.8;
        real = mix(real, vec3(0.235, 0.165, 0.095), smoothstep(0.52, 0.78, mid) * 0.5);      // 드러난 흙
        real = mix(real, vec3(0.115, 0.145, 0.05), smoothstep(0.55, 0.8, fb(wp * 0.8 + 90.0)) * 0.45); // 풀밭
        float slope = normalize(vWn).y;
        real = mix(real, vec3(0.20, 0.18, 0.15) * (0.6 + mid), smoothstep(0.86, 0.62, slope));  // 비탈의 바위
        float blade = gn(wp * vec2(26.0, 19.0)) * 0.6 + gn(wp * 47.0) * 0.4;
        real *= mix(1.0, 0.62 + blade * 0.76, fine);
        diffuseColor.rgb = mix(diffuseColor.rgb, real, uReal);
        diffuseColor.rgb *= 1.0 - uFogK * texture2D(uFog, vec2(wp.x / uSize.x, 1.0 - wp.y / uSize.y)).a;`)
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
        { float e = 0.05; float a0 = fb(wp * 3.0);
          vec2 dn = vec2(fb((wp + vec2(e,0.0)) * 3.0) - a0, fb((wp + vec2(0.0,e)) * 3.0) - a0) / e;
          normal = normalize(normal - (viewMatrix * vec4(dn.x, 0.0, dn.y, 0.0)).xyz * 0.16 * fine * uReal); }`);
  };
  return mat;
}

// --- 재질 공유 ---------------------------------------------------------------
const MAT = {
  wall: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x7d7260 }),
  wallMinor: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x97856a }),
  tower: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x6a604f }),
  yard: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0xa08c66 }),
  body: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x9a8562 }),
  roof: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x424450 }),
  gold: new THREE.MeshStandardMaterial({ roughness: 0.35, metalness: 0.8, color: 0xc9a24a }),
  gate: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x2c2218 }),
  pole: new THREE.MeshStandardMaterial({ roughness: 0.95, color: 0x3a2c1c }),
};

function factionHex(ownerId) {
  const f = (state.factions || []).find((ff) => ff.id === ownerId);
  if (!f || !f.color) return 0x8a8274;
  return parseInt(f.color.replace("#", ""), 16);
}

// --- 도시: 성벽·망루·성문·기와지붕 전각 -------------------------------------
function box(w, h, d, mat, x, y, z) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
  m.position.set(x, y, z);
  return m;
}
function cityModel(c) {
  const g = new THREE.Group();
  const cap = !!c.isCapital, minor = !!c.minor;
  const R = cap ? 2.4 : minor ? 1.0 : 1.7;      // 성곽 반경 (타일)
  const fc = new THREE.Color(factionHex(c.ownerId));
  const wallH = cap ? 0.95 : minor ? 0.4 : 0.68;
  const wallMat = minor ? MAT.wallMinor : MAT.wall;

  // 성벽 띠 + 안마당
  g.add(box(R * 2, wallH, R * 2, wallMat, 0, wallH / 2, 0));
  g.add(box(R * 1.7, wallH, R * 1.7, MAT.yard, 0, wallH / 2 + 0.03, 0));

  if (!minor) {
    // 네 모서리 망루 + 남문
    const tw = R * 0.26, th = wallH * 1.55;
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      g.add(box(tw, th, tw, MAT.tower, sx * (R - tw * 0.3), th / 2, sz * (R - tw * 0.3)));
      const cap2 = new THREE.Mesh(new THREE.ConeGeometry(tw * 0.85, th * 0.35, 4), MAT.roof);
      cap2.rotation.y = Math.PI / 4;
      cap2.position.set(sx * (R - tw * 0.3), th + th * 0.17, sz * (R - tw * 0.3));
      g.add(cap2);
    }
    g.add(box(R * 0.36, wallH * 0.75, 0.12, MAT.gate, 0, wallH * 0.38, R + 0.01));
    const gateRoof = new THREE.Mesh(new THREE.ConeGeometry(R * 0.34, wallH * 0.5, 4), MAT.roof);
    gateRoof.rotation.y = Math.PI / 4;
    gateRoof.position.set(0, wallH + wallH * 0.25, R - 0.05);
    g.add(gateRoof);
  }

  // 중앙 전각: 몸체 + 사각 기와지붕(45° 돌린 사각뿔), 수도는 2층.
  const bodyH = cap ? 1.1 : 0.7;
  g.add(box(R * 0.8, bodyH, R * 0.8, MAT.body, 0, wallH + bodyH / 2, 0));
  const roof = new THREE.Mesh(new THREE.ConeGeometry(R * 0.76, bodyH * 0.8, 4), MAT.roof);
  roof.rotation.y = Math.PI / 4;
  roof.position.y = wallH + bodyH + bodyH * 0.4;
  g.add(roof);
  if (cap) {
    g.add(box(R * 0.46, bodyH * 0.6, R * 0.46, MAT.body, 0, wallH + bodyH + bodyH * 0.75, 0));
    const roof2 = new THREE.Mesh(
      new THREE.ConeGeometry(R * 0.5, bodyH * 0.6, 4),
      new THREE.MeshStandardMaterial({ roughness: 0.9, color: fc.clone().lerp(new THREE.Color(0x000000), 0.15) })
    );
    roof2.rotation.y = Math.PI / 4;
    roof2.position.y = wallH + bodyH * 1.75 + bodyH * 0.3;
    g.add(roof2);
  }
  // 민가 몇 채 (안마당 귀퉁이)
  if (!minor) {
    for (const [hx, hz] of [[-0.5, 0.5], [0.52, 0.45], [-0.5, -0.5], [0.5, -0.52]]) {
      g.add(box(R * 0.22, 0.24, R * 0.18, MAT.body, hx * R, wallH + 0.12, hz * R));
      const hr = new THREE.Mesh(new THREE.ConeGeometry(R * 0.19, 0.2, 4), MAT.roof);
      hr.rotation.y = Math.PI / 4;
      hr.position.set(hx * R, wallH + 0.34, hz * R);
      g.add(hr);
    }
  }

  // 깃대 + 세력기
  const poleH = R * 1.5 + bodyH + (cap ? 0.8 : 0);
  const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, poleH, 5), MAT.pole);
  pole.position.y = poleH / 2 + wallH;
  g.add(pole);
  const flag = new THREE.Mesh(
    new THREE.PlaneGeometry(R * 0.9, R * 0.5),
    new THREE.MeshBasicMaterial({ color: fc, side: THREE.DoubleSide })
  );
  flag.position.set(R * 0.45, poleH + wallH - R * 0.28, 0);
  g.add(flag);
  g.userData.R = R;
  return g;
}

// 전투 모드의 본영: 목책·망루·군막. 촌락: 담 없는 초가 몇 채.
const CANVAS = new THREE.MeshStandardMaterial({ color: 0xb9a884, roughness: 1, side: THREE.DoubleSide });
const THATCH = new THREE.MeshStandardMaterial({ color: 0x8a7344, roughness: 1 });
const TIMBER = new THREE.MeshStandardMaterial({ color: 0x5b4129, roughness: 1 });
function tent(size, mat) {      // 맞배 군막
  const g = new THREE.CylinderGeometry(size * 0.62, size * 0.62, size * 1.3, 3, 1);
  g.rotateX(Math.PI / 2); g.rotateZ(Math.PI); g.scale(1, 0.9, 1);
  g.computeBoundingBox(); g.translate(0, -g.boundingBox.min.y, 0);
  const f = g.toNonIndexed(); f.computeVertexNormals();   // 천막은 면이 꺾여야 한다
  return new THREE.Mesh(f, mat);
}
function battleSiteModel(c) {
  const g = new THREE.Group(), fc = new THREE.Color(factionHex(c.ownerId));
  const cloth = new THREE.MeshStandardMaterial({ color: fc.clone().multiplyScalar(0.8), roughness: 0.95, side: THREE.DoubleSide });
  if (c.minor) {
    [[-0.7, -0.5, 0.2], [0.65, -0.55, 1.3], [0.1, 0.75, 0.1], [-0.85, 0.6, 1.5]].forEach(([x, z, r], i) => {
      const house = new THREE.Group(), s = 0.75 + (i % 2) * 0.2;
      house.add(box(0.72, 0.4, 0.5, MAT.body, 0, 0.2, 0));
      house.add(box(0.14, 0.28, 0.02, MAT.gate, 0, 0.14, 0.26));
      const roof = new THREE.Mesh(new THREE.ConeGeometry(0.62, 0.42, 4).rotateY(Math.PI / 4).scale(1, 1, 0.75), THATCH);
      roof.position.y = 0.6; house.add(roof);
      house.position.set(x, 0, z); house.rotation.y = r; house.scale.setScalar(s); g.add(house);
    });
    g.userData.R = 1.0;
  } else {
    const R = 3.0, N = 84, stakes = [];
    for (let i = 0; i < N; i++) {
      const a = i / N * Math.PI * 2;
      if (Math.abs(Math.cos(a)) > 0.985) continue;       // 동·서 진문
      stakes.push(a);
    }
    const inst = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.02, 0.075, 0.85, 5), TIMBER, stakes.length);
    const m = new THREE.Matrix4();
    stakes.forEach((a, i) => { m.makeTranslation(Math.cos(a) * R, 0.38 + (i * 7 % 5) * 0.025, Math.sin(a) * R); inst.setMatrixAt(i, m); });
    inst.frustumCulled = false; g.add(inst);
    for (const [x, z] of [[R, 0.72], [R, -0.72], [-R, 0.72], [-R, -0.72]]) {   // 진문 망루
      for (const ox of [-0.16, 0.16]) for (const oz of [-0.16, 0.16]) g.add(box(0.05, 1.5, 0.05, TIMBER, x + ox, 0.75, z + oz));
      g.add(box(0.5, 0.06, 0.5, TIMBER, x, 1.2, z));
      const r = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.3, 4).rotateY(Math.PI / 4), THATCH); r.position.set(x, 1.65, z); g.add(r);
    }
    const big = tent(1.25, cloth); g.add(big);            // 중군 대장막
    for (let i = 0; i < 12; i++) {
      const a = i / 12 * Math.PI * 2 + 0.26, t = tent(0.62, i % 4 === 0 ? cloth : CANVAS);
      t.position.set(Math.cos(a) * 1.95, 0, Math.sin(a) * 1.95); t.rotation.y = -a + Math.PI / 2; g.add(t);
    }
    g.userData.R = 2.35;
  }
  const poleH = c.minor ? 1.9 : 3.4;
  const pole = new THREE.Mesh(POLE_GEO, MAT.pole); pole.scale.set(1.5, poleH, 1.5); pole.position.y = poleH / 2; g.add(pole);
  if (c.ownerId) {
    const fac = (state.factions || []).find((f) => f.id === c.ownerId);
    const bw = c.minor ? 0.6 : 0.95;
    const flag = M3.bannerMesh(factionHex(c.ownerId), String((fac && fac.name) || "軍").charAt(0), bw, bw * 1.4);
    flag.position.y = poleH - bw * 0.75; g.add(flag);
  }
  return g;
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
      const group = v.mode === "battle" ? battleSiteModel(c) : cityModel(c);
      group.position.set(c.x + 0.5, heightAt(c.x + 0.5, c.y + 0.5), c.y + 0.5);
      group.traverse((o) => { o.renderOrder = 20; if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
      scene.add(group);
      cityPool.set(c.id, { group, sig });
      cityRadius.set(c.x + "," + c.y, group.userData.R);
    }
  }
}

// --- 부대: 병사 인스턴스 군집 -------------------------------------------------
// 병사 하나 = SOLDIER_PER 명. 규모가 곧 볼륨이다: 3천은 한 대(隊), 3만은 벌판을 덮는다.
const SOLDIER_PER = 40;
const MAX_SOLDIERS = 640;
const INF_H = 0.78, CAV_H = 0.86;   // 모델 키 → 월드 축척

function soldierCount(strength) {
  return Math.max(5, Math.min(MAX_SOLDIERS, Math.round(strength / SOLDIER_PER)));
}

// 진형별 대열 좌표 (로컬: +x = 정면, z = 좌우). 반환: [[x, z], ...]
function formationLayout(form, n, cav, garrisonR) {
  const s = cav ? 0.74 : 0.4;   // 대열 간격
  const pts = [];
  if (garrisonR) {
    // 도시 주둔: 성곽 바깥을 두르는 고리.
    let placed = 0, rad = garrisonR * 1.45 + 0.5;
    while (placed < n) {
      const cap = Math.max(6, Math.floor(2 * Math.PI * rad / s));
      const cnt = Math.min(cap, n - placed);
      for (let i = 0; i < cnt; i++) {
        const ang = (i / cap) * Math.PI * 2;
        pts.push([Math.cos(ang) * rad, Math.sin(ang) * rad]);
      }
      placed += cnt; rad += s;
    }
    return pts;
  }
  if (form === "jangsa") {
    // 장사진: 좁은 종대 (가로:세로 ≈ 1:4). 길고 가늘다 — 측면이 통째로 드러난다.
    const cols = Math.max(2, Math.round(Math.sqrt(n) / 1.8));
    const rows = Math.ceil(n / cols);
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols), c = i % cols;
      pts.push([(rows / 2 - r) * s * 1.1, (c - (cols - 1) / 2) * s]);
    }
  } else if (form === "bangwon") {
    // 방원진: 동심원. 어느 쪽에서 봐도 같은 얼굴.
    let placed = 0, k = 1;
    const hollow = n > 40 ? 2 : 1;   // 큰 부대는 가운데를 비워 본영 자리를 만든다
    k = hollow;
    while (placed < n) {
      const cap = Math.max(6, Math.floor(2 * Math.PI * k));
      const cnt = Math.min(cap, n - placed);
      for (let i = 0; i < cnt; i++) {
        const ang = (i / cap) * Math.PI * 2 + k * 0.4;
        pts.push([Math.cos(ang) * k * s, Math.sin(ang) * k * s]);
      }
      placed += cnt; k++;
    }
  } else if (form === "hakik") {
    // 학익진: 전방으로 오목한 초승달. 중앙이 물러나고 양 날개가 나간다.
    const ranks = n > 160 ? 4 : n > 40 ? 3 : 2;
    const per = Math.ceil(n / ranks);
    const ARC = 2.3;
    const R = Math.max(1.2, per * s / ARC);
    for (let i = 0; i < n; i++) {
      const rk = Math.floor(i / per), j = i % per;
      const t = per > 1 ? j / (per - 1) - 0.5 : 0;
      const ang = t * ARC;
      const rr = R + rk * s;
      pts.push([R * 0.72 - rr * Math.cos(ang), rr * Math.sin(ang)]);
    }
  } else {
    // 어린진: 쐐기. 선두 1 → 2 → 3 … 물고기 비늘처럼 뒤로 넓어진다.
    let row = 0, placed = 0;
    while (placed < n) {
      const wdt = 1 + row;
      const cnt = Math.min(wdt, n - placed);
      for (let i = 0; i < cnt; i++) pts.push([-row * s * 0.92, (i - (cnt - 1) / 2) * s]);
      placed += cnt; row++;
    }
    const shift = row * s * 0.58;
    for (const p of pts) p[0] += shift;
  }
  return pts;
}

const _m4 = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _p3 = new THREE.Vector3();
const _s3 = new THREE.Vector3();
const POLE_GEO = new THREE.CylinderGeometry(0.022, 0.03, 1, 6);
const FINIAL_GEO = new THREE.ConeGeometry(0.05, 0.18, 5);

const ghostMats = new Map();
function ghostMaterial(hex) {
  let m = ghostMats.get(hex);
  if (m) return m;
  m = new THREE.MeshBasicMaterial({ color: hex, depthFunc: THREE.GreaterDepth, depthWrite: false, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace("#include <color_fragment>",
      "if (mod(floor(gl_FragCoord.x * 0.5) + floor(gl_FragCoord.y * 0.5), 2.0) > 0.5) discard;");
  };
  m.customProgramCacheKey = () => "sam-ghost";
  ghostMats.set(hex, m);
  return m;
}

function buildArmy(a, n, garrisonR, glyph, prev) {
  const cav = a.type === "cavalry";
  const g = new THREE.Group();
  const hex = factionHex(a.ownerId);
  const raw = formationLayout(a.formation || "eorin", n, cav, garrisonR);
  // 재질(유니폼)은 사상자로 메시를 다시 지어도 이어 쓴다 — 셰이더 재컴파일 방지.
  const sm = prev && prev.owner === a.ownerId ? prev.sm : M3.soldierMaterial(hex);
  const inst = new THREE.InstancedMesh(cav ? M3.CAV : M3.INF, sm.mat, raw.length);
  inst.customDepthMaterial = sm.depth;
  inst.castShadow = true;
  inst.receiveShadow = true;
  inst.frustumCulled = false;   // 인스턴스 분포가 넓어 기본 바운딩으로는 잘못 컬링된다
  inst.renderOrder = 20;
  g.add(inst);
  // 산이나 절벽 뒤에 가린 병사는 세력색 점묘로 비쳐 보인다. 지형 다음, 나무·병사보다
  // 먼저 그려서 실제로 보이는 병사는 그 위에 덮인다.
  const ghost = new THREE.InstancedMesh(cav ? M3.CAV_LOW : M3.INF_LOW, ghostMaterial(hex), raw.length);
  ghost.instanceMatrix = inst.instanceMatrix;
  ghost.frustumCulled = false; ghost.renderOrder = 1;
  g.add(ghost);
  let ext = 0.6;
  const pts = raw.map(([x, z], i) => {
    const h1 = ((i * 2654435761) >>> 0) / 4294967295;
    const h2 = (Math.imul(i * 40503 + 977, 2246822519) >>> 0) / 4294967295;
    const px = x + (h1 - 0.5) * 0.09, pz = z + (h2 - 0.5) * 0.09;
    ext = Math.max(ext, Math.hypot(px, pz));
    // 주둔 고리는 바깥을 본다; 대열은 정면(+x)을 본다.
    return { x: px, z: pz, yaw: garrisonR ? -Math.atan2(pz, px) : (h1 - 0.5) * 0.2, sc: (cav ? CAV_H : INF_H) * (0.95 + h2 * 0.1) };
  });

  // 군기: 대열 한가운데. 천에 장수의 성을 쓴다.
  const std = new THREE.Group();
  const poleH = 1.9 + Math.sqrt(pts.length) * 0.05;
  const pole = new THREE.Mesh(POLE_GEO, MAT.pole);
  pole.scale.y = poleH; pole.position.y = poleH / 2;
  const fin = new THREE.Mesh(FINIAL_GEO, MAT.gold); fin.position.y = poleH + 0.08;
  const bw = 0.5 + Math.sqrt(pts.length) * 0.016;
  const flag = M3.bannerMesh(hex, glyph, bw, bw * 1.4);
  flag.position.y = poleH - bw * 0.75;
  for (const m of [pole, fin, flag]) { m.castShadow = true; m.renderOrder = 20; std.add(m); }
  g.add(std);

  // 지면 고리: 선택(금빛) / 교전(붉은 맥동)
  const ringGeo = new THREE.RingGeometry(ext + 0.42, ext + 0.5, 72);
  ringGeo.rotateX(-Math.PI / 2);
  const mkRing = (color) => {
    const r = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0, depthWrite: false, depthTest: false, side: THREE.DoubleSide, toneMapped: false }));
    r.position.y = 0.1; r.renderOrder = 19; r.visible = false; g.add(r); return r;
  };
  return { group: g, inst, sm, std, pts, ext, cav, owner: a.ownerId, ring: mkRing(0xff4a1a), sel: mkRing(0xffe9a0), poseKey: "" };
}
function freeArmy(e, keepMat) {
  scene.remove(e.group);
  e.inst.dispose();
  e.ring.geometry.dispose(); e.ring.material.dispose(); e.sel.material.dispose();
  e.std.children[2].geometry.dispose(); e.std.children[2].material.dispose();
  if (!keepMat) e.sm.dispose();
}

// 병사마다 제 발밑 지형 높이에 세운다 — 비탈에서 묻히거나 뜨지 않게.
function poseArmy(e, wx, wz, yaw) {
  const key = wx.toFixed(2) + "," + wz.toFixed(2) + "," + yaw.toFixed(2);
  if (key === e.poseKey) return;
  e.poseKey = key;
  const c = Math.cos(yaw), sn = Math.sin(yaw), y0 = e.group.position.y;
  for (let i = 0; i < e.pts.length; i++) {
    const p = e.pts[i];
    const gx = wx + p.x * c + p.z * sn, gz = wz - p.x * sn + p.z * c;
    _q.setFromAxisAngle(_up, p.yaw);
    _m4.compose(_p3.set(p.x, heightAt(gx, gz) - y0, p.z), _q, _s3.set(p.sc, p.sc, p.sc));
    e.inst.setMatrixAt(i, _m4);
  }
  e.inst.instanceMatrix.needsUpdate = true;
}

function lerpAngle(cur, want, k) {
  let d = want - cur;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return cur + d * k;
}

function syncArmies(v) {
  const seen = new Set();
  const now = Date.now();
  for (const a of v.armies || []) {
    seen.add(a.id);
    const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat") && a.path && a.path.length > 0;
    const garrisonR = !moving ? (cityRadius.get(a.x + "," + a.y) || 0) : 0;
    // 병사 수는 6단위로 묶어 — 사상자 한 명마다 메시를 다시 짓지 않게.
    let n = soldierCount(a.strength);
    if (n > 24) n = Math.ceil(n / 6) * 6;
    const fac = (state.factions || []).find((f) => f.id === a.ownerId);
    const glyph = String(a.general || (fac && fac.name) || "軍").charAt(0);
    const sig = a.ownerId + "|" + (a.formation || "eorin") + "|" + a.type + "|" + n + "|" + garrisonR + "|" + glyph;
    let e = armyPool.get(a.id);
    if (e && e.sig !== sig) {
      const old = e;
      e = buildArmy(a, n, garrisonR, glyph, old);
      freeArmy(old, e.sm === old.sm);
      e.sig = sig; e.cur = old.cur; e.x = old.x; e.z = old.z;
      armyPool.set(a.id, e);
      scene.add(e.group);
    }
    if (!e) {
      e = buildArmy(a, n, garrisonR, glyph, null);
      e.sig = sig; e.cur = a.facing || 0;
      armyPool.set(a.id, e);
      scene.add(e.group);
    }
    // 이동 보간 (2D 와 동일한 식)
    let hx = a.x, hy = a.y;
    if (moving) {
      const next = a.path[0];
      const mp = a.moveProgress || 0;
      hx = a.x + (next.x - a.x) * mp;
      hy = a.y + (next.y - a.y) * mp;
    }
    const wx = hx + 0.5, wz = hy + 0.5;
    // 스냅샷은 초당 5번 — 그 사이를 부드럽게 따라가 끊기지 않고 행군하게 한다.
    if (e.x == null || Math.hypot(e.x - wx, e.z - wz) > 4) { e.x = wx; e.z = wz; }
    else { e.x += (wx - e.x) * 0.16; e.z += (wz - e.z) * 0.16; }
    const gy = heightAt(e.x, e.z);

    // 화면 밖 부대는 건너뛰고, 먼 부대는 저폴리로 바꾼다.
    const far = camera.position.distanceTo(_p3.set(e.x, gy, e.z));
    _p3.project(camera);
    const pad = 1 + (e.ext + 3) / Math.max(4, far) * 2.4;
    e.group.visible = _p3.z < 1 && Math.abs(_p3.x) < pad && Math.abs(_p3.y) < pad;
    const near = far < (e.cav ? 62 : 52);
    const geo = e.cav ? (near ? M3.CAV : M3.CAV_LOW) : (near ? M3.INF : M3.INF_LOW);
    if (e.inst.geometry !== geo) e.inst.geometry = geo;

    e.group.position.set(e.x, gy, e.z);
    if (garrisonR) e.cur = 0;    // 주둔 고리는 회전 없음
    else e.cur = lerpAngle(e.cur == null ? (a.facing || 0) : e.cur, a.facing || 0, 0.14);
    e.group.rotation.y = -e.cur;
    if (e.group.visible) poseArmy(e, e.x, e.z, -e.cur);
    e.std.rotation.y = e.cur + (state.camera.yaw || 0);    // 깃발은 늘 바람 방향(화면 기준)으로 나부낀다

    const u = e.sm.u;
    u.uMarch.value += ((moving && !a.inCombat ? 1 : 0) - u.uMarch.value) * 0.12;
    u.uFight.value += ((a.inCombat ? 1 : 0) - u.uFight.value) * 0.12;

    const isSel = (state.selected && state.selected.kind === "army" && state.selected.id === a.id)
      || (state.selectedGroup && state.selectedGroup.indexOf(a.id) >= 0);
    e.sel.visible = !!isSel;
    e.sel.material.opacity = 0.75 + 0.2 * Math.sin(now / 260);
    e.ring.visible = !!a.inCombat && !isSel;
    e.ring.material.opacity = 0.2 + 0.12 * Math.sin(now / 130);
  }
  for (const [id, e] of armyPool) {
    if (!seen.has(id)) { freeArmy(e); armyPool.delete(id); }
  }
}

// --- 카메라: state.camera {x, y, zoom} 을 3D 로 해석 -------------------------
// zoom(px/tile) 의미를 유지: 화면 세로로 보이는 타일 수 ≈ innerHeight/zoom.
const TILT = 0.92;        // 지면에서 올려본 각 (rad) — RTS 쿼터뷰
let camKey = "", camDist = 30;
function updateCamera() {
  const cam = state.camera;
  // 매 프레임뿐 아니라 좌표 변환 직전에도 불린다(줌 직후 커서 보정 등) — 바뀐 게 없으면 생략.
  const key = cam.x + "," + cam.y + "," + cam.zoom + "," + (cam.yaw || 0) + "," + window.innerHeight + "," + (world ? world.key : "");
  if (key === camKey) return;
  camKey = key;
  const z = Math.max(1.2, cam.zoom);
  const dist = camDist = Math.max(5, Math.min(900, (window.innerHeight / z) * 1.25));
  const tx = cam.x + 0.5, ty = cam.y + 0.5;
  const hy = heightAt(tx, ty);
  const yaw = cam.yaw || 0, flatD = Math.cos(TILT) * dist;
  camera.position.set(tx + Math.sin(yaw) * flatD, hy + Math.sin(TILT) * dist, ty + Math.cos(yaw) * flatD);
  camera.lookAt(tx, hy, ty);
  camera.updateMatrixWorld();
  updateSun(tx, hy, ty, dist);
  uReal.value = groundBattle ? 1 : 1 - Math.max(0, Math.min(1, (dist - 45) / 70));
}
// 화면 이동량(px) → 지면 이동량(타일). 세로는 기울기만큼 더 멀리 가고, 시점 회전을 따른다.
state.panDelta3D = function (dx, dy) {
  updateCamera();
  const k = 2 * Math.tan(camera.fov * Math.PI / 360) * camDist / window.innerHeight;
  const r = dx * k, d = dy * k / Math.sin(TILT), yaw = state.camera.yaw || 0;
  return { x: Math.cos(yaw) * r + Math.sin(yaw) * d, y: -Math.sin(yaw) * r + Math.cos(yaw) * d };
};
// 보간된 부대 위치 (타일 좌표) — 2D 표식이 같은 자리에 얹히도록.
state.armyRenderPos = function (id) {
  const e = armyPool.get(id);
  return e && e.x != null ? { x: e.x - 0.5, y: e.z - 0.5 } : null;
};

// --- 입력 투영: input.js 가 쓰는 두 함수를 3D 버전으로 교체 ------------------
const _ray = new THREE.Raycaster();
const _plane = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
const _v3 = new THREE.Vector3();
const _hit = new THREE.Vector3();
const flatTileToScreen = state.tileToScreen;
const flatScreenToTile = state.screenToTile;

function tileToScreen3D(tx, ty) {
  updateCamera();
  const wx = tx + 0.5, wz = ty + 0.5;
  _v3.set(wx, heightAt(wx, wz), wz).project(camera);
  // 카메라 뒤쪽 점은 투영이 뒤집힌다 — 화면 아래 바깥으로 보낸다.
  if (_v3.z > 1) {
    const yaw = state.camera.yaw || 0, ox = tx - state.camera.x, oy = ty - state.camera.y;
    return { x: window.innerWidth / 2 + (Math.cos(yaw) * ox - Math.sin(yaw) * oy) * state.camera.zoom, y: window.innerHeight * 4 };
  }
  return {
    x: (_v3.x * 0.5 + 0.5) * window.innerWidth,
    y: (-_v3.y * 0.5 + 0.5) * window.innerHeight,
  };
}
// 화면 → 타일: 레이를 지형 높이장(heightfield)에 직접 쏜다. 평면(y=0) 교차로
// 근사하면 산 위에서는 클릭이 타일 여러 칸씩 밀린다 — 고도 범위 구간만 전진
// 탐색한 뒤 이분법으로 정밀화한다.
function screenToTile3D(sx, sy) {
  updateCamera();
  _ray.setFromCamera({
    x: (sx / window.innerWidth) * 2 - 1,
    y: -(sy / window.innerHeight) * 2 + 1,
  }, camera);
  const o = _ray.ray.origin, d = _ray.ray.direction;
  if (world && d.y < -1e-4) {
    const t0 = Math.max(0, (o.y - ELEV_MAX) / -d.y);
    const t1 = (o.y - ELEV_MIN) / -d.y;
    const STEPS = 64;
    let prev = t0;
    for (let i = 1; i <= STEPS; i++) {
      const t = t0 + (t1 - t0) * i / STEPS;
      if (o.y + d.y * t <= heightAt(o.x + d.x * t, o.z + d.z * t)) {
        let lo = prev, hi = t;
        for (let k = 0; k < 12; k++) {
          const mid = (lo + hi) / 2;
          if (o.y + d.y * mid <= heightAt(o.x + d.x * mid, o.z + d.z * mid)) hi = mid;
          else lo = mid;
        }
        const th = (lo + hi) / 2;
        return { x: o.x + d.x * th - 0.5, y: o.z + d.z * th - 0.5 };
      }
      prev = t;
    }
  }
  const hit = _ray.ray.intersectPlane(_plane, _hit);
  if (!hit) return { x: state.camera.x, y: state.camera.y };
  return { x: hit.x - 0.5, y: hit.z - 0.5 };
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

// --- 지면 커서: 포인터가 실제로 가리키는 지점에 고리를 눕힌다 -------------------
const cursorRing = new THREE.Mesh(
  new THREE.RingGeometry(0.3, 0.4, 32).rotateX(-Math.PI / 2),
  new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.8, depthTest: false, depthWrite: false, toneMapped: false }));
cursorRing.renderOrder = 30;
function syncCursor() {
  if (cursorRing.parent !== scene) scene.add(cursorRing);
  const px = state.cursorPx;
  cursorRing.visible = !!px && !state.dragBox;
  if (!cursorRing.visible) return;
  const t = screenToTile3D(px.x, px.y);
  const wx = t.x + 0.5, wz = t.y + 0.5;
  cursorRing.position.set(wx, heightAt(wx, wz) + 0.05, wz);
  const k = Math.max(0.6, camDist / 30);
  cursorRing.scale.set(k, 1, k);
  const foe = (state.gameView.armies || []).some((a) => a.ownerId !== state.you
    && Math.hypot(a.x - t.x, a.y - t.y) <= Math.max(2, (a.footprint || 1) + 0.9));
  cursorRing.material.color.setHex(foe ? 0xff5a3a : 0xffffff);
}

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

  M3.uTime.value = (performance.now() / 1000) % 3600;
  updateCamera();
  syncCities(v);
  syncArmies(v);
  syncCursor();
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
