#!/usr/bin/env node
// A1-01 Three.js WebGL interactive 3D showcase builder.
// Generates `design/exports/_impl/showcase-3d.html` loading the verified NASA,
// Khronos, Solar System Scope, and Poly Haven assets using the workspace's
// local Three.js 0.187.0 ESM + GLTFLoader + DRACOLoader + OrbitControls
// (zero external CDN network requests when served from repo root).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const OUT_HTML = join(REPO_ROOT, "design", "exports", "_impl", "showcase-3d.html");
const OUT_DIR = dirname(OUT_HTML);

function findThreePackageDir() {
  const candidates = [
    join(REPO_ROOT, "tools", "gltf-check", "node_modules", "three"),
    join(REPO_ROOT, "node_modules", "three"),
  ];
  const pnpmRoot = join(REPO_ROOT, "node_modules", ".pnpm");
  if (existsSync(pnpmRoot)) {
    for (const entry of readdirSync(pnpmRoot)) {
      if (entry.startsWith("three@")) {
        candidates.push(join(pnpmRoot, entry, "node_modules", "three"));
      }
    }
  }
  for (const c of candidates) {
    if (existsSync(join(c, "build", "three.module.js"))) {
      return c;
    }
  }
  throw new Error("Could not locate local three.js installation in workspace node_modules");
}

const threeDir = findThreePackageDir();
const relToRoot = relative(OUT_DIR, REPO_ROOT).split("\\").join("/");
const relToThree = relative(OUT_DIR, threeDir).split("\\").join("/");

const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kinetra A1-01 · Verified Real 3D Assets Showcase (Three.js WebGL)</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: #0a0f18; color: #eef3fa;
    font-family: "Noto Sans CJK KR", "Noto Sans KR", system-ui, -apple-system, sans-serif;
  }
  #canvas-wrap { position: fixed; inset: 0; }
  canvas { display: block; width: 100%; height: 100%; }
  .hud-top {
    position: fixed; top: 14px; left: 16px; right: 16px;
    display: flex; justify-content: space-between; align-items: flex-start;
    pointer-events: none; z-index: 10;
  }
  .title-card {
    background: rgba(14, 20, 31, 0.84); border: 1px solid rgba(102, 160, 224, 0.36);
    border-radius: 10px; padding: 12px 16px; max-width: 520px; padding: 9px 13px;
    backdrop-filter: blur(8px);
  }
  .title-card h1 { margin: 0 0 4px; font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
  .title-card p { margin: 0; font-size: 11.5px; color: #b2c2d9; line-height: 1.35; }
  .badge-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 8px; }
  .badge {
    font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: rgba(52, 108, 176, 0.28); border: 1px solid rgba(102, 204, 255, 0.45);
    color: #8fd8ff;
  }
  .badge.ok { background: rgba(34, 118, 76, 0.32); border-color: rgba(102, 224, 154, 0.5); color: #8ff0b8; }
  .status-pill {
    background: rgba(14, 20, 31, 0.84); border: 1px solid rgba(102, 160, 224, 0.36);
    border-radius: 8px; padding: 8px 12px; font-size: 12px; color: #8fd8ff;
  }
  .hud-bottom {
    position: fixed; bottom: 12px; left: 16px; right: 16px;
    display: flex; justify-content: space-between; align-items: center; gap: 12px;
    background: rgba(12, 16, 24, 0.84); border: 1px solid rgba(74, 96, 128, 0.4);
    border-radius: 8px; padding: 8px 14px; font-size: 11.5px; color: #aebed6;
    z-index: 10; pointer-events: none;
  }
  .labels-bar {
    position: fixed; bottom: 58px; left: 16px; right: 16px;
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px;
    pointer-events: none; z-index: 9;
  }
  .asset-chip {
    background: rgba(16, 22, 34, 0.78); border: 1px solid rgba(86, 112, 148, 0.4);
    border-radius: 8px; padding: 6px 10px; text-align: center;
  }
  .asset-chip strong { display: block; font-size: 12.5px; color: #eef3fa; }
  .asset-chip span { font-size: 11px; color: #8fb4da; }
</style>
<script type="importmap">
{
  "imports": {
    "three": "${relToThree}/build/three.module.js",
    "three/addons/": "${relToThree}/examples/jsm/"
  }
}
</script>
</head>
<body>
<div id="canvas-wrap"></div>

<div class="hud-top">
  <div class="title-card">
    <h1>Kinetra A1-01 · 실사 3D 에셋 WebGL 쇼케이스</h1>
    <p>원장(assets/LEDGER.csv)에 SHA-256·SPDX 라이선스가 기록된 무료 실사 GLB 모델, 2K 행성 텍스처, Poly Haven 지면 PBR 재질을 Three.js로 실시간 렌더링합니다.</p>
    <div class="badge-row">
      <span class="badge ok">V5 깨끗한 출처 · 100% 원장 검증</span>
      <span class="badge">NASA 3D Resources (Public Domain)</span>
      <span class="badge">Khronos glTF (CC0-1.0)</span>
      <span class="badge">Solar System Scope 2K (CC-BY-4.0)</span>
      <span class="badge">Poly Haven (CC0-1.0)</span>
    </div>
  </div>
  <div class="status-pill" id="status">에셋 불러오는 중...</div>
</div>

<div class="labels-bar">
  <div class="asset-chip"><strong>Saturn V</strong><span>NASA Public Domain · saturn_v.glb</span></div>
  <div class="asset-chip"><strong>Perseverance Rover</strong><span>NASA/JPL Public Domain · perseverance_rover.glb</span></div>
  <div class="asset-chip"><strong>Apollo Lunar Module</strong><span>NASA Public Domain · apollo_lunar_module.glb</span></div>
  <div class="asset-chip"><strong>Khronos ToyCar</strong><span>Khronos CC0-1.0 · toy_car.glb</span></div>
</div>

<div class="hud-bottom">
  <span>드래그: OrbitControls 회전 · 스크롤: 줌 · 위쪽 행성: Earth / Mars / Moon 2K Equirectangular</span>
  <span>지면 재질: Poly Haven Earth / Mars / Moon 1K CC0 Albedo + Normal + Roughness</span>
</div>

<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";

const ASSET_BASE = "${relToRoot}/assets";
const DRACO_BASE = "${relToThree}/examples/jsm/libs/draco/gltf/";
const statusEl = document.getElementById("status");
const wrap = document.getElementById("canvas-wrap");

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.15;
wrap.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x09101d);
scene.fog = new THREE.FogExp2(0x09101d, 0.022);

const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 200);
camera.position.set(0.0, 4.9, 14.4);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0.0, 2.15, 0.0);
controls.enableDamping = true;
controls.update();

// PBR Lighting: Hemisphere sky/ground fill + Directional sun with soft shadows + Rim light
const hemi = new THREE.HemisphereLight(0xbcd8ff, 0x3b2c22, 1.05);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff4e2, 2.6);
sun.position.set(10, 16, 11);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 1;
sun.shadow.camera.far = 45;
sun.shadow.camera.left = -12;
sun.shadow.camera.right = 12;
sun.shadow.camera.top = 12;
sun.shadow.camera.bottom = -12;
scene.add(sun);

const rim = new THREE.DirectionalLight(0x66b8ff, 0.9);
rim.position.set(-10, 7, -9);
scene.add(rim);

// Starfield backdrop
const starCount = 700;
const starPos = new Float32Array(starCount * 3);
for (let i = 0; i < starCount; i++) {
  const th = ((i * 2654435761) % 10000) / 10000 * Math.PI * 2;
  const ph = (((i + 31) * 2246822519) % 10000) / 10000 * Math.PI * 0.65;
  const r = 46 + (i % 15);
  starPos[i * 3] = r * Math.sin(ph) * Math.cos(th);
  starPos[i * 3 + 1] = 6 + r * Math.cos(ph);
  starPos[i * 3 + 2] = -14 - Math.abs(r * Math.sin(ph) * Math.sin(th));
}
const starGeo = new THREE.BufferGeometry();
starGeo.setAttribute("position", new THREE.BufferAttribute(starPos, 3));
scene.add(new THREE.Points(starGeo, new THREE.PointsMaterial({ color: 0xd8e8ff, size: 0.16 })));

const texLoader = new THREE.TextureLoader();
const loadTex = (url, isColor = true) => new Promise((resolve, reject) => {
  texLoader.load(url, (t) => {
    if (isColor) t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    resolve(t);
  }, undefined, reject);
});

// 3 Poly Haven CC0 Ground pads (Earth, Mars, Moon) side-by-side
const groundSpecs = [
  { x: -4.4, w: 4.3, diff: "scene/earth/grass_ground_diff_1k.jpg", nor: "scene/earth/grass_ground_nor_gl_1k.jpg", rough: "scene/earth/grass_ground_rough_1k.jpg" },
  { x: 0.0,  w: 4.3, diff: "scene/mars/terrain_red_01_diff_1k.jpg", nor: "scene/mars/terrain_red_01_nor_gl_1k.jpg", rough: "scene/mars/terrain_red_01_rough_1k.jpg" },
  { x: 4.4,  w: 4.3, diff: "scene/moon/moon_01_diff_1k.jpg", nor: "scene/moon/moon_01_nor_gl_1k.jpg", rough: "scene/moon/moon_01_rough_1k.jpg" },
];

async function buildGrounds() {
  for (const g of groundSpecs) {
    const [map, normalMap, roughnessMap] = await Promise.all([
      loadTex(ASSET_BASE + "/" + g.diff, true),
      loadTex(ASSET_BASE + "/" + g.nor, false),
      loadTex(ASSET_BASE + "/" + g.rough, false),
    ]);
    for (const t of [map, normalMap, roughnessMap]) t.repeat.set(2.5, 3.2);
    const mat = new THREE.MeshStandardMaterial({ map, normalMap, roughnessMap, roughness: 0.92, metalness: 0.02 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(g.w, 0.25, 6.4), mat);
    mesh.position.set(g.x, -0.125, 0.2);
    mesh.receiveShadow = true;
    scene.add(mesh);
  }
}

// 3 Solar System Scope 2K Planet Globes floating in upper backdrop
const planetMeshes = [];
async function buildPlanets() {
  const specs = [
    { name: "earth", x: -1.1, y: 4.65, z: -3.0, r: 1.08, file: "textures/planets/earth_2k.jpg", rim: 0x56b4ff },
    { name: "mars",  x: 1.85, y: 4.85, z: -3.1, r: 0.95, file: "textures/planets/mars_2k.jpg",  rim: 0xee8c58 },
    { name: "moon",  x: 4.55, y: 4.65, z: -2.9, r: 0.86, file: "textures/planets/moon_2k.jpg",  rim: null },
  ];
  for (const p of specs) {
    const map = await loadTex(ASSET_BASE + "/" + p.file, true);
    map.wrapS = THREE.ClampToEdgeWrapping;
    map.wrapT = THREE.ClampToEdgeWrapping;
    const mat = new THREE.MeshStandardMaterial({ map, roughness: 0.85, metalness: 0.05 });
    const sphere = new THREE.Mesh(new THREE.SphereGeometry(p.r, 48, 32), mat);
    sphere.position.set(p.x, p.y, p.z);
    sphere.rotation.y = 0.6;
    scene.add(sphere);
    planetMeshes.push(sphere);

    if (p.rim !== null) {
      const atm = new THREE.Mesh(
        new THREE.SphereGeometry(p.r * 1.045, 36, 24),
        new THREE.MeshBasicMaterial({ color: p.rim, transparent: true, opacity: 0.16, side: THREE.BackSide }),
      );
      atm.position.copy(sphere.position);
      scene.add(atm);
    }
  }
}

// Load 4 realistic GLB models onto the showcase floor
const dracoLoader = new DRACOLoader();
dracoLoader.setDecoderPath(DRACO_BASE);
const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader(dracoLoader);

function loadModelNormalized(url, targetSpan, pos, rotY, hideNames = []) {
  return new Promise((resolve, reject) => {
    gltfLoader.load(url, (gltf) => {
      const root = gltf.scene;
      root.traverse((obj) => {
        if (hideNames.includes(obj.name)) obj.visible = false;
        if (obj.isMesh) {
          obj.castShadow = true;
          obj.receiveShadow = true;
        }
      });
      root.updateMatrixWorld(true);
      const box = new THREE.Box3();
      root.traverse((obj) => {
        if (obj.isMesh && obj.visible) box.expandByObject(obj);
      });
      const size = new THREE.Vector3();
      const center = new THREE.Vector3();
      box.getSize(size);
      box.getCenter(center);
      const maxDim = Math.max(size.x, size.y, size.z, 1e-6);
      const s = targetSpan / maxDim;

      const pivot = new THREE.Group();
      root.scale.setScalar(s);
      root.position.set(-center.x * s, -box.min.y * s, -center.z * s);
      pivot.add(root);
      pivot.position.set(pos[0], pos[1], pos[2]);
      pivot.rotation.y = rotY;
      scene.add(pivot);
      resolve({ url, maxDim, scale: s });
    }, undefined, reject);
  });
}

async function init() {
  try {
    await Promise.all([buildGrounds(), buildPlanets()]);
    const loaded = await Promise.all([
      loadModelNormalized(ASSET_BASE + "/models/space/saturn_v.glb", 4.1, [-4.3, 0.0, 0.2], 0.4),
      loadModelNormalized(ASSET_BASE + "/models/space/perseverance_rover.glb", 2.5, [-1.45, 0.0, 0.4], 0.55),
      loadModelNormalized(ASSET_BASE + "/models/space/apollo_lunar_module.glb", 2.7, [1.65, 0.0, 0.3], -0.45),
      loadModelNormalized(ASSET_BASE + "/models/vehicles/toy_car.glb", 2.3, [4.45, 0.0, 0.5], -0.65, ["Fabric"]),
    ]);
    statusEl.textContent = "로드 완료 · 4 GLB + 3 행성 2K + 3 Poly Haven 지면";
    renderer.render(scene, camera);
    window.__SHOWCASE_READY = { ok: true, modelsLoaded: loaded.length, planetsLoaded: planetMeshes.length };
  } catch (err) {
    console.error(err);
    statusEl.textContent = "로드 오류: " + String(err);
    window.__SHOWCASE_ERROR = String(err);
  }
}

function animate() {
  requestAnimationFrame(animate);
  for (const pm of planetMeshes) pm.rotation.y += 0.0018;
  controls.update();
  renderer.render(scene, camera);
}

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

init();
animate();
</script>
</body>
</html>
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_HTML, html, "utf8");
console.log(`wrote ${OUT_HTML} (three=${relToThree})`);
