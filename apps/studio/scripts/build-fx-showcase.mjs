#!/usr/bin/env node
// A1-02 Three.js WebGL Real GLSL Shaders Showcase builder.
// Uses Vite's SSR loader to pull the exact GLSL shader sources and honesty labels
// from `apps/studio/src/shaders/` and generates `design/exports/_impl/fx-showcase.html`,
// rendering ALL 4 realistic GLSL shaders simultaneously alongside the A1-01 registered
// real GLB models (`saturn_v.glb`, `toy_car.glb`) and Poly Haven ground textures
// (zero external CDN requests when served from repo root).
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");
const OUT_HTML = join(REPO_ROOT, "design", "exports", "_impl", "fx-showcase.html");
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

const server = await createServer({
  root: STUDIO_DIR,
  logLevel: "error",
  server: { middlewareMode: true },
  appType: "custom",
});

let shaders;
try {
  shaders = await server.ssrLoadModule("/src/shaders/index.ts");
} finally {
  await server.close();
}

const threeDir = findThreePackageDir();
const relToRoot = relative(OUT_DIR, REPO_ROOT).split("\\").join("/");
const relToThree = relative(OUT_DIR, threeDir).split("\\").join("/");

const shaderBundleJson = JSON.stringify(
  {
    waterVertex: shaders.WATER_VERTEX_SHADER,
    waterFragment: shaders.WATER_FRAGMENT_SHADER,
    defaultWaves: shaders.DEFAULT_GERSTNER_WAVES,
    waterLabel: shaders.VISUAL_WAVES_MODEL_LABEL,
    waterHonestyNotice: shaders.VISUAL_WAVES_HONESTY_NOTICE,
    plumeVertex: shaders.PLUME_VERTEX_SHADER,
    plumeFragment: shaders.PLUME_FRAGMENT_SHADER,
    smokeVertex: shaders.SMOKE_VERTEX_SHADER,
    smokeFragment: shaders.SMOKE_FRAGMENT_SHADER,
    plumeLabel: shaders.PLUME_VISUAL_ONLY_LABEL,
    waterJetVertex: shaders.WATER_JET_VERTEX_SHADER,
    waterJetFragment: shaders.WATER_JET_FRAGMENT_SHADER,
    waterSprayVertex: shaders.WATER_SPRAY_VERTEX_SHADER,
    waterSprayFragment: shaders.WATER_SPRAY_FRAGMENT_SHADER,
    waterJetLabel: shaders.WATER_JET_VISUAL_ONLY_LABEL,
    impactSparksVertex: shaders.IMPACT_SPARKS_VERTEX_SHADER,
    impactSparksFragment: shaders.IMPACT_SPARKS_FRAGMENT_SHADER,
    impactFlashVertex: shaders.IMPACT_FLASH_VERTEX_SHADER,
    impactFlashFragment: shaders.IMPACT_FLASH_FRAGMENT_SHADER,
    impactL0Label: shaders.BREAK_VISUAL_L0_LABEL,
    impactL0ShortLabel: shaders.BREAK_VISUAL_L0_SHORT_LABEL,
  },
  null,
  2,
).replace(/<\/script/gi, "<\\/script");

const html = `<!doctype html>
<html lang="ko">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Kinetra A1-02 · Real GLSL Shaders FX Showcase (Three.js WebGL)</title>
<link rel="icon" href="data:image/svg+xml,<svg xmlns=%27http://www.w3.org/2000/svg%27 viewBox=%270 0 16 16%27><rect width=%2716%27 height=%2716%27 fill=%27%230b1729%27/></svg>">
<style>
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    background: #070e1a; color: #eef3fa;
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
    background: rgba(10, 17, 29, 0.86); border: 1px solid rgba(102, 168, 236, 0.38);
    border-radius: 10px; padding: 10px 14px; max-width: 580px;
    backdrop-filter: blur(8px);
  }
  .title-card h1 { margin: 0 0 4px; font-size: 16px; font-weight: 700; letter-spacing: -0.01em; }
  .title-card p { margin: 0; font-size: 11.5px; color: #b7c8df; line-height: 1.4; }
  .badge-row { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 7px; }
  .badge {
    font-size: 10.5px; font-weight: 600; padding: 2px 8px; border-radius: 999px;
    background: rgba(44, 100, 170, 0.28); border: 1px solid rgba(102, 200, 255, 0.45);
    color: #93dcff;
  }
  .badge.honest { background: rgba(34, 118, 76, 0.34); border-color: rgba(102, 224, 154, 0.52); color: #95f2bc; }
  .badge.l0 { background: rgba(164, 96, 28, 0.34); border-color: rgba(255, 184, 92, 0.52); color: #ffd089; }
  .status-pill {
    background: rgba(10, 17, 29, 0.88); border: 1px solid rgba(102, 168, 236, 0.38);
    border-radius: 8px; padding: 8px 12px; font-size: 11.5px; color: #95f2bc;
    text-align: right; min-width: 240px;
  }
  .controls-bar {
    position: fixed; top: 82px; right: 16px; z-index: 12;
    display: flex; flex-direction: column; gap: 6px;
    background: rgba(10, 17, 29, 0.84); border: 1px solid rgba(86, 120, 162, 0.42);
    border-radius: 8px; padding: 8px 10px; font-size: 11px; color: #cad8ec;
  }
  .controls-bar label { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
  .controls-bar input[type="range"] { width: 100px; accent-color: #5bc0ff; }
  .controls-bar select {
    background: #132033; color: #eef3fa; border: 1px solid #3c577c;
    border-radius: 4px; padding: 2px 6px; font-size: 11px;
  }
  .labels-bar {
    position: fixed; bottom: 52px; left: 16px; right: 16px;
    display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px;
    pointer-events: none; z-index: 9;
  }
  .fx-chip {
    background: rgba(12, 19, 31, 0.82); border: 1px solid rgba(86, 118, 158, 0.42);
    border-radius: 8px; padding: 6px 10px; text-align: center;
  }
  .fx-chip strong { display: block; font-size: 12px; color: #f0f5fc; }
  .fx-chip span { font-size: 10.5px; color: #8fb8df; }
  .hud-bottom {
    position: fixed; bottom: 10px; left: 16px; right: 16px;
    display: flex; justify-content: space-between; align-items: center; gap: 12px;
    background: rgba(10, 15, 24, 0.86); border: 1px solid rgba(74, 96, 128, 0.4);
    border-radius: 8px; padding: 7px 14px; font-size: 11px; color: #aebed6;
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
    <h1>Kinetra A1-02 · 실사 GLSL 커스텀 셰이더 FX 쇼케이스</h1>
    <p>Gerstner·Fresnel·항적 수면, 마하 다이아몬드·체적 연기 로켓 불꽃, 물로켓 2상 분사 제트, 파단 스파크·플래시 4종 GLSL 셰이더를 실사 GLB 에셋과 동시 렌더링합니다.</p>
    <div class="badge-row">
      <span class="badge honest">V4 시각 전용 · affectsPhysics: false</span>
      <span class="badge honest" id="water-honesty-badge"></span>
      <span class="badge l0" id="impact-l0-badge"></span>
    </div>
  </div>
  <div class="status-pill" id="status">셰이더 컴파일 및 에셋 로드 중...</div>
</div>

<div class="controls-bar">
  <label>스로틀 <input id="ctl-throttle" type="range" min="0" max="1" step="0.05" value="1"></label>
  <label>대기압(진공↔해수면) <input id="ctl-pressure" type="range" min="0" max="1" step="0.05" value="0.92"></label>
  <label>물 제트 상
    <select id="ctl-jet-phase">
      <option value="water" selected>water (액체 분사)</option>
      <option value="air">air (공기 미스트)</option>
      <option value="off">off</option>
    </select>
  </label>
</div>

<div class="labels-bar">
  <div class="fx-chip"><strong>1. Rocket Plume + Smoke</strong><span>Saturn V · 3000K Core · Mach Diamonds · PointLight</span></div>
  <div class="fx-chip"><strong>2. Gerstner Fresnel Ocean</strong><span>4-Wave Gerstner · Fresnel · Vessel V-Wake & Foam</span></div>
  <div class="fx-chip"><strong>3. Water-Rocket 2-Phase Jet</strong><span>Foaming Liquid Column · Spray Cone · Air Blow-Down</span></div>
  <div class="fx-chip"><strong>4. Impact Sparks & Flash</strong><span>ToyCar + Poly Haven · RecordedBreakEvent · L0 Visual</span></div>
</div>

<div class="hud-bottom">
  <span id="bottom-honesty-left"></span>
  <span id="bottom-honesty-right"></span>
</div>

<script type="module">
import * as THREE from "three";
import { OrbitControls } from "three/addons/controls/OrbitControls.js";
import { GLTFLoader } from "three/addons/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/addons/loaders/DRACOLoader.js";

const SHADERS = ${shaderBundleJson};
const ASSET_BASE = "${relToRoot}/assets";
const DRACO_BASE = "${relToThree}/examples/jsm/libs/draco/gltf/";

document.getElementById("water-honesty-badge").textContent = SHADERS.waterHonestyNotice;
document.getElementById("impact-l0-badge").textContent = SHADERS.impactL0ShortLabel;
document.getElementById("bottom-honesty-left").textContent = SHADERS.waterLabel + " · " + SHADERS.plumeLabel;
document.getElementById("bottom-honesty-right").textContent = SHADERS.impactL0Label;

const statusEl = document.getElementById("status");
const wrap = document.getElementById("canvas-wrap");

const shaderErrors = [];
const consoleErrors = [];
const origConsoleError = console.error.bind(console);
console.error = (...args) => {
  const msg = args.map((a) => (typeof a === "string" ? a : String(a))).join(" ");
  consoleErrors.push(msg);
  if (/shader|webgl|glsl|program|compile|link/i.test(msg)) {
    shaderErrors.push(msg);
  }
  origConsoleError(...args);
};

const renderer = new THREE.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
wrap.appendChild(renderer.domElement);

// Hook WebGL shader/program status inspection so any GLSL compile/link error is captured deterministically
const gl = renderer.getContext();
const origCompileShader = gl.compileShader.bind(gl);
gl.compileShader = (shader) => {
  origCompileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || "unknown compile error";
    shaderErrors.push("GLSL compile error: " + log);
  }
};
const origLinkProgram = gl.linkProgram.bind(gl);
gl.linkProgram = (program) => {
  origLinkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program) || "unknown link error";
    shaderErrors.push("GLSL link error: " + log);
  }
};

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0b1729);
scene.fog = new THREE.FogExp2(0x0d1c33, 0.018);

const camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 180);
camera.position.set(0.2, 5.8, 17.6);

const controls = new OrbitControls(camera, renderer.domElement);
controls.target.set(0.0, 2.35, 0.0);
controls.enableDamping = true;
controls.update();

// Sky gradient dome for crisp horizon atmosphere
const skyGeo = new THREE.SphereGeometry(85, 32, 20);
const skyMat = new THREE.ShaderMaterial({
  side: THREE.BackSide,
  depthWrite: false,
  uniforms: {
    uZenith: { value: new THREE.Color(0x081326) },
    uHorizon: { value: new THREE.Color(0x285680) },
    uSunDir: { value: new THREE.Vector3(0.48, 0.56, -0.68).normalize() },
  },
  vertexShader: \`
    precision highp float;
    varying vec3 vDir;
    void main() {
      vDir = normalize(position);
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  \`,
  fragmentShader: \`
    precision highp float;
    uniform vec3 uZenith;
    uniform vec3 uHorizon;
    uniform vec3 uSunDir;
    varying vec3 vDir;
    void main() {
      vec3 d = normalize(vDir);
      float h = clamp(d.y * 0.5 + 0.5, 0.0, 1.0);
      vec3 col = mix(uHorizon, uZenith, pow(smoothstep(0.42, 0.95, h), 0.7));
      float sunDisc = pow(max(0.0, dot(d, normalize(uSunDir))), 120.0);
      col += vec3(1.0, 0.9, 0.72) * sunDisc * 1.4;
      gl_FragColor = vec4(col, 1.0);
    }
  \`,
});
scene.add(new THREE.Mesh(skyGeo, skyMat));

// Scene lighting
const hemi = new THREE.HemisphereLight(0xbce0ff, 0x2f2824, 1.0);
scene.add(hemi);

const sunDir = new THREE.Vector3(0.55, 0.72, 0.42).normalize();
const sun = new THREE.DirectionalLight(0xfff1d6, 2.35);
sun.position.copy(sunDir).multiplyScalar(22);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
sun.shadow.camera.left = -14;
sun.shadow.camera.right = 14;
sun.shadow.camera.top = 14;
sun.shadow.camera.bottom = -14;
scene.add(sun);

const rim = new THREE.DirectionalLight(0x64b8ff, 0.85);
rim.position.set(-12, 8, -10);
scene.add(rim);

const texLoader = new THREE.TextureLoader();
const loadTex = (url, isColor = true) => new Promise((resolve, reject) => {
  texLoader.load(url, (t) => {
    if (isColor) t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    resolve(t);
  }, undefined, reject);
});

// ---------------------------------------------------------------------------
// 1. Water Surface Shader (Gerstner 4-wave + Fresnel + Wake + Foam) — Center Ocean Basin
// ---------------------------------------------------------------------------
const wWaves = SHADERS.defaultWaves;
const waterGeo = new THREE.PlaneGeometry(7.35, 7.35, 112, 112);
waterGeo.rotateX(-Math.PI / 2);
const waterUniforms = {
  uTime: { value: 1.6 },
  uWaveScale: { value: 0.62 },
  uWave0: { value: new THREE.Vector4(wWaves[0].dirX, wWaves[0].dirZ, wWaves[0].steepness, wWaves[0].wavelengthM) },
  uWave1: { value: new THREE.Vector4(wWaves[1].dirX, wWaves[1].dirZ, wWaves[1].steepness, wWaves[1].wavelengthM) },
  uWave2: { value: new THREE.Vector4(wWaves[2].dirX, wWaves[2].dirZ, wWaves[2].steepness, wWaves[2].wavelengthM) },
  uWave3: { value: new THREE.Vector4(wWaves[3].dirX, wWaves[3].dirZ, wWaves[3].steepness, wWaves[3].wavelengthM) },
  uWaveSpeeds: { value: new THREE.Vector4(wWaves[0].phaseSpeedMps, wWaves[1].phaseSpeedMps, wWaves[2].phaseSpeedMps, wWaves[3].phaseSpeedMps) },
  uVesselPos: { value: new THREE.Vector2(-0.2, 1.35) },
  uVesselVel: { value: new THREE.Vector2(2.6, 0.75) },
  uSkyColor: { value: new THREE.Color(0x5ea9e8) },
  uHorizonColor: { value: new THREE.Color(0xbadfff) },
  uDeepColor: { value: new THREE.Color(0x072d52) },
  uShallowColor: { value: new THREE.Color(0x1ba3b5) },
  uSunColor: { value: new THREE.Color(0xfff4d6) },
  uSunDir: { value: sunDir.clone() },
  uFoamThreshold: { value: 0.46 },
  uOpticalDepth: { value: 4.4 },
};
const waterMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.waterVertex,
  fragmentShader: SHADERS.waterFragment,
  uniforms: waterUniforms,
  transparent: true,
  depthWrite: true,
  side: THREE.DoubleSide,
});
const waterMesh = new THREE.Mesh(waterGeo, waterMat);
waterMesh.position.set(0.0, -0.04, 0.3);
scene.add(waterMesh);

// Simple sleek hull marker riding the ocean to visually anchor the Kelvin V-wake
const boatGroup = new THREE.Group();
const hullMat = new THREE.MeshStandardMaterial({ color: 0xe9eef4, roughness: 0.35, metalness: 0.15 });
const hullAccent = new THREE.MeshStandardMaterial({ color: 0xd84326, roughness: 0.45, metalness: 0.1 });
const hull = new THREE.Mesh(new THREE.BoxGeometry(0.95, 0.22, 0.42), hullMat);
const bow = new THREE.Mesh(new THREE.ConeGeometry(0.28, 0.46, 4), hullAccent);
bow.rotation.z = -Math.PI / 2;
bow.rotation.x = Math.PI / 4;
bow.position.set(0.68, 0.0, 0.0);
const cabin = new THREE.Mesh(new THREE.BoxGeometry(0.38, 0.22, 0.3), hullMat);
cabin.position.set(-0.08, 0.2, 0.0);
boatGroup.add(hull, bow, cabin);
boatGroup.position.set(-0.2, 0.12, 1.35);
boatGroup.rotation.y = -Math.atan2(0.75, 2.6);
scene.add(boatGroup);

// ---------------------------------------------------------------------------
// 2. Rocket Plume + Mach Diamonds + Smoke Trail + Synced Ground PointLight (Left Pad)
// ---------------------------------------------------------------------------
function detHash(i, salt) {
  const x = Math.sin((i + 1) * 12.9898 + salt * 78.233) * 43758.5453123;
  return x - Math.floor(x);
}

const plumeGroup = new THREE.Group();
const plumeLen = 2.65;
const nozzleR = 0.25;
const outerGeo = new THREE.CylinderGeometry(nozzleR * 0.92, nozzleR * 2.15, plumeLen, 32, 24, true);
outerGeo.translate(0, -plumeLen * 0.5, 0);
const plumeUniforms = {
  uTime: { value: 1.6 },
  uThrottle: { value: 1.0 },
  uAmbientPressureRatio: { value: 0.92 },
  uCoreColor: { value: new THREE.Color(0xfff4d0) },
  uOuterColor: { value: new THREE.Color(0xf04808) },
  uLayerScale: { value: 1.0 },
};
const plumeMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.plumeVertex,
  fragmentShader: SHADERS.plumeFragment,
  uniforms: plumeUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  side: THREE.DoubleSide,
});
plumeGroup.add(new THREE.Mesh(outerGeo, plumeMat));

const coreGeo = new THREE.CylinderGeometry(nozzleR * 0.52, nozzleR * 0.95, plumeLen * 0.72, 24, 20, true);
coreGeo.translate(0, -plumeLen * 0.36, 0);
const coreUniforms = {
  uTime: { value: 1.6 },
  uThrottle: { value: 1.0 },
  uAmbientPressureRatio: { value: 0.92 },
  uCoreColor: { value: new THREE.Color(0xfffdf6) },
  uOuterColor: { value: new THREE.Color(0xffb44c) },
  uLayerScale: { value: 0.72 },
};
const coreMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.plumeVertex,
  fragmentShader: SHADERS.plumeFragment,
  uniforms: coreUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  side: THREE.DoubleSide,
});
plumeGroup.add(new THREE.Mesh(coreGeo, coreMat));

const smokeCount = 72;
const smokePos = new Float32Array(smokeCount * 3);
const smokeSeed = new Float32Array(smokeCount * 4);
for (let i = 0; i < smokeCount; i++) {
  smokePos[i * 3 + 1] = -nozzleR * 1.4;
  smokeSeed[i * 4] = i / smokeCount;
  smokeSeed[i * 4 + 1] = detHash(i, 1.3) * Math.PI * 2;
  smokeSeed[i * 4 + 2] = 0.28 + 0.72 * detHash(i, 2.7);
  smokeSeed[i * 4 + 3] = 0.72 + 0.68 * detHash(i, 4.1);
}
const smokeGeo = new THREE.BufferGeometry();
smokeGeo.setAttribute("position", new THREE.BufferAttribute(smokePos, 3));
smokeGeo.setAttribute("aSeed", new THREE.BufferAttribute(smokeSeed, 4));
const smokeUniforms = {
  uTime: { value: 1.6 },
  uThrottle: { value: 1.0 },
  uAmbientPressureRatio: { value: 0.92 },
  uSmokeColor: { value: new THREE.Color(0xdbe2ec) },
  uPointScale: { value: 235.0 },
};
const smokeMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.smokeVertex,
  fragmentShader: SHADERS.smokeFragment,
  uniforms: smokeUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.NormalBlending,
});
plumeGroup.add(new THREE.Points(smokeGeo, smokeMat));

const plumeLight = new THREE.PointLight(0xffaa44, 24.0, 16.0, 1.6);
plumeLight.position.set(0, -1.5, 0);
plumeGroup.add(plumeLight);

plumeGroup.position.set(-5.75, 2.35, 0.25);
scene.add(plumeGroup);

// ---------------------------------------------------------------------------
// 3. Water-Rocket Two-Phase Jet Shader (Center-Right over Ocean)
// ---------------------------------------------------------------------------
const waterRocketGroup = new THREE.Group();
// Clean PET-bottle water rocket body (pure procedural geometry)
const bottleMat = new THREE.MeshPhysicalMaterial({
  color: 0xd8f3ff,
  roughness: 0.16,
  metalness: 0.05,
  transmission: 0.55,
  transparent: true,
  opacity: 0.86,
});
const finMat = new THREE.MeshStandardMaterial({ color: 0x1e88e5, roughness: 0.4, metalness: 0.15 });
const bottleBody = new THREE.Mesh(new THREE.CylinderGeometry(0.24, 0.24, 1.15, 24), bottleMat);
bottleBody.position.y = 0.72;
const bottleCone = new THREE.Mesh(new THREE.ConeGeometry(0.24, 0.52, 24), finMat);
bottleCone.position.y = 1.55;
const bottleNozzle = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.1, 0.22, 20), finMat);
bottleNozzle.position.y = 0.08;
waterRocketGroup.add(bottleBody, bottleCone, bottleNozzle);
for (let f = 0; f < 3; f++) {
  const fin = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.38, 0.28), finMat);
  const a = (f / 3) * Math.PI * 2;
  fin.position.set(Math.cos(a) * 0.28, 0.26, Math.sin(a) * 0.28);
  fin.rotation.y = -a + Math.PI / 2;
  waterRocketGroup.add(fin);
}

const jetLen = 2.65;
const jetNozzleR = 0.12;
const jetCoreGeo = new THREE.CylinderGeometry(jetNozzleR * 0.78, jetNozzleR * 1.55, jetLen, 24, 18, true);
jetCoreGeo.translate(0, -jetLen * 0.5, 0);
const jetCoreUniforms = {
  uTime: { value: 1.6 },
  uMassFlow: { value: 0.94 },
  uPhaseBlend: { value: 1.0 },
  uWaterCoreColor: { value: new THREE.Color(0xb2efff) },
  uMistColor: { value: new THREE.Color(0xf6fcff) },
};
const jetCoreMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.waterJetVertex,
  fragmentShader: SHADERS.waterJetFragment,
  uniforms: jetCoreUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.NormalBlending,
  side: THREE.DoubleSide,
});
waterRocketGroup.add(new THREE.Mesh(jetCoreGeo, jetCoreMat));

const jetSprayConeGeo = new THREE.CylinderGeometry(jetNozzleR * 1.15, jetNozzleR * 3.8, jetLen * 1.08, 24, 14, true);
jetSprayConeGeo.translate(0, -jetLen * 0.54, 0);
const jetSprayUniforms = {
  uTime: { value: 1.6 },
  uMassFlow: { value: 0.74 },
  uPhaseBlend: { value: 0.45 },
  uWaterCoreColor: { value: new THREE.Color(0xdaf6ff) },
  uMistColor: { value: new THREE.Color(0xffffff) },
};
const jetSprayMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.waterJetVertex,
  fragmentShader: SHADERS.waterJetFragment,
  uniforms: jetSprayUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.NormalBlending,
  side: THREE.DoubleSide,
});
waterRocketGroup.add(new THREE.Mesh(jetSprayConeGeo, jetSprayMat));

const dropCount = 130;
const dropPos = new Float32Array(dropCount * 3);
const dropSeeds = new Float32Array(dropCount * 4);
for (let i = 0; i < dropCount; i++) {
  dropPos[i * 3 + 1] = -0.06;
  dropSeeds[i * 4] = i / dropCount;
  dropSeeds[i * 4 + 1] = detHash(i, 2.1) * Math.PI * 2;
  dropSeeds[i * 4 + 2] = detHash(i, 3.7);
  dropSeeds[i * 4 + 3] = 0.62 + 0.88 * detHash(i, 5.9);
}
const dropGeo = new THREE.BufferGeometry();
dropGeo.setAttribute("position", new THREE.BufferAttribute(dropPos, 3));
dropGeo.setAttribute("aDropSeed", new THREE.BufferAttribute(dropSeeds, 4));
const dropUniforms = {
  uTime: { value: 1.6 },
  uMassFlow: { value: 0.94 },
  uPhaseBlend: { value: 1.0 },
  uMistColor: { value: new THREE.Color(0xf4fbff) },
  uPointScale: { value: 100.0 },
};
const dropMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.waterSprayVertex,
  fragmentShader: SHADERS.waterSprayFragment,
  uniforms: dropUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.NormalBlending,
});
waterRocketGroup.add(new THREE.Points(dropGeo, dropMat));
waterRocketGroup.position.set(1.75, 2.55, -0.85);
scene.add(waterRocketGroup);

// ---------------------------------------------------------------------------
// 4. Impact Sparks & Core Flash Shader (Right Pad alongside Khronos ToyCar)
// ---------------------------------------------------------------------------
const impactGroup = new THREE.Group();
const sparkCount = 112;
const sparkPos = new Float32Array(sparkCount * 3);
const sparkVel = new Float32Array(sparkCount * 3);
const sparkMeta = new Float32Array(sparkCount * 3);
for (let i = 0; i < sparkCount; i++) {
  const theta = detHash(i, 1.1) * Math.PI * 2;
  const elev = 0.05 + 1.1 * detHash(i, 2.3);
  const speed = 2.2 + 3.6 * detHash(i, 3.5);
  sparkVel[i * 3] = Math.cos(theta) * Math.cos(elev) * speed;
  sparkVel[i * 3 + 1] = Math.sin(elev) * speed;
  sparkVel[i * 3 + 2] = Math.sin(theta) * Math.cos(elev) * speed;
  sparkMeta[i * 3] = detHash(i, 4.7) * 0.12;
  sparkMeta[i * 3 + 1] = 0.72 + 0.85 * detHash(i, 5.9);
  sparkMeta[i * 3 + 2] = detHash(i, 7.1);
}
const sparkGeo = new THREE.BufferGeometry();
sparkGeo.setAttribute("position", new THREE.BufferAttribute(sparkPos, 3));
sparkGeo.setAttribute("aVelocity", new THREE.BufferAttribute(sparkVel, 3));
sparkGeo.setAttribute("aSparkMeta", new THREE.BufferAttribute(sparkMeta, 3));
const sparkUniforms = {
  uAge: { value: 0.16 },
  uLifetime: { value: 0.85 },
  uDecelY: { value: 5.5 },
  uIntensity: { value: 1.55 },
  uPointScale: { value: 165.0 },
  uHotColor: { value: new THREE.Color(0xfff5cb) },
  uEmberColor: { value: new THREE.Color(0xff5b16) },
};
const sparkMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.impactSparksVertex,
  fragmentShader: SHADERS.impactSparksFragment,
  uniforms: sparkUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
});
impactGroup.add(new THREE.Points(sparkGeo, sparkMat));

const flashUniforms = {
  uProgress: { value: 0.24 },
  uIntensity: { value: 1.45 },
  uHotColor: { value: new THREE.Color(0xfff9de) },
  uEmberColor: { value: new THREE.Color(0xff7d22) },
};
const flashMat = new THREE.ShaderMaterial({
  vertexShader: SHADERS.impactFlashVertex,
  fragmentShader: SHADERS.impactFlashFragment,
  uniforms: flashUniforms,
  transparent: true,
  depthWrite: false,
  blending: THREE.AdditiveBlending,
  side: THREE.FrontSide,
});
impactGroup.add(new THREE.Mesh(new THREE.SphereGeometry(0.62, 24, 16), flashMat));

const impactLight = new THREE.PointLight(0xffa438, 12.0, 9.0, 1.8);
impactGroup.add(impactLight);
impactGroup.position.set(5.55, 0.52, 0.95);
scene.add(impactGroup);

// ---------------------------------------------------------------------------
// Poly Haven Ground Pads (Left Launch Pad + Right Impact Test Pad) & Real GLBs
// ---------------------------------------------------------------------------
async function buildGroundPads() {
  const padSpecs = [
    { x: -5.85, z: 0.3, w: 4.35, d: 7.4, diff: "scene/moon/moon_01_diff_1k.jpg", nor: "scene/moon/moon_01_nor_gl_1k.jpg", rough: "scene/moon/moon_01_rough_1k.jpg" },
    { x: 5.85,  z: 0.3, w: 4.35, d: 7.4, diff: "scene/earth/grass_ground_diff_1k.jpg", nor: "scene/earth/grass_ground_nor_gl_1k.jpg", rough: "scene/earth/grass_ground_rough_1k.jpg" },
  ];
  for (const g of padSpecs) {
    const [map, normalMap, roughnessMap] = await Promise.all([
      loadTex(ASSET_BASE + "/" + g.diff, true),
      loadTex(ASSET_BASE + "/" + g.nor, false),
      loadTex(ASSET_BASE + "/" + g.rough, false),
    ]);
    for (const t of [map, normalMap, roughnessMap]) t.repeat.set(2.2, 3.2);
    const mat = new THREE.MeshStandardMaterial({ map, normalMap, roughnessMap, roughness: 0.9, metalness: 0.04 });
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(g.w, 0.32, g.d), mat);
    mesh.position.set(g.x, -0.14, g.z);
    mesh.receiveShadow = true;
    scene.add(mesh);
  }
}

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
      resolve({ url, maxDim, scale: s, pivot });
    }, undefined, reject);
  });
}

// Interactive controls
const ctlThrottle = document.getElementById("ctl-throttle");
const ctlPressure = document.getElementById("ctl-pressure");
const ctlJetPhase = document.getElementById("ctl-jet-phase");

let simClock = 1.6;
function stepFx(t) {
  const throttle = Number(ctlThrottle.value);
  const pressure = Number(ctlPressure.value);
  const phase = ctlJetPhase.value;

  // Water waves + cruising boat wake
  waterUniforms.uTime.value = t;
  const boatX = -0.45 + Math.sin(t * 0.45) * 0.85;
  const boatZ = 1.35 + Math.cos(t * 0.45) * 0.35;
  const vx = Math.cos(t * 0.45) * 2.6;
  const vz = -Math.sin(t * 0.45) * 0.75;
  waterUniforms.uVesselPos.value.set(boatX, boatZ);
  waterUniforms.uVesselVel.value.set(vx, vz);
  boatGroup.position.set(boatX, 0.1 + Math.sin(t * 2.5) * 0.04, boatZ);
  boatGroup.rotation.y = -Math.atan2(vz, vx);

  // Rocket plume + Mach diamonds + smoke + dynamic light
  plumeUniforms.uTime.value = t;
  plumeUniforms.uThrottle.value = throttle;
  plumeUniforms.uAmbientPressureRatio.value = pressure;
  coreUniforms.uTime.value = t;
  coreUniforms.uThrottle.value = throttle;
  coreUniforms.uAmbientPressureRatio.value = pressure;
  smokeUniforms.uTime.value = t;
  smokeUniforms.uThrottle.value = throttle;
  smokeUniforms.uAmbientPressureRatio.value = pressure;
  const flicker = 0.88 + 0.08 * Math.sin(t * 29.0) + 0.04 * Math.cos(t * 47.3 + 1.1);
  plumeLight.intensity = 24.0 * throttle * flicker;

  // Two-phase water rocket jet
  const blend = phase === "water" ? 1.0 : 0.0;
  const flow = phase === "off" ? 0.0 : 0.94;
  jetCoreUniforms.uTime.value = t;
  jetCoreUniforms.uMassFlow.value = flow;
  jetCoreUniforms.uPhaseBlend.value = blend;
  jetSprayUniforms.uTime.value = t;
  jetSprayUniforms.uMassFlow.value = flow * (phase === "air" ? 0.92 : 0.74);
  jetSprayUniforms.uPhaseBlend.value = blend * 0.45;
  dropUniforms.uTime.value = t;
  dropUniforms.uMassFlow.value = flow;
  dropUniforms.uPhaseBlend.value = blend;

  // Periodic deterministic impact spark & flash burst (every 0.95s, captured at peak ~0.16s)
  const burstAge = (t - 1.44) % 0.95;
  const normAge = burstAge < 0 ? burstAge + 0.95 : burstAge;
  sparkUniforms.uAge.value = normAge;
  const flashProg = Math.min(1.0, normAge / 0.45);
  flashUniforms.uProgress.value = flashProg;
  impactLight.intensity = 14.0 * Math.pow(1.0 - flashProg, 1.5);
}

let loadedReady = false;
async function init() {
  try {
    await buildGroundPads();
    const models = await Promise.all([
      loadModelNormalized(ASSET_BASE + "/models/space/saturn_v.glb", 3.7, [-5.75, 2.25, 0.25], 0.35),
      loadModelNormalized(ASSET_BASE + "/models/vehicles/toy_car.glb", 2.4, [5.95, 0.04, 0.35], -0.55, ["Fabric"]),
    ]);
    stepFx(simClock);
    // Force full WebGL shader compilation across every mesh/points program in the scene
    renderer.compile(scene, camera);
    renderer.render(scene, camera);
    loadedReady = true;

    const ok = shaderErrors.length === 0 && consoleErrors.length === 0;
    statusEl.textContent = ok
      ? "WebGL 컴파일 완료 · 4종 GLSL 셰이더 + 2 GLB · 오류 0건"
      : "셰이더 오류 감지: " + shaderErrors.length + "건";
    window.__FX_SHOWCASE_READY = {
      ok,
      shaderErrors: shaderErrors.length,
      shaderErrorMessages: shaderErrors,
      consoleErrors: consoleErrors.length,
      modelsLoaded: models.length,
      shadersActive: 4,
      affectsPhysics: false,
      waterHonestyNotice: SHADERS.waterHonestyNotice,
      impactL0Label: SHADERS.impactL0Label,
    };
  } catch (err) {
    console.error(err);
    statusEl.textContent = "로드 오류: " + String(err);
    window.__FX_SHOWCASE_READY = {
      ok: false,
      shaderErrors: shaderErrors.length + 1,
      error: String(err),
    };
  }
}

let lastPerf = performance.now();
function animate(now) {
  requestAnimationFrame(animate);
  const dt = Math.min(0.05, Math.max(0, (now - lastPerf) / 1000));
  lastPerf = now;
  if (loadedReady && !window.__FX_FREEZE_CLOCK) {
    simClock += dt;
    stepFx(simClock);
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
requestAnimationFrame(animate);
</script>
</body>
</html>
`;

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_HTML, html, "utf8");
console.log(`wrote ${OUT_HTML} (three=${relToThree})`);
