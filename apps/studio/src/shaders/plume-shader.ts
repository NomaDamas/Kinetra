/**
 * A1-02 Realistic GLSL Rocket Exhaust Plume & Volumetric Smoke Shader (`#823`).
 *
 * Features:
 * - Volumetric additive exhaust cone + inner core cone with physically inspired
 *   blackbody-style temperature ramp (3000K white-hot throat -> golden yellow ->
 *   deep amber/orange outer sheath).
 * - Animated standing Mach shock diamonds modulated by `uAmbientPressureRatio`
 *   (prominent crisp shock cells at sea-level pressure `1.0`, smoothly expanding
 *   into a wide luminous under-expanded bell plume in vacuum `0.0`).
 * - 3D/2D fBm turbulent exhaust flicker & shear-layer edge breakup.
 * - Soft volumetric billowed smoke trail puffs (`THREE.Points` with procedural radial
 *   fBm cloud sprites, deterministic golden-ratio seeding, zero external textures).
 * - Synced dynamic `THREE.PointLight` for ground/launch-pad illumination that flickers
 *   deterministically with throttle and exhaust turbulence.
 *
 * Honesty & invariance invariants (V4):
 * - Strictly visual-only: `affectsPhysics: false`, `trajectoryHashInvariant: true`.
 * - Zero hardcoded gravity or liquid density literals.
 */

import {
  VISUAL_ONLY_SHADER_CONTRACT,
  type ThreeColorLike,
  type ThreeGroupLike,
  type ThreeMeshLike,
  type ThreePointLightLike,
  type ThreePointsLike,
  type ThreeShaderMaterialLike,
  type ThreeShaderRuntime,
  type ThreeUniform,
  type VisualOnlyShaderContract,
} from "./types.ts";

export const PLUME_SHADER_AFFECTS_PHYSICS = false as const;
export const PLUME_SHADER_TRAJECTORY_HASH_INVARIANT = true as const;
export const PLUME_VISUAL_ONLY_LABEL = "시각 전용: 로켓 불꽃·연기(물리 추력·궤적 무영향)" as const;

export interface RocketPlumeOptions {
  /** Base nozzle exit radius [m]. Default: `0.26`. */
  readonly nozzleRadiusM?: number;
  /** Nominal full-throttle exhaust plume length [m]. Default: `3.4`. */
  readonly plumeLengthM?: number;
  /** Initial throttle in `[0, 1]`. Default: `1.0`. */
  readonly throttle?: number;
  /** Ambient pressure ratio in `[0, 1]` (`1.0` = sea level, `0.0` = vacuum expansion). Default: `1.0`. */
  readonly ambientPressureRatio?: number;
  /** Number of volumetric smoke puff sprites in the exhaust trail. Default: `72`. */
  readonly smokeParticleCount?: number;
  /** Maximum dynamic PointLight intensity at full throttle. Default: `18.0`. */
  readonly lightMaxIntensity?: number;
  /** Dynamic PointLight illumination radius [m]. Default: `16.0`. */
  readonly lightDistanceM?: number;
  /** Core white-hot color hex. Default: `0xfff8e6`. */
  readonly coreColor?: number | string;
  /** Outer amber-orange sheath color hex. Default: `0xff5a12`. */
  readonly outerColor?: number | string;
  /** Exhaust smoke tint hex. Default: `0xd6dce4`. */
  readonly smokeColor?: number | string;
}

export interface RocketPlumeUpdateParams {
  /** Monotonic display clock [s]. */
  readonly timeSec: number;
  /** Engine throttle in `[0, 1]`. */
  readonly throttle?: number;
  /** Ambient atmospheric pressure ratio in `[0, 1]` (`0` = vacuum wide plume, `1` = sea-level Mach diamonds). */
  readonly ambientPressureRatio?: number;
}

export interface RocketPlumeUniforms {
  uTime: ThreeUniform<number>;
  uThrottle: ThreeUniform<number>;
  uAmbientPressureRatio: ThreeUniform<number>;
  uCoreColor: ThreeUniform<ThreeColorLike>;
  uOuterColor: ThreeUniform<ThreeColorLike>;
  uLayerScale: ThreeUniform<number>;
}

export interface RocketSmokeUniforms {
  uTime: ThreeUniform<number>;
  uThrottle: ThreeUniform<number>;
  uAmbientPressureRatio: ThreeUniform<number>;
  uSmokeColor: ThreeUniform<ThreeColorLike>;
  uPointScale: ThreeUniform<number>;
}

export interface RocketPlumeHandle extends VisualOnlyShaderContract {
  readonly group: ThreeGroupLike;
  readonly outerCone: ThreeMeshLike;
  readonly innerCore: ThreeMeshLike;
  readonly smokePoints: ThreePointsLike;
  readonly groundLight: ThreePointLightLike;
  readonly material: ThreeShaderMaterialLike;
  readonly coreMaterial: ThreeShaderMaterialLike;
  readonly smokeMaterial: ThreeShaderMaterialLike;
  readonly uniforms: RocketPlumeUniforms;
  readonly coreUniforms: RocketPlumeUniforms;
  readonly smokeUniforms: RocketSmokeUniforms;
  readonly visualOnlyLabel: typeof PLUME_VISUAL_ONLY_LABEL;
  update(params: RocketPlumeUpdateParams): void;
  dispose(): void;
}

/**
 * Exhaust plume vertex shader.
 * Local cylinder spans `y in [0, -plumeLengthM]` with `uv.y = 1.0` at the nozzle throat (`y = 0`)
 * and `uv.y = 0.0` at the far exhaust tip.
 */
export const PLUME_VERTEX_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uThrottle;
uniform float uAmbientPressureRatio;
uniform float uLayerScale;

varying vec2 vUv;
varying vec3 vLocalPos;
varying vec3 vWorldNormal;
varying vec3 vViewDir;
varying float vAxial; // 0.0 at nozzle exit -> 1.0 at exhaust tail

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  vUv = uv;
  // uv.y = 1 at top (nozzle), 0 at bottom (exhaust tail)
  float axial = clamp(1.0 - uv.y, 0.0, 1.0);
  vAxial = axial;

  // Under-expanded vacuum plume flares radially wider as uAmbientPressureRatio -> 0
  float vacuumFactor = 1.0 - clamp(uAmbientPressureRatio, 0.0, 1.0);
  float radialFlare = 1.0 + vacuumFactor * (1.85 * pow(axial, 0.85)) + 0.35 * pow(axial, 1.3);

  // Subtle high-frequency exhaust oscillation along the shear boundary
  float flutter = 1.0 + 0.065 * axial * sin(axial * 18.0 - uTime * 34.0 + position.x * 5.0);
  float throttleScale = mix(0.22, 1.0, clamp(uThrottle, 0.0, 1.0));

  vec3 displaced = position;
  displaced.x *= radialFlare * flutter * uLayerScale * mix(0.55, 1.0, throttleScale);
  displaced.z *= radialFlare * flutter * uLayerScale * mix(0.55, 1.0, throttleScale);
  displaced.y *= throttleScale * mix(1.0, 1.28, vacuumFactor);

  vLocalPos = displaced;

  vec4 worldPos = modelMatrix * vec4(displaced, 1.0);
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - worldPos.xyz);

  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const PLUME_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uThrottle;
uniform float uAmbientPressureRatio;
uniform vec3 uCoreColor;
uniform vec3 uOuterColor;
uniform float uLayerScale;

varying vec2 vUv;
varying vec3 vLocalPos;
varying vec3 vWorldNormal;
varying vec3 vViewDir;
varying float vAxial;

float hash31(vec3 p) {
  p = fract(p * vec3(0.1031, 0.1030, 0.0973));
  p += dot(p, p.yxz + 33.33);
  return fract((p.x + p.y) * p.z);
}

float noise3(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float n000 = hash31(i + vec3(0.0, 0.0, 0.0));
  float n100 = hash31(i + vec3(1.0, 0.0, 0.0));
  float n010 = hash31(i + vec3(0.0, 1.0, 0.0));
  float n110 = hash31(i + vec3(1.0, 1.0, 0.0));
  float n001 = hash31(i + vec3(0.0, 0.0, 1.0));
  float n101 = hash31(i + vec3(1.0, 0.0, 1.0));
  float n011 = hash31(i + vec3(0.0, 1.0, 1.0));
  float n111 = hash31(i + vec3(1.0, 1.0, 1.0));
  float nx00 = mix(n000, n100, f.x);
  float nx10 = mix(n010, n110, f.x);
  float nx01 = mix(n001, n101, f.x);
  float nx11 = mix(n011, n111, f.x);
  float nxy0 = mix(nx00, nx10, f.y);
  float nxy1 = mix(nx01, nx11, f.y);
  return mix(nxy0, nxy1, f.z);
}

float fbm3(vec3 p) {
  float value = 0.0;
  float amp = 0.5;
  for (int i = 0; i < 4; i++) {
    value += amp * noise3(p);
    p = p * 2.04 + vec3(3.1, -5.7, 2.3);
    amp *= 0.5;
  }
  return value;
}

void main() {
  float throttle = clamp(uThrottle, 0.0, 1.0);
  if (throttle <= 0.005) {
    discard;
  }

  float pressure = clamp(uAmbientPressureRatio, 0.0, 1.0);
  float vacuum = 1.0 - pressure;

  // Soft cylindrical Fresnel edge falloff so cone silhouette never looks polygonal
  float facing = abs(dot(normalize(vWorldNormal), normalize(vViewDir)));
  float edgeSoft = pow(clamp(facing, 0.0, 1.0), mix(1.15, 1.85, vacuum));

  // Advected 3D fBm exhaust turbulence moving rapidly downward along exhaust flow
  vec3 flowCoord = vec3(vLocalPos.x * 2.8, vAxial * 5.2 - uTime * 11.5, vLocalPos.z * 2.8);
  float turb = fbm3(flowCoord);
  float fineTurb = fbm3(flowCoord * 2.1 + vec3(0.0, -uTime * 8.0, 1.7));

  // Standing Mach shock diamonds (stronger at atmospheric pressure, diffused in vacuum)
  float shockFreq = mix(7.5, 22.0, pressure);
  float shockWave = 0.5 + 0.5 * cos(vAxial * shockFreq - 0.55 - sin(uTime * 16.0) * 0.14);
  float shockNode = pow(shockWave, 5.5) * exp(-vAxial * 2.1) * pressure;
  // Centerline pinch concentrates diamonds along axis
  float diamondIntensity = shockNode * pow(facing, 1.55) * 1.45;

  // Axial attenuation: white-hot throat -> luminous body -> turbulent tail fade
  float nozzleEntry = smoothstep(0.0, 0.06, vAxial);
  float tailFade = pow(1.0 - smoothstep(0.18, 1.0, vAxial + (turb - 0.5) * 0.28), 1.55);

  // Temperature ramp (1.0 = 3000K white-hot core, 0.5 = bright gold, 0.0 = deep orange/crimson sheath)
  float temp = clamp(
    (1.0 - vAxial * 0.85) * 0.72 +
    facing * 0.34 +
    diamondIntensity * 0.55 +
    (fineTurb - 0.5) * 0.22 -
    (uLayerScale - 0.65) * 0.25,
    0.0,
    1.0
  );

  vec3 goldColor = mix(uOuterColor, vec3(1.0, 0.82, 0.32), 0.65);
  vec3 vacuumGlow = vec3(0.95, 0.42, 0.82); // faint purple-magenta ionized plume skirt in vacuum
  vec3 sheath = mix(uOuterColor, vacuumGlow, vacuum * 0.38 * smoothstep(0.35, 0.95, vAxial));
  vec3 col = mix(sheath, goldColor, smoothstep(0.15, 0.62, temp));
  col = mix(col, uCoreColor, smoothstep(0.58, 0.92, temp));

  // Add crisp incandescent Mach diamond core highlights
  col += vec3(1.0, 0.96, 0.88) * diamondIntensity * 0.95;

  float intensity = (0.55 + 0.65 * turb) * edgeSoft * tailFade * (0.25 + 0.75 * nozzleEntry);
  intensity *= throttle * mix(1.0, 0.78, vacuum * 0.4);
  float alpha = clamp(intensity * 1.25, 0.0, 1.0);

  gl_FragColor = vec4(col * (1.1 + 0.6 * throttle), alpha);
}
`;

export const SMOKE_VERTEX_SHADER = /* glsl */ `
precision highp float;

attribute vec4 aSeed; // (phaseOffset [0..1], radialAngle [0..2pi], radialSpread [0..1], sizeJitter [0.7..1.4])

uniform float uTime;
uniform float uThrottle;
uniform float uAmbientPressureRatio;
uniform float uPointScale;

varying float vLife;
varying float vSeed;

void main() {
  float throttle = clamp(uThrottle, 0.0, 1.0);
  // Deterministic looping smoke puff lifecycle along -Y exhaust trail
  float cycleSpeed = mix(0.35, 0.85, throttle);
  float life = fract(aSeed.x + uTime * cycleSpeed);
  vLife = life;
  vSeed = aSeed.y;

  float vacuum = 1.0 - clamp(uAmbientPressureRatio, 0.0, 1.0);
  float swirl = aSeed.y + life * 2.2 + sin(uTime * 1.5 + aSeed.x * 12.0) * 0.35;
  float spread = (0.14 + pow(life, 1.15) * mix(1.45, 2.35, vacuum)) * aSeed.z;

  vec3 pos = position;
  pos.x += cos(swirl) * spread;
  pos.z += sin(swirl) * spread;
  pos.y -= life * mix(2.2, 5.4, throttle);

  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  float puffGrow = mix(0.45, 2.35, pow(life, 0.75)) * aSeed.w;
  float dist = max(0.8, -mvPosition.z);
  gl_PointSize = clamp((uPointScale * puffGrow * mix(0.4, 1.0, throttle)) / dist, 2.0, 160.0);
  gl_Position = projectionMatrix * mvPosition;
}
`;

export const SMOKE_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uThrottle;
uniform float uAmbientPressureRatio;
uniform vec3 uSmokeColor;

varying float vLife;
varying float vSeed;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 19.19);
  return fract(p.x * p.y);
}

float noise2(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

void main() {
  float throttle = clamp(uThrottle, 0.0, 1.0);
  if (throttle <= 0.01) {
    discard;
  }

  vec2 centered = gl_PointCoord * 2.0 - 1.0;
  float r = length(centered);
  if (r > 1.0) {
    discard;
  }

  // Rotate procedural billow noise per particle seed
  float cs = cos(vSeed);
  float sn = sin(vSeed);
  vec2 rotUv = mat2(cs, -sn, sn, cs) * centered;
  float cloud = 0.55 * noise2(rotUv * 2.6 + vec2(vSeed, uTime * 0.4)) +
                0.45 * noise2(rotUv * 5.2 - vec2(uTime * 0.5, vSeed * 1.7));

  float radialMask = smoothstep(1.0, 0.18, r + (cloud - 0.5) * 0.38);
  float lifeEnvelope = smoothstep(0.0, 0.14, vLife) * (1.0 - smoothstep(0.55, 1.0, vLife));

  // Warm exhaust backlight near nozzle fading into cool illuminated smoke
  vec3 warmGlow = vec3(1.0, 0.58, 0.24) * exp(-vLife * 5.2) * 0.85;
  float topShade = 0.72 + 0.28 * (-centered.y * 0.5 + 0.5);
  vec3 col = uSmokeColor * topShade + warmGlow;

  // Smoke thins out in near-vacuum
  float densityScale = mix(0.28, 0.62, clamp(uAmbientPressureRatio, 0.0, 1.0));
  float alpha = radialMask * lifeEnvelope * throttle * densityScale;
  if (alpha <= 0.004) {
    discard;
  }

  gl_FragColor = vec4(col, alpha);
}
`;

function clampUnit(value: number | undefined, fallback: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(1, Math.max(0, value));
}

function clampRange(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/** Deterministic pseudo-random sequence in `[0, 1)` from integer index (golden-ratio Weyl hash). */
function deterministicHash(index: number, salt: number): number {
  const x = Math.sin((index + 1) * 12.9898 + salt * 78.233) * 43758.5453123;
  return x - Math.floor(x);
}

/**
 * Create a volumetric rocket plume + Mach shock diamond + smoke puff trail + synced ground
 * illumination PointLight group in Three.js.
 *
 * The group origin `(0, 0, 0)` sits at the nozzle exit plane and fires downward along `-Y`.
 */
export function createRocketPlumeGroup(
  THREE: ThreeShaderRuntime,
  options: RocketPlumeOptions = {},
): RocketPlumeHandle {
  const nozzleRadiusM = clampRange(options.nozzleRadiusM, 0.26, 0.03, 5.0);
  const plumeLengthM = clampRange(options.plumeLengthM, 3.4, 0.3, 40.0);
  const initialThrottle = clampUnit(options.throttle, 1.0);
  const initialPressure = clampUnit(options.ambientPressureRatio, 1.0);
  const smokeCount = Math.round(clampRange(options.smokeParticleCount, 72, 8, 512));
  const lightMaxIntensity = clampRange(options.lightMaxIntensity, 18.0, 0, 200);
  const lightDistanceM = clampRange(options.lightDistanceM, 16.0, 1, 200);

  const group = new THREE.Group();
  group.name = "kinetra-rocket-plume";
  group.userData = {
    ...VISUAL_ONLY_SHADER_CONTRACT,
    visualOnlyLabel: PLUME_VISUAL_ONLY_LABEL,
    shaderKind: "rocket-plume-mach-diamonds",
  };

  // Outer volumetric exhaust cone (open-ended cylinder translated so top sits at y=0, tip at y=-plumeLengthM)
  const outerGeo = new THREE.CylinderGeometry(
    nozzleRadiusM * 0.92,
    nozzleRadiusM * 2.15,
    plumeLengthM,
    32,
    24,
    true,
  );
  outerGeo.translate?.(0, -plumeLengthM * 0.5, 0);

  const uniforms: RocketPlumeUniforms = {
    uTime: { value: 0 },
    uThrottle: { value: initialThrottle },
    uAmbientPressureRatio: { value: initialPressure },
    uCoreColor: { value: new THREE.Color(options.coreColor ?? 0xfff8e6) },
    uOuterColor: { value: new THREE.Color(options.outerColor ?? 0xff5a12) },
    uLayerScale: { value: 1.0 },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader: PLUME_VERTEX_SHADER,
    fragmentShader: PLUME_FRAGMENT_SHADER,
    uniforms: uniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  const outerCone = new THREE.Mesh(outerGeo, material);
  outerCone.name = "kinetra-rocket-plume-outer";
  outerCone.renderOrder = 3;
  group.add(outerCone);

  // Inner incandescent 3000K core cone for dense shock-diamond core brightness
  const coreGeo = new THREE.CylinderGeometry(
    nozzleRadiusM * 0.52,
    nozzleRadiusM * 0.95,
    plumeLengthM * 0.72,
    24,
    20,
    true,
  );
  coreGeo.translate?.(0, -plumeLengthM * 0.36, 0);

  const coreUniforms: RocketPlumeUniforms = {
    uTime: { value: 0 },
    uThrottle: { value: initialThrottle },
    uAmbientPressureRatio: { value: initialPressure },
    uCoreColor: { value: new THREE.Color(options.coreColor ?? 0xfffdf5) },
    uOuterColor: { value: new THREE.Color(0xffb44c) },
    uLayerScale: { value: 0.72 },
  };

  const coreMaterial = new THREE.ShaderMaterial({
    vertexShader: PLUME_VERTEX_SHADER,
    fragmentShader: PLUME_FRAGMENT_SHADER,
    uniforms: coreUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.DoubleSide,
  });

  const innerCore = new THREE.Mesh(coreGeo, coreMaterial);
  innerCore.name = "kinetra-rocket-plume-core";
  innerCore.renderOrder = 4;
  group.add(innerCore);

  // Volumetric procedural smoke puff trail (`Points`)
  const smokePositions = new Float32Array(smokeCount * 3);
  const smokeSeeds = new Float32Array(smokeCount * 4);
  for (let i = 0; i < smokeCount; i += 1) {
    const phase = i / smokeCount;
    const angle = deterministicHash(i, 1.3) * Math.PI * 2;
    const spread = 0.25 + 0.75 * deterministicHash(i, 2.7);
    const sizeJitter = 0.72 + 0.68 * deterministicHash(i, 4.1);
    smokePositions[i * 3] = 0;
    smokePositions[i * 3 + 1] = -nozzleRadiusM * 1.4;
    smokePositions[i * 3 + 2] = 0;
    smokeSeeds[i * 4] = phase;
    smokeSeeds[i * 4 + 1] = angle;
    smokeSeeds[i * 4 + 2] = spread;
    smokeSeeds[i * 4 + 3] = sizeJitter;
  }

  const smokeGeo = new THREE.BufferGeometry();
  smokeGeo.setAttribute("position", new THREE.BufferAttribute(smokePositions, 3));
  smokeGeo.setAttribute("aSeed", new THREE.BufferAttribute(smokeSeeds, 4));

  const smokeUniforms: RocketSmokeUniforms = {
    uTime: { value: 0 },
    uThrottle: { value: initialThrottle },
    uAmbientPressureRatio: { value: initialPressure },
    uSmokeColor: { value: new THREE.Color(options.smokeColor ?? 0xd6dce4) },
    uPointScale: { value: 220.0 * (nozzleRadiusM / 0.26) },
  };

  const smokeMaterial = new THREE.ShaderMaterial({
    vertexShader: SMOKE_VERTEX_SHADER,
    fragmentShader: SMOKE_FRAGMENT_SHADER,
    uniforms: smokeUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });

  const smokePoints = new THREE.Points(smokeGeo, smokeMaterial);
  smokePoints.name = "kinetra-rocket-smoke-trail";
  smokePoints.renderOrder = 2;
  group.add(smokePoints);

  // Synced dynamic ground illumination PointLight
  const groundLight = new THREE.PointLight(0xffae52, lightMaxIntensity * initialThrottle, lightDistanceM, 1.8);
  groundLight.name = "kinetra-rocket-plume-light";
  groundLight.position.set(0, -plumeLengthM * 0.42, 0);
  group.add(groundLight);

  const update = (params: RocketPlumeUpdateParams): void => {
    if (!Number.isFinite(params.timeSec)) {
      throw new Error(`RocketPlumeHandle.update timeSec must be finite, got ${String(params.timeSec)}`);
    }
    const t = params.timeSec;
    const throttle =
      params.throttle !== undefined ? clampUnit(params.throttle, uniforms.uThrottle.value) : uniforms.uThrottle.value;
    const pressure =
      params.ambientPressureRatio !== undefined
        ? clampUnit(params.ambientPressureRatio, uniforms.uAmbientPressureRatio.value)
        : uniforms.uAmbientPressureRatio.value;

    uniforms.uTime.value = t;
    uniforms.uThrottle.value = throttle;
    uniforms.uAmbientPressureRatio.value = pressure;

    coreUniforms.uTime.value = t;
    coreUniforms.uThrottle.value = throttle;
    coreUniforms.uAmbientPressureRatio.value = pressure;

    smokeUniforms.uTime.value = t;
    smokeUniforms.uThrottle.value = throttle;
    smokeUniforms.uAmbientPressureRatio.value = pressure;

    const visible = throttle > 0.005;
    outerCone.visible = visible;
    innerCore.visible = visible;
    smokePoints.visible = visible;

    // Deterministic high-frequency combustion flicker for dynamic ground light
    const flicker =
      0.88 +
      0.08 * Math.sin(t * 29.0) +
      0.04 * Math.cos(t * 47.3 + 1.1);
    groundLight.intensity = visible ? lightMaxIntensity * throttle * flicker : 0;
  };

  const dispose = (): void => {
    outerGeo.dispose();
    coreGeo.dispose();
    smokeGeo.dispose();
    material.dispose();
    coreMaterial.dispose();
    smokeMaterial.dispose();
  };

  return {
    group,
    outerCone,
    innerCore,
    smokePoints,
    groundLight,
    material,
    coreMaterial,
    smokeMaterial,
    uniforms,
    coreUniforms,
    smokeUniforms,
    affectsPhysics: PLUME_SHADER_AFFECTS_PHYSICS,
    trajectoryHashInvariant: PLUME_SHADER_TRAJECTORY_HASH_INVARIANT,
    visualOnlyLabel: PLUME_VISUAL_ONLY_LABEL,
    update,
    dispose,
  };
}
