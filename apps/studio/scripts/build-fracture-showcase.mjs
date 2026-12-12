#!/usr/bin/env node
// FR-02 (#831) Three.js WebGL Plastic Mesh Denting & InstancedMesh Debris Pool Showcase builder.
// Uses Vite to bundle the exact FR-02 runtime modules (`apps/studio/src/fracture/mesh-dent.ts`,
// `debris-pool.ts`) and A1-02 impact spark GLSL shaders (`apps/studio/src/shaders/impact-fx-shader.ts`)
// into `design/exports/_impl/fracture-showcase.html`, rendering side-by-side:
//   - Left:  Khronos `toy_car.glb` with interactive/animated front-impact permanent plastic mesh denting
//            (before/after toggle + strain vertex-color darkening + L0 honesty badge)
//   - Right: Pre-fractured 24-piece Voronoi concrete/steel block shattering on impact via a SINGLE
//            `InstancedMesh` debris pool (`MAX_RIGID_SHARDS = 24`, `MAX_VISUAL_CHIPS = 64`, 0 per-frame alloc)
//            + GLSL impact sparks on Poly Haven textured ground!
// Zero external CDN requests when served from repo root.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build as viteBuild, createServer } from "vite";

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const OUT_HTML = join(REPO_ROOT, "design", "exports", "_impl", "fracture-showcase.html");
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

// Load real Earth gravity from canonical data/bodies/earth.json (never hardcode gravity literals!)
const earthBody = JSON.parse(
  readFileSync(join(REPO_ROOT, "data", "bodies", "earth.json"), "utf8"),
);
const earthGravityMps2 = Number(earthBody.gravity.value);

// Bundle apps/studio/src/fracture/index.ts to a clean self-contained ESM string via Vite
const fractureBundleResult = await viteBuild({
  root: STUDIO_DIR,
  logLevel: "error",
  build: {
    write: false,
    minify: false,
    lib: {
      entry: join(STUDIO_DIR, "src", "fracture", "index.ts"),
      formats: ["es"],
      fileName: () => "fracture-runtime.js",
    },
  },
});

const bundleOutputs = Array.isArray(fractureBundleResult)
  ? fractureBundleResult
  : [fractureBundleResult];
const fractureChunk = bundleOutputs[0]?.output?.find((o) => o.type === "chunk");
if (!fractureChunk || !("code" in fractureChunk)) {
  throw new Error("Failed to bundle apps/studio/src/fracture/index.ts");
}

const fractureCodeJson = JSON.stringify(fractureChunk.code).replace(/<\/script/gi, "<\\/script");

// Pull exact GLSL impact spark shaders and honesty labels via Vite SSR
const server = await createServer({
  root: STUDIO_DIR,
  logLevel: "error",
  server: { middlewareMode: true },
  appType: "custom",
});

let shaders;
let fractureMeta;
try {
  shaders = await server.ssrLoadModule("/src/shaders/index.ts");
  fractureMeta = await server.ssrLoadModule("/src/fracture/index.ts");
} finally {
  await server.close();
}

const threeDir = findThreePackageDir();
const relToRoot = relative(OUT_DIR, REPO_ROOT).split("\\").join("/");
const relToThree = relative(OUT_DIR, threeDir).split("\\").join("/");

const configBundleJson = JSON.stringify(
  {
    impactSparksVertex: shaders.IMPACT_SPARKS_VERTEX_SHADER,
    impactSparksFragment: shaders.IMPACT_SPARKS_FRAGMENT_SHADER,
    impactFlashVertex: shaders.IMPACT_FLASH_VERTEX_SHADER,
    impactFlashFragment: shaders.IMPACT_FLASH_FRAGMENT_SHADER,
    impactL0Label: shaders.BREAK_VISUAL_L0_LABEL,
    dentVisualLabel: fractureMeta.DENT_VISUAL_LABEL,
    maxRigidShards: fractureMeta.MAX_RIGID_SHARDS,
    maxVisualChips: fractureMeta.MAX_VISUAL_CHIPS,
    earthGravityMps2,
    gameOnlyNotice: "게임 물리입니다. 실제 무기의 성능이 아닙니다",
  },
  null,
  2,
).replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kinetra FR-02 · Plastic Mesh Denting & InstancedMesh Debris Pool (Three.js WebGL)</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27><rect width=%2716%27 height=%2716%27 fill=%27%230b1422%27/></svg>">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: #0d1a2d; color: #eef3fa;
    font-family: "Noto Sans CJK KR", "Noto Sans KR", system-ui, -apple-system, sans-serif;
  }
  #canvas-wrap { position: fixed; inset: 0; }
  canvas { display: block; width: 100%; height: 100%; }
  .hud-top {
    position: fixed; top: 14px; left: 16px; right: 16px;
    display: flex; justify-content: space-between; align-items: flex-start; gap: 12px;
    pointer-events: none; z-index: 10;
  }
  .title-card {
    background: rgba(10, 17, 29, 0.88); border: 1px solid rgba(102, 168, 236, 0.44);
    border-radius: 10px; padding: 10px 14px; max-width: 650px;
    backdrop-filter: blur(8px);
  }
  .title-card h1 { margin: 0 0 4px; font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
  .title-card p { margin: 0; font-size: 11.5px; color: #c0d1e6; line-height: 1.42; }
  .badge-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 7px; }
  .badge {
    font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: rgba(44, 100, 170, 0.30); border: 1px solid rgba(102, 200, 255, 0.48);
    color: #93dcff;
  }
  .badge.honest { background: rgba(34, 118, 76, 0.36); border-color: rgba(102, 224, 154, 0.55); color: #95f2bc; }
  .badge.l0 { background: rgba(176, 102, 24, 0.42); border-color: rgba(255, 190, 96, 0.65); color: #ffd99c; }
  .status-pill {
    background: rgba(10, 17, 29, 0.90); border: 1px solid rgba(102, 168, 236, 0.44);
    border-radius: 8px; padding: 8px 12px; font-size: 11.5px; color: #95f2bc;
    text-align: right; min-width: 280px; line-height: 1.45;
  }
  .status-pill .meta { display: block; font-size: 10.5px; color: #9db7d6; }
  .controls-bar {
    position: fixed; top: 96px; right: 16px; z-index: 12;
    display: flex; flex-direction: column; gap: 6px;
    background: rgba(10, 17, 29, 0.86); border: 1px solid rgba(86, 120, 162, 0.45);
    border-radius: 8px; padding: 8px 10px; font-size: 11px; color: #cad8ec;
    min-width: 210px;
  }
  .controls-bar button {
    background: #1b3658; color: #eef5ff; border: 1px solid #4c82bf;
    border-radius: 5px; padding: 5px 8px; font-size: 11px; font-weight: 600;
    cursor: pointer;
  }
  .controls-bar button:hover { background: #264a78; }
  .controls-bar label { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .controls-bar input[type="range"] { width: 96px; accent-color: #ff9d42; }
  .labels-bar {
    position: fixed; bottom: 48px; left: 16px; right: 16px;
    display: grid; grid-template-columns: 1fr 1fr; gap: 14px;
    pointer-events: none; z-index: 9;
  }
  .stage-chip {
    background: rgba(12, 19, 31, 0.86); border: 1px solid rgba(86, 118, 158, 0.46);
    border-radius: 8px; padding: 7px 12px;
  }
  .stage-chip strong { display: block; font-size: 12.5px; color: #f2f7ff; margin-bottom: 2px; }
  .stage-chip span { font-size: 10.8px; color: #9ec0e4; }
  .hud-bottom {
    position: fixed; bottom: 10px; left: 16px; right: 16px;
    display: flex; justify-content: space-between; align-items: center; gap: 12px;
    background: rgba(10, 15, 24, 0.88); border: 1px solid rgba(74, 96, 128, 0.42);
    border-radius: 8px; padding: 6px 14px; font-size: 11px; color: #aebed6;
    z-index: 10; pointer-events: none;
  }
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
    <h1>Kinetra FR-02 · 충돌 메시 영구 찌그러짐 + InstancedMesh 파편 풀링</h1>
    <p>좌측: Khronos <code>toy_car.glb</code> 전면 충돌 영구 정점 덴트(법선 재계산 + 변형 열지도) · 우측: 24조각 사전 분할 Voronoi 콘크리트/강철 블록 단일 <code>InstancedMesh</code> 파편 풀 + GLSL 스파크.</p>
    <div class="badge-row">
      <span class="badge l0" id="dent-label-badge"></span>
      <span class="badge honest">V4 시각 전용 · affectsPhysics: false</span>
      <span class="badge">단일 InstancedMesh · 0 alloc/frame · VAO 누수 차단</span>
    </div>
  </div>
  <div class="status-pill" id="status">
    초기화 중...
    <span class="meta" id="metrics-line"></span>
  </div>
</div>

<div class="controls-bar">
  <button id="btn-dent-hit" type="button">전면 충돌 덴트 추가 (+1 Hit)</button>
  <button id="btn-dent-reset" type="button">차량 원형 복구 (Before)</button>
  <button id="btn-shatter" type="button">Voronoi 24조각 파쇄 재실행</button>
  <label>덴트 강도 <input id="ctl-depth" type="range" min="0.5" max="1.6" step="0.1" value="1.15"></label>
</div>

<div class="labels-bar">
  <div class="stage-chip">
    <strong>LEFT · ToyCar 전면 충돌 영구 찌그러짐 (Before vs After)</strong>
    <span id="left-metrics">정점 덴트 계산 중...</span>
  </div>
  <div class="stage-chip">
    <strong>RIGHT · 24-Piece Voronoi Concrete/Steel Shatter (Single InstancedMesh Pool)</strong>
    <span id="right-metrics">파편 풀 초기화 중...</span>
  </div>
</div>

<div class="hud-bottom">
  <span id="bottom-left"></span>
  <span id="bottom-right"></span>
</div>

<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";

const CFG = ${configBundleJson};
const ASSET_BASE = "${relToRoot}/assets";
const DRACO_BASE = "${relToThree}/examples/jsm/libs/draco/gltf/";

// Load the exact compiled TypeScript FR-02 runtime (mesh-dent.ts + debris-pool.ts)
const fractureBlob = new Blob([${fractureCodeJson}], { type: "text/javascript" });
const fractureUrl = URL.createObjectURL(fractureBlob);
const FRACTURE = await import(fractureUrl);
URL.revokeObjectURL(fractureUrl);

document.getElementById("dent-label-badge").textContent = CFG.dentVisualLabel;
document.getElementById("bottom-left").textContent =
  CFG.dentVisualLabel + " · 상한: 강체 " + CFG.maxRigidShards + "개 + 시각 칩 " + CFG.maxVisualChips + "개";
document.getElementById("bottom-right").textContent = CFG.gameOnlyNotice;

const statusEl = document.getElementById("status");
const metricsLineEl = document.getElementById("metrics-line");
const leftMetricsEl = document.getElementById("left-metrics");
const rightMetricsEl = document.getElementById("right-metrics");
const wrap = document.getElementById("canvas-wrap");

const errors = [];
const origConsoleError = console.error.bind(console);
console.error = (...args) => {
  errors.push(args.map((a) => (typeof a === "string" ? a : String(a))).join(" "));
  origConsoleError(...args);
};
window.addEventListener("error", (ev) => errors.push(String(ev.message || ev.error)));
window.addEventListener("unhandledrejection", (ev) => errors.push(String(ev.reason)));

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.24;
wrap.appendChild(renderer.domElement);

// Capture GLSL compile/link issues deterministically
const gl = renderer.getContext();
const origCompileShader = gl.compileShader.bind(gl);
gl.compileShader = (shader) => {
  origCompileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    errors.push("GLSL compile error: " + (gl.getShaderInfoLog(shader) || "unknown"));
  }
};
const origLinkProgram = gl.linkProgram.bind(gl);
gl.linkProgram = (program) => {
  origLinkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    errors.push("GLSL link error: " + (gl.getProgramInfoLog(program) || "unknown"));
  }
};

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x13253d);
scene.fog = new THREE.FogExp2(0x162a44, 0.015);

const camera = new THREE.PerspectiveCamera(39, window.innerWidth / window.innerHeight, 0.1, 140);
camera.position.set(-0.15, 3.85, 11.4);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(-0.05, 0.95, 0.0);
controls.enableDamping = true;
controls.update();

// Studio-grade 3-point lighting so both the dented ToyCar nose & Voronoi shards read crisply
const hemi = new THREE.HemisphereLight(0xdaf0ff, 0x453b32, 1.35);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff4df, 2.75);
sun.position.set(8, 13, 10);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -10;
sun.shadow.camera.right = 10;
sun.shadow.camera.top = 9;
sun.shadow.camera.bottom = -9;
scene.add(sun);

const frontFill = new THREE.DirectionalLight(0x9bd2ff, 1.25);
frontFill.position.set(-7, 5, 9);
scene.add(frontFill);

function detHash(i, salt) {
  const x = Math.sin((i + 1) * 12.9898 + salt * 78.233) * 43758.5453123;
  return x - Math.floor(x);
}

const texLoader = new THREE.TextureLoader();
const loadTex = (url, isColor = true) =>
  new Promise((resolve, reject) => {
    texLoader.load(
      url,
      (t) => {
        if (isColor) t.colorSpace = THREE.SRGBColorSpace;
        t.wrapS = THREE.RepeatWrapping;
        t.wrapT = THREE.RepeatWrapping;
        resolve(t);
      },
      undefined,
      reject,
    );
  });

// ---------------------------------------------------------------------------
// Poly Haven Textured Ground + Concrete Test Pad + Rigid Impact Barrier (Left)
// ---------------------------------------------------------------------------
async function buildEnvironment() {
  const [gDiff, gNor, gRough, cDiff, cNor, mDiff, mNor] = await Promise.all([
    loadTex(ASSET_BASE + "/scene/earth/grass_ground_diff_1k.jpg", true),
    loadTex(ASSET_BASE + "/scene/earth/grass_ground_nor_gl_1k.jpg", false),
    loadTex(ASSET_BASE + "/scene/earth/grass_ground_rough_1k.jpg", false),
    loadTex(ASSET_BASE + "/textures/materials/beige_wall_001/beige_wall_001_diff_1k.jpg", true),
    loadTex(ASSET_BASE + "/textures/materials/beige_wall_001/beige_wall_001_nor_gl_1k.jpg", false),
    loadTex(ASSET_BASE + "/textures/materials/metal_plate_02/metal_plate_02_diff_1k.jpg", true),
    loadTex(ASSET_BASE + "/textures/materials/metal_plate_02/metal_plate_02_nor_gl_1k.jpg", false),
  ]);

  for (const t of [gDiff, gNor, gRough]) t.repeat.set(8, 6);
  const groundMat = new THREE.MeshStandardMaterial({
    map: gDiff,
    normalMap: gNor,
    roughnessMap: gRough,
    roughness: 0.9,
    metalness: 0.04,
  });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(46, 36), groundMat);
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -0.02;
  ground.receiveShadow = true;
  scene.add(ground);

  // Concrete test slab spanning both stages (1 draw call)
  for (const t of [cDiff, cNor]) t.repeat.set(5, 2.5);
  const slabMat = new THREE.MeshStandardMaterial({
    map: cDiff,
    normalMap: cNor,
    color: 0xc8d0d8,
    roughness: 0.84,
    metalness: 0.06,
  });
  const slab = new THREE.Mesh(new THREE.BoxGeometry(11.4, 0.16, 5.2), slabMat);
  slab.position.set(0, -0.08, 0.0);
  slab.receiveShadow = true;
  scene.add(slab);

  // Steel safety bollard slightly offset after car rebound so crumpled nose is clearly visible
  for (const t of [mDiff, mNor]) t.repeat.set(1.5, 1.5);
  const bollardMat = new THREE.MeshStandardMaterial({
    map: mDiff,
    normalMap: mNor,
    color: 0xe6a62e,
    roughness: 0.38,
    metalness: 0.45,
  });
  const bollard = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.25, 1.35, 24), bollardMat);
  bollard.position.set(-1.12, 0.67, -0.35);
  bollard.castShadow = true;
  bollard.receiveShadow = true;
  scene.add(bollard);

  return { concreteDiff: cDiff, concreteNor: cNor, metalDiff: mDiff, metalNor: mNor };
}

// ---------------------------------------------------------------------------
// LEFT STAGE: Khronos toy_car.glb with real FR-02 applyPlasticDent()
// ---------------------------------------------------------------------------
const dracoLoader = new DRACOLoader();
dracoLoader.setDecoderPath(DRACO_BASE);
const gltfLoader = new GLTFLoader();
gltfLoader.setDRACOLoader(dracoLoader);

let carPrimaryMesh = null;
let carRestState = null;
let carHitBounds = null;
let totalDentedVertices = 0;
let carHitCount = 0;

function applyCarFrontImpact(scaleFactor = 1.15) {
  if (!carPrimaryMesh || !carHitBounds) return null;
  const geo = carPrimaryMesh.geometry;
  const { frontPoint, frontNormal, radius, baseDepth } = carHitBounds;

  const res = FRACTURE.applyPlasticDent(geo, {
    point: frontPoint,
    normal: frontNormal,
    radius,
    depth: baseDepth * scaleFactor,
    lateralBulge: 0.24,
    maxDepthRatio: 0.62,
    strainTintRgb: [0.68, 0.28, 0.10],
    strainTintStrength: 0.88,
    createAttribute: (arr, itemSize) => new THREE.BufferAttribute(arr, itemSize),
  });

  // Secondary front-hood crease for realistic crumpled hood profile
  const res2 = FRACTURE.applyPlasticDent(geo, {
    point: [frontPoint[0] + radius * 0.24, frontPoint[1] - radius * 0.14, frontPoint[2] - radius * 0.12],
    normal: frontNormal,
    radius: radius * 0.72,
    depth: baseDepth * 0.72 * scaleFactor,
    lateralBulge: 0.2,
    maxDepthRatio: 0.6,
    strainTintRgb: [0.58, 0.22, 0.08],
    strainTintStrength: 0.82,
    createAttribute: (arr, itemSize) => new THREE.BufferAttribute(arr, itemSize),
  });

  totalDentedVertices = Math.max(res.affectedVertices, res2.affectedVertices);
  carHitCount = res2.cumulativeHits;
  leftMetricsEl.textContent =
    "변형 정점 " + totalDentedVertices.toLocaleString() +
    "개 · 누적 타격 " + carHitCount +
    "회 · 최대 압입 " + (res.appliedMaxDepth * 0.01).toFixed(3) +
    " m · " + CFG.dentVisualLabel;
  return res2;
}

function resetCarToRest() {
  if (!carPrimaryMesh || !carRestState) return;
  FRACTURE.restoreRestState(
    carPrimaryMesh.geometry,
    carRestState,
    (arr, itemSize) => new THREE.BufferAttribute(arr, itemSize),
  );
  totalDentedVertices = 0;
  carHitCount = 0;
  leftMetricsEl.textContent = "원형 복구 완료 (Before) · 변형 정점 0개 · " + CFG.dentVisualLabel;
}

async function loadToyCarStage() {
  const gltf = await new Promise((resolve, reject) => {
    gltfLoader.load(ASSET_BASE + "/models/vehicles/toy_car.glb", resolve, undefined, reject);
  });

  const root = gltf.scene;
  root.traverse((obj) => {
    if (obj.name === "Fabric") {
      obj.visible = false;
      return;
    }
    if (obj.isMesh) {
      obj.castShadow = obj.name === "ToyCar";
      obj.receiveShadow = true;
      if (obj.name === "ToyCar") {
        obj.geometry = obj.geometry.clone();
        const posCount = obj.geometry.attributes.position.count;
        const initColors = new Float32Array(posCount * 3);
        initColors.fill(1.0);
        obj.geometry.setAttribute("color", new THREE.BufferAttribute(initColors, 3));
        const mat = obj.material.clone();
        mat.vertexColors = true;
        mat.needsUpdate = true;
        obj.material = mat;
        carPrimaryMesh = obj;
      }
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
  const scale = 3.25 / maxDim;

  const pivot = new THREE.Group();
  root.scale.setScalar(scale);
  root.position.set(-center.x * scale, -box.min.y * scale, -center.z * scale);
  pivot.add(root);
  // 3/4 hero angle toward camera so the dented front hood, bumper & strain tint are unobstructed
  pivot.position.set(-2.85, 0.0, 0.45);
  pivot.rotation.y = Math.PI * 0.34;
  scene.add(pivot);

  if (carPrimaryMesh) {
    carPrimaryMesh.geometry.computeBoundingBox();
    const gBox = carPrimaryMesh.geometry.boundingBox;
    const gSize = new THREE.Vector3();
    const gCenter = new THREE.Vector3();
    gBox.getSize(gSize);
    gBox.getCenter(gCenter);

    carRestState = FRACTURE.captureRestState(carPrimaryMesh.geometry);
    carHitBounds = {
      frontPoint: [gCenter.x + gSize.x * 0.08, gBox.max.y - gSize.y * 0.03, gCenter.z - gSize.z * 0.08],
      frontNormal: [0.15, 0.98, -0.12],
      radius: gSize.y * 0.29,
      baseDepth: gSize.y * 0.14,
    };
    applyCarFrontImpact(Number(document.getElementById("ctl-depth").value));
  }
}

// ---------------------------------------------------------------------------
// RIGHT STAGE: Pre-fractured 24-piece Voronoi Concrete/Steel Block + DebrisPool
//              + A1-02 GLSL Impact Sparks & Flash
// ---------------------------------------------------------------------------
function buildVoronoiShardGeometry() {
  const geo = new THREE.DodecahedronGeometry(0.28, 0);
  const pos = geo.attributes.position;
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const j = 0.78 + 0.42 * detHash(i * 3 + Math.round((x + y + z) * 10), 4.2);
    pos.setXYZ(i, x * j * 1.15, y * j * 0.85, z * j * 1.05);
  }
  geo.computeVertexNormals();
  return geo;
}

const RIGID_COUNT = CFG.maxRigidShards; // 24
const CHIP_COUNT = 48; // <= MAX_VISUAL_CHIPS (64)
const BLOCK_ORIGIN = [2.65, 1.05, 0.15];

const rigidSeeds = [];
for (let i = 0; i < RIGID_COUNT; i++) {
  const gx = (i % 3) - 1;
  const gy = Math.floor(i / 3) % 2;
  const gz = Math.floor(i / 6) - 1.5;

  const lx = gx * 0.44 + (detHash(i, 1.1) - 0.5) * 0.14;
  const ly = gy * 0.48 + (detHash(i, 2.2) - 0.5) * 0.12;
  const lz = gz * 0.34 + (detHash(i, 3.3) - 0.5) * 0.10;

  const vx = 1.65 + detHash(i, 4.4) * 3.1 + gx * 0.65;
  const vy = 1.9 + detHash(i, 5.5) * 3.0 + gy * 0.85;
  const vz = lz * 2.1 + (detHash(i, 6.6) - 0.5) * 2.5;

  const isSteelCore = i % 4 === 0;
  rigidSeeds.push({
    x0: BLOCK_ORIGIN[0] + lx,
    y0: BLOCK_ORIGIN[1] + ly,
    z0: BLOCK_ORIGIN[2] + lz,
    vx,
    vy,
    vz,
    ax: (detHash(i, 7.7) - 0.5) * 9.0,
    ay: (detHash(i, 8.8) - 0.5) * 9.0,
    az: (detHash(i, 9.9) - 0.5) * 9.0,
    scale: [
      0.85 + detHash(i, 10.1) * 0.55,
      0.72 + detHash(i, 11.2) * 0.50,
      0.80 + detHash(i, 12.3) * 0.55,
    ],
    colorRgb: isSteelCore
      ? [0.62, 0.70, 0.80]
      : [0.90 - detHash(i, 13.4) * 0.14, 0.87 - detHash(i, 13.4) * 0.14, 0.82 - detHash(i, 13.4) * 0.14],
    radiusY: 0.18 + detHash(i, 14.5) * 0.08,
  });
}

const chipSeeds = [];
for (let i = 0; i < CHIP_COUNT; i++) {
  const theta = detHash(i, 21.1) * Math.PI * 2;
  const speed = 2.4 + detHash(i, 22.2) * 4.4;
  chipSeeds.push({
    x0: BLOCK_ORIGIN[0] - 0.45 + (detHash(i, 23.3) - 0.5) * 0.5,
    y0: BLOCK_ORIGIN[1] + 0.1 + (detHash(i, 24.4) - 0.5) * 0.5,
    z0: BLOCK_ORIGIN[2] + (detHash(i, 25.5) - 0.5) * 0.5,
    vx: 1.2 + Math.cos(theta) * speed * 0.7,
    vy: 2.2 + detHash(i, 26.6) * 3.8,
    vz: Math.sin(theta) * speed * 0.8,
    ax: (detHash(i, 27.7) - 0.5) * 14.0,
    ay: (detHash(i, 28.8) - 0.5) * 14.0,
    az: (detHash(i, 29.9) - 0.5) * 14.0,
    scale: [0.22 + detHash(i, 30.1) * 0.18, 0.18 + detHash(i, 31.2) * 0.16, 0.2 + detHash(i, 32.3) * 0.18],
    colorRgb: [0.95, 0.72, 0.52],
    maxLifetimeS: 2.2 + detHash(i, 33.4) * 1.4,
  });
}

const rigidPoses = rigidSeeds.map((s) => ({
  position: [s.x0, s.y0, s.z0],
  quaternion: [0, 0, 0, 1],
  scale: s.scale,
  colorRgb: s.colorRgb,
  ageS: 0,
  maxLifetimeS: 14.0,
  sleeping: false,
  sleepTimeS: 0,
}));

const chipPoses = chipSeeds.map((c) => ({
  position: [c.x0, c.y0, c.z0],
  quaternion: [0, 0, 0, 1],
  scale: c.scale,
  colorRgb: c.colorRgb,
  ageS: 0,
  maxLifetimeS: c.maxLifetimeS,
}));

const _tmpEuler = new THREE.Euler(0, 0, 0, "XYZ");
const _tmpQuat = new THREE.Quaternion();

function evalBallisticBounce(seed, t, g) {
  const floorY = seed.radiusY ?? 0.08;
  let x = seed.x0 + seed.vx * t;
  let z = seed.z0 + seed.vz * t;
  let y = seed.y0 + seed.vy * t - 0.5 * g * t * t;
  let sleeping = false;
  let sleepTimeS = 0;

  if (y < floorY) {
    const disc = seed.vy * seed.vy + 2 * g * Math.max(0, seed.y0 - floorY);
    const tHit = (seed.vy + Math.sqrt(disc)) / g;
    const dt1 = Math.max(0, t - tHit);
    const vyBounce = Math.abs(seed.vy - g * tHit) * 0.36;
    const drag = Math.exp(-dt1 * 1.45);
    const xHit = seed.x0 + seed.vx * tHit;
    const zHit = seed.z0 + seed.vz * tHit;
    x = xHit + seed.vx * 0.52 * (1 - drag) / 1.45;
    z = zHit + seed.vz * 0.52 * (1 - drag) / 1.45;
    y = floorY + vyBounce * dt1 - 0.5 * g * dt1 * dt1;
    if (y <= floorY) {
      y = floorY;
      const tSettle = tHit + (2 * vyBounce) / g;
      if (t > tSettle) {
        sleeping = true;
        sleepTimeS = t - tSettle;
      }
    }
  }
  return { x, y, z, sleeping, sleepTimeS };
}

// Impact sparks & core flash shader group (exact A1-02 GLSL shaders)
const impactGroup = new THREE.Group();
const sparkCount = 128;
const sparkPos = new Float32Array(sparkCount * 3);
const sparkVel = new Float32Array(sparkCount * 3);
const sparkMeta = new Float32Array(sparkCount * 3);
for (let i = 0; i < sparkCount; i++) {
  const theta = detHash(i, 1.1) * Math.PI * 2;
  const elev = 0.08 + 1.05 * detHash(i, 2.3);
  const speed = 2.6 + 4.0 * detHash(i, 3.5);
  sparkVel[i * 3] = Math.cos(theta) * Math.cos(elev) * speed;
  sparkVel[i * 3 + 1] = Math.sin(elev) * speed;
  sparkVel[i * 3 + 2] = Math.sin(theta) * Math.cos(elev) * speed;
  sparkMeta[i * 3] = detHash(i, 4.7) * 0.08;
  sparkMeta[i * 3 + 1] = 0.78 + 0.9 * detHash(i, 5.9);
  sparkMeta[i * 3 + 2] = detHash(i, 7.1);
}
const sparkGeo = new THREE.BufferGeometry();
sparkGeo.setAttribute("position", new THREE.BufferAttribute(sparkPos, 3));
sparkGeo.setAttribute("aVelocity", new THREE.BufferAttribute(sparkVel, 3));
sparkGeo.setAttribute("aSparkMeta", new THREE.BufferAttribute(sparkMeta, 3));
const sparkUniforms = {
  uAge: { value: 0.22 },
  uLifetime: { value: 0.95 },
  uDecelY: { value: CFG.earthGravityMps2 * 0.65 },
  uIntensity: { value: 1.75 },
  uPointScale: { value: 185.0 },
  uHotColor: { value: new THREE.Color(0xfff6cf) },
  uEmberColor: { value: new THREE.Color(0xff5e18) },
};
const sparkMat = new THREE.ShaderMaterial({
  vertexShader: CFG.impactSparksVertex,
  fragmentShader: CFG.impactSparksFragment,
  uniforms: sparkUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
impactGroup.add(new THREE.Points(sparkGeo, sparkMat));

const flashUniforms = {
  uProgress: { value: 0.34 },
  uIntensity: { value: 1.45 },
  uHotColor: { value: new THREE.Color(0xfff9de) },
  uEmberColor: { value: new THREE.Color(0xff7d22) },
};
const flashMat = new THREE.ShaderMaterial({
  vertexShader: CFG.impactFlashVertex,
  fragmentShader: CFG.impactFlashFragment,
  uniforms: flashUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  side: THREE.FrontSide,
});
impactGroup.add(new THREE.Mesh(new THREE.SphereGeometry(0.46, 20, 14), flashMat));

const impactLight = new THREE.PointLight(0xffa438, 16.0, 10.0, 1.8);
impactGroup.add(impactLight);
impactGroup.position.set(BLOCK_ORIGIN[0] - 0.55, BLOCK_ORIGIN[1] + 0.15, BLOCK_ORIGIN[2]);
scene.add(impactGroup);

// Kinetic impactor sphere hitting the Voronoi block from the left
const impactorMesh = new THREE.Mesh(
  new THREE.SphereGeometry(0.30, 24, 18),
  new THREE.MeshStandardMaterial({ color: 0x4b9ae8, roughness: 0.24, metalness: 0.78 }),
);
impactorMesh.castShadow = false;
impactorMesh.position.set(BLOCK_ORIGIN[0] - 0.72, BLOCK_ORIGIN[1] + 0.12, BLOCK_ORIGIN[2]);
scene.add(impactorMesh);

let debrisPool = null;
let shatterTimeS = 0.34;
let lastSyncStats = null;

function stepShatter(t) {
  if (!debrisPool) return;
  const g = CFG.earthGravityMps2;

  for (let i = 0; i < RIGID_COUNT; i++) {
    const seed = rigidSeeds[i];
    const pose = rigidPoses[i];
    const p = evalBallisticBounce(seed, t, g);
    pose.position[0] = p.x;
    pose.position[1] = p.y;
    pose.position[2] = p.z;
    const rotT = p.sleeping ? Math.max(0, t - p.sleepTimeS) : t;
    _tmpEuler.set(seed.ax * rotT, seed.ay * rotT, seed.az * rotT);
    _tmpQuat.setFromEuler(_tmpEuler);
    pose.quaternion[0] = _tmpQuat.x;
    pose.quaternion[1] = _tmpQuat.y;
    pose.quaternion[2] = _tmpQuat.z;
    pose.quaternion[3] = _tmpQuat.w;
    pose.ageS = t;
    pose.sleeping = p.sleeping;
    pose.sleepTimeS = p.sleepTimeS;
  }

  for (let i = 0; i < CHIP_COUNT; i++) {
    const seed = chipSeeds[i];
    const pose = chipPoses[i];
    const p = evalBallisticBounce(seed, t, g);
    pose.position[0] = p.x;
    pose.position[1] = p.y;
    pose.position[2] = p.z;
    _tmpEuler.set(seed.ax * t, seed.ay * t, seed.az * t);
    _tmpQuat.setFromEuler(_tmpEuler);
    pose.quaternion[0] = _tmpQuat.x;
    pose.quaternion[1] = _tmpQuat.y;
    pose.quaternion[2] = _tmpQuat.z;
    pose.quaternion[3] = _tmpQuat.w;
    pose.ageS = t;
  }

  lastSyncStats = debrisPool.syncFromSimulation(rigidPoses, chipPoses);

  impactorMesh.position.set(
    BLOCK_ORIGIN[0] - 0.72 + Math.min(0.65, t * 1.6),
    Math.max(0.30, BLOCK_ORIGIN[1] + 0.12 - 0.35 * g * t * t * 0.25),
    BLOCK_ORIGIN[2],
  );

  const sparkAge = Math.min(t, 0.96);
  sparkUniforms.uAge.value = sparkAge;
  const flashProg = Math.min(1.0, t / 0.55);
  flashUniforms.uProgress.value = flashProg;
  impactLight.intensity = 16.0 * Math.pow(Math.max(0, 1.0 - flashProg), 1.4);

  rightMetricsEl.textContent =
    "강체 파편 " + lastSyncStats.activeRigidShards + "/" + CFG.maxRigidShards +
    " · 시각 칩 " + lastSyncStats.activeVisualChips + "/" + CFG.maxVisualChips +
    " · 단일 InstancedMesh (1 draw call)";
}

document.getElementById("btn-dent-hit").addEventListener("click", () => {
  applyCarFrontImpact(Number(document.getElementById("ctl-depth").value));
});
document.getElementById("btn-dent-reset").addEventListener("click", () => {
  resetCarToRest();
});
document.getElementById("btn-shatter").addEventListener("click", () => {
  shatterTimeS = 0.02;
  stepShatter(shatterTimeS);
});

let ready = false;
async function init() {
  try {
    const tex = await buildEnvironment();
    await loadToyCarStage();

    const shardGeo = buildVoronoiShardGeometry();
    const shardMat = new THREE.MeshStandardMaterial({
      map: tex.concreteDiff,
      normalMap: tex.concreteNor,
      roughness: 0.72,
      metalness: 0.16,
    });
    debrisPool = FRACTURE.createDebrisPool(THREE, shardGeo, shardMat, {
      rigidCapacity: CFG.maxRigidShards,
      chipCapacity: CFG.maxVisualChips,
      fadeWindowS: 1.5,
      sleepGraceS: 3.5,
      name: "voronoi-concrete-steel-debris-pool",
    });
    scene.add(debrisPool.mesh);

    stepShatter(shatterTimeS);
    renderer.compile(scene, camera);
    renderer.info.reset();
    renderer.render(scene, camera);

    const drawCalls = renderer.info.render.calls;
    const activeShards = lastSyncStats ? lastSyncStats.activeRigidShards : 0;
    const activeChips = lastSyncStats ? lastSyncStats.activeVisualChips : 0;
    const ok =
      errors.length === 0 &&
      totalDentedVertices > 0 &&
      activeShards === CFG.maxRigidShards &&
      drawCalls <= 20;

    statusEl.firstChild.textContent = ok
      ? "WebGL 검증 통과 · 오류 0건"
      : "검증 주의 · 오류 " + errors.length + "건";
    metricsLineEl.textContent =
      "drawCalls=" + drawCalls +
      " · dentedVerts=" + totalDentedVertices +
      " · activeShards=" + activeShards +
      " (+" + activeChips + " chips)";

    ready = true;
    window.__FRACTURE_SHOWCASE_READY = {
      ok,
      errors: errors.length,
      errorMessages: errors,
      dentedVertices: totalDentedVertices,
      activeShards,
      activeVisualChips: activeChips,
      drawCalls,
      affectsPhysics: false,
      dentVisualLabel: CFG.dentVisualLabel,
      gameOnlyNotice: CFG.gameOnlyNotice,
    };
  } catch (err) {
    console.error(err);
    statusEl.firstChild.textContent = "초기화 오류: " + String(err);
    window.__FRACTURE_SHOWCASE_READY = {
      ok: false,
      errors: Math.max(1, errors.length),
      errorMessages: errors,
      dentedVertices: totalDentedVertices,
      activeShards: 0,
      drawCalls: renderer.info.render.calls,
    };
  }
}

let lastPerf = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, Math.max(0, (now - lastPerf) / 1000));
  lastPerf = now;
  if (ready && !window.__FRACTURE_FREEZE_CLOCK) {
    shatterTimeS += dt;
    if (shatterTimeS > 4.6) {
      shatterTimeS = 0.02;
    }
    stepShatter(shatterTimeS);
  }
  controls.update();
  renderer.render(scene, camera);
}

window.addEventListener("resize", () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
});

window.addEventListener("beforeunload", () => {
  if (debrisPool) debrisPool.dispose();
  sparkGeo.dispose();
  sparkMat.dispose();
  flashMat.dispose();
  renderer.dispose();
});

init();
requestAnimationFrame(animate);
</script>
</body>
</html>
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_HTML, html, "utf8");
console.log(`wrote ${OUT_HTML} (three=${relToThree}, gravity=${earthGravityMps2})`);
