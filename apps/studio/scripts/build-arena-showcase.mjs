#!/usr/bin/env node
// A1-04 Three.js WebGL interactive Game Arena & Modular Rocket Assets showcase builder.
// Generates `design/exports/_impl/arena-assets-showcase.html` loading all 19 verified
// Kenney CC0-1.0 GLB models using the workspace's local Three.js ESM + GLTFLoader +
// OrbitControls (zero external CDN network requests when served from repo root).
//
// CB-03 safety policy:
// - Row 1 displays the mandatory non-removable game-physics banner:
//   "게임 물리입니다. 실제 무기의 성능이 아닙니다" alongside `export_policy: game_only`.
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const OUT_HTML = join(REPO_ROOT, "design", "exports", "_impl", "arena-assets-showcase.html");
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
<title>Kinetra A1-04 · Game Arena &amp; Modular Rocket CC0 Assets Showcase (Three.js WebGL)</title>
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
    position: fixed; top: 10px; left: 14px; right: 14px;
    display: flex; justify-content: space-between; align-items: flex-start; gap: 12px;
    pointer-events: none; z-index: 12;
  }
  .title-card {
    background: rgba(13, 19, 31, 0.88);
    border: 1px solid rgba(102, 160, 224, 0.4);
    border-radius: 10px; padding: 8px 13px; max-width: 650px;
    backdrop-filter: blur(8px);
  }
  .title-card h1 {
    margin: 0 0 3px; font-size: 14.5px; font-weight: 700; letter-spacing: -0.01em; color: #f2f7ff;
  }
  .title-card p { margin: 0; font-size: 10.8px; color: #b2c5dd; line-height: 1.32; }
  .badge-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 5px; }
  .badge {
    font-size: 10px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: rgba(52, 108, 176, 0.30); border: 1px solid rgba(102, 204, 255, 0.45);
    color: #93dbff;
  }
  .badge.ok {
    background: rgba(30, 118, 76, 0.36); border-color: rgba(102, 224, 154, 0.55); color: #90f2bc;
  }
  .badge.warn {
    background: rgba(168, 72, 24, 0.48); border-color: rgba(255, 164, 84, 0.78); color: #ffd4a3;
  }

  .right-stack {
    display: flex; flex-direction: column; align-items: flex-end; gap: 6px;
  }
  .game-only-banner {
    background: rgba(154, 48, 22, 0.94);
    border: 1.5px solid rgba(255, 162, 92, 0.9);
    border-radius: 9px; padding: 7px 13px;
    font-size: 12px; font-weight: 700; color: #fff2e3;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.42);
    letter-spacing: -0.01em;
  }
  .game-only-banner .tag {
    display: inline-block; margin-right: 7px; padding: 1px 6px; border-radius: 4px;
    background: #ff9c42; color: #1b0b04; font-size: 10px; font-weight: 800;
    text-transform: uppercase; vertical-align: 1px;
  }
  .status-pill {
    background: rgba(13, 19, 31, 0.88); border: 1px solid rgba(102, 160, 224, 0.4);
    border-radius: 8px; padding: 5px 11px; font-size: 11px; color: #8fd8ff;
  }

  .row-legend {
    position: fixed; left: 14px; bottom: 38px; right: 14px;
    display: grid; grid-template-columns: 1.45fr 1fr 1fr; gap: 9px;
    pointer-events: none; z-index: 10;
  }
  .row-card {
    background: rgba(13, 19, 31, 0.86);
    border: 1px solid rgba(88, 120, 162, 0.42);
    border-radius: 8px; padding: 6px 10px;
  }
  .row-card.arena {
    border-color: rgba(255, 156, 76, 0.78);
    background: rgba(34, 18, 14, 0.88);
  }
  .row-card strong { display: block; font-size: 11px; color: #f2f7ff; margin-bottom: 2px; }
  .row-card.arena strong { color: #ffcf9b; }
  .row-card span { display: block; font-size: 10px; color: #adc0d8; line-height: 1.28; }

  .hud-bottom {
    position: fixed; bottom: 8px; left: 14px; right: 14px;
    display: flex; justify-content: space-between; align-items: center; gap: 12px;
    background: rgba(12, 16, 24, 0.86); border: 1px solid rgba(74, 96, 128, 0.42);
    border-radius: 7px; padding: 5px 12px; font-size: 10px; color: #aebed6;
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
    <h1>Kinetra A1-04 · 대결 아레나 &amp; 조립식 로켓 CC0 3D 에셋 쇼케이스</h1>
    <p>Kenney CC0-1.0 스타일라이즈드 게임 아트 GLB 19종(아레나 10종 + 모듈형 로켓·물로켓 5종 + 차량·미션·파편 4종)을 Three.js PBR 조명으로 3단 테라스 갤러리 렌더링합니다.</p>
    <div class="badge-row">
      <span class="badge ok">V5 깨끗한 출처 · 19 GLB SHA-256 원장 검증</span>
      <span class="badge">Kenney (www.kenney.nl) · CC0-1.0</span>
      <span class="badge warn">Arena 10종 exportPolicy: game_only (CAD/STEP/STL/BOM 차단)</span>
    </div>
  </div>
  <div class="right-stack">
    <div class="game-only-banner" id="game-only-banner">
      <span class="tag">GAME_ONLY</span>게임 물리입니다. 실제 무기의 성능이 아닙니다
    </div>
    <div class="status-pill" id="status">19종 GLB 모델 불러오는 중...</div>
  </div>
</div>

<div class="row-legend">
  <div class="row-card arena">
    <strong>Row 1 · Game Arena (game_only · 10 GLB) — 게임 물리입니다. 실제 무기의 성능이 아닙니다</strong>
    <span>SF 단발·쌍발 포탑, TD 캐논·투석기·발리스타·포탑, 운동에너지 슬러그·포드, SF 장갑 로버, 스피더</span>
  </div>
  <div class="row-card">
    <strong>Row 2 · Modular Rocket &amp; Water Rocket (5 GLB)</strong>
    <span>조립 완성 스택 (base+fins+fuel+top) + 분해 조립도 + 개별 부품 4종 + 물로켓 병 소품</span>
  </div>
  <div class="row-card">
    <strong>Row 3 · Mission &amp; Debris Props (4 GLB)</strong>
    <span>미래형 경주 차량 (race_future), 결승선 아치 게이트, 충돌 파편 금속판 &amp; 타이어</span>
  </div>
</div>

<div class="hud-bottom">
  <span>드래그: OrbitControls 회전 · 스크롤: 줌 · 비실존 게임 아트 전용 (실존 무기 명칭·제원·표장 없음)</span>
  <span>출처: Kenney Space / Tower Defense / Pirate / Car / Toy Car Kits (CC0-1.0) · assets/LEDGER.csv</span>
</div>

<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";

const ASSET_BASE = "${relToRoot}/assets";
const statusEl = document.getElementById("status");
const wrap = document.getElementById("canvas-wrap");

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.16;
wrap.appendChild(renderer.domElement);

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1220);
scene.fog = new THREE.FogExp2(0x0b1220, 0.0115);

const camera = new THREE.PerspectiveCamera(38, window.innerWidth / window.innerHeight, 0.1, 220);
camera.position.set(0.0, 11.2, 22.4);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0.0, 1.75, -0.45);
controls.enableDamping = true;
controls.update();

// Crisp PBR 3-point lighting
const hemi = new THREE.HemisphereLight(0xd8eaff, 0x263244, 1.15);
scene.add(hemi);

const sun = new THREE.DirectionalLight(0xfff5e4, 2.55);
sun.position.set(12, 22, 16);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.near = 2;
sun.shadow.camera.far = 65;
sun.shadow.camera.left = -16;
sun.shadow.camera.right = 16;
sun.shadow.camera.top = 14;
sun.shadow.camera.bottom = -14;
scene.add(sun);

const rim = new THREE.DirectionalLight(0x6ebeff, 0.95);
rim.position.set(-14, 12, -12);
scene.add(rim);

const grid = new THREE.GridHelper(38, 38, 0x2b4162, 0x162338);
grid.position.y = -0.25;
scene.add(grid);

function makeBannerCanvasTexture(title, subtitle, accentHex, bgHex) {
  const canvas = document.createElement("canvas");
  canvas.width = 1024;
  canvas.height = 128;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = bgHex;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = accentHex;
  ctx.fillRect(0, 0, 18, canvas.height);
  ctx.strokeStyle = accentHex;
  ctx.lineWidth = 4;
  ctx.strokeRect(2, 2, canvas.width - 4, canvas.height - 4);
  ctx.fillStyle = "#f7fbff";
  ctx.font = "bold 40px 'Noto Sans CJK KR', 'Noto Sans KR', sans-serif";
  ctx.fillText(title, 36, 56);
  ctx.fillStyle = "#dce9f8";
  ctx.font = "600 28px 'Noto Sans CJK KR', 'Noto Sans KR', sans-serif";
  ctx.fillText(subtitle, 36, 102);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

function addTerraceRow(yTop, z, width, depth, colorHex, stripeHex, labelTitle, labelSub, accentCss, bgCss, alignRight = false) {
  const height = yTop + 0.24;
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(width, height, depth),
    new THREE.MeshStandardMaterial({ color: colorHex, roughness: 0.78, metalness: 0.14 }),
  );
  slab.position.set(0, yTop - height * 0.5, z);
  slab.receiveShadow = true;
  scene.add(slab);

  const edge = new THREE.Mesh(
    new THREE.BoxGeometry(width, 0.06, 0.16),
    new THREE.MeshStandardMaterial({
      color: stripeHex,
      roughness: 0.35,
      metalness: 0.25,
      emissive: stripeHex,
      emissiveIntensity: 0.28,
    }),
  );
  edge.position.set(0, yTop + 0.015, z + depth * 0.5 - 0.08);
  scene.add(edge);

  const signTex = makeBannerCanvasTexture(labelTitle, labelSub, accentCss, bgCss);
  const sign = new THREE.Mesh(
    new THREE.PlaneGeometry(7.8, 0.92),
    new THREE.MeshBasicMaterial({ map: signTex }),
  );
  // Mount front-facing plaque on the terrace riser (always unobstructed)
  const signX = alignRight ? (width * 0.5 - 4.15) : (-width * 0.5 + 4.15);
  sign.position.set(signX, Math.max(0.46, yTop - 0.50), z + depth * 0.5 + 0.03);
  scene.add(sign);
}

// 3-tier amphitheater terraces so every row and banner is 100% unobstructed
const ROW1_Y = 3.35, ROW1_Z = -5.6;
const ROW2_Y = 1.20, ROW2_Z = -0.35;
const ROW3_Y = 0.00, ROW3_Z = 4.65;

addTerraceRow(
  ROW1_Y, ROW1_Z, 18.2, 3.0, 0x261a1b, 0xff8a3d,
  "ROW 1 · GAME ARENA (exportPolicy: game_only)",
  "게임 물리입니다. 실제 무기의 성능이 아닙니다",
  "#ff9c42", "#2e1612", true,
);
addTerraceRow(
  ROW2_Y, ROW2_Z, 16.4, 3.1, 0x162235, 0x52b6ff,
  "ROW 2 · MODULAR ROCKET & WATER ROCKET",
  "조립식 로켓 스택 + 분해 파트 + 물로켓 병 소품 (CC0-1.0)",
  "#52b6ff", "#122136",
);
// Row 3 front terrace has sign angled cleanly on its front right lip above the HUD legend
{
  const slab = new THREE.Mesh(
    new THREE.BoxGeometry(14.8, 0.24, 2.8),
    new THREE.MeshStandardMaterial({ color: 0x182524, roughness: 0.78, metalness: 0.14 }),
  );
  slab.position.set(0, -0.12, ROW3_Z);
  slab.receiveShadow = true;
  scene.add(slab);

  const edge = new THREE.Mesh(
    new THREE.BoxGeometry(14.8, 0.06, 0.16),
    new THREE.MeshStandardMaterial({
      color: 0x5ee0a0,
      roughness: 0.35,
      metalness: 0.25,
      emissive: 0x5ee0a0,
      emissiveIntensity: 0.28,
    }),
  );
  edge.position.set(0, 0.015, ROW3_Z + 1.32);
  scene.add(edge);
}

// 1x1 neutral white PNG data URL so Kenney GLBs with relative external 'Textures/colormap.png'
// resolve cleanly offline with ZERO 404 console errors, while we tint their PBR materials below.
const FALLBACK_WHITE_PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=";

const loadingManager = new THREE.LoadingManager();
loadingManager.setURLModifier((url) => {
  if (url.endsWith("Textures/colormap.png")) {
    return FALLBACK_WHITE_PNG;
  }
  return url;
});

const gltfLoader = new GLTFLoader(loadingManager);
const loadedAssets = new Set();
const errors = [];

function loadGltf(relPath) {
  const url = ASSET_BASE + "/" + relPath;
  return new Promise((resolve, reject) => {
    gltfLoader.load(
      url,
      (gltf) => {
        loadedAssets.add(relPath);
        resolve(gltf);
      },
      undefined,
      (err) => {
        errors.push({ relPath, error: String(err) });
        reject(err);
      },
    );
  });
}

function addPedestal(x, yTop, z, radius, accentHex) {
  const base = new THREE.Mesh(
    new THREE.CylinderGeometry(radius, radius * 1.08, 0.12, 24),
    new THREE.MeshStandardMaterial({ color: 0x243248, roughness: 0.62, metalness: 0.3 }),
  );
  base.position.set(x, yTop + 0.06, z);
  base.receiveShadow = true;
  base.castShadow = true;
  scene.add(base);

  const ring = new THREE.Mesh(
    new THREE.TorusGeometry(radius * 0.96, 0.02, 8, 32),
    new THREE.MeshStandardMaterial({ color: accentHex, emissive: accentHex, emissiveIntensity: 0.38 }),
  );
  ring.rotation.x = Math.PI * 0.5;
  ring.position.set(x, yTop + 0.125, z);
  scene.add(ring);
}

function applyStylizedTintIfColormap(root, style) {
  if (!style) return;
  root.traverse((obj) => {
    if (!obj.isMesh || !obj.material) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    const cloned = mats.map((m) => {
      if (m.name === "colormap") {
        const cm = m.clone();
        cm.color = new THREE.Color(style.color);
        cm.roughness = style.roughness ?? 0.48;
        cm.metalness = style.metalness ?? 0.32;
        return cm;
      }
      return m;
    });
    obj.material = Array.isArray(obj.material) ? cloned : cloned[0];
  });
}

function normalizeAndPlace(sceneObj, targetSpan, pos, rotY = 0, colormapStyle = null) {
  const root = sceneObj.clone(true);
  applyStylizedTintIfColormap(root, colormapStyle);
  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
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
  return { pivot, scaledHeight: size.y * s };
}

function centerPartAtBase(sceneObj, uniformScale) {
  const root = sceneObj.clone(true);
  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
    }
  });
  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  const wrapper = new THREE.Group();
  root.scale.setScalar(uniformScale);
  root.position.set(-center.x * uniformScale, -box.min.y * uniformScale, -center.z * uniformScale);
  wrapper.add(root);
  return { wrapper, height: size.y * uniformScale };
}

const animatedPivots = [];

async function init() {
  try {
    // Row 1: 10 Game Arena models (exportPolicy: game_only)
    const arenaSpecs = [
      { file: "models/arena/arena_turret_single.glb", span: 1.32, rot: 0.45, style: null },
      { file: "models/arena/arena_turret_double.glb", span: 1.42, rot: 0.35, style: null },
      { file: "models/arena/arena_cannon_classic.glb", span: 1.30, rot: 0.50, style: { color: 0x7b8ea8, roughness: 0.42, metalness: 0.55 } },
      { file: "models/arena/arena_catapult.glb", span: 1.38, rot: 0.55, style: { color: 0xc5935a, roughness: 0.68, metalness: 0.14 } },
      { file: "models/arena/arena_ballista.glb", span: 1.38, rot: 0.45, style: { color: 0xb97d4b, roughness: 0.62, metalness: 0.20 } },
      { file: "models/arena/arena_turret_td.glb", span: 1.32, rot: -0.35, style: { color: 0x6f96b8, roughness: 0.40, metalness: 0.52 } },
      { file: "models/arena/arena_kinetic_slug.glb", span: 0.82, rot: 0.25, style: { color: 0x8ea0b5, roughness: 0.30, metalness: 0.72 } },
      { file: "models/arena/arena_kinetic_pod.glb", span: 0.88, rot: -0.30, style: { color: 0x9b9288, roughness: 0.75, metalness: 0.12 } },
      { file: "models/arena/arena_armored_rover.glb", span: 1.35, rot: -0.55, style: null },
      { file: "models/arena/arena_craft_speeder.glb", span: 1.72, rot: -0.50, style: null },
    ];

    const arenaGltfs = await Promise.all(arenaSpecs.map((s) => loadGltf(s.file)));
    arenaSpecs.forEach((spec, idx) => {
      const x = -7.85 + idx * 1.74;
      addPedestal(x, ROW1_Y, ROW1_Z, 0.68, 0xff8a3d);
      const placed = normalizeAndPlace(arenaGltfs[idx].scene, spec.span, [x, ROW1_Y + 0.12, ROW1_Z], spec.rot, spec.style);
      animatedPivots.push(placed.pivot);
    });

    // Row 2: Modular Rocket (assembled + exploded) + individual parts + Water-Rocket Bottle Prop (5 GLBs)
    const [rBase, rFins, rFuel, rTop, bottle] = await Promise.all([
      loadGltf("models/space/rocket_modular_base.glb"),
      loadGltf("models/space/rocket_modular_fins.glb"),
      loadGltf("models/space/rocket_modular_fuel.glb"),
      loadGltf("models/space/rocket_modular_top.glb"),
      loadGltf("models/space/water_bottle_prop.glb"),
    ]);

    // 2a. Assembled modular rocket stack (left)
    const stackX = -5.65;
    addPedestal(stackX, ROW2_Y, ROW2_Z, 0.96, 0x52b6ff);
    const stackGroup = new THREE.Group();
    stackGroup.position.set(stackX, ROW2_Y + 0.12, ROW2_Z);
    const stackScale = 0.62;
    let yCursor = 0;
    for (const part of [rBase.scene, rFins.scene, rFuel.scene, rTop.scene]) {
      const { wrapper, height } = centerPartAtBase(part, stackScale);
      wrapper.position.y = yCursor;
      stackGroup.add(wrapper);
      yCursor += height;
    }
    scene.add(stackGroup);
    animatedPivots.push(stackGroup);

    // 2b. Exploded modular rocket view (center-left)
    const expX = -2.35;
    addPedestal(expX, ROW2_Y, ROW2_Z, 0.92, 0x52b6ff);
    const expGroup = new THREE.Group();
    expGroup.position.set(expX, ROW2_Y + 0.12, ROW2_Z);
    const expScale = 0.50;
    const expGap = 0.22;
    let ey = 0;
    for (const part of [rBase.scene, rFins.scene, rFuel.scene, rTop.scene]) {
      const { wrapper, height } = centerPartAtBase(part, expScale);
      wrapper.position.y = ey;
      expGroup.add(wrapper);
      ey += height + expGap;
    }
    scene.add(expGroup);
    animatedPivots.push(expGroup);

    // 2c. Individual modular parts + water bottle prop (right half of Row 2)
    const row2Singles = [
      { scene: rBase.scene, x: 0.65, span: 1.12, rot: 0.40, style: null },
      { scene: rFins.scene, x: 2.15, span: 1.02, rot: 0.60, style: null },
      { scene: rFuel.scene, x: 3.55, span: 0.92, rot: 0.40, style: null },
      { scene: rTop.scene,  x: 4.85, span: 0.96, rot: 0.30, style: null },
      { scene: bottle.scene, x: 6.45, span: 1.52, rot: -0.35, style: { color: 0x5bc6ea, roughness: 0.22, metalness: 0.12 } },
    ];
    for (const item of row2Singles) {
      addPedestal(item.x, ROW2_Y, ROW2_Z, 0.62, 0x52b6ff);
      const placed = normalizeAndPlace(item.scene, item.span, [item.x, ROW2_Y + 0.12, ROW2_Z], item.rot, item.style);
      animatedPivots.push(placed.pivot);
    }

    // Row 3: Mission & Debris Props (4 GLBs)
    const row3Specs = [
      { file: "models/vehicles/race_future.glb", x: -4.4, span: 2.45, rot: 0.55, style: { color: 0x3ea4f0, roughness: 0.32, metalness: 0.55 } },
      { file: "models/props/gate_finish.glb",    x: -0.3, span: 2.55, rot: 0.22, style: { color: 0xe6edf5, roughness: 0.42, metalness: 0.24 } },
      { file: "models/props/debris_plate.glb",   x:  3.0, span: 1.45, rot: 0.40, style: { color: 0x8998aa, roughness: 0.52, metalness: 0.58 } },
      { file: "models/props/debris_tire.glb",    x:  5.3, span: 1.25, rot: -0.55, style: { color: 0x3c434d, roughness: 0.82, metalness: 0.10 } },
    ];
    const row3Gltfs = await Promise.all(row3Specs.map((s) => loadGltf(s.file)));
    row3Specs.forEach((spec, idx) => {
      addPedestal(spec.x, ROW3_Y, ROW3_Z, idx < 2 ? 1.16 : 0.76, 0x5ee0a0);
      const placed = normalizeAndPlace(row3Gltfs[idx].scene, spec.span, [spec.x, ROW3_Y + 0.12, ROW3_Z], spec.rot, spec.style);
      animatedPivots.push(placed.pivot);
    });

    statusEl.textContent = "로드 완료 · " + loadedAssets.size + " GLB (오류 " + errors.length + "건)";
    renderer.render(scene, camera);
    window.__SHOWCASE_READY = {
      ok: loadedAssets.size === 19 && errors.length === 0,
      modelsLoaded: loadedAssets.size,
      errors: errors.length,
      gameOnlyNotice: "게임 물리입니다. 실제 무기의 성능이 아닙니다",
    };
  } catch (err) {
    console.error(err);
    statusEl.textContent = "로드 오류: " + String(err);
    window.__SHOWCASE_READY = {
      ok: false,
      modelsLoaded: loadedAssets.size,
      errors: Math.max(1, errors.length),
      errorMessage: String(err),
    };
  }
}

function animate() {
  requestAnimationFrame(animate);
  for (const p of animatedPivots) {
    p.rotation.y += 0.0022;
  }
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
