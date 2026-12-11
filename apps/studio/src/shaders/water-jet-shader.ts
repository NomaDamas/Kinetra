/**
 * A1-02 Realistic GLSL Water-Rocket Two-Phase Expulsion Jet Shader (`#823`).
 *
 * Features:
 * - High-pressure foaming liquid column core (dense turquoise-white water jet with
 *   rapid downward streak noise and Fresnel glistening rim).
 * - Translucent atomized droplet spray cone & outer mist skirt (`Points` sprites).
 * - Smooth two-phase transition controlled by `phase: "water" | "air" | "off"` and
 *   `massFlowNorm` (`[0, 1]`):
 *   - `"water"`: tight, high-velocity dense liquid column + vigorous droplet spray cone.
 *   - `"air"`: translucent white pressurized air blow-down mist puff expanding wider.
 *   - `"off"`: cleanly deactivated (`visible = false`, zero draw overhead).
 *
 * Honesty & invariance invariants (V4 / FL-04a):
 * - Strictly visual-only: `affectsPhysics: false`, `trajectoryHashInvariant: true`.
 * - Zero hardcoded gravity or liquid density literals anywhere.
 */

import {
  VISUAL_ONLY_SHADER_CONTRACT,
  type ThreeColorLike,
  type ThreeGroupLike,
  type ThreeMeshLike,
  type ThreePointsLike,
  type ThreeShaderMaterialLike,
  type ThreeShaderRuntime,
  type ThreeUniform,
  type VisualOnlyShaderContract,
} from "./types.ts";

export const WATER_JET_SHADER_AFFECTS_PHYSICS = false as const;
export const WATER_JET_SHADER_TRAJECTORY_HASH_INVARIANT = true as const;
export const WATER_JET_VISUAL_ONLY_LABEL = "시각 전용: 물로켓 2상 분사 제트(물리 추력·궤적 무영향)" as const;

export type WaterJetPhase = "water" | "air" | "off";

export interface WaterJetOptions {
  /** Bottle nozzle throat radius [m]. Default: `0.11`. */
  readonly nozzleRadiusM?: number;
  /** Nominal liquid expulsion jet length [m]. Default: `2.6`. */
  readonly jetLengthM?: number;
  /** Initial expulsion phase (`"water" | "air" | "off"`). Default: `"water"`. */
  readonly phase?: WaterJetPhase;
  /** Initial normalized mass flow rate in `[0, 1]`. Default: `0.9`. */
  readonly massFlowNorm?: number;
  /** Number of atomized spray/mist droplets. Default: `120`. */
  readonly sprayParticleCount?: number;
  /** Liquid core color hex. Default: `0xc8f4ff`. */
  readonly waterCoreColor?: number | string;
  /** Foaming spray & air blow-down mist tint hex. Default: `0xf4fbff`. */
  readonly mistColor?: number | string;
}

export interface WaterJetUpdateParams {
  /** Monotonic display clock [s]. */
  readonly timeSec: number;
  /** Two-phase expulsion state (`"water"`, `"air"`, or `"off"`). */
  readonly phase?: WaterJetPhase;
  /** Normalized mass flow scalar in `[0, 1]`. */
  readonly massFlowNorm?: number;
}

export interface WaterJetColumnUniforms {
  uTime: ThreeUniform<number>;
  uMassFlow: ThreeUniform<number>;
  /** `1.0` = liquid water phase, `0.0` = pressurized air blow-down mist phase. */
  uPhaseBlend: ThreeUniform<number>;
  uWaterCoreColor: ThreeUniform<ThreeColorLike>;
  uMistColor: ThreeUniform<ThreeColorLike>;
}

export interface WaterJetSprayUniforms {
  uTime: ThreeUniform<number>;
  uMassFlow: ThreeUniform<number>;
  uPhaseBlend: ThreeUniform<number>;
  uMistColor: ThreeUniform<ThreeColorLike>;
  uPointScale: ThreeUniform<number>;
}

export interface WaterJetHandle extends VisualOnlyShaderContract {
  readonly group: ThreeGroupLike;
  readonly coreColumn: ThreeMeshLike;
  readonly sprayCone: ThreeMeshLike;
  readonly dropletPoints: ThreePointsLike;
  readonly coreMaterial: ThreeShaderMaterialLike;
  readonly sprayConeMaterial: ThreeShaderMaterialLike;
  readonly dropletMaterial: ThreeShaderMaterialLike;
  readonly coreUniforms: WaterJetColumnUniforms;
  readonly sprayConeUniforms: WaterJetColumnUniforms;
  readonly dropletUniforms: WaterJetSprayUniforms;
  readonly visualOnlyLabel: typeof WATER_JET_VISUAL_ONLY_LABEL;
  getPhase(): WaterJetPhase;
  update(params: WaterJetUpdateParams): void;
  dispose(): void;
}

export const WATER_JET_VERTEX_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uMassFlow;
uniform float uPhaseBlend; // 1.0 = dense water column, 0.0 = wider air mist cone

varying vec2 vUv;
varying vec3 vLocalPos;
varying vec3 vWorldNormal;
varying vec3 vViewDir;
varying float vAxial;

void main() {
  vUv = uv;
  float axial = clamp(1.0 - uv.y, 0.0, 1.0);
  vAxial = axial;

  float flow = clamp(uMassFlow, 0.0, 1.0);
  // Air blow-down expands wider and shorter than the tight liquid water column
  float airSpread = mix(2.1, 1.0, uPhaseBlend);
  float lengthScale = mix(0.68, 1.0, uPhaseBlend) * mix(0.28, 1.0, flow);

  // High-speed helical breakup ripples along the falling column
  float ripple = 1.0 + 0.09 * axial * sin(axial * 24.0 - uTime * 36.0 + uv.x * 12.56637);
  float coneFlare = 1.0 + axial * (mix(1.75, 0.72, uPhaseBlend));

  vec3 pos = position;
  pos.x *= coneFlare * airSpread * ripple * mix(0.6, 1.0, flow);
  pos.z *= coneFlare * airSpread * ripple * mix(0.6, 1.0, flow);
  pos.y *= lengthScale;

  vLocalPos = pos;

  vec4 worldPos = modelMatrix * vec4(pos, 1.0);
  vWorldNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - worldPos.xyz);

  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const WATER_JET_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uTime;
uniform float uMassFlow;
uniform float uPhaseBlend;
uniform vec3 uWaterCoreColor;
uniform vec3 uMistColor;

varying vec2 vUv;
varying vec3 vLocalPos;
varying vec3 vWorldNormal;
varying vec3 vViewDir;
varying float vAxial;

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.5);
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

float streakFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 4; i++) {
    v += a * noise2(p);
    p = vec2(p.x * 2.1, p.y * 1.9) + vec2(5.2, -3.4);
    a *= 0.5;
  }
  return v;
}

void main() {
  float flow = clamp(uMassFlow, 0.0, 1.0);
  if (flow <= 0.005) {
    discard;
  }

  // Rapid downward water-jet streaks (anisotropic UV stretched along flow axis)
  float flowSpeed = mix(9.5, 18.0, uPhaseBlend);
  float streak = streakFbm(vec2(vUv.x * 9.0, vAxial * 5.0 - uTime * flowSpeed));
  float foam = streakFbm(vec2(vUv.x * 16.0 + 3.1, vAxial * 9.5 - uTime * (flowSpeed * 1.35)));

  float facing = abs(dot(normalize(vWorldNormal), normalize(vViewDir)));
  float fresnelRim = pow(1.0 - clamp(facing, 0.0, 1.0), 2.4);

  // Entry smooth near nozzle, turbulent breakup toward tail
  float nozzleEntry = smoothstep(0.0, 0.05, vAxial);
  float tailFade = 1.0 - smoothstep(mix(0.28, 0.42, uPhaseBlend), 1.0, vAxial + (streak - 0.5) * 0.3);

  // Dense turquoise-white liquid core vs soft airy blow-down mist
  vec3 liquidCol = mix(uWaterCoreColor, uMistColor, clamp(0.45 + 0.45 * foam + 0.35 * fresnelRim, 0.0, 1.0));
  vec3 airCol = mix(uMistColor * 0.92, vec3(1.0), 0.35 + 0.3 * streak);
  vec3 col = mix(airCol, liquidCol, uPhaseBlend);

  // Crisp sunlit specular sparkle along frothy water ridges
  float sparkle = pow(clamp(foam * facing, 0.0, 1.0), 3.0) * 0.55 * uPhaseBlend;
  col += vec3(0.95, 0.99, 1.0) * sparkle;

  float baseOpacity = mix(0.44, 0.88, uPhaseBlend);
  float alpha = baseOpacity * (0.45 + 0.55 * streak) * pow(facing, 0.65) * nozzleEntry * tailFade * flow;
  if (alpha <= 0.005) {
    discard;
  }

  gl_FragColor = vec4(col, clamp(alpha, 0.0, 0.94));
}
`;

export const WATER_SPRAY_VERTEX_SHADER = /* glsl */ `
precision highp float;

attribute vec4 aDropSeed; // (phase [0..1], angle [0..2pi], coneSpread [0..1], sizeJitter [0.6..1.5])

uniform float uTime;
uniform float uMassFlow;
uniform float uPhaseBlend;
uniform float uPointScale;

varying float vLife;
varying float vKind; // 0..1 distinguishes fine mist from larger foam droplets

void main() {
  float flow = clamp(uMassFlow, 0.0, 1.0);
  float speed = mix(0.9, 1.85, uPhaseBlend) * mix(0.45, 1.0, flow);
  float life = fract(aDropSeed.x + uTime * speed);
  vLife = life;
  vKind = aDropSeed.z;

  float coneAngle = mix(1.45, 0.55, uPhaseBlend) * (0.25 + 0.75 * aDropSeed.z);
  float radial = (0.06 + pow(life, 0.92) * coneAngle);
  float theta = aDropSeed.y + life * 1.4;

  vec3 pos = position;
  pos.x += cos(theta) * radial;
  pos.z += sin(theta) * radial;
  pos.y -= life * mix(1.85, 3.1, uPhaseBlend) * mix(0.35, 1.0, flow);

  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  float dist = max(0.7, -mvPosition.z);
  float grow = mix(mix(0.9, 2.4, life), mix(0.55, 1.15, life), uPhaseBlend);
  gl_PointSize = clamp((uPointScale * grow * aDropSeed.w * mix(0.45, 1.0, flow)) / dist, 2.0, 96.0);
  gl_Position = projectionMatrix * mvPosition;
}
`;

export const WATER_SPRAY_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uMassFlow;
uniform float uPhaseBlend;
uniform vec3 uMistColor;

varying float vLife;
varying float vKind;

void main() {
  float flow = clamp(uMassFlow, 0.0, 1.0);
  if (flow <= 0.005) {
    discard;
  }

  vec2 c = gl_PointCoord * 2.0 - 1.0;
  float r = length(c);
  if (r > 1.0) {
    discard;
  }

  // Water droplets have crisper highlights; air blow-down mist is softer and cloudier
  float sharpness = mix(0.15, 0.55, uPhaseBlend * (1.0 - vKind * 0.4));
  float disc = smoothstep(1.0, sharpness, r);
  float lifeFade = smoothstep(0.0, 0.1, vLife) * (1.0 - smoothstep(0.55, 1.0, vLife));

  vec3 highlight = vec3(1.0) * smoothstep(0.55, 0.0, length(c - vec2(-0.22, -0.24))) * 0.45 * uPhaseBlend;
  vec3 col = mix(uMistColor * 0.94, vec3(0.84, 0.97, 1.0), uPhaseBlend * 0.4) + highlight;

  float alpha = disc * lifeFade * flow * mix(0.42, 0.78, uPhaseBlend);
  if (alpha <= 0.005) {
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

function deterministicHash(index: number, salt: number): number {
  const x = Math.sin((index + 1) * 19.317 + salt * 61.173) * 28491.3719;
  return x - Math.floor(x);
}


/**
 * Create a Three.js water-rocket two-phase expulsion jet group (liquid column + spray cone +
 * droplet/mist sprites). Origin `(0, 0, 0)` sits at the nozzle throat and expels along `-Y`.
 */
export function createWaterJetGroup(
  THREE: ThreeShaderRuntime,
  options: WaterJetOptions = {},
): WaterJetHandle {
  const nozzleRadiusM = clampRange(options.nozzleRadiusM, 0.11, 0.015, 2.0);
  const jetLengthM = clampRange(options.jetLengthM, 2.6, 0.25, 20.0);
  let currentPhase: WaterJetPhase = options.phase ?? "water";
  const initialFlow = currentPhase === "off" ? 0 : clampUnit(options.massFlowNorm, 0.9);
  const initialBlend = (currentPhase === "water" ? 1.0 : 0.0);
  const particleCount = Math.round(clampRange(options.sprayParticleCount, 120, 12, 600));

  const group = new THREE.Group();
  group.name = "kinetra-water-jet";
  group.userData = {
    ...VISUAL_ONLY_SHADER_CONTRACT,
    visualOnlyLabel: WATER_JET_VISUAL_ONLY_LABEL,
    shaderKind: "water-rocket-two-phase-jet",
  };

  // High-pressure foaming liquid core column
  const coreGeo = new THREE.CylinderGeometry(
    nozzleRadiusM * 0.78,
    nozzleRadiusM * 1.55,
    jetLengthM,
    24,
    18,
    true,
  );
  coreGeo.translate?.(0, -jetLengthM * 0.5, 0);

  const coreUniforms: WaterJetColumnUniforms = {
    uTime: { value: 0 },
    uMassFlow: { value: initialFlow },
    uPhaseBlend: { value: initialBlend },
    uWaterCoreColor: { value: new THREE.Color(options.waterCoreColor ?? 0xb8f0ff) },
    uMistColor: { value: new THREE.Color(options.mistColor ?? 0xf4fbff) },
  };

  const coreMaterial = new THREE.ShaderMaterial({
    vertexShader: WATER_JET_VERTEX_SHADER,
    fragmentShader: WATER_JET_FRAGMENT_SHADER,
    uniforms: coreUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    side: THREE.DoubleSide,
  });

  const coreColumn = new THREE.Mesh(coreGeo, coreMaterial);
  coreColumn.name = "kinetra-water-jet-core";
  coreColumn.renderOrder = 3;
  group.add(coreColumn);

  // Outer translucent spray / air-mist sheath cone
  const sprayConeGeo = new THREE.CylinderGeometry(
    nozzleRadiusM * 1.15,
    nozzleRadiusM * 3.8,
    jetLengthM * 1.08,
    24,
    14,
    true,
  );
  sprayConeGeo.translate?.(0, -jetLengthM * 0.54, 0);

  const sprayConeUniforms: WaterJetColumnUniforms = {
    uTime: { value: 0 },
    uMassFlow: { value: initialFlow * 0.72 },
    uPhaseBlend: { value: initialBlend * 0.45 },
    uWaterCoreColor: { value: new THREE.Color(0xdaf6ff) },
    uMistColor: { value: new THREE.Color(options.mistColor ?? 0xffffff) },
  };

  const sprayConeMaterial = new THREE.ShaderMaterial({
    vertexShader: WATER_JET_VERTEX_SHADER,
    fragmentShader: WATER_JET_FRAGMENT_SHADER,
    uniforms: sprayConeUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
    side: THREE.DoubleSide,
  });

  const sprayCone = new THREE.Mesh(sprayConeGeo, sprayConeMaterial);
  sprayCone.name = "kinetra-water-jet-spray-cone";
  sprayCone.renderOrder = 2;
  group.add(sprayCone);

  // Atomized water droplets & blow-down mist particles
  const positions = new Float32Array(particleCount * 3);
  const seeds = new Float32Array(particleCount * 4);
  for (let i = 0; i < particleCount; i += 1) {
    positions[i * 3] = 0;
    positions[i * 3 + 1] = -nozzleRadiusM * 0.5;
    positions[i * 3 + 2] = 0;
    seeds[i * 4] = i / particleCount;
    seeds[i * 4 + 1] = deterministicHash(i, 1.7) * Math.PI * 2;
    seeds[i * 4 + 2] = deterministicHash(i, 3.1);
    seeds[i * 4 + 3] = 0.62 + 0.88 * deterministicHash(i, 5.3);
  }

  const dropletGeo = new THREE.BufferGeometry();
  dropletGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  dropletGeo.setAttribute("aDropSeed", new THREE.BufferAttribute(seeds, 4));

  const dropletUniforms: WaterJetSprayUniforms = {
    uTime: { value: 0 },
    uMassFlow: { value: initialFlow },
    uPhaseBlend: { value: initialBlend },
    uMistColor: { value: new THREE.Color(options.mistColor ?? 0xf4fbff) },
    uPointScale: { value: 92.0 * (nozzleRadiusM / 0.11) },
  };

  const dropletMaterial = new THREE.ShaderMaterial({
    vertexShader: WATER_SPRAY_VERTEX_SHADER,
    fragmentShader: WATER_SPRAY_FRAGMENT_SHADER,
    uniforms: dropletUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.NormalBlending,
  });

  const dropletPoints = new THREE.Points(dropletGeo, dropletMaterial);
  dropletPoints.name = "kinetra-water-jet-droplets";
  dropletPoints.renderOrder = 4;
  group.add(dropletPoints);

  const syncVisibility = (phase: WaterJetPhase, flow: number): void => {
    const active = phase !== "off" && flow > 0.005;
    coreColumn.visible = active;
    sprayCone.visible = active;
    dropletPoints.visible = active;
  };
  syncVisibility(currentPhase, initialFlow);

  const update = (params: WaterJetUpdateParams): void => {
    if (!Number.isFinite(params.timeSec)) {
      throw new Error(`WaterJetHandle.update timeSec must be finite, got ${String(params.timeSec)}`);
    }
    if (params.phase !== undefined) {
      currentPhase = params.phase;
    }
    const rawFlow =
      params.massFlowNorm !== undefined
        ? clampUnit(params.massFlowNorm, coreUniforms.uMassFlow.value)
        : coreUniforms.uMassFlow.value;
    const effectiveFlow = currentPhase === "off" ? 0 : rawFlow;
    const blend = (currentPhase === "water" ? 1.0 : 0.0);

    coreUniforms.uTime.value = params.timeSec;
    coreUniforms.uMassFlow.value = effectiveFlow;
    coreUniforms.uPhaseBlend.value = blend;

    sprayConeUniforms.uTime.value = params.timeSec;
    sprayConeUniforms.uMassFlow.value = effectiveFlow * (currentPhase === "air" ? 0.92 : 0.72);
    sprayConeUniforms.uPhaseBlend.value = blend * 0.45;

    dropletUniforms.uTime.value = params.timeSec;
    dropletUniforms.uMassFlow.value = effectiveFlow;
    dropletUniforms.uPhaseBlend.value = blend;

    syncVisibility(currentPhase, effectiveFlow);
  };

  const dispose = (): void => {
    coreGeo.dispose();
    sprayConeGeo.dispose();
    dropletGeo.dispose();
    coreMaterial.dispose();
    sprayConeMaterial.dispose();
    dropletMaterial.dispose();
  };

  return {
    group,
    coreColumn,
    sprayCone,
    dropletPoints,
    coreMaterial,
    sprayConeMaterial,
    dropletMaterial,
    coreUniforms,
    sprayConeUniforms,
    dropletUniforms,
    affectsPhysics: WATER_JET_SHADER_AFFECTS_PHYSICS,
    trajectoryHashInvariant: WATER_JET_SHADER_TRAJECTORY_HASH_INVARIANT,
    visualOnlyLabel: WATER_JET_VISUAL_ONLY_LABEL,
    getPhase: () => currentPhase,
    update,
    dispose,
  };
}
