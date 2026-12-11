/**
 * A1-02 Realistic GLSL Impact Sparks & Core Flash Shader (`#823`).
 *
 * Integrates directly with `RecordedBreakEvent` and `BreakEffectsConfig` from
 * `../viewport/breakEffects.ts` to render deterministic ballistic glowing sparks and an
 * additive core impact flash at joint break positions in Three.js WebGL viewports.
 *
 * Honesty & invariance invariants (X-04c / V1 / V4):
 * - Strictly visual-only: `affectsPhysics: false`, `trajectoryHashInvariant: true`.
 * - Preserves `BREAK_VISUAL_L0_LABEL` and `BREAK_VISUAL_L0_SHORT_LABEL` verbatim:
 *   these are L0 presentation markers (not FEM fracture, cracks, or explosions) and
 *   NEVER modify simulation trajectories.
 * - Deterministic particle directions/speeds via seeded hashing of event IDs (no `Math.random`).
 * - Zero hardcoded planet gravity or liquid density literals anywhere: visual ballistic
 *   arc deceleration is an explicit configurable display uniform (`visualArcDecelMps2`).
 */

import {
  BREAK_VISUAL_L0_LABEL,
  BREAK_VISUAL_L0_SHORT_LABEL,
  DEFAULT_BREAK_EFFECTS_CONFIG,
  type BreakEffectsConfig,
  type RecordedBreakEvent,
} from "../viewport/breakEffects.ts";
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

export { BREAK_VISUAL_L0_LABEL, BREAK_VISUAL_L0_SHORT_LABEL };

export const IMPACT_FX_AFFECTS_PHYSICS = false as const;
export const IMPACT_FX_TRAJECTORY_HASH_INVARIANT = true as const;

/** Input break event descriptor accepted by `ImpactSparksHandle.syncFromBreakEvents`. */
export type ImpactBreakEventInput = Pick<
  RecordedBreakEvent,
  "id" | "jointId" | "simTimeS" | "loadN" | "thresholdN" | "loadRatio" | "location"
>;

export interface ImpactSparksOptions {
  /** Number of ballistic spark particles per burst. Default: `96`. */
  readonly sparkCount?: number;
  /** Break effect presentation config (reuses `flashDurationS` from `BreakEffectsConfig`). */
  readonly breakConfig?: Partial<BreakEffectsConfig>;
  /** Duration [s] of spark ballistic lifetime. Default: `0.85`. */
  readonly sparkLifetimeS?: number;
  /** Initial burst origin in Three.js Y-up space `[x, y, z]`. Default: `[0, 0, 0]`. */
  readonly originYUp?: readonly [number, number, number];
  /**
   * Visual-only downward arc deceleration [m/s^2] for ballistic spark trails.
   * Explicitly configurable display parameter (never hardcodes a planetary gravity constant).
   * Default: `5.5`.
   */
  readonly visualArcDecelMps2?: number;
  /** Base burst speed multiplier. Default: `1.0`. */
  readonly burstSpeedScale?: number;
  /** Core flash sphere radius [m] at peak intensity. Default: `0.55`. */
  readonly flashMaxRadiusM?: number;
  /** Core hot spark color hex. Default: `0xfff4c8`. */
  readonly hotColor?: number | string;
  /** Cooling ember spark color hex. Default: `0xff5c18`. */
  readonly emberColor?: number | string;
  /** Optional deterministic seed string (e.g. `event.id`). */
  readonly seedKey?: string;
}

export interface ImpactSparksUpdateParams {
  /** Current simulation/display time [s]. */
  readonly currentSimTimeS: number;
  /** Event trigger timestamp [s]. If omitted, uses the last triggered/synced event time. */
  readonly triggerTimeS?: number;
  /** Optional world-space origin in Three.js Y-up coordinates `[x, y, z]`. */
  readonly originYUp?: readonly [number, number, number];
  /** Optional load-to-threshold ratio (`loadN / thresholdN`) scaling burst energy. */
  readonly intensityScale?: number;
}

export interface ImpactSparksUniforms {
  uAge: ThreeUniform<number>;
  uLifetime: ThreeUniform<number>;
  uDecelY: ThreeUniform<number>;
  uIntensity: ThreeUniform<number>;
  uPointScale: ThreeUniform<number>;
  uHotColor: ThreeUniform<ThreeColorLike>;
  uEmberColor: ThreeUniform<ThreeColorLike>;
}

export interface ImpactFlashUniforms {
  uProgress: ThreeUniform<number>;
  uIntensity: ThreeUniform<number>;
  uHotColor: ThreeUniform<ThreeColorLike>;
  uEmberColor: ThreeUniform<ThreeColorLike>;
}

export interface ImpactSparksHandle extends VisualOnlyShaderContract {
  readonly group: ThreeGroupLike;
  readonly sparkPoints: ThreePointsLike;
  readonly flashMesh: ThreeMeshLike;
  readonly sparkMaterial: ThreeShaderMaterialLike;
  readonly flashMaterial: ThreeShaderMaterialLike;
  readonly sparkUniforms: ImpactSparksUniforms;
  readonly flashUniforms: ImpactFlashUniforms;
  readonly visualL0Label: typeof BREAK_VISUAL_L0_LABEL;
  readonly visualL0ShortLabel: typeof BREAK_VISUAL_L0_SHORT_LABEL;
  readonly flashDurationS: number;
  readonly sparkLifetimeS: number;
  /** Active break event ID currently bound to this burst (or `null`). */
  getActiveEventId(): string | null;
  /**
   * Bind the most recent active `RecordedBreakEvent` at `currentSimTimeS` (converting
   * Kinetra Z-up `worldPosition` to Three.js Y-up `(x, z, -y)`), and advance shaders.
   */
  syncFromBreakEvents(
    events: readonly ImpactBreakEventInput[],
    currentSimTimeS: number,
  ): ImpactBreakEventInput | null;
  /** Update shader uniforms directly for a given `currentSimTimeS`. */
  update(params: ImpactSparksUpdateParams): void;
  dispose(): void;
}

export const IMPACT_SPARKS_VERTEX_SHADER = /* glsl */ `
precision highp float;

attribute vec3 aVelocity; // initial deterministic ballistic burst velocity (m/s)
attribute vec3 aSparkMeta; // (delayFrac [0..0.12], sizeJitter [0.6..1.5], tempOffset [0..1])

uniform float uAge;
uniform float uLifetime;
uniform float uDecelY;
uniform float uIntensity;
uniform float uPointScale;

varying float vLifeNorm;
varying float vTemp;
varying vec2 vScreenDir;

void main() {
  float delay = aSparkMeta.x * uLifetime;
  float localAge = uAge - delay;
  float lifeNorm = clamp(localAge / max(uLifetime, 0.05), 0.0, 1.0);
  vLifeNorm = lifeNorm;
  vTemp = aSparkMeta.z;

  // Deterministic kinematic ballistic trajectory with mild air-drag damping (no hardcoded gravity)
  float t = max(0.0, localAge);
  float drag = 1.0 - exp(-2.2 * t);
  vec3 vel = aVelocity * uIntensity;
  vec3 pos = position + vel * (drag / 2.2);
  pos.y -= 0.5 * uDecelY * t * t;

  // Keep sparks bouncing/skimming visually above local burst ground plane (-0.02 m)
  if (pos.y < -0.02) {
    pos.y = -0.02 + abs(pos.y + 0.02) * 0.32;
  }

  // Instantaneous velocity vector projected into view space for elongated spark streaks
  vec3 instVel = vel * exp(-2.2 * t) - vec3(0.0, uDecelY * t, 0.0);
  vec3 viewVel = (viewMatrix * vec4(instVel, 0.0)).xyz;
  float vLen = length(viewVel.xy);
  vScreenDir = vLen > 0.001 ? (viewVel.xy / vLen) : vec2(0.0, 1.0);

  vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
  float dist = max(0.6, -mvPosition.z);
  float isAlive = step(0.0, localAge) * (1.0 - step(1.0, lifeNorm));
  float shrink = mix(1.25, 0.25, pow(lifeNorm, 0.8));
  gl_PointSize = clamp((uPointScale * aSparkMeta.y * shrink * isAlive) / dist, 0.0, 64.0);
  gl_Position = projectionMatrix * mvPosition;
}
`;

export const IMPACT_SPARKS_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform vec3 uHotColor;
uniform vec3 uEmberColor;
uniform float uIntensity;

varying float vLifeNorm;
varying float vTemp;
varying vec2 vScreenDir;

void main() {
  if (vLifeNorm <= 0.0 || vLifeNorm >= 1.0) {
    discard;
  }

  // Orient elliptical spark streak along instantaneous velocity in screen space
  vec2 p = gl_PointCoord * 2.0 - 1.0;
  p.y = -p.y;
  vec2 dir = normalize(vScreenDir);
  vec2 perp = vec2(-dir.y, dir.x);
  float along = dot(p, dir);
  float across = dot(p, perp);

  // Tapered incandescent streak shape (bright head, trailing ember tail)
  float radialDist = length(vec2(along * 0.55, across * 2.4));
  if (radialDist > 1.0) {
    discard;
  }

  float core = exp(-radialDist * radialDist * 5.2);
  float halo = smoothstep(1.0, 0.0, radialDist) * 0.65;
  float cooling = pow(1.0 - vLifeNorm, 1.35);

  vec3 col = mix(uEmberColor, uHotColor, clamp(cooling * 0.85 + core * 0.45 + vTemp * 0.15, 0.0, 1.0));
  float brightness = (core * 2.2 + halo) * cooling * clamp(uIntensity, 0.5, 2.5);
  float alpha = clamp((core + halo * 0.8) * cooling, 0.0, 1.0);

  gl_FragColor = vec4(col * brightness, alpha);
}
`;

export const IMPACT_FLASH_VERTEX_SHADER = /* glsl */ `
precision highp float;

uniform float uProgress;

varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  // Smooth expanding L0 break flash envelope
  float scale = mix(0.28, 1.0, sqrt(clamp(uProgress, 0.0, 1.0)));
  vec3 pos = position * scale;
  vec4 worldPos = modelMatrix * vec4(pos, 1.0);
  vNormal = normalize(mat3(modelMatrix) * normal);
  vViewDir = normalize(cameraPosition - worldPos.xyz);
  gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

export const IMPACT_FLASH_FRAGMENT_SHADER = /* glsl */ `
precision highp float;

uniform float uProgress;
uniform float uIntensity;
uniform vec3 uHotColor;
uniform vec3 uEmberColor;

varying vec3 vNormal;
varying vec3 vViewDir;

void main() {
  float p = clamp(uProgress, 0.0, 1.0);
  if (p >= 1.0) {
    discard;
  }

  float facing = clamp(abs(dot(normalize(vNormal), normalize(vViewDir))), 0.0, 1.0);
  float coreGlow = pow(facing, 2.1);
  float rimRing = pow(1.0 - facing, 2.2) * (0.45 + 0.55 * p);
  float decay = pow(1.0 - p, 1.5);

  vec3 col = mix(uEmberColor, uHotColor, clamp(coreGlow * 0.85 + (1.0 - p) * 0.4, 0.0, 1.0));
  float alpha = clamp((coreGlow * 0.95 + rimRing * 0.7) * decay * clamp(uIntensity, 0.4, 2.2), 0.0, 1.0);
  if (alpha <= 0.004) {
    discard;
  }

  gl_FragColor = vec4(col * (1.4 + 0.8 * (1.0 - p)), alpha);
}
`;

function clampRange(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

function hashSeedString(seed: string): number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i += 1) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) / 4294967296;
}

function deterministicUnit(index: number, salt: number, seedOffset: number): number {
  const x = Math.sin((index + 1) * 23.419 + salt * 91.213 + seedOffset * 137.5) * 37519.4231;
  return x - Math.floor(x);
}

/**
 * Convert a Kinetra Z-up world position `{ x, y, z }` to Three.js Y-up `[x, z, -y]`.
 */
export function breakPositionZUpToYUp(pos: { readonly x: number; readonly y: number; readonly z: number }): [number, number, number] {
  return [pos.x, pos.z, -pos.y];
}

/**
 * Create a Three.js impact sparks + core flash visual-only group integrated with
 * `RecordedBreakEvent` and `BreakEffectsConfig` (`BREAK_VISUAL_L0_LABEL` preserved).
 */
export function createImpactSparksGroup(
  THREE: ThreeShaderRuntime,
  options: ImpactSparksOptions = {},
): ImpactSparksHandle {
  const sparkCount = Math.round(clampRange(options.sparkCount, 96, 12, 512));
  const flashDurationS = clampRange(
    options.breakConfig?.flashDurationS,
    DEFAULT_BREAK_EFFECTS_CONFIG.flashDurationS,
    0.05,
    5.0,
  );
  const sparkLifetimeS = clampRange(options.sparkLifetimeS, 0.85, 0.1, 6.0);
  const visualArcDecelMps2 = clampRange(options.visualArcDecelMps2, 5.5, 0, 30);
  const burstSpeedScale = clampRange(options.burstSpeedScale, 1.0, 0.2, 5.0);
  const flashMaxRadiusM = clampRange(options.flashMaxRadiusM, 0.55, 0.05, 5.0);
  const origin = options.originYUp ?? [0, 0, 0];
  const seedOffset = hashSeedString(options.seedKey ?? "kinetra-impact-l0");

  const group = new THREE.Group();
  group.name = "kinetra-impact-sparks";
  group.position.set(origin[0], origin[1], origin[2]);
  group.userData = {
    ...VISUAL_ONLY_SHADER_CONTRACT,
    evidenceLevel: "L0",
    visualL0Label: BREAK_VISUAL_L0_LABEL,
    visualL0ShortLabel: BREAK_VISUAL_L0_SHORT_LABEL,
    shaderKind: "impact-sparks-l0",
  };

  // Deterministic hemisphere/sphere ballistic spark directions & speeds
  const positions = new Float32Array(sparkCount * 3);
  const velocities = new Float32Array(sparkCount * 3);
  const sparkMeta = new Float32Array(sparkCount * 3);

  for (let i = 0; i < sparkCount; i += 1) {
    const theta = deterministicUnit(i, 1.1, seedOffset) * Math.PI * 2;
    // Bias upward hemisphere so ground-contact sparks spray vividly upward and outward
    const elev = -0.15 + 1.15 * deterministicUnit(i, 2.3, seedOffset);
    const cosE = Math.cos(elev);
    const speed = (1.9 + 3.4 * deterministicUnit(i, 3.5, seedOffset)) * burstSpeedScale;

    positions[i * 3] = 0;
    positions[i * 3 + 1] = 0;
    positions[i * 3 + 2] = 0;

    velocities[i * 3] = Math.cos(theta) * cosE * speed;
    velocities[i * 3 + 1] = Math.sin(elev) * speed;
    velocities[i * 3 + 2] = Math.sin(theta) * cosE * speed;

    sparkMeta[i * 3] = deterministicUnit(i, 4.7, seedOffset) * 0.12;
    sparkMeta[i * 3 + 1] = 0.65 + 0.85 * deterministicUnit(i, 5.9, seedOffset);
    sparkMeta[i * 3 + 2] = deterministicUnit(i, 7.1, seedOffset);
  }

  const sparkGeo = new THREE.BufferGeometry();
  sparkGeo.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  sparkGeo.setAttribute("aVelocity", new THREE.BufferAttribute(velocities, 3));
  sparkGeo.setAttribute("aSparkMeta", new THREE.BufferAttribute(sparkMeta, 3));

  const sparkUniforms: ImpactSparksUniforms = {
    uAge: { value: 0 },
    uLifetime: { value: sparkLifetimeS },
    uDecelY: { value: visualArcDecelMps2 },
    uIntensity: { value: 1.0 },
    uPointScale: { value: 145.0 },
    uHotColor: { value: new THREE.Color(options.hotColor ?? 0xfff4c8) },
    uEmberColor: { value: new THREE.Color(options.emberColor ?? 0xff5c18) },
  };

  const sparkMaterial = new THREE.ShaderMaterial({
    vertexShader: IMPACT_SPARKS_VERTEX_SHADER,
    fragmentShader: IMPACT_SPARKS_FRAGMENT_SHADER,
    uniforms: sparkUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
  });

  const sparkPoints = new THREE.Points(sparkGeo, sparkMaterial);
  sparkPoints.name = "kinetra-impact-sparks-points";
  sparkPoints.renderOrder = 5;
  group.add(sparkPoints);

  // Additive core impact flash sphere
  const flashGeo = new THREE.SphereGeometry(flashMaxRadiusM, 24, 16);
  const flashUniforms: ImpactFlashUniforms = {
    uProgress: { value: 0 },
    uIntensity: { value: 1.0 },
    uHotColor: { value: new THREE.Color(options.hotColor ?? 0xfff8dc) },
    uEmberColor: { value: new THREE.Color(options.emberColor ?? 0xff7b24) },
  };

  const flashMaterial = new THREE.ShaderMaterial({
    vertexShader: IMPACT_FLASH_VERTEX_SHADER,
    fragmentShader: IMPACT_FLASH_FRAGMENT_SHADER,
    uniforms: flashUniforms as unknown as Record<string, ThreeUniform>,
    transparent: true,
    depthWrite: false,
    blending: THREE.AdditiveBlending,
    side: THREE.FrontSide,
  });

  const flashMesh = new THREE.Mesh(flashGeo, flashMaterial);
  flashMesh.name = "kinetra-impact-flash-core";
  flashMesh.renderOrder = 6;
  group.add(flashMesh);

  let lastTriggerTimeS = 0;
  let activeEventId: string | null = null;

  const update = (params: ImpactSparksUpdateParams): void => {
    if (!Number.isFinite(params.currentSimTimeS)) {
      throw new Error(
        `ImpactSparksHandle.update currentSimTimeS must be finite, got ${String(params.currentSimTimeS)}`,
      );
    }
    if (params.triggerTimeS !== undefined && Number.isFinite(params.triggerTimeS)) {
      lastTriggerTimeS = params.triggerTimeS;
    }
    if (params.originYUp) {
      group.position.set(params.originYUp[0], params.originYUp[1], params.originYUp[2]);
    }
    const intensity =
      params.intensityScale !== undefined
        ? clampRange(params.intensityScale, 1.0, 0.35, 2.5)
        : sparkUniforms.uIntensity.value;

    const ageS = params.currentSimTimeS - lastTriggerTimeS;
    const sparkActive = ageS >= 0 && ageS < sparkLifetimeS;
    const flashActive = ageS >= 0 && ageS < flashDurationS;

    sparkUniforms.uAge.value = Math.max(0, ageS);
    sparkUniforms.uIntensity.value = intensity;
    sparkPoints.visible = sparkActive;

    flashUniforms.uProgress.value = flashActive ? Math.min(1, ageS / flashDurationS) : 1;
    flashUniforms.uIntensity.value = intensity;
    flashMesh.visible = flashActive;
  };

  const syncFromBreakEvents = (
    events: readonly ImpactBreakEventInput[],
    currentSimTimeS: number,
  ): ImpactBreakEventInput | null => {
    let latestActive: ImpactBreakEventInput | null = null;
    for (const ev of events) {
      const age = currentSimTimeS - ev.simTimeS;
      if (age >= -1e-9 && age < Math.max(sparkLifetimeS, flashDurationS)) {
        if (latestActive === null || ev.simTimeS >= latestActive.simTimeS) {
          latestActive = ev;
        }
      }
    }

    if (latestActive === null) {
      activeEventId = null;
      sparkPoints.visible = false;
      flashMesh.visible = false;
      return null;
    }

    activeEventId = latestActive.id;
    const loadIntensity = clampRange(Math.sqrt(Math.max(0.5, latestActive.loadRatio)), 1.0, 0.7, 2.2);
    const originYUp = breakPositionZUpToYUp(latestActive.location.worldPosition);
    update({
      currentSimTimeS,
      triggerTimeS: latestActive.simTimeS,
      originYUp,
      intensityScale: loadIntensity,
    });
    return latestActive;
  };

  const dispose = (): void => {
    sparkGeo.dispose();
    flashGeo.dispose();
    sparkMaterial.dispose();
    flashMaterial.dispose();
  };

  return {
    group,
    sparkPoints,
    flashMesh,
    sparkMaterial,
    flashMaterial,
    sparkUniforms,
    flashUniforms,
    affectsPhysics: IMPACT_FX_AFFECTS_PHYSICS,
    trajectoryHashInvariant: IMPACT_FX_TRAJECTORY_HASH_INVARIANT,
    visualL0Label: BREAK_VISUAL_L0_LABEL,
    visualL0ShortLabel: BREAK_VISUAL_L0_SHORT_LABEL,
    flashDurationS,
    sparkLifetimeS,
    getActiveEventId: () => activeEventId,
    syncFromBreakEvents,
    update,
    dispose,
  };
}
