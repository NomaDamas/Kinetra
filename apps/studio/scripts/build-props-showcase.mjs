#!/usr/bin/env node
// FR-03 Three.js WebGL showcase builder.
// Generates `design/exports/_impl/props-showcase.html` loading all 20 newly registered high-quality
// CC0 / public-domain models (Poly Haven 1K multi-file glTF, Quaternius, Kenney, NASA 3D Resources)
// with PBR lighting + GLTFLoader + DRACOLoader, using the workspace's local Three.js (zero CDN requests).
//
// CB-03 safety policy:
// - The two Quaternius stylized tracked crawlers are non-real-world game art, exportPolicy: "game_only",
//   and sit under the mandatory non-removable banner "게임 물리입니다. 실제 무기의 성능이 아닙니다".
// - Visual only. No CAD / STEP / STL / BOM export of any model shown here.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const OUT_HTML = join(REPO_ROOT, "design", "exports", "_impl", "props-showcase.html");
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
<link rel="icon" href="data:,">
<title>Kinetra FR-03 · High-Quality CC0 / Public-Domain Props Showcase (Three.js WebGL)</title>
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: #0b111c; color: #eef3fa;
    font-family: "Noto Sans CJK KR", "Noto Sans KR", system-ui, -apple-system, sans-serif;
  }
  #canvas-wrap { position: fixed; inset: 0; }
  canvas { display: block; width: 100%; height: 100%; }
  .hud-top {
    position: fixed; top: 8px; left: 12px; right: 12px;
    display: flex; justify-content: space-between; align-items: flex-start; gap: 12px;
    pointer-events: none; z-index: 12;
  }
  .title-card {
    background: rgba(13, 19, 31, 0.88); border: 1px solid rgba(102, 160, 224, 0.4);
    border-radius: 10px; padding: 7px 12px; max-width: 700px;
  }
  .title-card h1 { margin: 0 0 3px; font-size: 14px; font-weight: 700; color: #f2f7ff; }
  .title-card p { margin: 0; font-size: 10.5px; color: #b2c5dd; line-height: 1.3; }
  .badge-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 5px; }
  .badge {
    font-size: 10px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: rgba(52, 108, 176, 0.30); border: 1px solid rgba(102, 204, 255, 0.45); color: #93dbff;
  }
  .badge.ok { background: rgba(30, 118, 76, 0.36); border-color: rgba(102, 224, 154, 0.55); color: #90f2bc; }
  .badge.warn { background: rgba(168, 72, 24, 0.48); border-color: rgba(255, 164, 84, 0.78); color: #ffd4a3; }
  .right-stack { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
  .game-only-banner {
    background: rgba(154, 48, 22, 0.94); border: 1.5px solid rgba(255, 162, 92, 0.9);
    border-radius: 9px; padding: 7px 13px; font-size: 12px; font-weight: 700; color: #fff2e3;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.42);
  }
  .game-only-banner .tag {
    display: inline-block; margin-right: 7px; padding: 1px 6px; border-radius: 4px;
    background: #ff9c42; color: #1b0b04; font-size: 10px; font-weight: 800; vertical-align: 1px;
  }
  .status-pill {
    background: rgba(13, 19, 31, 0.88); border: 1px solid rgba(102, 160, 224, 0.4);
    border-radius: 8px; padding: 5px 11px; font-size: 11px; color: #8fd8ff;
  }
  .row-tag {
    position: fixed; left: 12px; z-index: 11; pointer-events: none;
    background: rgba(13, 19, 31, 0.84); border: 1px solid rgba(88, 120, 162, 0.5);
    border-radius: 7px; padding: 3px 9px; font-size: 10.5px; font-weight: 700; color: #dce9f8;
  }
  .row-tag.arena { border-color: rgba(255, 156, 76, 0.85); color: #ffcf9b; }
  .hud-bottom {
    position: fixed; bottom: 6px; left: 12px; right: 12px;
    display: flex; justify-content: space-between; gap: 12px;
    background: rgba(12, 16, 24, 0.86); border: 1px solid rgba(74, 96, 128, 0.42);
    border-radius: 7px; padding: 4px 12px; font-size: 10px; color: #aebed6;
    z-index: 10; pointer-events: none;
  }
</style>
<script type="importmap">
{ "imports": { "three": "${relToThree}/build/three.module.js", "three/addons/": "${relToThree}/examples/jsm/" } }
</script>
</head>
<body>
<div id="canvas-wrap"></div>

<div class="hud-top">
  <div class="title-card">
    <h1>Kinetra FR-03 · 고품질 CC0 / 퍼블릭 도메인 소품 쇼케이스 (20종)</h1>
    <p>Poly Haven 1K 포토리얼 glTF 5종 · Quaternius 스타일라이즈드 3종 · Kenney 산업·파괴 소품 8종 · NASA 3D Resources 4종을 Three.js PBR + GLTFLoader + DRACOLoader로 렌더링합니다.</p>
    <div class="badge-row">
      <span class="badge ok">V5 깨끗한 출처 · assets/LEDGER.csv SHA-256 검증</span>
      <span class="badge">CC0-1.0 · LicenseRef-NASA-PublicDomain</span>
      <span class="badge warn">궤도 크롤러 2종 exportPolicy: game_only (CAD/STEP/STL/BOM 차단)</span>
    </div>
  </div>
  <div class="right-stack">
    <div class="game-only-banner" id="game-only-banner"><span class="tag">GAME_ONLY</span>게임 물리입니다. 실제 무기의 성능이 아닙니다</div>
    <div class="status-pill" id="status">20종 모델 불러오는 중...</div>
  </div>
</div>

<div class="row-tag" id="tag1" style="top: 24%;">Row 1 · Poly Haven 1K 포토리얼 (콘크리트 방호벽 · 나무 크레이트 · 드럼통 3종)</div>
<div class="row-tag arena" id="tag2" style="top: 47%;">Row 2 · Quaternius 궤도 크롤러 2종(game_only) + 교량 · Kenney 산업 차량 · 컨테이너 · 벽돌 · 바리케이드</div>
<div class="row-tag" id="tag3" style="top: 71%;">Row 3 · NASA 3D Resources · Ingenuity · Crawler-Transporter · MRO · EO-1</div>

<div class="hud-bottom">
  <span>드래그: OrbitControls 회전 · 스크롤: 줌 · 비실존 게임 아트 전용 (실존 무기 명칭·제원·표장 없음)</span>
  <span>출처: Poly Haven · Quaternius · Kenney · NASA 3D Resources · assets/LEDGER.csv</span>
</div>

<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";
import { clone as cloneSkinned } from "three/addons/utils/SkeletonUtils.js";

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
scene.background = new THREE.Color(0x0b1220);
scene.fog = new THREE.FogExp2(0x0b1220, 0.009);

const camera = new THREE.PerspectiveCamera(40, window.innerWidth / window.innerHeight, 0.1, 240);
camera.position.set(0.0, 11.5, 25.5);
const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0.0, 1.2, -0.6);
controls.enableDamping = true;
controls.update();

scene.add(new THREE.HemisphereLight(0xd8eaff, 0x263244, 1.2));
const sun = new THREE.DirectionalLight(0xfff5e4, 2.7);
sun.position.set(12, 24, 16);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 2;
sun.shadow.camera.far = 80;
sun.shadow.camera.left = -18;
sun.shadow.camera.right = 18;
sun.shadow.camera.top = 16;
sun.shadow.camera.bottom = -16;
scene.add(sun);
const rim = new THREE.DirectionalLight(0x6ebeff, 1.0);
rim.position.set(-14, 12, -12);
scene.add(rim);

// Procedural PBR studio environment so metallic ARM maps and NASA metals read correctly.
{
  const pmrem = new THREE.PMREMGenerator(renderer);
  const envScene = new THREE.Scene();
  envScene.background = new THREE.Color(0x1d2a3d);
  const panel = (color, intensity, pos) => {
    const m = new THREE.Mesh(new THREE.PlaneGeometry(14, 8), new THREE.MeshBasicMaterial({ color, side: THREE.DoubleSide }));
    m.material.color.multiplyScalar(intensity);
    m.position.set(...pos);
    m.lookAt(0, 0, 0);
    envScene.add(m);
  };
  panel(0xffffff, 4.0, [0, 12, 4]);
  panel(0xbfd8ff, 2.2, [-12, 4, 6]);
  panel(0xffe6c4, 2.0, [12, 3, -4]);
  scene.environment = pmrem.fromScene(envScene, 0.04).texture;
  scene.environmentIntensity = 0.85;
}

const ROWS = [
  { z: -6.4, color: 0x1c2638 },
  { z: -0.2, color: 0x2a1b1b },
  { z: 6.0, color: 0x182524 },
];
for (const r of ROWS) {
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(23.5, 0.2, 5.0),
    new THREE.MeshStandardMaterial({ color: r.color, roughness: 0.82, metalness: 0.12 }),
  );
  slab.position.set(0, -0.1, r.z);
  slab.receiveShadow = true;
  scene.add(slab);
}

// 1x1 neutral PNG so Kenney GLBs whose external 'Textures/*.png' palette is not shipped resolve offline
// with zero 404 console errors; their materials are tinted below.
const FALLBACK_WHITE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";
const loadingManager = new THREE.LoadingManager();
loadingManager.setURLModifier((url) => (/Textures\\/[^/]+\\.png$/.test(url) ? FALLBACK_WHITE_PNG : url));

const draco = new DRACOLoader(loadingManager);
draco.setDecoderPath(DRACO_BASE);
const gltfLoader = new GLTFLoader(loadingManager);
gltfLoader.setDRACOLoader(draco);

const loadedAssets = new Set();
const errors = [];

function loadModel(relPath) {
  const url = ASSET_BASE + "/" + relPath;
  return new Promise((resolve, reject) => {
    gltfLoader.load(
      url,
      (gltf) => { loadedAssets.add(relPath); resolve(gltf); },
      undefined,
      (err) => { errors.push({ relPath, error: String(err) }); reject(err); },
    );
  });
}

function labelSprite(text, accent) {
  const canvas = document.createElement("canvas");
  canvas.width = 512; canvas.height = 64;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "rgba(10,16,26,0.82)";
  ctx.fillRect(0, 0, 512, 64);
  ctx.strokeStyle = accent; ctx.lineWidth = 3;
  ctx.strokeRect(1.5, 1.5, 509, 61);
  ctx.fillStyle = "#f4f8ff";
  ctx.font = "600 26px 'Noto Sans CJK KR','Noto Sans KR',sans-serif";
  ctx.textAlign = "center"; ctx.textBaseline = "middle";
  ctx.fillText(text, 256, 33);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  const spr = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, depthTest: false, transparent: true }));
  spr.scale.set(2.3, 0.29, 1);
  spr.renderOrder = 10;
  return spr;
}

function addPedestal(x, z, radius, accentHex) {
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius * 1.06, 0.1, 28),
    new THREE.MeshStandardMaterial({ color: 0x243248, roughness: 0.6, metalness: 0.3 }),
  );
  base.position.set(x, 0.05, z);
  base.receiveShadow = true;
  scene.add(base);
  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(radius * 0.96, 0.02, 8, 36),
    new THREE.MeshStandardMaterial({ color: accentHex, emissive: accentHex, emissiveIntensity: 0.4 }),
  );
  ring.rotation.x = Math.PI * 0.5;
  ring.position.set(x, 0.105, z);
  scene.add(ring);
}

// Kenney palette materials ('colormap' / 'concrete') lose their texture offline; replace with tinted PBR.
function applyTint(root, style) {
  if (!style) return;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const out = mats.map((m) => {
      if (m.name !== "colormap" && m.name !== "concrete") return m;
      const nm = new THREE.MeshStandardMaterial({
        color: new THREE.Color(style.color),
        roughness: style.roughness ?? 0.55,
        metalness: style.metalness ?? 0.25,
        side: m.side,
      });
      nm.name = m.name;
      return nm;
    });
    obj.material = Array.isArray(obj.material) ? out : out[0];
  });
}

const animatedPivots = [];

function place(gltf, spec, x, z, accent) {
  // SkeletonUtils.clone keeps skinned meshes (Quaternius crawlers) bound to their own cloned skeleton.
  const root = cloneSkinned(gltf.scene);
  applyTint(root, spec.style);
  root.traverse((o) => { if (o.isMesh) { o.castShadow = true; o.receiveShadow = true; } });
  root.updateMatrixWorld(true);
  // Skinned meshes: the plain geometry box ignores the skeleton, so compute the posed bounding box.
  root.traverse((o) => { if (o.isSkinnedMesh) { o.skeleton.update(); o.computeBoundingBox(); } });
  const box = new THREE.Box3().setFromObject(root, true);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size); box.getCenter(center);
  const s = spec.span / Math.max(size.x, size.y, size.z, 1e-6);
  root.scale.setScalar(s);
  root.position.set(-center.x * s, -box.min.y * s, -center.z * s);
  const pivot = new THREE.Group();
  pivot.add(root);
  pivot.position.set(x, 0.1, z);
  pivot.rotation.y = spec.rot ?? 0;
  scene.add(pivot);
  animatedPivots.push(pivot);
  addPedestal(x, z, Math.max(0.7, spec.span * 0.38), accent);
  const label = labelSprite(spec.label, "#" + accent.toString(16).padStart(6, "0"));
  label.position.set(x, 0.18, z + Math.max(0.9, spec.span * 0.42));
  scene.add(label);
}

const ROW1 = [
  { file: "models/props/concrete_road_barrier_02/concrete_road_barrier_02_1k.gltf", label: "콘크리트 방호벽 (PH 1K)", span: 2.6, rot: 0.5 },
  { file: "models/props/wooden_crate_02/wooden_crate_02_1k.gltf", label: "나무 크레이트 (PH 1K)", span: 1.7, rot: 0.6 },
  { file: "models/props/barrel_01/Barrel_01_1k.gltf", label: "강철 드럼통 01 (PH 1K)", span: 1.8, rot: 0.2 },
  { file: "models/props/barrel_02/Barrel_02_1k.gltf", label: "HDPE 드럼통 02 (PH 1K)", span: 1.8, rot: 0.2 },
  { file: "models/props/barrel_03/barrel_03_1k.gltf", label: "강철 드럼통 03 (PH 1K)", span: 1.8, rot: 0.2 },
];
const ROW2 = [
  { file: "models/arena/arena_crawler_a.glb", label: "크롤러 A · game_only", span: 2.0, rot: 0.6, arena: true },
  { file: "models/arena/arena_crawler_b.glb", label: "크롤러 B · game_only", span: 2.0, rot: 0.6, arena: true },
  { file: "models/props/street_bridge.glb", label: "교량 (Quaternius)", span: 1.9, rot: 0.4 },
  { file: "models/vehicles/tractor_shovel.glb", label: "트랙터 셔블", span: 1.8, rot: 0.6, style: { color: 0xf0b030, roughness: 0.5, metalness: 0.3 } },
  { file: "models/vehicles/cargo_truck.glb", label: "화물 트럭", span: 1.9, rot: 0.6, style: { color: 0x4f8fd8, roughness: 0.45, metalness: 0.4 } },
  { file: "models/props/shipping_container.glb", label: "선적 컨테이너", span: 1.9, rot: 0.5, style: { color: 0x3b72c4, roughness: 0.55, metalness: 0.35 } },
  { file: "models/props/road_bridge.glb", label: "도로 교량 (Kenney)", span: 1.7, rot: 0.5, style: { color: 0x8b95a3, roughness: 0.7, metalness: 0.15 } },
  { file: "models/props/industrial_tank.glb", label: "산업 저장 탱크", span: 1.6, rot: 0.4, style: { color: 0xb9c3cf, roughness: 0.4, metalness: 0.55 } },
  { file: "models/props/fence_fortified.glb", label: "보강 울타리", span: 1.6, rot: 0.4, style: { color: 0xb98a58, roughness: 0.75, metalness: 0.08 } },
  { file: "models/props/brick_stack.glb", label: "벽돌 더미", span: 1.3, rot: 0.5, style: { color: 0xb5553a, roughness: 0.85, metalness: 0.05 } },
  { file: "models/props/barrier_damaged.glb", label: "파손 바리케이드", span: 1.6, rot: 0.5, style: { color: 0x9a9a94, roughness: 0.88, metalness: 0.05 } },
];
const ROW3 = [
  { file: "models/space/ingenuity_helicopter.glb", label: "NASA Ingenuity", span: 2.8, rot: 0.5 },
  { file: "models/space/crawler_transporter.glb", label: "Crawler-Transporter", span: 3.4, rot: 0.6 },
  { file: "models/space/mro_orbiter.glb", label: "NASA MRO", span: 2.9, rot: 0.4 },
  { file: "models/space/eo1_satellite.glb", label: "NASA EO-1", span: 2.6, rot: 0.4 },
];

function layout(specs, z, width, accent) {
  const n = specs.length;
  const step = n > 1 ? width / (n - 1) : 0;
  return specs.map((spec, i) => ({ spec, x: -width / 2 + i * step, z, accent: spec.arena ? 0xff8a3d : accent }));
}

async function init() {
  try {
    const plan = [
      ...layout(ROW1, ROWS[0].z, 17.0, 0x52b6ff),
      ...layout(ROW2, ROWS[1].z, 20.6, 0x5ee0a0),
      ...layout(ROW3, ROWS[2].z, 15.0, 0xc79bff),
    ];
    const gltfs = await Promise.all(plan.map((p) => loadModel(p.spec.file)));
    plan.forEach((p, i) => place(gltfs[i], p.spec, p.x, p.z, p.accent));
    statusEl.textContent = "로드 완료 · " + loadedAssets.size + " 모델 (오류 " + errors.length + "건)";
    renderer.render(scene, camera);
    window.__SHOWCASE_READY = {
      ok: loadedAssets.size === 20 && errors.length === 0,
      modelsLoaded: loadedAssets.size,
      errors: errors.length,
      gameOnlyNotice: "게임 물리입니다. 실제 무기의 성능이 아닙니다",
    };
  } catch (err) {
    console.error(err);
    statusEl.textContent = "로드 오류: " + String(err);
    window.__SHOWCASE_READY = { ok: false, modelsLoaded: loadedAssets.size, errors: Math.max(1, errors.length), errorMessage: String(err) };
  }
}

function animate() {
  requestAnimationFrame(animate);
  for (const p of animatedPivots) p.rotation.y += 0.0018;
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
