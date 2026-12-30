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
if (!window.THREE || !window.SAM3D || !window.SAM3D.makeFX) { state.use3D = false; return; }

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
const camera = new THREE.PerspectiveCamera(50, 1, 0.3, 3000);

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
let sun = null, hemi = null;
function addLights() {
  hemi = new THREE.HemisphereLight(0xcfdcf2, 0x6b5a3c, 0.42); scene.add(hemi);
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
  const ext = Math.max(3.5, Math.min(130, dist * 0.95));
  sun.shadow.normalBias = Math.min(0.03, ext * 0.0011);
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
const armyPool = state.__pool3d = new Map(); state.heightAt3D = (x, z) => heightAt(x, z);   // armyId → { group, inst, sig, ring, cur }
const cityPool = new Map();   // cityId → { group, sig }
const cityRadius = new Map(); // "x,y" → 성곽 반경 (주둔 부대 배치용)
let fogTex = null, terrTex = null, baseTex = null;
// 불탄 땅(r)과 타는 땅(g). 지면과 나무 셰이더가 함께 읽는다.
const uBurn = { value: new THREE.DataTexture(new Uint8Array(4), 1, 1) }; uBurn.value.needsUpdate = true;
let lastFogVer = -1, lastTerrVer = -1;

// 지형 고도 (타일 단위). 전부 "타일 폭 = 1" 세계 좌표.
const ELEV3D = { peak: 10, mountain: 6.4, hill: 2.2, forest: 0.5, city: 0.25 };
const ELEV_MAX = 10.5, ELEV_MIN = -1.3;
let H_STEP = 2;   // 2타일마다 정점 하나 (전장은 1 — 협곡 벽이 서야 한다)

// 전장 고도는 서버와 같은 식을 쓴다 (terrain-height.js) — 규칙의 높이 = 눈에 보이는 높이.
const buildBattleHeights = window.SAMHeights.buildBattleHeights;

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
  // PlaneGeometry 의 삼각형 분할과 같은 식 — 쌍선형으로 하면 비탈에서 발이 뜨거나 묻힌다.
  const a = heights[i], d = heights[i + 1], b = heights[i + gw], c = heights[i + gw + 1];
  return kx + ky <= 1 ? a + (d - a) * kx + (b - a) * ky : c + (b - c) * (1 - kx) + (d - c) * (1 - ky);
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
  if (battle) water.material.onBeforeCompile = (sh) => {      // 강물도 시야 밖에서는 함께 어두워진다
    sh.uniforms.uFog = { value: fogTex };
    sh.vertexShader = "varying vec2 vFuv;\n" + sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>\n vFuv = uv;");
    sh.fragmentShader = "varying vec2 vFuv; uniform sampler2D uFog;\n" + sh.fragmentShader
      .replace("#include <dithering_fragment>", "#include <dithering_fragment>\n gl_FragColor.rgb *= 1.0 - 0.66 * smoothstep(0.06, 0.42, texture2D(uFog, vFuv).a);");
  };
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
      new THREE.MeshStandardMaterial({ color: 0x191b1c, roughness: 1 }));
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
  const per = !dense ? 1 : battle ? (forestTiles.length > 3500 ? 4 : 6) : forestTiles.length > 3500 ? 2 : 3;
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
  // 병사가 개미만 한 전장에서는 나무도 그만큼 작고 많다. 숲에 든 부대 둘레의 나무는
  // 낮춰 그려(uTroop) 부대가 가려지지 않게 한다.
  const TROOP_GLSL = `
        float tk = 1.0;
        for (int i = 0; i < 24; i++) if (uTroop[i].z > 0.0) {
          float td = distance(instanceMatrix[3].xz, uTroop[i].xy);
          tk = min(tk, mix(0.2, 1.0, smoothstep(uTroop[i].z * 0.85, uTroop[i].z * 1.1 + 0.3, td)));
        }
        transformed *= tk;`;
  const treeDepth = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking });
  treeDepth.onBeforeCompile = (sh) => {
    sh.uniforms.uTroop = uTroop;
    sh.vertexShader = "uniform vec3 uTroop[24];\n" + sh.vertexShader.replace("#include <begin_vertex>", "#include <begin_vertex>" + TROOP_GLSL);
  };
  const treeMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 1, envMapIntensity: 0.5 });
  const treeFog = fogTex;
  treeMat.onBeforeCompile = (sh) => {
    sh.uniforms.uTroop = uTroop;
    sh.uniforms.uFog = { value: treeFog }; sh.uniforms.uBurn = uBurn;
    sh.uniforms.uFogK = { value: battle ? 0.92 : 0 };
    sh.uniforms.uSize = { value: new THREE.Vector2(w, h) };
    sh.vertexShader = "varying vec3 vOp; varying vec2 vFuv; uniform vec2 uSize; uniform vec3 uTroop[24];\n" + sh.vertexShader
      .replace("#include <begin_vertex>", `#include <begin_vertex>
${TROOP_GLSL}
        vOp = position + instanceMatrix[3].xyz;
        vFuv = vec2(instanceMatrix[3].x / uSize.x, 1.0 - instanceMatrix[3].z / uSize.y);`);
    // 잎 뭉치: 매끈한 덩어리 표면을 잘게 부순다 (명암 + 법선 흔들기).
    sh.fragmentShader = `varying vec3 vOp; varying vec2 vFuv; uniform sampler2D uFog, uBurn; uniform float uFogK; uniform vec2 uSize;
      float lh(vec3 p){ p = fract(p * 0.3183 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
      float ln(vec3 x){ vec3 i = floor(x), f = fract(x); f = f*f*(3.0-2.0*f);
        return mix(mix(mix(lh(i),lh(i+vec3(1,0,0)),f.x),mix(lh(i+vec3(0,1,0)),lh(i+vec3(1,1,0)),f.x),f.y),
                   mix(mix(lh(i+vec3(0,0,1)),lh(i+vec3(1,0,1)),f.x),mix(lh(i+vec3(0,1,1)),lh(i+vec3(1,1,1)),f.x),f.y),f.z); }
      ` + sh.fragmentShader
      .replace("#include <color_fragment>", `#include <color_fragment>
        float lf = ln(vOp * 17.0) * 0.65 + ln(vOp * 39.0) * 0.35;
        diffuseColor.rgb *= 0.35 + lf * 1.25;
        { vec2 fuv = vFuv, fe = 0.9 / uSize;       // 시야 밖: 색을 빼고 짙게 가라앉힌다 (경계는 부드럽게)
          vec4 bn = texture2D(uBurn, fuv); if (bn.r > 0.45 && lf < 0.62) discard; diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.05, 0.045, 0.04), bn.r * 0.95) + vec3(0.9, 0.26, 0.03) * bn.g * lf * 0.5;
          float fa = texture2D(uFog, fuv).a * 0.4 + 0.15 * (texture2D(uFog, fuv + vec2(fe.x, 0.0)).a + texture2D(uFog, fuv - vec2(fe.x, 0.0)).a
            + texture2D(uFog, fuv + vec2(0.0, fe.y)).a + texture2D(uFog, fuv - vec2(0.0, fe.y)).a);
          float fk = smoothstep(0.06, 0.42, fa) * uFogK;
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11))) * vec3(0.27, 0.31, 0.38), fk); }`)
      .replace("#include <normal_fragment_maps>", `#include <normal_fragment_maps>
        normal = normalize(normal + (vec3(ln(vOp * 21.0), ln(vOp * 21.0 + 9.0), ln(vOp * 21.0 + 19.0)) - 0.5) * 1.5);`);
  };
  const geos = battle ? [M3.pineGeo(true, 3), M3.broadGeo()] : dense ? [M3.pineGeo(true), M3.broadGeo()] : [M3.pineGeo(false), M3.pineGeo(false)];
  const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), up = new THREE.Vector3(0, 1, 0);
  const tp = new THREE.Vector3(), ts = new THREE.Vector3(), col = new THREE.Color();
  slots.forEach((list, kind) => {
    if (!list.length) return;
    const inst = new THREE.InstancedMesh(geos[kind], treeMat, list.length);
    list.forEach(([px, pz, r], i) => {
      const sc = ((kind && dense ? 0.95 : 0.8) + r * 0.6) * (battle ? 0.55 : 1);
      q.setFromAxisAngle(up, r * 40);
      m4.compose(tp.set(px, heightAt(px, pz) - 0.05, pz), q, ts.set(sc, sc * (0.9 + (r * 7 % 1) * 0.35), sc));
      inst.setMatrixAt(i, m4);
      const l = 0.75 + (r * 13 % 1) * 0.5;
      inst.setColorAt(i, col.setRGB(l * (0.95 + (r * 29 % 1) * 0.2), l, l * 0.92));
    });
    inst.castShadow = dense; inst.customDepthMaterial = treeDepth;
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
    sh.uniforms.uFog = { value: fogTex }; sh.uniforms.uBurn = uBurn;
    sh.uniforms.uFogK = { value: battle ? 0.92 : 0 };
    sh.uniforms.uReal = uReal;
    sh.uniforms.uSize = { value: new THREE.Vector2(w, h) };
    sh.vertexShader = "varying vec3 vWp; varying vec3 vWn;\n" + sh.vertexShader
      .replace("#include <begin_vertex>", "#include <begin_vertex>\n vWp = position; vWn = normal;");
    sh.fragmentShader = `varying vec3 vWp; varying vec3 vWn;
      uniform sampler2D uSplat, uFog, uBurn; uniform float uReal, uFogK; uniform vec2 uSize;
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
        { vec2 fuv = vec2(wp.x / uSize.x, 1.0 - wp.y / uSize.y), fe = 0.9 / uSize;       // 시야 밖: 색을 빼고 짙게 가라앉힌다 (경계는 부드럽게)
          vec4 bn = texture2D(uBurn, fuv + (vec2(gn(wp * 2.3), gn(wp * 2.3 + 17.0)) - 0.5) * 1.1 / uSize); float bk = smoothstep(0.22, 0.75, bn.r + (gn(wp * 5.0) - 0.5) * 0.45);
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.045, 0.04, 0.036) * (0.7 + 0.8 * mid), bk * 0.88) + vec3(0.75, 0.16, 0.02) * smoothstep(0.35, 0.8, bn.g) * smoothstep(0.5, 0.8, gn(wp * 7.0)) * 0.55;
          float fa = texture2D(uFog, fuv).a * 0.4 + 0.15 * (texture2D(uFog, fuv + vec2(fe.x, 0.0)).a + texture2D(uFog, fuv - vec2(fe.x, 0.0)).a
            + texture2D(uFog, fuv + vec2(0.0, fe.y)).a + texture2D(uFog, fuv - vec2(0.0, fe.y)).a);
          float fk = smoothstep(0.06, 0.42, fa) * uFogK;
          diffuseColor.rgb = mix(diffuseColor.rgb, vec3(dot(diffuseColor.rgb, vec3(0.3, 0.59, 0.11))) * vec3(0.27, 0.31, 0.38), fk); }`)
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
    [[-0.7, -0.5, 0.2], [0.65, -0.55, 1.3], [0.1, 0.75, 0.1], [-0.85, 0.6, 1.5], [-0.1, -0.85, 0.4], [0.9, 0.2, 0.9], [0.55, 0.95, 1.2], [-1.15, 0, 0.7], [-0.4, 1.15, 0.3], [0.2, -0.3, 1.0]].forEach(([x, z, r], i) => {
      const house = new THREE.Group(), s = 0.48 + (i % 3) * 0.08;
      house.add(box(0.72, 0.4, 0.5, MAT.body, 0, 0.2, 0));
      house.add(box(0.14, 0.28, 0.02, MAT.gate, 0, 0.14, 0.26));
      const roof = new THREE.Mesh(new THREE.ConeGeometry(0.62, 0.42, 4).rotateY(Math.PI / 4).scale(1, 1, 0.75), THATCH);
      roof.position.y = 0.6; house.add(roof);
      house.position.set(x, 0, z); house.rotation.y = r; house.scale.setScalar(s); g.add(house);
    });
    g.userData.R = 1.0;
  } else {
    const R = 3.0, N = 230, stakes = [];
    for (let i = 0; i < N; i++) {
      const a = i / N * Math.PI * 2;
      if (Math.abs(Math.cos(a)) > 0.985) continue;       // 동·서 진문
      stakes.push(a);
    }
    const inst = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.008, 0.035, 0.36, 5), TIMBER, stakes.length);
    const m = new THREE.Matrix4();
    stakes.forEach((a, i) => { m.makeTranslation(Math.cos(a) * R, 0.16 + (i * 7 % 5) * 0.01, Math.sin(a) * R); inst.setMatrixAt(i, m); });
    inst.frustumCulled = false; g.add(inst);
    for (const [x, z] of [[R, 0.72], [R, -0.72], [-R, 0.72], [-R, -0.72]]) {   // 진문 망루
      for (const ox of [-0.16, 0.16]) for (const oz of [-0.16, 0.16]) g.add(box(0.05, 1.5, 0.05, TIMBER, x + ox, 0.75, z + oz));
      g.add(box(0.5, 0.06, 0.5, TIMBER, x, 1.2, z));
      const r = new THREE.Mesh(new THREE.ConeGeometry(0.42, 0.3, 4).rotateY(Math.PI / 4), THATCH); r.position.set(x, 1.65, z); g.add(r);
    }
    const big = tent(0.7, cloth); g.add(big);            // 중군 대장막
    for (const [rr, cnt] of [[1.15, 12], [1.7, 18], [2.25, 24]]) for (let i = 0; i < cnt; i++) {
      const a = (i + 0.5) / cnt * Math.PI * 2;
      if (Math.abs(Math.sin(a)) * rr < 0.24) continue;     // 진문으로 통하는 길
      const t = tent(0.27, i % 6 === 0 ? cloth : CANVAS);
      t.position.set(Math.cos(a) * rr, 0, Math.sin(a) * rr); t.rotation.y = -a + Math.PI / 2; g.add(t);
    }
    g.userData.R = 2.2;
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
// 병사 하나 = 실제 한 명. 3천 부대는 3천 명이 서 있다. (전국 모드의 초대군만 상한을 둔다)
const MAX_SOLDIERS = 6000;
const INF_H = 0.125, CAV_H = 0.12;           // 모델 키 → 월드 축척. 산과 숲 앞에서 사람은 개미만 하다.
const DIM = { inf: { x: 0.056, z: 0.056 }, cav: { x: 0.124, z: 0.068 } };   // 앞뒤·좌우 간격
const FXK = INF_H / 0.78;

function soldierCount(strength) {
  return Math.max(1, Math.min(MAX_SOLDIERS, Math.round(strength)));
}

// 진형별 대열 좌표 (로컬: +x = 정면, z = 좌우). 반환: [[x, z], ...]
function formationLayout(form, n, cav, garrisonR) {
  const { x: sx, z: s } = cav ? DIM.cav : DIM.inf;   // 앞뒤·좌우 간격
  const pts = [];
  if (garrisonR) {
    // 도시 주둔: 성곽 바깥을 두르는 고리.
    let placed = 0, rad = garrisonR * 1.45 + 0.1;
    while (placed < n) {
      const cap = Math.max(6, Math.floor(2 * Math.PI * rad / s));
      const cnt = Math.min(cap, n - placed);
      for (let i = 0; i < cnt; i++) {
        const ang = (i / cap) * Math.PI * 2;
        pts.push([Math.cos(ang) * rad, Math.sin(ang) * rad]);
      }
      placed += cnt; rad += sx;
    }
    return pts;
  }
  if (form === "jangsa") {
    // 장사진: 좁은 종대 (가로:세로 ≈ 1:4). 길고 가늘다 — 측면이 통째로 드러난다.
    const cols = Math.max(2, Math.round(Math.sqrt(n) / (cav ? 1.5 : 1.8)));
    const rows = Math.ceil(n / cols);
    for (let i = 0; i < n; i++) {
      const r = Math.floor(i / cols), c = i % cols;
      pts.push([(rows / 2 - r) * sx, (c - (cols - 1) / 2) * s]);
    }
  } else if (form === "bangwon") {
    // 방원진: 동심원. 어느 쪽에서 봐도 같은 얼굴.
    let placed = 0, k = 1;
    k = Math.max(1, Math.round(Math.sqrt(n) * 0.3));   // 가운데를 비워 본영 자리를 만든다
    while (placed < n) {
      const cap = Math.max(6, Math.floor(2 * Math.PI * k * sx / s));
      const cnt = Math.min(cap, n - placed);
      for (let i = 0; i < cnt; i++) {
        const ang = (i / cap) * Math.PI * 2 + k * 0.4;
        pts.push([Math.cos(ang) * k * sx, Math.sin(ang) * k * sx]);
      }
      placed += cnt; k++;
    }
  } else if (form === "hakik") {
    // 학익진: 전방으로 오목한 초승달. 중앙이 물러나고 양 날개가 나간다.
    const ranks = Math.max(2, Math.round(Math.sqrt(n) / (cav ? 6 : 3.6)));
    const per = Math.ceil(n / ranks);
    const ARC = 2.3;
    const R = Math.max(1.2, per * s / ARC);
    for (let i = 0; i < n; i++) {
      const rk = Math.floor(i / per), j = i % per;
      const t = per > 1 ? j / (per - 1) - 0.5 : 0;
      const ang = t * ARC;
      const rr = R + rk * sx;
      pts.push([R * 0.72 - rr * Math.cos(ang), rr * Math.sin(ang)]);
    }
  } else {
    // 어린진: 쐐기. 선두 1 → 2 → 3 … 물고기 비늘처럼 뒤로 넓어진다.
    let row = 0, placed = 0;
    while (placed < n) {
      const wdt = cav ? 1 + row * 2 : 1 + row;
      const cnt = Math.min(wdt, n - placed);
      for (let i = 0; i < cnt; i++) pts.push([-row * sx * 0.92, (i - (cnt - 1) / 2) * s]);
      placed += cnt; row++;
    }
    const shift = row * sx * 0.58;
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
  const inst = new THREE.InstancedMesh(M3.lodGeo(a.type, 0), sm.mat, raw.length);
  sm.u.uH.value = cav ? CAV_H : INF_H;
  sm.u.uCav.value = cav ? 1 : 0;
  inst.customDepthMaterial = sm.depth;
  inst.castShadow = true;
  inst.receiveShadow = true;
  inst.frustumCulled = false;   // 인스턴스 분포가 넓어 기본 바운딩으로는 잘못 컬링된다
  inst.renderOrder = 20;
  g.add(inst);
  // 산이나 절벽 뒤에 가린 병사는 세력색 점묘로 비쳐 보인다. 지형 다음, 나무·병사보다
  // 먼저 그려서 실제로 보이는 병사는 그 위에 덮인다.
  const ghost = new THREE.InstancedMesh(M3.lodGeo(a.type, 0), ghostMaterial(hex), 1);
  ghost.instanceMatrix = inst.instanceMatrix; ghost.count = raw.length;
  ghost.frustumCulled = false; ghost.renderOrder = 1;
  g.add(ghost);
  // 부대기: 200명마다 하나
  const pen = new THREE.InstancedMesh(M3.PENNANT, sm.mat, Math.ceil(raw.length / 200) + 1);
  pen.frustumCulled = false; pen.castShadow = true; pen.renderOrder = 20; pen.count = 0;
  g.add(pen);
  let ext = 0.3;
  const pts = raw.map(([x, z], i) => {
    const h1 = ((i * 2654435761) >>> 0) / 4294967295;
    const h2 = (Math.imul(i * 40503 + 977, 2246822519) >>> 0) / 4294967295;
    // 백 명 남짓의 대(隊)마다 틈을 둔다 — 통짜 덩어리가 아니라 대오로 보이게.
    const D = cav ? DIM.cav : DIM.inf, block = !garrisonR && (a.formation || "eorin") !== "bangwon" ? 1 : 0;
    const px = x + (h1 - 0.5) * D.x * 0.3 + block * Math.round(x / (D.x * 10)) * D.x * 1.8;
    const pz = z + (h2 - 0.5) * D.z * (cav ? 0.2 : 0.3) + block * Math.round(z / (D.z * 12)) * D.z * 1.8;
    ext = Math.max(ext, Math.hypot(px, pz));
    // 주둔 고리는 바깥을 본다; 대열은 정면(+x)을 본다.
    return { x: px, z: pz, jit: (h2 - 0.5) * 0.018, h1, h2, yaw: garrisonR ? -Math.atan2(pz, px) : (h1 - 0.5) * 0.2, sc: (cav ? CAV_H : INF_H) * (0.92 + h2 * 0.16) };
  });

  // 군기: 대열 한가운데. 천에 장수의 성을 쓴다.
  const std = new THREE.Group();
  const poleH = 0.75 + Math.sqrt(pts.length) * 0.006;
  const pole = new THREE.Mesh(POLE_GEO, MAT.pole);
  pole.scale.y = poleH; pole.position.y = poleH / 2;
  const fin = new THREE.Mesh(FINIAL_GEO, MAT.gold); fin.scale.setScalar(0.5); pole.scale.x = pole.scale.z = 0.5; fin.position.y = poleH + 0.04;
  const bw = 0.24 + Math.sqrt(pts.length) * 0.0022;
  const flag = M3.bannerMesh(hex, glyph, bw, bw * 1.4);
  flag.position.y = poleH - bw * 0.75;
  for (const m of [pole, fin, flag]) { m.castShadow = true; m.renderOrder = 20; std.add(m); }
  g.add(std);

  // 지면 고리: 선택(금빛) / 교전(붉은 맥동)
  const ringGeo = new THREE.RingGeometry(ext + 0.15, ext + 0.185, 96);
  ringGeo.rotateX(-Math.PI / 2);
  const mkRing = (color) => {
    const r = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({
      color, transparent: true, opacity: 0, depthWrite: false, depthTest: false, side: THREE.DoubleSide, toneMapped: false }));
    r.position.y = 0.1; r.renderOrder = 19; r.visible = false; g.add(r); return r;
  };
  // 병사별 현재 위치. 다시 짜는 대열은 서 있던 자리에서 이어 걷는다.
  const cx = new Float32Array(pts.length).fill(NaN), cz = new Float32Array(pts.length).fill(NaN);
  const cf = new Float32Array(pts.length).fill(NaN), cv = new Float32Array(pts.length);     // 바라보는 방향, 걷는 정도
  const F32 = () => new Float32Array(pts.length), goX = F32(), goZ = F32(), tf = F32(), ft = F32(), px = F32(), pz = F32(), cy = F32(), gw = F32(), vx = F32(), vz = F32();   // 목표 자리·방향, 싸우는 정도, 직전 자리, 높이
  if (prev && prev.cx) { const m = Math.min(pts.length, prev.n); cx.set(prev.cx.subarray(0, m)); cz.set(prev.cz.subarray(0, m)); cf.set(prev.cf.subarray(0, m)); ft.set(prev.ft.subarray(0, m)); gw.set(prev.gw.subarray(0, m)); vx.set(prev.vx.subarray(0, m)); vz.set(prev.vz.subarray(0, m)); cy.set(prev.cy.subarray(0, m)); }
  // 바로 뒷사람: 앞줄이 쓰러지면 그 자리를 메우러 한 걸음씩 나온다.
  const behind = new Int32Array(pts.length).fill(-1);
  if (!garrisonR) {
    const D = cav ? DIM.cav : DIM.inf, at = new Map(), K = (x, z) => Math.round(x / D.x) * 4096 + Math.round(z / D.z);
    raw.forEach(([x, z], i) => at.set(K(x, z), i));
    raw.forEach(([x, z], i) => { for (const o of [0, 1, -1]) { const j = at.get(K(x - D.x, z + o * D.z * 0.6)); if (j > i) { behind[i] = j; break; } } });
  }
  // 방향별로 대열이 뻗은 길이 (겹침 해소용) — 매 프레임 수천 명을 훑지 않도록 미리 잰다.
  const sup = new Float32Array(32);
  for (let k = 0; k < 32; k++) {
    const cx = Math.cos(k / 32 * Math.PI * 2), sz = Math.sin(k / 32 * Math.PI * 2);
    for (const p of pts) { const d = p.x * cx + p.z * sz; if (d > sup[k]) sup[k] = d; }
  }
  return { group: g, inst, ghost, pen, sup, n: pts.length, hi: null, lod: 0, sm, std, pts, ext, cav, owner: a.ownerId, ring: mkRing(hex), sel: mkRing(0xffe9a0), poseKey: "",
    cx, cz, cf, cv, goX, goZ, tf, ft, px, pz, cy, gw, vx, vz, form: a.formation || "eorin", flow: prev ? prev.flow : 0, behind, mk: 0, front: 0, born: performance.now(), rematch: !!prev, fold: false, settled: false, shuffle: 0,
    hist: [], speed: 0, ox: 0, oz: 0, hex, type: a.type, fx: 1, fz: 0, foeK: 0, volley: Math.random() * 1.7 };
}
function freeArmy(e, keepMat) {
  scene.remove(e.group);
  e.inst.dispose(); e.pen.dispose(); if (e.hi) e.hi.dispose();
  e.ring.geometry.dispose(); e.ring.material.dispose(); e.sel.material.dispose();
  e.std.children[2].geometry.dispose(); e.std.children[2].material.dispose();
  if (e.reach) { e.reach.geometry.dispose(); e.reach.material.dispose(); }
  if (!keepMat) e.sm.dispose();
}

// --- 지형에 맞춘 대열 ---------------------------------------------------------
// 진형을 펼칠 자리가 있으면 진형대로, 없으면(협곡·산비탈·강가) 지나온 길을 따라
// "길 폭만큼만" 채우며 늘어선다. 간격은 평면 거리가 아니라 비탈을 따라 잰 거리다.
function tileKind(x, z) {
  const m = state.gameView.map, tx = Math.floor(x), tz = Math.floor(z);
  return tx < 0 || tz < 0 || tx >= m.width || tz >= m.height ? "peak" : m.tiles[tz * m.width + tx];
}
function blockedAt(x, z, onRock) {
  const t = tileKind(x, z);
  if (t === "peak" || t === "deep_river" || (t === "mountain" && !onRock)) return true;
  return H_STEP === 1 && cliffAt(x, z);
}
// 비탈이 45도 남짓을 넘으면 사람이 설 수 없는 벼랑이다 (서버 physics.MAX_SLOPE 와 같은 값)
const CLIFF2 = 1.15 * 1.15;
function cliffAt(x, z) { sampleGround(x, z); return _hx * _hx + _hz * _hz > CLIFF2; }
function updateFold(e, now) {
  if (e.garrison) { e.fold = false; return; }
  if (now < (e.foldT || 0)) return;
  e.foldT = now + 200;
  const c = Math.cos(e.cur || 0), s = Math.sin(e.cur || 0), st = Math.max(1, (e.n / 160) | 0);
  let bad = 0, m = 0;
  for (let i = 0; i < e.n; i += st) {
    const p = e.pts[i]; m++;
    if (blockedAt(e.x + p.x * c - p.z * s, e.z + p.x * s + p.z * c, false)) bad++;
  }
  const want = tileKind(e.bx, e.bz) === "mountain" || bad / m > (e.fold ? 0.01 : 0.04);
  if (want === e.fold || (!want && now - (e.foldSince || 0) < 1200)) return;
  e.fold = want; e.foldSince = now; e.settled = false; e.rematch = true;
}

// 길(머리 → 지나온 자취)을 촘촘히 훑어 지점마다 좌우 여유 폭과 누적 넓이를 잰다.
const PX = [], PZ = [], PS = [], TURNS = [0, 0.35, -0.35, 0.7, -0.7, 1.1, -1.1, 1.5, -1.5];
let _qx = 0, _qz2 = 0;
function polyAt(d, hint) {
  let i = hint;
  while (i < PS.length - 2 && PS[i + 1] < d) i++;
  while (i > 0 && PS[i] > d) i--;
  const L = PS[i + 1] - PS[i] || 1, f = (d - PS[i]) / L;
  _qx = PX[i] + (PX[i + 1] - PX[i]) * f; _qz2 = PZ[i] + (PZ[i + 1] - PZ[i]) * f;
  return i;
}
function clearance(x, z, nx, nz, lim, onRock) {
  for (let s = 0.15; s <= lim + 0.3; s += 0.15) if (blockedAt(x + nx * s, z + nz * s, onRock)) return Math.max(0.16, s - 0.3);
  return lim;
}
const RW = { x: [], z: [], nx: [], nz: [], L: [], W: [], A: [], yaw: [], n: 0 };
function buildFlow(e, area, maxHalf) {
  PX.length = PZ.length = PS.length = 0;
  PX.push(e.x); PZ.push(e.z); PS.push(0);
  // 겹침 해소로 머리가 길에서 밀려나 있으면 가장 가까운 자취부터 잇는다.
  let q0 = 0, bd = 1e9;
  for (let q = 0; q < Math.min(25, e.hist.length); q++) { const d = Math.hypot(e.hist[q].x - e.x, e.hist[q].z - e.z); if (d < bd) { bd = d; q0 = q; } }
  let lx = e.x, lz = e.z, len = 0, dx = -Math.cos(e.cur || 0), dz = -Math.sin(e.cur || 0);
  for (let q = q0; q < e.hist.length; q++) {
    const h = e.hist[q], sx = h.x - lx, sz = h.z - lz, L = Math.hypot(sx, sz);
    if (L < 0.05) continue;
    len += L; PX.push(h.x); PZ.push(h.z); PS.push(len); lx = h.x; lz = h.z; dx = sx / L; dz = sz / L;
  }
  // 자취가 모자라면 걸을 수 있는 쪽으로 이어 붙인다 — 바위산을 뚫고 늘어서지 않게.
  for (let k = 0, a0 = Math.atan2(dz, dx); k < 70 && len < 46; k++) {
    let ang = a0;
    for (const t of TURNS) if (!blockedAt(lx + Math.cos(a0 + t) * 0.7, lz + Math.sin(a0 + t) * 0.7, false)) { ang = a0 + t; break; }
    a0 = ang; dx = Math.cos(ang); dz = Math.sin(ang); lx += dx * 0.7; lz += dz * 0.7; len += 0.7;
    PX.push(lx); PZ.push(lz); PS.push(len);
  }
  PX.push(lx + dx * 40); PZ.push(lz + dz * 40); PS.push(len + 40);
  const G = 0.12;                                // 훑는 간격 (비탈면을 따라 잰 길이)
  let d = 0, A = 0, r = 0, h0 = 0, h1 = 0, h2 = 0, pl = 9, pr = 9;
  for (; r < 700; r++) {
    h1 = polyAt(Math.max(0, d - 0.45), h1); const ax = _qx, az = _qz2;
    h2 = polyAt(d + 0.45, h2); let hx = ax - _qx, hz = az - _qz2; const hl = Math.hypot(hx, hz) || 1; hx /= hl; hz /= hl;
    h0 = polyAt(d, h0); const x = _qx, z = _qz2, nx = -hz, nz = hx;
    const onRock = tileKind(x, z) === "mountain", lim = onRock ? 0.9 : maxHalf;
    const L = pl = Math.min(clearance(x, z, -nx, -nz, lim, onRock), pl + 0.05), Rr = pr = Math.min(clearance(x, z, nx, nz, lim, onRock), pr + 0.05);
    const y = heightAt(x, z);
    const surf = Math.hypot(L, heightAt(x - nx * L, z - nz * L) - y) + Math.hypot(Rr, heightAt(x + nx * Rr, z + nz * Rr) - y);
    RW.x[r] = x; RW.z[r] = z; RW.nx[r] = nx; RW.nz[r] = nz; RW.L[r] = L; RW.W[r] = L + Rr; RW.A[r] = A; RW.yaw[r] = -Math.atan2(hz, hx);
    if (A > area) { r++; break; }
    A += surf * G;
    polyAt(d + G, h0);
    d += G / Math.hypot(1, (heightAt(_qx, _qz2) - y) / G);      // 비탈에서는 평면상 덜 나아간다
  }
  RW.n = r;
  // 방향별로 뻗은 길이 (겹침 해소용)
  const sup = e.supW || (e.supW = new Float32Array(32)); sup.fill(0.2);
  for (let k = 0; k < r; k += 4) for (let s = -1; s <= 1; s += 2) {
    const ox = RW.x[k] + RW.nx[k] * RW.W[k] * 0.5 * s - e.x, oz = RW.z[k] + RW.nz[k] * RW.W[k] * 0.5 * s - e.z;
    for (let t = 0; t < 32; t++) { const v = ox * DIR32[t * 2] + oz * DIR32[t * 2 + 1]; if (v > sup[t]) sup[t] = v; }
  }
  e.colLen = d;
}
const DIR32 = new Float32Array(64);
for (let k = 0; k < 32; k++) { DIR32[k * 2] = Math.cos(k / 32 * Math.PI * 2); DIR32[k * 2 + 1] = Math.sin(k / 32 * Math.PI * 2); }

// 높이와 기울기를 한 번에 — 병사 수만 명을 매 프레임 세우므로 가볍게.
let _hy = 0, _hx = 0, _hz = 0;
function sampleGround(x, y) {
  const { heights, gw, gh } = world;
  const fx = Math.max(0, Math.min(gw - 1.001, x / H_STEP)), fy = Math.max(0, Math.min(gh - 1.001, y / H_STEP));
  const x0 = fx | 0, y0 = fy | 0, kx = fx - x0, ky = fy - y0, i = y0 * gw + x0;
  const a = heights[i], d = heights[i + 1], b = heights[i + gw], c = heights[i + gw + 1];
  if (kx + ky <= 1) { _hx = d - a; _hz = b - a; _hy = a + _hx * kx + _hz * ky; }
  else { _hx = c - b; _hz = c - d; _hy = c - _hx * (1 - kx) - _hz * (1 - ky); }
  _hx /= H_STEP; _hz /= H_STEP;
  if (_hy < WADE) { _hy = WADE; _hx = _hz = 0; }      // 강은 허리까지 잠겨 건넌다
}
const WADE = -0.22 - INF_H * 0.42;

// 60fps 기준 비율 k 를 실제 프레임 시간에 맞춘다 — 느린 화면에서도 같은 빠르기로 움직인다.
let fDt = 1 / 60;
const ease = (k) => 1 - Math.pow(1 - k, fDt * 60);
const _A = new Float32Array(MAX_SOLDIERS + 64), _B = new Float32Array(MAX_SOLDIERS + 64);

// 자리 새로 배정: 진형이 바뀌거나 크게 방향을 틀면, 판자처럼 통째로 돌지 않고
// 저마다 가장 가까운 빈자리로 간다. (앞뒤로 줄을 세워 자르고, 줄 안에서 좌우로 맞춘다)
function reassign(e, n, dx, dz) {
  const TX = e.goX, TZ = e.goZ, TF = e.tf;
  const rows = Math.max(1, Math.round(Math.sqrt(n))), per = Math.ceil(n / rows);
  const order = (X, Z) => {
    const id = new Array(n);
    for (let i = 0; i < n; i++) { id[i] = i; _A[i] = -(X[i] * dx + Z[i] * dz); _B[i] = -X[i] * dz + Z[i] * dx; }
    id.sort((p, q) => _A[p] - _A[q]);
    const out = [];
    for (let r = 0; r < n; r += per) out.push(...id.slice(r, r + per).sort((p, q) => _B[p] - _B[q]));
    return out;
  };
  for (let i = 0; i < n; i++) if (!(e.cx[i] === e.cx[i])) { e.cx[i] = TX[i]; e.cz[i] = TZ[i]; e.cf[i] = TF[i]; }
  const slot = order(TX, TZ), man = order(e.cx, e.cz);
  // 자리 번호만 바꾼다: 사람(자리·방향·높이·속도·싸움 상태)은 통째로 옮겨 담아 아무도 움직이지 않는다.
  for (const arr of [e.cx, e.cz, e.cf, e.cy, e.ft, e.gw, e.vx, e.vz]) { const old = arr.slice(0, n); for (let k = 0; k < n; k++) arr[slot[k]] = old[man[k]]; }
}

// 전사: 그 자리에 쓰러지고, 바로 뒷사람들이 한 칸씩 나와 메운다.
function fell(e, lost, melee) {
  const c = Math.cos(e.cur || 0), s = Math.sin(e.cur || 0), chain = lost <= 400;
  let seen = 0;
  for (let k = 0; k < lost && e.n > 1; k++) {
    let q = (Math.random() * e.n) | 0;
    if (melee) {
      let bd = -1e9;
      for (let t = 0; t < 16; t++) {
        const w = (Math.random() * e.n) | 0, d = e.ft[w] * 2 + Math.random();
        if (d > bd) { bd = d; q = w; }
      }
    }
    if (fx && e.group.visible && seen < 45 && (lost < 8 || k % 2 === 0) && e.cx[q] === e.cx[q]) { seen++; fx.fallen(e.hex, e.type, e.cx[q], e.cz[q], -(e.cf[q] || 0)); }
    const last = e.n - 1;
    if (chain) {
      let a = q;
      for (let t = 0; t < 200; t++) { const b = e.behind[a]; if (b < 0 || b >= last) break; e.cx[a] = e.cx[b]; e.cz[a] = e.cz[b]; e.cf[a] = e.cf[b]; e.cy[a] = e.cy[b]; e.ft[a] = e.ft[b]; e.gw[a] = e.gw[b]; e.vx[a] = e.vx[b]; e.vz[a] = e.vz[b]; a = b; }
      if (a !== last) {
        { e.cx[a] = e.cx[last]; e.vx[a] = e.vx[last]; e.vz[a] = e.vz[last]; e.cz[a] = e.cz[last]; e.cf[a] = e.cf[last]; e.cy[a] = e.cy[last]; e.ft[a] = e.ft[last]; e.gw[a] = e.gw[last]; }
      }
    }
    e.n--;
  }
  e.settled = false;
}

// 병사 하나하나가 부피를 가진 입자로 움직인다 (e.cx, e.cz = 지금 서 있는 곳).
//   aimArmy   : 저마다 가고 싶은 곳을 정하고 한 걸음 내딛는다
//   solveCrowd: 겹친 만큼 서로 밀어내고 결을 맞춘다 (crowd.js) — 부대가 유체처럼 흐른다
//   drawArmy  : 땅에 발을 붙여 그린다
// 가까이 당기면 시선이 머무는 곳의 병사만 정밀 모델(e.hi)로 옮겨 그린다.
const HI_CAP = 2600, Crowd = window.SAMCrowd;
function aimArmy(e, wx, wz, yaw, hiR, stride) {
  const n = e.n, focusX = state.camera.x + 0.5, focusZ = state.camera.y + 0.5, fold = e.fold;
  const useHi = hiR > 0 && Math.hypot(wx - focusX, wz - focusZ) < hiR + Math.max(e.ext, fold ? e.colLen || 9 : 0);
  const key = wx.toFixed(3) + "," + wz.toFixed(3) + "," + yaw.toFixed(3) + "," + fold + "," + e.foeK.toFixed(2) + "," + e.fx.toFixed(1) + "," + e.fz.toFixed(1) + "," + n + "," + stride + (e.strayK > 0.02 ? "," + e.strayK.toFixed(2) + Math.floor(M3.uTime.value * 2) : "")
    + (useHi ? "," + focusX.toFixed(1) + "," + focusZ.toFixed(1) + "," + hiR.toFixed(1) : "");
  // 화면 밖에 있다 다시 들어온 부대는 이미 자리를 잡은 모습으로 나타난다.
  const nowT = performance.now(), away = nowT - (e.poseT || 0) > 1500; e.poseT = nowT;
  e.asleep = key === e.poseKey && e.settled && e.mk < 0.01;
  if (e.asleep) { e.shuffle = 0; return; }
  e.poseKey = key; e.useHi = useHi; e.hiR = hiR; e.yaw = yaw;
  const TX = e.goX, TZ = e.goZ, TF = e.tf, TW = e.ft, GW = e.gw, cx = e.cx, cz = e.cz, cF = e.cf;
  const c = Math.cos(yaw), sn = Math.sin(yaw);
  const D = e.cav ? DIM.cav : DIM.inf, cell = D.x * D.z * 1.15;     // 한 사람이 차지하는 비탈면 넓이
  if (fold) buildFlow(e, n * cell, Math.min(2.4, Math.sqrt(n * cell) * 0.5));

  const sk = e.strayK || 0, tm0 = M3.uTime.value;
  // 1) 대열에서의 제자리
  const yC = heightAt(wx, wz);
  let r = 0;
  for (let i = 0; i < n; i += stride) {
    const p = e.pts[i];
    if (fold) {
      const a = (i + 0.5) * cell;
      while (r < RW.n - 2 && RW.A[r + 1] < a) r++;
      const q = Math.min(r + 1, RW.n - 1), f = q > r ? Math.min(1, (a - RW.A[r]) / (RW.A[q] - RW.A[r] || 1)) : 0;
      // 고정된 좌우 비율(황금비 수열) — 길 폭이 변해도 자리가 튀지 않고 부드럽게 좁아진다
      const u = (i * 0.6180339887) % 1, lat = -(RW.L[r] + (RW.L[q] - RW.L[r]) * f) + (RW.W[r] + (RW.W[q] - RW.W[r]) * f) * u;
      TX[i] = RW.x[r] + (RW.x[q] - RW.x[r]) * f + (RW.nx[r] + (RW.nx[q] - RW.nx[r]) * f) * lat;
      TZ[i] = RW.z[r] + (RW.z[q] - RW.z[r]) * f + (RW.nz[r] + (RW.nz[q] - RW.nz[r]) * f) * lat;
      TF[i] = RW.yaw[r] + p.yaw;
    } else {
      let ox = p.x * c + p.z * sn, oz = p.z * c - p.x * sn;
      if (!e.garrison) {
        // 비탈에서는 같은 간격이 평면상 더 짧다: 비탈면을 따라 잰 거리가 간격이 되게 줄인다.
        const r2 = ox * ox + oz * oz, dh = heightAt(wx + ox, wz + oz) - yC;
        if (dh * dh > 0.003 && r2 > 0.01) { const k = 1 / Math.sqrt(1 + dh * dh / r2); ox *= k; oz *= k; }
        for (let k = 0; k < 7 && blockedAt(wx + ox, wz + oz, false); k++) { ox *= 0.8; oz *= 0.8; }
      }
      TF[i] = p.yaw + yaw;
      if (sk > 0 && p.h2 < sk) {        // 대열에서 떨어져 나온 병사: 제자리를 잃고 진 둘레를 헤맨다
        const an = p.h1 * 40 + tm0 * (p.h1 - 0.5) * 0.12, rr = (0.35 + ((p.h1 * 7.3) % 1) * 1.5) * (0.5 + sk);
        ox += Math.cos(an) * rr; oz += Math.sin(an) * rr; TF[i] += (p.h1 - 0.5) * 5 * sk;
      }
      TX[i] = wx + ox; TZ[i] = wz + oz;
    }
  }
  if (e.rematch && stride === 1 && !away) reassign(e, n, c, -sn);
  e.rematch = false;

  // 2) 백병전: 가장 가까운 적에게 끌린다. 앞이 막힌 병사는 옆으로 흘러 적의 옆구리로 돌아 든다.
  //    시간이 갈수록(e.flow) 더 먼 뒷줄까지 풀려나와 접촉면이 넓어진다.
  const F = e.mk > 0.01 ? fieldOf(e.owner) : null, tm = M3.uTime.value;
  const wrap = e.form === "hakik" ? 2.2 : 0;      // 학익진은 날개가 멀리까지 돌아 들어간다
  const reach = (e.garrison ? 0.5 : 0.7 + (1.7 + wrap) * e.flow) * e.mk, leash = e.garrison ? 0.35 : 0.7 + (1.5 + wrap) * e.flow, foeYaw = -Math.atan2(e.fz, e.fx);
  for (let i = 0; i < n; i += stride) {
    const p = e.pts[i], x0 = cx[i], z0 = cz[i];
    let w = 0;
    if (F && x0 === x0) {
      const S = Crowd.sample(F, x0, z0);
      // 나아갈지 제자리를 지킬지 병사마다 분명히 정한다 (어중간하면 한 줄로 몰려 뭉친다).
      const g0 = GW[i], on = S.d < reach * (g0 > 0.5 ? 1.35 : 0.75 + p.h1 * 0.3);
      GW[i] = on ? Math.min(1, g0 + fDt * 1.4) : Math.max(0, g0 - fDt * 0.8);
      if (GW[i] > 0 && S.d < 90) {
        w = GW[i] * GW[i] * (3 - 2 * GW[i]);
        const sway = S.d < 0.45 ? Math.sin(tm * (0.7 + p.h2 * 0.6) + p.h1 * 40) * 0.05 : 0;      // 밀고 밀리는 실랑이
        const go = Math.max(-0.03, Math.min(0.6, S.d - 0.1)) + sway, side = S.d < 0.45 ? Math.sin(tm * (0.4 + p.h1 * 0.5) + p.h2 * 40) * 0.035 : 0;
        let gx = x0 + S.x * go - S.z * side - TX[i], gz = z0 + S.z * go + S.x * side - TZ[i]; const L = Math.hypot(gx, gz);
        if (L > leash) { gx *= leash / L; gz *= leash / L; }
        { // 제자리가 적 너머에 있어도 전선을 뚫고 지나가지는 않는다: 적 쪽으로는 딱 창 끝까지만
          const ax = TX[i] + gx - x0, az = TZ[i] + gz - z0, over = ax * S.x + az * S.z - go;
          if (over > 0) { gx -= S.x * over; gz -= S.z * over; } }
        TX[i] += gx * w; TZ[i] += gz * w;
        TF[i] = lerpAngle(TF[i], -Math.atan2(S.z, S.x) + (p.h1 - 0.5) * 0.7, w);
        const f = S.d < 0.3 ? 1 : S.d > 0.6 ? 0 : (0.6 - S.d) / 0.3;
        TW[i] += (f * e.mk - TW[i]) * ease(0.12);
      } else TW[i] *= 1 - ease(0.08);
    } else { if (TW[i] > 0) TW[i] *= 1 - ease(0.08); if (GW[i] > 0) GW[i] = Math.max(0, GW[i] - fDt * 0.8); }
    if (e.foeK > 0.01 && w < 0.5 && !e.garrison) TF[i] = lerpAngle(TF[i], foeYaw, e.foeK * 0.85 * (1 - w * 2));      // 아직 닿지 않은 병사도 적 쪽을 본다
  }

  // 3) 한 걸음 — 사람(말)이 낼 수 있는 속도까지만. 비탈에서는 오르내린 높이까지가 걸은 거리다.
  const ls = e.lastStride || stride; e.lastStride = stride;
  const base = ((e.cav ? 0.5 : 0.32) + e.speed3 * 1.05 + (e.slide || 0) * 0.6) * fDt, catchUp = 0.4 * fDt, kGo = ease(0.2);
  // 안쪽이든 바깥쪽이든 모든 병사의 한계는 같다: 제 행군 속도를 조금 웃도는 걸음까지만.
  const cap = (e.top || 1) * 1.15 * fDt;
  const dash = (e.cav ? 0.7 : 0.35) * Math.max(1, e.speed * 0.5) * fDt, kUp = ease(0.09), kDn = ease(0.3), VX = e.vx, VZ = e.vz;       // 뒤처진 병사가 더 낼 수 있는 속도의 한계
  e.move = Math.min(cap * 1.05, (base + dash) * 1.15);
  let lagX = 0, lagZ = 0;
  for (let i = 0; i < n; i += stride) {
    const gx = TX[i], gz = TZ[i];
    if (away || !(cx[i] === cx[i])) { cx[i] = gx; cz[i] = gz; cF[i] = TF[i]; e.cy[i] = heightAt(gx, gz); }
    else if (i % ls) { cx[i] = gx + lagX; cz[i] = gz + lagZ; cF[i] = cF[i - i % ls]; }        // 멀리서 생략됐던 병사: 옆 사람과 나란히
    if (away) VX[i] = VZ[i] = 0;
    e.px[i] = cx[i]; e.pz[i] = cz[i];
    const mx = gx - cx[i], mz = gz - cz[i], md = Math.sqrt(mx * mx + mz * mz);
    let ux = 0, uz = 0;
    if (md > 0.0005) {
      sampleGround(cx[i], cz[i]);
      const s = (_hx * mx + _hz * mz) / md, slow = Math.sqrt(1 + s * s) * (s > 0 ? 1 + s * 0.35 : 1);      // 걷는 방향의 기울기
      const k = Math.min(md * kGo, Math.min(cap, base + Math.min(md * catchUp, dash)) / slow) / md;
      ux = mx * k; uz = mz * k;
    }
    // 관성: 물살처럼 서서히 빨라지고 서서히 멎는다 (갑자기 튀어 나가지 않는다)
    if (fDt > 0) {
      const tx = ux / fDt, tz = uz / fDt, kk = tx * tx + tz * tz > VX[i] * VX[i] + VZ[i] * VZ[i] ? kUp : kDn;
      VX[i] += (tx - VX[i]) * kk; VZ[i] += (tz - VZ[i]) * kk;
      cx[i] += VX[i] * fDt; cz[i] += VZ[i] * fDt;
    }
    lagX = cx[i] - TX[i]; lagZ = cz[i] - TZ[i];
  }
}

// 편마다 적까지의 거리장. 백병전이 있을 때만, 몇 프레임에 한 번씩 새로 만든다.
const fields = new Map(); let fieldTick = 0;
function fieldOf(owner) { const f = fields.get(owner); return f && f.ok ? f : null; }
function buildFields() {
  const fighting = [];
  for (const e of armyPool.values()) if (e.melee && e.x != null && e.group.visible) fighting.push(e);
  if (!fighting.length) { fields.clear(); return; }
  if (fieldTick++ % 5 && fields.size) return;
  const S = Crowd.FC * (Crowd.FMAX - 2);
  let x0 = 1e9, z0 = 1e9, x1 = -1e9, z1 = -1e9;
  for (const e of fighting) { const r = e.ext + 3; x0 = Math.min(x0, e.x - r); z0 = Math.min(z0, e.z - r); x1 = Math.max(x1, e.x + r); z1 = Math.max(z1, e.z + r); }
  if (x1 - x0 > S) { x0 = Math.max(x0, Math.min(x1 - S, state.camera.x + 0.5 - S / 2)); x1 = x0 + S; }       // 너무 넓으면 보고 있는 곳부터
  if (z1 - z0 > S) { z0 = Math.max(z0, Math.min(z1 - S, state.camera.y + 0.5 - S / 2)); z1 = z0 + S; }
  const owners = new Set(fighting.map((e) => e.owner));
  for (const o of fields.keys()) if (!owners.has(o)) fields.delete(o);
  for (const o of owners) {
    let f = fields.get(o); if (!f) fields.set(o, f = Crowd.makeField());
    Crowd.buildField(f, fighting.filter((e) => e.owner !== o).map((e) => ({ n: e.n, x: e.cx, z: e.cz, stride: e.lastStride || 1 })), [x0, z0, x1, z1]);
  }
}

const crowdBlocked = (x, z) => { const t = tileKind(x, z); return t === "peak" || t === "deep_river" || (H_STEP === 1 && cliffAt(x, z)); };
let crowdTick = 0;
function solveCrowd(list) {
  const groups = []; let awake = 0;
  for (const e of list) if (e.lastStride === 1 && e.cx[0] === e.cx[0]) {
    if (!e.asleep) awake += e.n;
    groups.push({ n: e.n, x: e.cx, z: e.cz, y: e.cy, px: e.px, pz: e.pz, side: e.owner, asleep: e.asleep,
      rad: (e.cav ? 0.034 : 0.027) + e.mk * (e.cav ? 0.004 : 0.006), mass: (e.cav ? 3 : 1) * (e.garrison ? 4 : 1), move: e.move });
  }
  if (!awake || (awake > 26000 && crowdTick++ & 1)) return;        // 아주 큰 싸움은 한 프레임 걸러 푼다
  state.__crowdTouch = Crowd.solve(groups, crowdBlocked);
}

function drawArmy(e, stride) {
  if (e.asleep) return;
  const n = e.n, wx = e.x, wz = e.z, yaw = e.yaw, hiR = e.hiR, useHi = e.useHi, focusX = state.camera.x + 0.5, focusZ = state.camera.y + 0.5, nowT = performance.now();
  if (useHi && !e.hi) {
    e.hi = new THREE.InstancedMesh(M3.lodGeo(e.type, 2), e.sm.mat, Math.min(HI_CAP, e.pts.length));
    e.hi.customDepthMaterial = e.sm.depth;
    e.hi.castShadow = e.hi.receiveShadow = true; e.hi.frustumCulled = false; e.hi.renderOrder = 20;
    e.group.add(e.hi);
  }
  const c = Math.cos(yaw), sn = Math.sin(yaw), y0 = e.group.position.y;
  const big = Math.sqrt(stride), tilt = e.cav ? 0.8 : -0.4;
  const lo4 = e.inst.instanceMatrix.array, hi = useHi ? e.hi.instanceMatrix.array : null, pn = e.pen.instanceMatrix.array;
  const hiR2 = hiR * hiR, hiCap = useHi ? e.hi.instanceMatrix.count : 0, cx = e.cx, cz = e.cz, cF = e.cf, cv = e.cv, cy = e.cy, TW = e.ft;
  const kTurn = ease(0.16), kV = ease(0.2), full = (e.cav ? 0.7 : 0.4) * Math.max(fDt, 1e-4);
  let nl = 0, nh = 0, np = 0, most = 0, moved = 0, cnt = 0;
  for (let i = 0; i < n; i += stride) {
    const p = e.pts[i], gx = cx[i], gz = cz[i], mx = gx - e.px[i], mz = gz - e.pz[i];
    sampleGround(gx, gz);
    const my = _hy - cy[i], went = Math.min(0.5, Math.sqrt(mx * mx + mz * mz + my * my)); cy[i] = _hy;
    if (went > most) most = went;
    if (went > full * 0.15) { moved += went; cnt++; }
    cv[i] += (Math.min(1, went / full) - cv[i]) * kV;
    let face = e.tf[i]; const dx = e.goX[i] - gx, dz = e.goZ[i] - gz, md = Math.sqrt(dx * dx + dz * dz);
    if (md > 0.22 && TW[i] < 0.3) face = lerpAngle(face, -Math.atan2(dz, dx), Math.min(1, (md - 0.22) * 4));   // 자리를 옮길 때는 가는 쪽을 본다
    face = cF[i] = lerpAngle(cF[i], face, kTurn);
    const cf = Math.cos(face), sf = Math.sin(face), g = (_hx * cf - _hz * sf) * tilt;   // tan(기울기)
    const ca = 1 / Math.sqrt(1 + g * g), sa = g * ca, t = face - yaw, ct = Math.cos(t), st = Math.sin(t);
    const ox = gx - wx, oz = gz - wz, sc = p.sc;
    let arr = lo4, q;
    const fdx = gx - focusX, fdz = gz - focusZ;
    if (nh < hiCap && fdx * fdx + fdz * fdz < hiR2) { arr = hi; q = nh++ * 16; } else q = nl++ * 16;
    const lx = ox * c - oz * sn, ly = _hy - y0, lz = ox * sn + oz * c;
    // 멀리서는 몇 명 걸러 그리되 폭만 넓혀 밀도를 지킨다.
    // 행렬의 빈칸(w)에 "싸우는 정도"와 "걷는 정도"를 아주 작은 수로 실어 셰이더에 넘긴다.
    arr[q] = ct * ca * sc; arr[q + 1] = sa * sc; arr[q + 2] = -st * ca * sc; arr[q + 3] = TW[i] * 1e-6;
    arr[q + 4] = -ct * sa * sc; arr[q + 5] = ca * sc * (stride > 1 ? 1.15 : 1); arr[q + 6] = st * sa * sc; arr[q + 7] = cv[i] * 1e-6;
    arr[q + 8] = st * sc * big; arr[q + 9] = 0; arr[q + 10] = ct * sc * big; arr[q + 11] = 0;
    arr[q + 12] = lx; arr[q + 13] = ly; arr[q + 14] = lz; arr[q + 15] = 1;
    if (i % 200 === 96 && np < e.pen.instanceMatrix.count) {
      const w = np++ * 16, f = INF_H * 1.05;
      pn.fill(0, w, w + 16);
      pn[w] = ct * f; pn[w + 2] = -st * f; pn[w + 5] = f; pn[w + 8] = st * f; pn[w + 10] = ct * f;
      pn[w + 12] = lx; pn[w + 13] = ly; pn[w + 14] = lz; pn[w + 15] = 1;
    }
  }
  if (most > 0.03 * Math.max(fDt, 1e-4)) e.moveT = nowT;
  e.settled = fDt > 0 && nowT - (e.moveT || 0) > 700;
  e.shuffle = cnt ? moved / cnt : 0;
  e.inst.count = e.ghost.count = nl; e.inst.instanceMatrix.needsUpdate = true;
  e.pen.count = np; e.pen.instanceMatrix.needsUpdate = true;
  if (e.hi) { e.hi.count = useHi ? nh : 0; if (nh) e.hi.instanceMatrix.needsUpdate = true; }
}

function lerpAngle(cur, want, k) {
  let d = want - cur;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return cur + d * k;
}

// --- 겹침 해소 ---------------------------------------------------------------
// 서버의 부대는 한 점이지만 화면의 대열에는 부피가 있다. 대열끼리 겹치면 서로 밀어내
// 전열만 맞물리게 한다. 표식·클릭 판정도 밀린 위치(armyRenderPos)를 쓴다.
const spread = [];
function supportOf(e, dx, dz) {          // (dx,dz) 방향으로 대열이 뻗은 길이
  if (e.garrison) return e.ext;
  if (e.fold && e.supW) return e.supW[(Math.round(Math.atan2(dz, dx) / (Math.PI * 2) * 32) + 32) % 32];
  const c = Math.cos(e.cur || 0), s = Math.sin(e.cur || 0), lx = dx * c + dz * s, lz = -dx * s + dz * c;
  return e.sup[(Math.round(Math.atan2(lz, lx) / (Math.PI * 2) * 32) + 32) % 32];
}
// 맞붙은 두 대열은 앞줄만 얕게 맞물린다. 통째로 포개지지 않는다.
function meld(a, b) { return 0.3 + 0.9 * Math.min(a.flow || 0, b.flow || 0) * (a.garrison || b.garrison ? 0.2 : 1); }
function separateArmies() {
  for (const e of spread) { e.tx = 0; e.tz = 0; }
  // 백병전 중인 부대는 상대와 앞줄이 맞닿을 때까지 다가선다 (규칙상의 교전 거리는 몇 칸이지만
  // 눈에는 창을 맞댄 것으로 보여야 한다).
  for (const e of spread) {
    const o = e.melee && e.foe;
    if (!o || o.x == null || !o.group.visible || e.garrison) continue;
    let dx = o.bx - e.bx, dz = o.bz - e.bz; const d = Math.hypot(dx, dz) || 1; dx /= d; dz /= d;
    const gap = d - supportOf(e, dx, dz) - supportOf(o, -dx, -dz) + meld(e, o) - 0.3;      // 이만한 틈은 앞줄이 스스로 달려가 메운다
    if (gap > 0 && gap < 6) { const k = gap * (o.melee && o.foe === e && !o.garrison ? 0.5 : 1); e.tx += dx * k; e.tz += dz * k; }
  }
  for (let it = 0; it < 10; it++) {
    for (let i = 0; i < spread.length; i++) for (let j = i + 1; j < spread.length; j++) {
      const A = spread[i], B = spread[j];
      if (A.garrison && B.garrison) continue;
      let dx = B.bx + B.tx - A.bx - A.tx, dz = B.bz + B.tz - A.bz - A.tz, d = Math.hypot(dx, dz);
      const rise = (A.gy || 0) - (B.gy || 0);                      // 위아래로 떨어진 만큼도 거리다
      if (d > (A.fold ? Math.max(A.ext, A.colLen || 0) : A.ext) + (B.fold ? Math.max(B.ext, B.colLen || 0) : B.ext) + 0.4) continue;
      if (d < 0.2) { dx = Math.cos(i * 2.4 + j); dz = Math.sin(i * 2.4 + j); d = 1; } else { dx /= d; dz /= d; }
      const real = Math.hypot(B.bx + B.tx - A.bx - A.tx, B.bz + B.tz - A.bz - A.tz, rise);
      const foe = A.owner !== B.owner;
      // 적과는 앞줄이 창 길이만큼 맞물리고, 아군끼리는 간격을 둔다.
      const over = supportOf(A, dx, dz) + supportOf(B, -dx, -dz) + (foe ? -meld(A, B) : 0.3) - real;            // 적과의 얕은 겹침은 병사들이 물러서며 푼다
      if (over <= 0) continue;
      const wa = A.garrison ? 0 : B.garrison ? 1 : 0.5, k = over * 0.6;
      A.tx -= dx * k * wa; A.tz -= dz * k * wa; B.tx += dx * k * (1 - wa); B.tz += dz * k * (1 - wa);
    }
  }
  for (const e of spread) {
    const L = Math.hypot(e.tx, e.tz), cap = 5.5;
    if (L > cap) { e.tx *= cap / L; e.tz *= cap / L; }
    // 밀려나더라도 절벽 위나 강 한가운데로는 가지 않는다.
    const rock = tileKind(e.bx, e.bz) === "mountain";
    for (let k = 0; k < 5 && blockedAt(e.bx + e.tx, e.bz + e.tz, rock); k++) { e.tx *= k < 4 ? 0.6 : 0; e.tz *= k < 4 ? 0.6 : 0; }
    // 목표를 천천히 따라가고, 조금 어긋난 정도로는 움직이지 않는다 — 여럿이 얽혀도 떠밀려 다니지 않게.
    const young = performance.now() - e.born < 1200 && !e.moved, f = young ? 1 : ease(e.speed > 0.2 ? 0.08 : 0.02);
    e.sx = (e.sx || 0) + (e.tx - (e.sx || 0)) * f; e.sz = (e.sz || 0) + (e.tz - (e.sz || 0)) * f;
    const off = Math.hypot(e.sx - e.ox, e.sz - e.oz);
    if (off > 0.35) e.shove = true; else if (off < 0.06) e.shove = false;
    if (!e.shove && !young) { e.slide = 0; continue; }
    const gx = (e.sx - e.ox) * ease(0.07), gz = (e.sz - e.oz) * ease(0.07), g = Math.hypot(gx, gz);
    // 행군 속도(e.speed)는 서버 위치로만 잰다 — 여기서 밀린 몫이 들어가면 스스로 빨라진다.
    const lim = young ? 9 : ((e.cav ? 0.4 : 0.25) + e.speed * 0.12) * fDt, k = g > lim ? lim / g : 1;
    e.ox += gx * k; e.oz += gz * k; e.slide = Math.min(1, g * k / Math.max(fDt, 1e-4));
  }
}

// --- 전투 연출 구동: 맞붙은 선에서 먼지·불꽃, 손실만큼 쓰러지는 병사, 화살 -------
let fx = null;
function frontPoint(e, out) {           // 적 쪽 앞줄의 임의의 한 병사 자리
  const c = Math.cos(e.cur || 0), s = Math.sin(e.cur || 0);
  let best = null, bd = -1e9;
  for (let k = 0; k < 14; k++) {
    const q = (Math.random() * e.n) | 0, p = e.pts[q];
    let gx = e.cx[q] - e.x, gz = e.cz[q] - e.z;
    if (!(gx * gx + gz * gz < 900)) { gx = p.x * c - p.z * s; gz = p.x * s + p.z * c; }
    const d = e.ft[q] * 3 + gx * e.fx + gz * e.fz + Math.random() * 0.5;
    if (d > bd) { bd = d; best = p; out.x = e.x + gx; out.z = e.z + gz; }
  }
  return best;
}
const _fp = { x: 0, z: 0 };
function battleFX(v, dt) {
  if (!fx || dt <= 0) return;
  for (const a of v.armies) {
    const e = armyPool.get(a.id);
    if (!e || e.x == null) continue;
    // 손실 → 쓰러진 병사 + 떠오르는 숫자
    if (e.str == null) e.str = a.strength;
    if (a.strength < e.str) {
      const lost = e.str - a.strength; e.str = a.strength;
      e.lossAcc = (e.lossAcc || 0) + lost;
    } else e.str = a.strength;
    e.lossT = (e.lossT || 0) + dt;
    if (e.lossT > 1.3) {
      if (e.lossAcc >= 1 && e.group.visible) (state.floatText = state.floatText || []).push({ id: a.id, n: Math.round(e.lossAcc), t: performance.now(), own: a.ownerId === state.you, j: Math.random() });
      e.lossT = 0; e.lossAcc = 0;
    }
    if (!e.group.visible) continue;
    if (a.charging && camDist < 90 && Math.random() < dt * 22) {      // 돌격의 흙보라
      const s = Math.sin(e.cur), c = Math.cos(e.cur), o = (Math.random() - 0.5) * e.ext * 1.4, b = Math.random() * e.ext;
      fx.dust(e.x - c * b - s * o, e.z - s * b + c * o, 2, 0.2, 1.0);
    }
    if (a.inCombat && camDist < 90) {
      if (Math.random() < dt * 14) { frontPoint(e, _fp); fx.dust(_fp.x + e.fx * 0.08, _fp.z + e.fz * 0.08, 2, 0.25, e.cav ? 0.75 : 0.5); }
      for (let q = 0; q < 2; q++) if (Math.random() < dt * 14) { frontPoint(e, _fp); fx.spark(_fp.x + e.fx * 0.07, _fp.z + e.fz * 0.07, 4); }
    } else if (e.cav && e.speed > 0.5 && camDist < 90 && Math.random() < dt * 8) {
      fx.dust(e.x - Math.cos(e.cur) * e.ext * 0.6, e.z - Math.sin(e.cur) * e.ext * 0.6, 1, e.ext * 0.5, 0.7);
    }
    // 사격: 시위를 놓는 순간(셰이더의 1.7초 주기)에 맞춰 일제히 날린다
    if (a.shot && camDist < 160) {
      // 전장: 서버가 쏜 순간(a.vol)에 맞춰 날린다. 전국 지도는 일정한 박자.
      const cyc = a.vol != null ? a.vol : Math.floor(M3.uTime.value / 1.7 - 0.70);
      if (cyc !== e.cyc) {
        e.volT = M3.uTime.value;
        e.cyc = cyc;
        let tx = a.shot[0] + 0.5, tz = a.shot[1] + 0.5, r = 1.4;
        for (const [, o] of armyPool) if (o.owner !== e.owner && o.x != null && Math.hypot(o.bx - tx, o.bz - tz) < 1.6) { tx = o.x; tz = o.z; r = Math.max(1, o.ext * 0.75); break; }
        const c = Math.cos(e.cur), s = Math.sin(e.cur), n = Math.min(320, Math.ceil(e.n * 0.2));
        for (let i = 0; i < n; i++) {
          const p = e.pts[(i * 7919) % e.n], an = Math.random() * 6.28, rr = Math.sqrt(Math.random()) * r;
          const q = (i * 7919) % e.n, live = Math.abs(e.cx[q] - e.x) < 30;
          const sx = live ? e.cx[q] : e.x + p.x * c - p.z * s, sz = live ? e.cz[q] : e.z + p.x * s + p.z * c, D = Math.hypot(tx - sx, tz - sz);
          fx.arrow(sx, sz, tx + Math.cos(an) * rr, tz + Math.sin(an) * rr, a.type === "archer" ? 0.6 + D * 0.24 : 0.08, Math.random() * 0.3, a.vol != null ? Math.min(2, 2 / Math.max(0.2, v.speed || 2)) : 1);
        }
      }
    }
  }
}

const shown = [];
const uTroop = { value: Array.from({ length: 24 }, () => new THREE.Vector3()) };
// 이 부대가 낼 수 있는 화면상 최고 속도(칸/초). 서버 행군식의 평지 속도(보병 0.463칸/초)에 길·진형·돌격 보정.
function marchTop(a, e, v, x, z) {
  return 0.463 * (e.cav ? 2 : 1) * (tileKind(x, z) === "road" ? 1.43 : 1) * (a.formation === "jangsa" ? 1.3 : 1) * (a.charging ? 1.4 : 1) * Math.max(0.5, v.speed || 2) * 1.12;
}
function syncArmies(v) {
  const seen = new Set();
  const now = Date.now();
  spread.length = 0;
  for (const e of armyPool.values()) if (e.bx != null && e.group.visible && spread.length < 60) spread.push(e);
  separateArmies();
  buildFields();
  shown.length = 0;
  for (const a of v.armies || []) {
    seen.add(a.id);
    const moving = (a.state === "march" || a.state === "attack" || a.state === "retreat") && a.path && a.path.length > 0;
    const garrisonR = !moving ? (cityRadius.get(a.x + "," + a.y) || 0) : 0;
    // 사상자가 나면 뒷줄부터 줄어든다. 대열은 3할이 빌 때마다 다시 짠다.
    const n = soldierCount(a.strength);
    const fac = (state.factions || []).find((f) => f.id === a.ownerId);
    const glyph = String(a.general || (fac && fac.name) || "軍").charAt(0);
    const sig = a.ownerId + "|" + (a.formation || "eorin") + "|" + a.type + "|" + garrisonR + "|" + glyph;
    let e = armyPool.get(a.id);
    // 포진 중에는 걸어가지 않고 찍은 자리에 바로 선다.
    if (e && v.tac && v.tac.deploy && e.bx != null && Math.hypot(e.bx - a.x - 0.5, e.bz - a.y - 0.5) > 0.6) { freeArmy(e); armyPool.delete(a.id); e = null; }
    if (e && n < e.n) fell(e, e.n - n, a.inCombat);
    else if (e && n > e.n && n <= e.pts.length) { e.cx.fill(NaN, e.n, n); e.settled = false; }      // 합류한 병사
    if (e && e.sig === sig && n <= e.pts.length && (n > e.pts.length * 0.7 || n < 12)) e.n = n;
    else if (e) {
      const old = e;
      e = buildArmy(a, n, garrisonR, glyph, old);
      freeArmy(old, e.sm === old.sm);
      e.sig = sig; e.cur = old.cur; e.x = old.x; e.z = old.z;
      e.hist = old.hist; e.speed = old.speed;
      for (const k of ["bx", "bz", "ox", "oz", "fx", "fz", "foeK", "volley", "str", "fold", "foldSince", "colLen", "supW", "mk", "flow", "speed3", "vel", "top", "turnV", "foe", "iv", "gapT", "poseT", "lastStride", "born", "moved", "gy", "rk", "sx", "sz", "shove"]) e[k] = old[k];
      armyPool.set(a.id, e); e.id = a.id;
      for (const q of armyPool.values()) if (q.foe === old) q.foe = e;
      scene.add(e.group);
    }
    if (!e) {
      e = buildArmy(a, n, garrisonR, glyph, null);
      e.sig = sig; e.cur = a.facing || 0;
      armyPool.set(a.id, e); e.id = a.id;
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
    let step = 0;
    e.garrison = !!garrisonR; { const t = marchTop(a, e, v, wx, wz); e.top = e.top ? e.top + (t - e.top) * ease(0.05) : t; }
    if (e.bx == null || Math.hypot(e.bx - wx, e.bz - wz) > 9) {
      e.bx = e.x = wx; e.bz = e.z = wz; e.ox = e.oz = 0;
      e.hist = [{ x: a.x + 0.5, z: a.y + 0.5 }, ...(a.trail || []).map((t) => ({ x: t.x + 0.5, z: t.y + 0.5 }))];
    } else {
      // 새 위치가 오면 다음 스냅샷이 올 때까지의 시간에 맞춰 고른 속도로 간다 (빨라졌다 느려졌다 하지 않게).
      const iv = e.iv || (e.iv = { x: wx, z: wz, t: now, v: 0 }), dl = Math.hypot(wx - e.bx, wz - e.bz);
      if (iv.x !== wx || iv.z !== wz) {
        e.gapT = (e.gapT || 0.2) * 0.8 + Math.max(0.1, Math.min(0.6, (now - iv.t) / 1000)) * 0.2;
        iv.x = wx; iv.z = wz; iv.t = now; iv.v = dl / (e.gapT * 1.2);
      }
      // 급속 이동은 없다: 부대는 제 행군 속도보다 빨리 갈 수 없고, 속도도 서서히 붙고 준다.
      // 밀리거나 멈춰 서며 생긴 어긋남은 천천히 걸어서 메운다.
      const top = e.top * (moving || dl > 1.3 ? 1 : 0.4) * (1 + Math.min(0.4, Math.max(0, dl - 1.5) * 0.15));
      const wantV = Math.min(iv.v, top); e.vel = (e.vel || 0) + (wantV - (e.vel || 0)) * ease(wantV > (e.vel || 0) ? 0.07 : 0.2);
      let walked = 0;
      if (dl > 1e-5) { const k = Math.min(1, Math.max(e.vel, 0.03) * fDt / dl); e.bx += (wx - e.bx) * k; e.bz += (wz - e.bz) * k; e.moved = true; walked = dl * k; }
      const nx = e.bx + e.ox, nz = e.bz + e.oz;
      step = walked; e.x = nx; e.z = nz;
      // 자취: 실제 행군로를 따른다. 되돌아가는 길이면 겹치는 구간을 잘라 대열이 접히지 않게 한다.
      const h0 = e.hist[0];
      if (!h0 || Math.hypot(h0.x - e.bx, h0.z - e.bz) > 0.3) {
        let cutAt = 0;
        for (let q = 3; q < Math.min(e.hist.length, 90); q++) if (Math.hypot(e.hist[q].x - e.bx, e.hist[q].z - e.bz) < 0.28) cutAt = q;
        if (cutAt) e.hist.splice(0, cutAt + 1);
        e.hist.unshift({ x: e.bx, z: e.bz }); if (e.hist.length > 140) e.hist.pop();
      }
    }
    updateFold(e, now);
    const gy = heightAt(e.x, e.z);
    const climb = e.gy == null ? 0 : gy - e.gy; e.gy = gy;
    const step3 = Math.min(1, Math.hypot(step, climb));      // 오르내린 높이까지 더한 실제 이동 거리
    if (fDt > 0) {
      e.speed += (Math.min(12, step / fDt) - e.speed) * ease(0.08);       // 초당 타일 (평면)
      e.speed3 = (e.speed3 || 0) + (Math.min(12, step3 / fDt) - (e.speed3 || 0)) * ease(0.08);
    }
    // 맞붙은 적의 방향 (앞줄 판정·몸 돌리기·연출용)
    e.melee = !!a.inCombat;
    { const want = a.coh == null || garrisonR ? 0 : Math.max(0, Math.min(0.85, (75 - a.coh) / 60)); e.strayK = (e.strayK || 0) + (want - (e.strayK || 0)) * Math.min(1, fDt * 0.7); }
    const oldFoe = e.foe && armyPool.get(e.foe.id) === e.foe ? e.foe : null; e.foe = null;
    if (a.inCombat || a.shot) {
      let bd = 1e9, bx = 0, bz = 0;
      if (a.shot && !a.inCombat) { bx = a.shot[0] + 0.5 - e.x; bz = a.shot[1] + 0.5 - e.z; bd = 1; }
      else for (const o of armyPool.values()) {
        if (o.owner === a.ownerId || o.x == null) continue;
        const d = Math.hypot(o.x - e.x, o.z - e.z) - (o === oldFoe ? 1.5 : 0);
        if (d < bd && d < 14) { bd = d; bx = o.x - e.x; bz = o.z - e.z; e.foe = o; }
      }
      if (bd < 1e9) { const to = Math.atan2(bz, bx), an = e.foeK < 0.05 ? to : lerpAngle(Math.atan2(e.fz, e.fx), to, ease(0.05)); e.fx = Math.cos(an); e.fz = Math.sin(an); }
      e.foeK = Math.min(1, e.foeK + fDt * 1.8);
    } else e.foeK = Math.max(0, e.foeK - fDt * 1.8);
    e.mk = e.melee && e.foe ? Math.min(1, e.mk + fDt * 0.9) : Math.max(0, e.mk - fDt * 0.6);
    // 접촉면이 흘러 넓어지는 정도. 서버가 잰 접촉 폭과 같은 빠르기(약 10초)로 퍼진다.
    e.flow = e.melee && e.foe ? Math.min(1, (e.flow || 0) + fDt * 0.05 * Math.max(1, Math.min(4, v.speed || 2))) : Math.max(0, (e.flow || 0) - fDt * 0.3);

    // 화면 밖 부대는 건너뛰고, 먼 부대는 저폴리로 바꾼다.
    const far = camera.position.distanceTo(_p3.set(e.x, gy, e.z));
    _p3.project(camera);
    const pad = 1 + (Math.max(e.ext, e.fold ? e.colLen || 0 : 0) + 3) / Math.max(4, far) * 2.4;
    e.group.visible = _p3.z < 1 && Math.abs(_p3.x) < pad && Math.abs(_p3.y) < pad;
    // 병사 한 명의 화면 키(px)에 맞춰 모델 단계와 생략 비율을 고른다.
    const px = INF_H * window.innerHeight / (2 * Math.tan(camera.fov * Math.PI / 360) * far);
    e.lod = px > (e.lod >= 1 ? 9 : 11) ? 1 : 0;
    const geo = M3.lodGeo(a.type, e.lod);
    if (e.inst.geometry !== geo) e.inst.geometry = geo;
    const pxC = INF_H * window.innerHeight / (2 * Math.tan(camera.fov * Math.PI / 360) * camDist);
    const hiR = pxC > 24 ? Math.min(3, camDist * 0.85) : 0;
    if (e.hi) { const hg = M3.lodGeo(a.type, pxC > 50 ? 3 : 2); if (e.hi.geometry !== hg) e.hi.geometry = hg; }
    const stride = px >= 3 ? 1 : px >= 1.6 ? 3 : 6;

    e.group.position.set(e.x, gy, e.z);
    if (garrisonR) e.cur = 0;    // 주둔 고리는 회전 없음
    else {
      const want = a.facing || 0, turn = e.cur == null ? 0 : Math.abs(lerpAngle(0, want - e.cur, 1));
      if (turn > 0.7) { e.cur = want; e.rematch = true; }            // 크게 틀 때는 각자 돌아서서 새 자리로
      else if (e.cur == null) e.cur = want;
      else {      // 진형은 판자가 아니다: 맨 바깥 병사가 걸어서 돌 수 있는 만큼만 서서히 돈다
        const most = 0.55 * e.top / Math.max(1, e.ext), w = Math.max(-most, Math.min(most, lerpAngle(0, want - e.cur, 1) * 1.5));
        e.turnV = (e.turnV || 0) + (w - (e.turnV || 0)) * ease(0.08); e.cur += e.turnV * fDt;
      }
    }
    e.group.rotation.y = -e.cur;
    if (e.group.visible) { e.stride = stride; aimArmy(e, e.x, e.z, -e.cur, hiR, stride); shown.push(e); }
    e.std.rotation.y = e.cur + (state.camera.yaw || 0);    // 깃발은 늘 바람 방향(화면 기준)으로 나부낀다

    const u = e.sm.u;
    const walk = Math.max(step3, e.shuffle || 0);           // 자리를 옮기는 병사도 발을 놀린다
    u.uPhase.value = (u.uPhase.value + Math.min(0.3, walk * (e.cav ? 26 : 41))) % 6283.185307;
    u.uFight.value += ((a.inCombat ? 1 : 0) - u.uFight.value) * ease(0.08);
    u.uShoot.value += ((a.shot && !a.inCombat ? 1 : 0) - u.uShoot.value) * ease(0.1);
    { const per = a.vol != null ? 3.4 / Math.max(0.2, v.speed || 2) : 1.7;     // 시위를 당기는 박자 = 서버의 일제 사격 간격
      u.uDraw.value = a.vol != null ? (0.7 + Math.min(0.96, (M3.uTime.value - (e.volT || 0)) / per)) % 1 : (M3.uTime.value / 1.7) % 1; }
    { const c = Math.cos(e.cur), s = Math.sin(e.cur); u.uFoe.value.set(e.fx * c + e.fz * s, -e.fx * s + e.fz * c); }

    const isSel = (state.selected && state.selected.kind === "army" && state.selected.id === a.id)
      || (state.selectedGroup && state.selectedGroup.indexOf(a.id) >= 0);
    e.sel.visible = !!isSel;
    e.rk = (e.rk || 1) + ((e.fold ? Math.min(1, 1.3 / e.ext) : 1) - (e.rk || 1)) * 0.08; const rk = e.rk;    // 종대일 때는 선두를 표시
    e.sel.scale.set(rk, 1, rk); e.ring.scale.set(rk, 1, rk);
    e.sel.material.opacity = 0.75 + 0.2 * Math.sin(now / 260);
    e.ring.visible = !isSel && !garrisonR;
    e.ring.material.opacity = a.charging ? 0.6 + 0.3 * Math.sin(now / 70) : a.inCombat ? 0.2 : 0.14;
    // 원거리 부대를 고르면 사거리를 보여준다
    if (isSel && a.range) {
      if (!e.reach) {
        e.reach = new THREE.Mesh(new THREE.RingGeometry(0.985, 1, 96).rotateX(-Math.PI / 2),
          new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, opacity: 0.55, depthTest: false, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
        e.reach.renderOrder = 19; e.reach.position.y = 0.1; e.group.add(e.reach);
      }
      e.reach.scale.set(a.range, 1, a.range);
    }
    if (e.reach) e.reach.visible = !!(isSel && a.range);
  }
  solveCrowd(shown);
  for (const e of shown) drawArmy(e, e.stride);
  // 숲을 낮출 자리: 화면에 보이는 부대들
  let ti = 0;
  for (const e of armyPool.values()) if (e.group.visible && !e.garrison && ti < 24) {
    if (!e.fold) { uTroop.value[ti++].set(e.x, e.z, e.ext); continue; }
    for (let d = 0, q = 0; d < (e.colLen || 1) && ti < 24 && q < e.hist.length; q += 7, d += 2.1) uTroop.value[ti++].set(e.hist[q].x, e.hist[q].z, 1.6);
  }
  while (ti < 24) uTroop.value[ti++].z = 0;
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
  const dist = camDist = Math.max(2.4, Math.min(900, (window.innerHeight / z) * 1.25));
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
    && ((p) => Math.hypot(p.x - t.x, p.y - t.y) <= Math.max(2, (a.footprint || 1) + 0.9))(state.armyRenderPos(a.id) || a));
  cursorRing.material.color.setHex(foe ? 0xff5a3a : 0xffffff);
}

// --- 렌더 루프 ----------------------------------------------------------------
function frame() {
  requestAnimationFrame(frame);
  renderOnce();
}
// 북소리: 진영을 타고 번지는 금빛 물결
let rallyRing = null;
function rallyWave() {
  const r = state.rallyFx, t = r ? (performance.now() - r.t0) / 1000 : 9;
  if (!rallyRing) {
    rallyRing = new THREE.Mesh(new THREE.RingGeometry(0.93, 1, 96).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: 0xffd27a, transparent: true, depthTest: false, depthWrite: false, side: THREE.DoubleSide, toneMapped: false }));
    rallyRing.renderOrder = 19;
  }
  if (rallyRing.parent !== scene) scene.add(rallyRing);
  rallyRing.visible = t < 2.4;
  if (!rallyRing.visible) return;
  const k = (t % 0.8) / 0.8, R = Math.max(0.1, k * r.r);
  rallyRing.position.set(r.x + 0.5, heightAt(r.x + 0.5, r.y + 0.5) + 0.12, r.y + 0.5);
  rallyRing.scale.set(R, 1, R); rallyRing.material.opacity = (1 - k) * 0.8;
}
// 밤낮: 해가 지면 달빛만 남는다. 몇 초에 걸쳐 바뀐다.
let nightK = 0;
const DAY = { sun: new THREE.Color(0xffe2b4), sky: new THREE.Color(0xcfdcf2), far: new THREE.Color(0x8c9488) };
const NIGHT = { sun: new THREE.Color(0x8fa9e6), sky: new THREE.Color(0x5f78b0), far: new THREE.Color(0x141a28) };
function stepNight(v, dt) {
  const want = v.tac && v.tac.night ? 1 : 0;
  if (nightK === want && !stepNight.force) return;
  nightK = want > nightK ? Math.min(1, nightK + dt / 3) : Math.max(0, nightK - dt / 3); stepNight.force = false;
  sun.color.copy(DAY.sun).lerp(NIGHT.sun, nightK); sun.intensity = 2.3 - 1.65 * nightK;
  hemi.color.copy(DAY.sky).lerp(NIGHT.sky, nightK); hemi.intensity = 0.42 + 0.1 * nightK;
  if (groundBattle) { scene.background.copy(DAY.far).lerp(NIGHT.far, nightK); if (scene.fog) scene.fog.color.copy(scene.background); }
}

// 전장의 장치: 녹각(엇갈린 통나무 창) · 군량고(가마니와 천막) · 허수아비(내 눈에만 허수아비로)
const devPool = new Map();
let devWorld = null;
function stakeModel() {
  const g = new THREE.Group();
  for (let i = 0; i < 13; i++) {
    const z = (i - 6) * 0.17;
    for (const s of [-1, 1]) { const p = new THREE.Mesh(new THREE.ConeGeometry(0.022, 0.5, 5), TIMBER); p.position.set(s * 0.07, 0.17, z + s * 0.03); p.rotation.z = s * 0.85; p.castShadow = true; g.add(p); }
  }
  const bar = new THREE.Mesh(new THREE.CylinderGeometry(0.018, 0.018, 2.2, 5).rotateX(Math.PI / 2), TIMBER); bar.position.y = 0.16; g.add(bar);
  return g;
}
function depotModel(owner, burned) {
  const g = new THREE.Group(), sack = burned ? new THREE.MeshStandardMaterial({ color: 0x1c1714, roughness: 1 }) : THATCH;
  for (let i = 0; i < 26; i++) {
    const a = i * 2.4, r = 0.22 * Math.sqrt(i), b = new THREE.Mesh(new THREE.CylinderGeometry(0.11, 0.13, burned ? 0.1 : 0.26 + (i % 3) * 0.05, 8), sack);
    b.position.set(Math.cos(a) * r, 0.13, Math.sin(a) * r); b.castShadow = true; g.add(b);
  }
  if (!burned) {
    const cloth = new THREE.MeshStandardMaterial({ color: new THREE.Color(factionHex(owner)).multiplyScalar(0.8), roughness: 0.95, side: THREE.DoubleSide });
    for (const [x, z] of [[1.3, 0.5], [-1.2, 0.7], [0.2, -1.35]]) { const t = tent(0.34, x > 1 ? cloth : CANVAS); t.position.set(x, 0, z); g.add(t); }
  }
  return g;
}
function decoyModel(owner) {
  const g = new THREE.Group(), n = 160, body = new THREE.InstancedMesh(new THREE.ConeGeometry(0.03, 0.17, 5), THATCH, n), m = new THREE.Matrix4();
  for (let i = 0; i < n; i++) { m.makeTranslation(((i / 16) | 0) * 0.16 - 0.7, 0.08, (i % 16) * 0.13 - 1); body.setMatrixAt(i, m); }
  body.frustumCulled = false; g.add(body);
  return g;
}
function syncDevices(v) {
  if (devWorld !== world) { devPool.clear(); devWorld = world; stepNight.force = true; }
  const T = v.tac, want = new Map();
  if (T) {
    for (const s of T.stakes || []) want.set(s.id, ["k", s]);
    for (const d of T.depots || []) want.set(d.id + (d.burned ? "x" : ""), ["g", d]);
    for (const d of T.decoys || []) want.set(d.id, ["d", d]);
  }
  for (const [id, o] of devPool) if (!want.has(id)) { scene.remove(o); o.traverse((q) => { if (q.geometry) q.geometry.dispose(); }); devPool.delete(id); }
  for (const [id, [k, d]] of want) {
    let o = devPool.get(id);
    if (!o) { o = k === "k" ? stakeModel() : k === "g" ? depotModel(d.ownerId, d.burned) : decoyModel(v.you); devPool.set(id, o); scene.add(o); }
    if (o.userData.x !== d.x || o.userData.y !== d.y) { o.userData.x = d.x; o.userData.y = d.y; o.position.set(d.x + 0.5, heightAt(d.x + 0.5, d.y + 0.5), d.y + 0.5); }
  }
}
// 화공: 서버가 보내는 타는 칸을 불길·연기로, 탄 자리는 그을음으로 그린다.
let burnKey = null, flameAcc = 0, smokeAcc = 0;
function syncFire(v, dt) {
  const f = state.fireState(v), w = v.map.width, h = v.map.height, T = uBurn.value;
  const key = f ? f.ver + "/" + w : "none";
  if (burnKey !== key || (T.image.width !== w && f)) {
    burnKey = key;
    let tex = T;
    if (f && T.image.width !== w) { T.dispose(); tex = uBurn.value = new THREE.DataTexture(new Uint8Array(w * h * 4), w, h); tex.magFilter = tex.minFilter = THREE.LinearFilter; }
    const d = tex.image.data; d.fill(0);
    if (f) { const put = (i, r, g) => { const q = ((h - 1 - ((i / w) | 0)) * w + i % w) * 4; d[q] = r; d[q + 1] = g; }; for (const i of f.burnt) put(i, 255, 0); for (const i of f.cells) put(i, 150, 200); }
    tex.needsUpdate = true;
  }
  if (!f || !f.cells.length || dt <= 0) return;
  const cx = state.camera.x + 0.5, cz = state.camera.y + 0.5, R = Math.max(14, camDist * 1.5), near = f.cells.filter((i) => Math.hypot(i % w - cx, ((i / w) | 0) - cz) < R);
  if (!near.length) return;
  const wx = Math.cos(v.fire.a) * (0.2 + v.fire.s * 1.6), wz = Math.sin(v.fire.a) * (0.2 + v.fire.s * 1.6), many = near.length > 150 ? 1.4 : 1;
  flameAcc = Math.min(220, flameAcc + dt * Math.min(4200, near.length * 26)); smokeAcc = Math.min(20, smokeAcc + dt * Math.min(330, near.length * 1.6));
  const tall = (i) => (v.map.tiles[i] === "forest" ? 1.5 : v.map.tiles[i] === "plain" ? 0.75 : 1);
  for (; flameAcc >= 1; flameAcc--) { const i = near[(Math.random() * near.length) | 0]; fx.flame(i % w + 0.5, ((i / w) | 0) + 0.5, wx, wz, tall(i) * many); }
  for (; smokeAcc >= 1; smokeAcc--) { const i = near[(Math.random() * near.length) | 0]; fx.smoke(i % w + 0.5, ((i / w) | 0) + 0.5, wx, wz, tall(i) * many); }
}
let lastT = 0;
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

  const tNow = performance.now(), dt = v.speed ? Math.min(0.05, (tNow - lastT) / 1000) : 0;   // 일시정지면 연출도 멈춘다
  lastT = tNow; fDt = dt;
  M3.uTime.value = (M3.uTime.value + dt) % 3600;
  updateCamera();
  syncCities(v);
  syncArmies(v);
  if (!fx) fx = M3.makeFX(heightAt);
  if (fx.root.parent !== scene) { fx.clear(); scene.add(fx.root); }
  battleFX(v, dt); syncFire(v, dt);
  rallyWave(); syncDevices(v); stepNight(v, Math.min(0.1, fDt || 0.016));
  fx.update(dt, renderer.domElement.height / (2 * Math.tan(camera.fov * Math.PI / 360)), camDist < 7);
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
