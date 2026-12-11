/**
 * A1-02 Realistic GLSL Water Surface Shader (`#823`).
 *
 * Features:
 * - 4-wave Gerstner trochoidal vertex displacement using purely kinematic angular wave
 *   speeds (ZERO hardcoded gravity or liquid density literals).
 * - Analytical displaced surface normals computed from exact tangent/bitangent partial
 *   derivatives in the vertex shader, perturbed with high-frequency procedural capillary
 *   micro-ripples in the fragment shader.
 * - Physically motivated Schlick Fresnel sky/horizon reflection (`F0 = 0.02`).
 * - Shallow-to-deep exponential absorption tinting (`uShallowColor` -> `uDeepColor`).
 * - Crisp dual-lobe sun specular glints + warm glitter sparkle on wave facets.
 * - Dynamic Kelvin-like V-shaped vessel wake displacement & whitecap/wake foam crests
 *   driven by `uVesselPos`, `uVesselVel`, `uFoamThreshold`, and `uTime`.
 *
 * Honesty & invariance invariants (FL-04a / V4):
 * - Strictly visual-only: `affectsPhysics: false`, `trajectoryHashInvariant: true`.
 * - Preserves exact FL-04a labels: `VISUAL_WAVES_MODEL_LABEL` and `VISUAL_WAVES_HONESTY_NOTICE`.
 * - Zero external asset dependencies (procedural shader, zero gravity or density literals).
 */

import {
  VISUAL_WAVES_HONESTY_NOTICE,
  VISUAL_WAVES_MODEL_LABEL,
} from "../water/contract.ts";
import {
  VISUAL_ONLY_SHADER_CONTRACT,
  type ThreeMeshLike,
  type ThreeShaderMaterialLike,
  type ThreeShaderRuntime,
  type ThreeUniform,
  type ThreeVector2Like,
  type ThreeVector3Like,
  type ThreeVector4Like,
  type ThreeColorLike,
  type VisualOnlyShaderContract,
} from "./types.ts";

export { VISUAL_WAVES_HONESTY_NOTICE, VISUAL_WAVES_MODEL_LABEL };

/** Hard compile-time & runtime invariant: water shader NEVER affects physics. */
export const WATER_SHADER_AFFECTS_PHYSICS = false as const;

/** Hard compile-time & runtime invariant: water shader preserves trajectory hashes. */
export const WATER_SHADER_TRAJECTORY_HASH_INVARIANT = true as const;

/** Exported convenience alias matching FL-04a contract. */
export const affectsPhysics = WATER_SHADER_AFFECTS_PHYSICS;

/** Single Gerstner wave component parameterized purely kinematically (no gravity literal). */
export interface GerstnerWaveParam {
  /** Normalized horizontal direction X (world XZ plane). */
  readonly dirX: number;
  /** Normalized horizontal direction Z (world XZ plane). */
  readonly dirZ: number;
  /** Gerstner steepness factor in `[0, 0.45]`. */
  readonly steepness: number;
  /** Spatial wavelength [m] (> 0). */
  readonly wavelengthM: number;
  /** Kinematic crest propagation speed [m/s] (explicit visual parameter, no gravity formula). */
  readonly phaseSpeedMps: number;
}

/**
 * Default 4-wave kinematic Gerstner ocean swell train.
 * Total steepness sum = 0.24 + 0.19 + 0.14 + 0.10 = 0.67 < 1.0 so crests never fold.
 */
export const DEFAULT_GERSTNER_WAVES: readonly [
  GerstnerWaveParam,
  GerstnerWaveParam,
  GerstnerWaveParam,
  GerstnerWaveParam,
] = Object.freeze([
  Object.freeze({ dirX: 0.91, dirZ: 0.41, steepness: 0.24, wavelengthM: 5.4, phaseSpeedMps: 2.35 }),
  Object.freeze({ dirX: 0.44, dirZ: -0.90, steepness: 0.19, wavelengthM: 3.1, phaseSpeedMps: 1.85 }),
  Object.freeze({ dirX: -0.78, dirZ: 0.63, steepness: 0.14, wavelengthM: 1.9, phaseSpeedMps: 1.38 }),
  Object.freeze({ dirX: 0.22, dirZ: 0.97, steepness: 0.10, wavelengthM: 1.15, phaseSpeedMps: 1.05 }),
]);

export interface WaterSurfaceOptions {
  /** Horizontal span along X [m]. Default: `24`. */
  readonly widthM?: number;
  /** Horizontal span along Z [m]. Default: `24`. */
  readonly depthM?: number;
  /** Mesh tessellation along X. Default: `128`. */
  readonly segmentsX?: number;
  /** Mesh tessellation along Z. Default: `128`. */
  readonly segmentsZ?: number;
  /** Base water surface Y elevation in Three.js Y-up space [m]. Default: `0`. */
  readonly surfaceY?: number;
  /** Optical shallow-water tint hex. Default: `0x168092`. */
  readonly shallowColor?: number | string;
  /** Optical deep-water tint hex. Default: `0x05223b`. */
  readonly deepColor?: number | string;
  /** Reflected sky color hex. Default: `0x8ac4f4`. */
  readonly skyColor?: number | string;
  /** Reflected horizon haze color hex. Default: `0xd8ecff`. */
  readonly horizonColor?: number | string;
  /** Sun highlight color hex. Default: `0xfff3d4`. */
  readonly sunColor?: number | string;
  /** Direction TO the sun in Y-up coordinates (normalized internally). */
  readonly sunDir?: readonly [number, number, number];
  /** Initial vessel horizontal position `[x, z]` [m]. Default: `[0, 0]`. */
  readonly vesselPos?: readonly [number, number];
  /** Initial vessel horizontal velocity `[vx, vz]` [m/s]. Default: `[0, 0]`. */
  readonly vesselVel?: readonly [number, number];
  /** Foam crest activation threshold in `[0.1, 0.95]`. Default: `0.42`. */
  readonly foamThreshold?: number;
  /** Global wave amplitude multiplier (`0` = calm mirror, `1` = nominal swell). Default: `1`. */
  readonly waveAmplitudeScale?: number;
  /** Optical basin depth used purely for shallow-to-deep color absorption [m]. Default: `4.5`. */
  readonly opticalDepthM?: number;
  /** Custom 4-wave kinematic Gerstner wave train. */
  readonly waves?: readonly [
    GerstnerWaveParam,
    GerstnerWaveParam,
    GerstnerWaveParam,
    GerstnerWaveParam,
  ];
}

export interface WaterSurfaceUpdateParams {
  readonly timeSec: number;
  readonly vesselPos?: readonly [number, number];
  readonly vesselVel?: readonly [number, number];
  readonly sunDir?: readonly [number, number, number];
  readonly waveAmplitudeScale?: number;
  readonly foamThreshold?: number;
}

export interface WaterShaderUniforms {
  uTime: ThreeUniform<number>;
  uWaveScale: ThreeUniform<number>;
  uWave0: ThreeUniform<ThreeVector4Like>;
  uWave1: ThreeUniform<ThreeVector4Like>;
  uWave2: ThreeUniform<ThreeVector4Like>;
  uWave3: ThreeUniform<ThreeVector4Like>;
  uWaveSpeeds: ThreeUniform<ThreeVector4Like>;
  uVesselPos: ThreeUniform<ThreeVector2Like>;
  uVesselVel: ThreeUniform<ThreeVector2Like>;
  uSkyColor: ThreeUniform<ThreeColorLike>;
  uHorizonColor: ThreeUniform<ThreeColorLike>;
  uDeepColor: ThreeUniform<ThreeColorLike>;
  uShallowColor: ThreeUniform<ThreeColorLike>;
  uSunColor: ThreeUniform<ThreeColorLike>;
  uSunDir: ThreeUniform<ThreeVector3Like>;
  uFoamThreshold: ThreeUniform<number>;
  uOpticalDepth: ThreeUniform<number>;
}

export interface WaterSurfaceHandle extends VisualOnlyShaderContract {
  readonly mesh: ThreeMeshLike;
  readonly material: ThreeShaderMaterialLike;
  readonly uniforms: WaterShaderUniforms;
  readonly visualOnlyLabel: typeof VISUAL_WAVES_MODEL_LABEL;
  readonly honestyNotice: typeof VISUAL_WAVES_HONESTY_NOTICE;
  update(params: WaterSurfaceUpdateParams): void;
  dispose(): void;
}

export const WATER_VERTEX_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uWaveScale;
uniform vec4 uWave0;      // (dirX, dirZ, steepness, wavelength)
uniform vec4 uWave1;
uniform vec4 uWave2;
uniform vec4 uWave3;
uniform vec4 uWaveSpeeds; // kinematic phase speeds [m/s] (no gravity literals)
uniform vec2 uVesselPos;  // world (x, z)
uniform vec2 uVesselVel;  // world (vx, vz)

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vCrestFactor;
varying float vWakeMask;
varying float vEdgeFade;

const float TWO_PI = 6.28318530718;

// Evaluate one kinematic Gerstner wave component and accumulate analytical tangent/bitangent.
vec3 applyGerstnerWave(
  vec4 wave,
  float speed,
  vec3 p,
  inout vec3 tangent,
  inout vec3 bitangent,
  inout float crestAccum
) {
  vec2 d = normalize(wave.xy);
  float steep = wave.z * uWaveScale;
  float wl = max(wave.w, 0.25);
  float k = TWO_PI / wl;
  float amp = steep / k;
  float phase = k * (dot(d, p.xz) - speed * uTime);
  float cosP = cos(phase);
  float sinP = sin(phase);

  // Analytical partial derivatives dP/dx (tangent) and dP/dz (bitangent)
  tangent += vec3(
    -d.x * d.x * (steep * sinP),
     d.x * (steep * cosP),
    -d.x * d.y * (steep * sinP)
  );
  bitangent += vec3(
    -d.x * d.y * (steep * sinP),
     d.y * (steep * cosP),
    -d.y * d.y * (steep * sinP)
  );

  crestAccum += max(0.0, sinP) * steep;

  return vec3(
    d.x * (amp * cosP),
    amp * sinP,
    d.y * (amp * cosP)
  );
}

// Compute Kelvin-inspired V-wake height perturbation and foam mask behind moving vessel.
vec2 evaluateVesselWake(vec2 xz) {
  float speed = length(uVesselVel);
  if (speed < 0.05) {
    return vec2(0.0);
  }
  vec2 fwd = uVesselVel / speed;
  vec2 right = vec2(-fwd.y, fwd.x);
  vec2 rel = xz - uVesselPos;

  // aft > 0 behind vessel, lat = signed perpendicular distance
  float aft = -dot(rel, fwd);
  float lat = abs(dot(rel, right));

  // Kelvin half-angle ~19.47 deg => tan(19.47 deg) ~= 0.3535
  float wakeHalfWidth = max(0.28, aft * 0.36 + 0.25);
  float inAft = smoothstep(-0.35, 0.45, aft) * exp(-max(0.0, aft) * 0.14);
  float vArm = exp(-pow((lat - wakeHalfWidth) / (0.32 + 0.08 * max(0.0, aft)), 2.0));
  float centerline = exp(-pow(lat / 0.45, 2.0)) * exp(-max(0.0, aft) * 0.22);

  float speedFactor = clamp(speed / 3.5, 0.0, 1.5);
  float ripple = sin(aft * 4.8 - uTime * 7.5 + lat * 2.2);
  float heightOffset = (vArm * 0.085 * ripple + centerline * 0.03 * cos(aft * 6.5 - uTime * 9.0)) * inAft * speedFactor;
  float foamMask = clamp((vArm * 0.92 + centerline * 0.65) * inAft * speedFactor, 0.0, 1.0);
  return vec2(heightOffset, foamMask);
}

void main() {
  vec4 worldBase = modelMatrix * vec4(position, 1.0);
  vec3 p = worldBase.xyz;

  vec3 tangent = vec3(1.0, 0.0, 0.0);
  vec3 bitangent = vec3(0.0, 0.0, 1.0);
  float crestAccum = 0.0;

  vec3 disp = vec3(0.0);
  disp += applyGerstnerWave(uWave0, uWaveSpeeds.x, p, tangent, bitangent, crestAccum);
  disp += applyGerstnerWave(uWave1, uWaveSpeeds.y, p, tangent, bitangent, crestAccum);
  disp += applyGerstnerWave(uWave2, uWaveSpeeds.z, p, tangent, bitangent, crestAccum);
  disp += applyGerstnerWave(uWave3, uWaveSpeeds.w, p, tangent, bitangent, crestAccum);

  vec2 wake = evaluateVesselWake(p.xz);
  disp.y += wake.x;

  // Finite-difference slope contribution of the wake for normal fidelity
  float wakeEps = 0.18;
  float wakeDx = evaluateVesselWake(p.xz + vec2(wakeEps, 0.0)).x - wake.x;
  float wakeDz = evaluateVesselWake(p.xz + vec2(0.0, wakeEps)).x - wake.x;
  tangent.y += wakeDx / wakeEps;
  bitangent.y += wakeDz / wakeEps;

  vec3 displacedWorld = p + disp;
  vec3 analyticalNormal = normalize(cross(bitangent, tangent));
  if (analyticalNormal.y < 0.0) {
    analyticalNormal = -analyticalNormal;
  }

  vWorldPos = displacedWorld;
  vWorldNormal = analyticalNormal;
  vCrestFactor = clamp(crestAccum * 1.45, 0.0, 1.0);
  vWakeMask = wake.y;
  vEdgeFade = 1.0 - smoothstep(0.38, 0.5, length(uv - vec2(0.5)));

  gl_Position = projectionMatrix * viewMatrix * vec4(displacedWorld, 1.0);
}
`;

export const WATER_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform vec3 uSkyColor;
uniform vec3 uHorizonColor;
uniform vec3 uDeepColor;
uniform vec3 uShallowColor;
uniform vec3 uSunColor;
uniform vec3 uSunDir;
uniform float uFoamThreshold;
uniform float uOpticalDepth;

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vCrestFactor;
varying float vWakeMask;
varying float vEdgeFade;

// Deterministic procedural 2D hash & value noise for capillary ripples and foam breakup
float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float valueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = hash21(i);
  float b = hash21(i + vec2(1.0, 0.0));
  float c = hash21(i + vec2(0.0, 1.0));
  float d = hash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm2(vec2 p) {
  float s = 0.0;
  float a = 0.5;
  mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
  for (int i = 0; i < 4; i++) {
    s += a * valueNoise(p);
    p = rot * p * 2.05 + vec2(11.3, 7.1);
    a *= 0.5;
  }
  return s;
}

void main() {
  // High-frequency capillary micro-normal perturbation (two counter-drifting octaves)
  vec2 uv1 = vWorldPos.xz * 1.65 + vec2(uTime * 0.42, uTime * 0.24);
  vec2 uv2 = vWorldPos.xz * 3.40 + vec2(-uTime * 0.31, uTime * 0.53);
  float n1 = fbm2(uv1);
  float n2 = fbm2(uv2);
  float eps = 0.08;
  float gx = (fbm2(uv1 + vec2(eps, 0.0)) - n1) + 0.55 * (fbm2(uv2 + vec2(eps, 0.0)) - n2);
  float gz = (fbm2(uv1 + vec2(0.0, eps)) - n1) + 0.55 * (fbm2(uv2 + vec2(0.0, eps)) - n2);

  vec3 N = normalize(vWorldNormal + vec3(-gx * 0.48, 0.0, -gz * 0.48));
  vec3 V = normalize(cameraPosition - vWorldPos);
  vec3 L = normalize(uSunDir);

  float NdotV = clamp(dot(N, V), 0.0, 1.0);
  float NdotL = clamp(dot(N, L), 0.0, 1.0);

  // Schlick Fresnel reflection (water dielectric F0 = 0.02)
  float fresnel = 0.02 + 0.98 * pow(1.0 - NdotV, 5.0);

  // Sky reflection gradient along reflected vector R
  vec3 R = reflect(-V, N);
  float skyElev = clamp(R.y * 0.5 + 0.5, 0.0, 1.0);
  vec3 skyReflect = mix(uHorizonColor, uSkyColor, pow(skyElev, 0.65));

  // Shallow-to-deep absorption color modulated by optical depth, viewing angle, and crest subsurface scatter
  float opticalPath = clamp((1.0 - NdotV * 0.65) * (uOpticalDepth / 5.0), 0.0, 1.0);
  vec3 waterBody = mix(uShallowColor, uDeepColor, smoothstep(0.05, 0.95, opticalPath));

  // Backlit turquoise subsurface scattering through thin wave crests
  float sss = pow(clamp(dot(V, -L + N * 0.45), 0.0, 1.0), 3.0) * (0.25 + 0.75 * vCrestFactor);
  waterBody += uShallowColor * vec3(0.35, 0.85, 0.72) * sss * 0.55;

  // Diffuse grazing shading + Fresnel sky blend
  vec3 color = mix(waterBody * (0.55 + 0.45 * NdotL), skyReflect, clamp(fresnel * 0.92, 0.0, 0.96));

  // Crisp dual-lobe sun specular glint + capillary sparkle
  vec3 H = normalize(L + V);
  float NdotH = clamp(dot(N, H), 0.0, 1.0);
  float specBroad = pow(NdotH, 96.0) * 0.55;
  float specCrisp = pow(NdotH, 420.0) * 2.4;
  float glitter = pow(clamp(NdotH * (0.88 + 0.24 * n2), 0.0, 1.0), 180.0) * 0.85;
  color += uSunColor * (specBroad + specCrisp + glitter) * (0.35 + 0.65 * fresnel);

  // Whitecap foam on high crests + lacy vessel wake foam
  float foamNoise = fbm2(vWorldPos.xz * 2.8 + vec2(uTime * 0.25, -uTime * 0.18));
  float crestFoam = smoothstep(uFoamThreshold, uFoamThreshold + 0.24, vCrestFactor + (foamNoise - 0.45) * 0.35);
  float wakeFoam = smoothstep(0.14, 0.62, vWakeMask * (0.65 + 0.7 * foamNoise));
  float foam = clamp(max(crestFoam * 0.72, wakeFoam * 0.95), 0.0, 1.0);

  vec3 foamColor = mix(vec3(0.86, 0.93, 0.97), vec3(1.0, 0.99, 0.97), NdotL);
  color = mix(color, foamColor, foam);

  float alpha = clamp(0.84 + 0.14 * fresnel + 0.12 * foam, 0.0, 0.98) * mix(0.88, 1.0, vEdgeFade);
  gl_FragColor = vec4(color, alpha);
}
`;

function clampFinite(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function normalizeVec3Tuple(v: readonly [number, number, number]): [number, number, number] {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-8) return [0.45, 0.72, 0.52];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function normalizeDir2(x: number, z: number): [number, number] {
  const len = Math.hypot(x, z);
  if (len <= 1e-8) return [1, 0];
  return [x / len, z / len];
}

/**
 * Create a Three.js `ShaderMaterial` implementing 4-wave kinematic Gerstner displacement,
 * analytical normals, Schlick Fresnel reflections, shallow-to-deep absorption, sun specular
 * glints, and dynamic vessel wake foam.
 */
export function createWaterShaderMaterial(
  THREE: ThreeShaderRuntime,
  options: WaterSurfaceOptions = {},
): {
  readonly material: ThreeShaderMaterialLike;
  readonly uniforms: WaterShaderUniforms;
} {
  const waves = options.waves ?? DEFAULT_GERSTNER_WAVES;
  const waveVecs = waves.map((w) => {
    const [dx, dz] = normalizeDir2(w.dirX, w.dirZ);
    return new THREE.Vector4(
      dx,
      dz,
      clampFinite(w.steepness, 0.18, 0, 0.45),
      clampFinite(w.wavelengthM, 2.5, 0.25, 100),
    );
  });

  const sunNorm = normalizeVec3Tuple(options.sunDir ?? [0.48, 0.72, 0.5]);
  const vesselPos = options.vesselPos ?? [0, 0];
  const vesselVel = options.vesselVel ?? [0, 0];

  const uniforms: WaterShaderUniforms = {
    uTime: { value: 0 },
    uWaveScale: { value: clampFinite(options.waveAmplitudeScale, 1.0, 0, 2.5) },
    uWave0: { value: waveVecs[0]! },
    uWave1: { value: waveVecs[1]! },
    uWave2: { value: waveVecs[2]! },
    uWave3: { value: waveVecs[3]! },
    uWaveSpeeds: {
      value: new THREE.Vector4(
        clampFinite(waves[0].phaseSpeedMps, 2.35, 0, 20),
        clampFinite(waves[1].phaseSpeedMps, 1.85, 0, 20),
        clampFinite(waves[2].phaseSpeedMps, 1.38, 0, 20),
        clampFinite(waves[3].phaseSpeedMps, 1.05, 0, 20),
      ),
    },
    uVesselPos: { value: new THREE.Vector2(vesselPos[0], vesselPos[1]) },
    uVesselVel: { value: new THREE.Vector2(vesselVel[0], vesselVel[1]) },
    uSkyColor: { value: new THREE.Color(options.skyColor ?? 0x8ac4f4) },
    uHorizonColor: { value: new THREE.Color(options.horizonColor ?? 0xd8ecff) },
    uDeepColor: { value: new THREE.Color(options.deepColor ?? 0x05223b) },
    uShallowColor: { value: new THREE.Color(options.shallowColor ?? 0x168092) },
    uSunColor: { value: new THREE.Color(options.sunColor ?? 0xfff3d4) },
    uSunDir: { value: new THREE.Vector3(sunNorm[0], sunNorm[1], sunNorm[2]) },
    uFoamThreshold: { value: clampFinite(options.foamThreshold, 0.42, 0.1, 0.95) },
    uOpticalDepth: { value: clampFinite(options.opticalDepthM, 4.5, 0.25, 50) },
  };

  const material = new THREE.ShaderMaterial({
    vertexShader: WATER_VERTEX_SHADER,
    fragmentShader: WATER_FRAGMENT_SHADER,
    uniforms: uniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: true,
    side: THREE.DoubleSide,
  });

  return { material, uniforms };
}

/**
 * Create a complete Three.js water surface mesh with Gerstner/Fresnel/wake shader and
 * deterministic uniform update handle.
 */
export function createWaterSurfaceMesh(
  THREE: ThreeShaderRuntime,
  options: WaterSurfaceOptions = {},
): WaterSurfaceHandle {
  const widthM = clampFinite(options.widthM, 24, 0.5, 500);
  const depthM = clampFinite(options.depthM, 24, 0.5, 500);
  const segmentsX = Math.round(clampFinite(options.segmentsX, 128, 8, 256));
  const segmentsZ = Math.round(clampFinite(options.segmentsZ, 128, 8, 256));
  const surfaceY = clampFinite(options.surfaceY, 0, -500, 500);

  const geometry = new THREE.PlaneGeometry(widthM, depthM, segmentsX, segmentsZ);
  geometry.rotateX?.(-Math.PI / 2);

  const { material, uniforms } = createWaterShaderMaterial(THREE, options);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = "kinetra-water-surface";
  mesh.position.set(0, surfaceY, 0);
  mesh.receiveShadow = false;
  mesh.castShadow = false;
  mesh.renderOrder = 1;
  mesh.userData = {
    ...VISUAL_ONLY_SHADER_CONTRACT,
    visualOnlyLabel: VISUAL_WAVES_MODEL_LABEL,
    honestyNotice: VISUAL_WAVES_HONESTY_NOTICE,
    shaderKind: "water-gerstner-fresnel",
  };

  const update = (params: WaterSurfaceUpdateParams): void => {
    if (!Number.isFinite(params.timeSec)) {
      throw new Error(`WaterSurfaceHandle.update timeSec must be finite, got ${String(params.timeSec)}`);
    }
    uniforms.uTime.value = params.timeSec;
    if (params.vesselPos) {
      uniforms.uVesselPos.value.set(params.vesselPos[0], params.vesselPos[1]);
    }
    if (params.vesselVel) {
      uniforms.uVesselVel.value.set(params.vesselVel[0], params.vesselVel[1]);
    }
    if (params.sunDir) {
      const [sx, sy, sz] = normalizeVec3Tuple(params.sunDir);
      uniforms.uSunDir.value.set(sx, sy, sz);
    }
    if (params.waveAmplitudeScale !== undefined) {
      uniforms.uWaveScale.value = clampFinite(params.waveAmplitudeScale, 1.0, 0, 2.5);
    }
    if (params.foamThreshold !== undefined) {
      uniforms.uFoamThreshold.value = clampFinite(params.foamThreshold, 0.42, 0.1, 0.95);
    }
  };

  const dispose = (): void => {
    geometry.dispose();
    material.dispose();
  };

  return {
    mesh,
    material,
    uniforms,
    affectsPhysics: WATER_SHADER_AFFECTS_PHYSICS,
    trajectoryHashInvariant: WATER_SHADER_TRAJECTORY_HASH_INVARIANT,
    visualOnlyLabel: VISUAL_WAVES_MODEL_LABEL,
    honestyNotice: VISUAL_WAVES_HONESTY_NOTICE,
    update,
    dispose,
  };
}
