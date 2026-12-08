/**
 * FL-04a Visual-only water surface wave renderer (`#298`).
 *
 * Authority:
 * - Issue #298 `[FL-04a] 수면 렌더와 시각 전용 파도` (G6, V1, V5)
 * - `docs/plan/studio-plan.md` 15.2절: "파도: 렌더 전용. 켜도 궤적 해시가 바뀌지 않는다는 테스트를 둔다"
 * - `apps/studio/src/water/contract.ts`: `VISUAL_WAVES_HONESTY_NOTICE`, `VISUAL_WAVES_MODEL_LABEL`,
 *   `buildPhysicalWaterPayload`, `waterLocalToWorld`.
 *
 * Core invariants:
 * - **Visual only (`affectsPhysics: false`)**: Gerstner / sine wave displacement is computed strictly
 *   for display meshes, surface normals, and projected ripple overlays. It NEVER mutates
 *   `NormalizedWaterBody`, physical `surfaceElevationM`, buoyancy/drag inputs, or simulation trajectory hashes.
 * - **Explicit honesty label**: Every rendered frame and mesh carries `VISUAL_WAVES_MODEL_LABEL`
 *   (`"시각 전용: 파도"`) and `VISUAL_WAVES_HONESTY_NOTICE` (`"파도: 시각 전용(물리 수면은 평면)"`)
 *   whenever waves are enabled.
 * - **Deterministic**: Pure math with zero randomness or wall-clock reads; identical inputs and
 *   display time `timeSec` produce bit-identical vertices, normals, and screen projections.
 * - **Zero hardcoded physical constants**: Wave angular frequency is parameterized explicitly via
 *   kinematic `phaseSpeedRadPerSec` (no hardcoded planet gravity or liquid density literals).
 * - **Procedural visual surface**: No external texture files are loaded; procedural shading metadata
 *   records zero external asset dependencies so the asset ledger stays exact.
 */

import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "../viewport/camera.ts";
import { normalize3, type Vec3 } from "../viewport/math.ts";
import {
  buildPhysicalWaterPayload,
  VISUAL_WAVES_HONESTY_NOTICE,
  VISUAL_WAVES_MODEL_LABEL,
  waterLocalToWorld,
  type NormalizedWaterBody,
} from "./contract.ts";

/** Explicit visual-only label required on wave renderer outputs (`FL-04a`). */
export const DEFAULT_WAVE_PHASE_SPEED_RAD_PER_SEC = 3.6;

export const WATER_WAVE_VISUAL_ONLY_LABEL = VISUAL_WAVES_MODEL_LABEL;

/** Exact non-dismissible FL-04a viewport notice when waves are enabled. */
export const WATER_WAVE_HONESTY_NOTICE = VISUAL_WAVES_HONESTY_NOTICE;

/** Wave synthesis mode supported by `WaterWaveRenderer`. */
export type WaveSynthesisMode = "gerstner" | "sine";

/**
 * Single directional wave component in water-body local XY coordinates (+Z up, SI metres).
 *
 * All parameters are purely kinematic display parameters (no gravity or density dependence):
 * - `(dirX, dirY)`: horizontal propagation direction (normalized internally).
 * - `wavelengthM`: spatial crest-to-crest distance (> 0) [m].
 * - `amplitudeM`: vertical crest amplitude (>= 0) [m].
 * - `steepness`: Gerstner horizontal trochoid steepness in [0, 1] (ignored in `"sine"` mode).
 * - `phaseSpeedRadPerSec`: angular phase speed [rad/s] driving visual animation.
 * - `phaseOffsetRad`: deterministic initial phase [rad].
 */
export interface WaveComponentSpec {
  readonly dirX: number;
  readonly dirY: number;
  readonly wavelengthM: number;
  readonly amplitudeM: number;
  readonly steepness?: number;
  readonly phaseSpeedRadPerSec: number;
  readonly phaseOffsetRad?: number;
}

/** Validated, normalized directional wave component. */
export interface NormalizedWaveComponent {
  readonly dirX: number;
  readonly dirY: number;
  readonly wavelengthM: number;
  readonly waveNumberRadPerM: number;
  readonly amplitudeM: number;
  readonly steepness: number;
  readonly phaseSpeedRadPerSec: number;
  readonly phaseOffsetRad: number;
}

/** Configuration for `WaterWaveRenderer`. */
export interface WaterWaveRendererConfig {
  /** Toggle visual-only wave displacement. When `false`, displacement is identically zero. */
  readonly enabled: boolean;
  /** Synthesis model: trochoidal `"gerstner"` (default) or vertical `"sine"`. */
  readonly mode?: WaveSynthesisMode;
  /** Directional wave train components (defaults to a gentle 3-component visual swell). */
  readonly components?: readonly WaveComponentSpec[];
  /** Grid divisions along water-body local X (`lengthM`). Clamped to `[2, 64]`. */
  readonly segmentsX?: number;
  /** Grid divisions along water-body local Y (`widthM`). Clamped to `[2, 64]`. */
  readonly segmentsY?: number;
  /**
   * Maximum visual vertical displacement as a fraction of water depth (`depthM`), clamped to `[0, 0.25]`
   * so visual crests never clip through the basin bed.
   */
  readonly maxDepthAmplitudeFraction?: number;
}

/** Physical water-column payload handed to the simulation engine (strips all visual wave settings). */
export interface PhysicalWaterBodyPayload {
  readonly id: string;
  readonly liquidId: string;
  readonly densityKgPerM3: number;
  readonly x: number;
  readonly y: number;
  readonly yaw: number;
  readonly lengthM: number;
  readonly widthM: number;
  readonly surfaceElevationM: number;
  readonly depthM: number;
}

/** Evaluated visual-only surface sample at one water-body local `(localX, localY)` coordinate. */
export interface WaterWaveSample {
  /** Undisplaced physical point on the flat plane `z = water.surfaceElevationM`. */
  readonly physicalPoint: Vec3;
  /** Visually displaced display point (`affectsPhysics: false`). */
  readonly displayPoint: Vec3;
  /** Visual displacement vector `displayPoint - physicalPoint` [m]. */
  readonly displacement: Vec3;
  /** Unit surface normal for visual shading (+Z up). */
  readonly normal: Vec3;
  /** Crest factor in `[-1, 1]` useful for foam/highlight tinting. */
  readonly crestFactor: number;
}

/** Provenance metadata for the procedural visual-only water surface shading. */
export interface WaterWaveMaterialProvenance {
  readonly kind: "procedural-shader";
  readonly externalAssetsRequired: readonly [];
  readonly license: "project-internal";
  readonly badge: "visual-only";
  readonly note: string;
}

/** Displaced visual-only surface mesh for one `NormalizedWaterBody`. */
export interface WaterWaveMesh {
  readonly waterBodyId: string;
  readonly liquidId: string;
  readonly mode: WaveSynthesisMode;
  readonly wavesEnabled: boolean;
  /** Hard invariant: always `false`. Visual waves never feed back into physics. */
  readonly affectsPhysics: false;
  /** Explicit Korean visual-only model label (`"시각 전용: 파도"`). */
  readonly visualOnlyLabel: typeof WATER_WAVE_VISUAL_ONLY_LABEL;
  /** Non-dismissible viewport banner when `wavesEnabled` is true (`"파도: 시각 전용(물리 수면은 평면)"`), else `null`. */
  readonly honestyNotice: typeof WATER_WAVE_HONESTY_NOTICE | null;
  /** Unmodified physical water elevation [m]. */
  readonly physicalSurfaceElevationM: number;
  readonly timeSec: number;
  readonly segmentsX: number;
  readonly segmentsY: number;
  /** Row-major grid of `(segmentsY + 1) * (segmentsX + 1)` vertices. */
  readonly vertices: readonly WaterWaveSample[];
  /** Counter-clockwise triangle vertex indices (`segmentsX * segmentsY * 6`). */
  readonly indices: readonly number[];
  /** Maximum visual vertical deviation `max(|displayPoint.z - physicalSurfaceElevationM|)` [m]. */
  readonly maxVerticalDisplacementM: number;
  /** Procedural shader material provenance (zero external texture files required). */
  readonly materialProvenance: WaterWaveMaterialProvenance;
}

/** Projected screen-space wave polyline derived strictly from visual displacement. */
export interface ProjectedWaveRibbon {
  readonly rowIndex: number;
  readonly points: readonly ProjectedPoint[];
  readonly pathD: string;
}

/** Complete screen-space visual wave frame for one `NormalizedWaterBody`. */
export interface WaterWaveRenderFrame {
  readonly waterBodyId: string;
  readonly wavesEnabled: boolean;
  readonly affectsPhysics: false;
  readonly visualOnlyLabel: typeof WATER_WAVE_VISUAL_ONLY_LABEL;
  readonly honestyNotice: typeof WATER_WAVE_HONESTY_NOTICE | null;
  readonly physicalSurfaceElevationM: number;
  readonly timeSec: number;
  readonly ribbons: readonly ProjectedWaveRibbon[];
  readonly mesh: WaterWaveMesh;
}

/** Deterministic benchmark summary for FL-04a frame-rate recording. */
export interface WaveFrameRateSummary {
  readonly frameCount: number;
  readonly totalMs: number;
  readonly meanFrameMs: number;
  readonly maxFrameMs: number;
  readonly estimatedFps: number;
}

/** Verification result comparing physical water state & trajectory hashes with waves off vs on. */
export interface WavePhysicsInvarianceReport {
  readonly invariant: boolean;
  readonly wavesOffTrajectoryHash: string;
  readonly wavesOnTrajectoryHash: string;
  readonly wavesOffPhysicalPayloadJson: string;
  readonly wavesOnPhysicalPayloadJson: string;
}

/** Default 3-component visual-only Gerstner swell (purely kinematic display parameters). */
export const DEFAULT_WAVE_COMPONENTS: readonly WaveComponentSpec[] = Object.freeze([
  Object.freeze({
    dirX: 0.92,
    dirY: 0.39,
    wavelengthM: 3.4,
    amplitudeM: 0.045,
    steepness: 0.35,
    phaseSpeedRadPerSec: 2.1,
    phaseOffsetRad: 0.0,
  }),
  Object.freeze({
    dirX: 0.48,
    dirY: -0.88,
    wavelengthM: 2.1,
    amplitudeM: 0.025,
    steepness: 0.28,
    phaseSpeedRadPerSec: 2.85,
    phaseOffsetRad: 1.15,
  }),
  Object.freeze({
    dirX: -0.76,
    dirY: 0.65,
    wavelengthM: 1.25,
    amplitudeM: 0.012,
    steepness: 0.2,
    phaseSpeedRadPerSec: DEFAULT_WAVE_PHASE_SPEED_RAD_PER_SEC,
    phaseOffsetRad: 2.4,
  }),
]);

export const DEFAULT_WAVE_SEGMENTS_X = 16;
export const DEFAULT_WAVE_SEGMENTS_Y = 12;
export const MIN_WAVE_SEGMENTS = 2;
export const MAX_WAVE_SEGMENTS = 64;
export const DEFAULT_MAX_DEPTH_AMPLITUDE_FRACTION = 0.15;
export const MAX_DEPTH_AMPLITUDE_FRACTION = 0.25;

export const PROCEDURAL_WATER_MATERIAL_PROVENANCE: WaterWaveMaterialProvenance = Object.freeze({
  kind: "procedural-shader",
  externalAssetsRequired: Object.freeze([] as const),
  license: "project-internal",
  badge: "visual-only",
  note: "외부 텍스처 없이 UI 토큰과 결정적 Gerstner/사인 변위로 생성한 시각 전용 수면 표현(물리 수면은 평면).",
});

const TWO_PI = Math.PI * 2;
const MS_PER_SECOND = 1e3;
const MAX_TOTAL_STEEPNESS = 0.95;
const FLAT_NORMAL: Vec3 = Object.freeze({ x: 0, y: 0, z: 1 });

function clampInt(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, Math.round(value)));
}

function clampFloat(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined || !Number.isFinite(value)) return fallback;
  return Math.min(max, Math.max(min, value));
}

/**
 * Validate and normalize directional wave components so total Gerstner steepness never loops
 * (`sum(steepness_i) <= 0.95`) and every parameter is finite and valid for display synthesis.
 */
export function normalizeWaveComponents(
  components: readonly WaveComponentSpec[] = DEFAULT_WAVE_COMPONENTS,
): readonly NormalizedWaveComponent[] {
  if (components.length === 0) {
    return [];
  }

  const raw: {
    dirX: number;
    dirY: number;
    wavelengthM: number;
    waveNumberRadPerM: number;
    amplitudeM: number;
    steepness: number;
    phaseSpeedRadPerSec: number;
    phaseOffsetRad: number;
  }[] = [];

  let totalSteepness = 0;

  for (let i = 0; i < components.length; i += 1) {
    const spec = components[i]!;
    if (!Number.isFinite(spec.dirX) || !Number.isFinite(spec.dirY)) {
      throw new Error(`WaveComponent[${i}] direction (dirX, dirY) must be finite`);
    }
    const dirLen = Math.hypot(spec.dirX, spec.dirY);
    if (dirLen <= 1e-9) {
      throw new Error(`WaveComponent[${i}] direction vector must be non-zero`);
    }
    if (!Number.isFinite(spec.wavelengthM) || spec.wavelengthM <= 0) {
      throw new Error(
        `WaveComponent[${i}] wavelengthM must be finite and > 0, got ${String(spec.wavelengthM)}`,
      );
    }
    if (!Number.isFinite(spec.amplitudeM) || spec.amplitudeM < 0) {
      throw new Error(
        `WaveComponent[${i}] amplitudeM must be finite and >= 0, got ${String(spec.amplitudeM)}`,
      );
    }
    if (!Number.isFinite(spec.phaseSpeedRadPerSec)) {
      throw new Error(
        `WaveComponent[${i}] phaseSpeedRadPerSec must be finite, got ${String(spec.phaseSpeedRadPerSec)}`,
      );
    }
    const phaseOffsetRad = spec.phaseOffsetRad ?? 0;
    if (!Number.isFinite(phaseOffsetRad)) {
      throw new Error(
        `WaveComponent[${i}] phaseOffsetRad must be finite, got ${String(phaseOffsetRad)}`,
      );
    }
    const rawSteepness = spec.steepness ?? 0.3;
    if (!Number.isFinite(rawSteepness) || rawSteepness < 0 || rawSteepness > 1) {
      throw new Error(
        `WaveComponent[${i}] steepness must be in [0, 1], got ${String(rawSteepness)}`,
      );
    }

    totalSteepness += rawSteepness;
    raw.push({
      dirX: spec.dirX / dirLen,
      dirY: spec.dirY / dirLen,
      wavelengthM: spec.wavelengthM,
      waveNumberRadPerM: TWO_PI / spec.wavelengthM,
      amplitudeM: spec.amplitudeM,
      steepness: rawSteepness,
      phaseSpeedRadPerSec: spec.phaseSpeedRadPerSec,
      phaseOffsetRad,
    });
  }

  const steepnessScale =
    totalSteepness > MAX_TOTAL_STEEPNESS ? MAX_TOTAL_STEEPNESS / totalSteepness : 1;

  return raw.map((item) =>
    Object.freeze({
      ...item,
      steepness: item.steepness * steepnessScale,
    }),
  );
}

/**
 * Evaluate deterministic visual-only Gerstner or sine wave displacement and surface normal at a
 * water-body local coordinate `(localX, localY)` and display clock `timeSec`.
 *
 * Pure function: never mutates `water` or alters `water.surfaceElevationM`.
 */
export function evaluateVisualWaveSample(
  water: NormalizedWaterBody,
  localX: number,
  localY: number,
  timeSec: number,
  options: {
    readonly enabled: boolean;
    readonly mode: WaveSynthesisMode;
    readonly components: readonly NormalizedWaveComponent[];
    readonly maxDepthAmplitudeFraction: number;
  },
): WaterWaveSample {
  if (!Number.isFinite(localX) || !Number.isFinite(localY) || !Number.isFinite(timeSec)) {
    throw new Error("evaluateVisualWaveSample requires finite (localX, localY, timeSec)");
  }

  const physicalPoint = waterLocalToWorld(water, localX, localY, water.surfaceElevationM);

  if (!options.enabled || options.components.length === 0) {
    return {
      physicalPoint,
      displayPoint: physicalPoint,
      displacement: { x: 0, y: 0, z: 0 },
      normal: FLAT_NORMAL,
      crestFactor: 0,
    };
  }

  const rawTotalAmp = options.components.reduce((sum, c) => sum + c.amplitudeM, 0);
  const maxAllowedAmp = Math.max(0, water.depthM * options.maxDepthAmplitudeFraction);
  const ampScale = rawTotalAmp > maxAllowedAmp && rawTotalAmp > 0 ? maxAllowedAmp / rawTotalAmp : 1;

  let dispLocalX = 0;
  let dispLocalY = 0;
  let dispZ = 0;

  // Partial derivatives in local (X, Y, Z) frame for analytical surface normal: N = normalize(dP/dx x dP/dy)
  let dXdX = 1;
  let dYdX = 0;
  let dZdX = 0;
  let dXdY = 0;
  let dYdY = 1;
  let dZdY = 0;

  for (const comp of options.components) {
    const a = comp.amplitudeM * ampScale;
    if (a <= 0) continue;

    const k = comp.waveNumberRadPerM;
    const phase =
      k * (comp.dirX * localX + comp.dirY * localY) -
      comp.phaseSpeedRadPerSec * timeSec +
      comp.phaseOffsetRad;
    const cosP = Math.cos(phase);
    const sinP = Math.sin(phase);

    if (options.mode === "gerstner") {
      // Bound horizontal trochoid amplitude by min(Q * A, Q / k) so k * horizAmp <= Q
      // and sum(k_i * horizAmp_i) <= 0.95, preventing crest loops and inverted normals.
      const horizAmp = Math.min(comp.steepness * a, comp.steepness / k);
      dispLocalX += comp.dirX * horizAmp * cosP;
      dispLocalY += comp.dirY * horizAmp * cosP;
      dispZ += a * sinP;

      const kHorizSin = k * horizAmp * sinP;
      const kACos = k * a * cosP;

      dXdX -= comp.dirX * comp.dirX * kHorizSin;
      dYdX -= comp.dirX * comp.dirY * kHorizSin;
      dZdX += comp.dirX * kACos;

      dXdY -= comp.dirX * comp.dirY * kHorizSin;
      dYdY -= comp.dirY * comp.dirY * kHorizSin;
      dZdY += comp.dirY * kACos;
    } else {
      // Pure vertical sine superposition: P(x, y) = (x, y, sum A_i * sin(theta_i))
      dispZ += a * sinP;
      const kACos = k * a * cosP;
      dZdX += comp.dirX * kACos;
      dZdY += comp.dirY * kACos;
    }
  }

  // Analytical local normal from cross(dP/dLocalX, dP/dLocalY)
  const localNormalRaw: Vec3 = {
    x: dYdX * dZdY - dZdX * dYdY,
    y: dZdX * dXdY - dXdX * dZdY,
    z: dXdX * dYdY - dYdX * dXdY,
  };
  const localNormal = normalize3(localNormalRaw);

  // Rotate local normal by water.yaw into world +Z up frame
  const cosYaw = Math.cos(water.yaw);
  const sinYaw = Math.sin(water.yaw);

  const worldNormal: Vec3 = {
    x: cosYaw * localNormal.x - sinYaw * localNormal.y,
    y: sinYaw * localNormal.x + cosYaw * localNormal.y,
    z: localNormal.z,
  };

  const displayPoint = waterLocalToWorld(
    water,
    localX + dispLocalX,
    localY + dispLocalY,
    water.surfaceElevationM + dispZ,
  );

  const displacement: Vec3 = {
    x: displayPoint.x - physicalPoint.x,
    y: displayPoint.y - physicalPoint.y,
    z: displayPoint.z - physicalPoint.z,
  };

  const effectiveMaxAmp = rawTotalAmp * ampScale;
  const crestFactor =
    effectiveMaxAmp > 1e-9 ? Math.max(-1, Math.min(1, dispZ / effectiveMaxAmp)) : 0;

  return {
    physicalPoint,
    displayPoint,
    displacement,
    normal: worldNormal,
    crestFactor,
  };
}

/**
 * Deterministic visual-only water wave renderer (`FL-04a`, `#298`).
 *
 * Responsibilities:
 * 1. Generate deterministic Gerstner or sine-superposition visual surface meshes & normals
 *    for any `NormalizedWaterBody` at display time `timeSec`.
 * 2. Project visual wave ribbons onto screen space using `WorkbenchViewport`'s +Z up camera.
 * 3. Surface the mandatory `"시각 전용: 파도"` model label and `"파도: 시각 전용(물리 수면은 평면)"`
 *    honesty notice whenever waves are enabled.
 * 4. Guarantee `affectsPhysics: false` and provide trajectory-hash invariance verification.
 */
export class WaterWaveRenderer {
  readonly enabled: boolean;
  readonly mode: WaveSynthesisMode;
  readonly components: readonly NormalizedWaveComponent[];
  readonly segmentsX: number;
  readonly segmentsY: number;
  readonly maxDepthAmplitudeFraction: number;
  /** Compile-time & runtime invariant: visual wave renderer never touches physics. */
  readonly affectsPhysics = false as const;
  readonly visualOnlyLabel = WATER_WAVE_VISUAL_ONLY_LABEL;

  constructor(config: WaterWaveRendererConfig = { enabled: true }) {
    this.enabled = Boolean(config.enabled);
    this.mode = config.mode ?? "gerstner";
    this.components = normalizeWaveComponents(config.components ?? DEFAULT_WAVE_COMPONENTS);
    this.segmentsX = clampInt(
      config.segmentsX,
      DEFAULT_WAVE_SEGMENTS_X,
      MIN_WAVE_SEGMENTS,
      MAX_WAVE_SEGMENTS,
    );
    this.segmentsY = clampInt(
      config.segmentsY,
      DEFAULT_WAVE_SEGMENTS_Y,
      MIN_WAVE_SEGMENTS,
      MAX_WAVE_SEGMENTS,
    );
    this.maxDepthAmplitudeFraction = clampFloat(
      config.maxDepthAmplitudeFraction,
      DEFAULT_MAX_DEPTH_AMPLITUDE_FRACTION,
      0,
      MAX_DEPTH_AMPLITUDE_FRACTION,
    );
  }

  /** Return `"파도: 시각 전용(물리 수면은 평면)"` when waves are enabled, otherwise `null`. */
  get honestyNotice(): typeof WATER_WAVE_HONESTY_NOTICE | null {
    return this.enabled ? WATER_WAVE_HONESTY_NOTICE : null;
  }

  /** Return a new immutable renderer instance with updated configuration. */
  withConfig(overrides: Partial<WaterWaveRendererConfig>): WaterWaveRenderer {
    return new WaterWaveRenderer({
      enabled: overrides.enabled ?? this.enabled,
      mode: overrides.mode ?? this.mode,
      components: overrides.components ?? this.components,
      segmentsX: overrides.segmentsX ?? this.segmentsX,
      segmentsY: overrides.segmentsY ?? this.segmentsY,
      maxDepthAmplitudeFraction:
        overrides.maxDepthAmplitudeFraction ?? this.maxDepthAmplitudeFraction,
    });
  }

  /** Sample visual-only displacement at one water-body local `(localX, localY)` coordinate. */
  sampleAt(
    water: NormalizedWaterBody,
    localX: number,
    localY: number,
    timeSec: number,
  ): WaterWaveSample {
    return evaluateVisualWaveSample(water, localX, localY, timeSec, {
      enabled: this.enabled,
      mode: this.mode,
      components: this.components,
      maxDepthAmplitudeFraction: this.maxDepthAmplitudeFraction,
    });
  }

  /**
   * Build the deterministic visual-only displaced triangle mesh over the water body's footprint.
   * When `this.enabled === false`, all vertices lie identically on the flat plane
   * `z = water.surfaceElevationM` with upward unit normal `(0, 0, 1)`.
   */
  buildMesh(water: NormalizedWaterBody, timeSec: number): WaterWaveMesh {
    if (!Number.isFinite(timeSec)) {
      throw new Error(`WaterWaveRenderer.buildMesh timeSec must be finite, got ${String(timeSec)}`);
    }

    const cols = this.segmentsX + 1;
    const rows = this.segmentsY + 1;
    const vertices: WaterWaveSample[] = new Array<WaterWaveSample>(cols * rows);
    const hl = water.lengthM * 0.5;
    const hw = water.widthM * 0.5;

    let maxVerticalDisplacementM = 0;

    for (let iy = 0; iy < rows; iy += 1) {
      const v = iy / this.segmentsY;
      const localY = -hw + v * water.widthM;
      for (let ix = 0; ix < cols; ix += 1) {
        const u = ix / this.segmentsX;
        const localX = -hl + u * water.lengthM;
        const sample = this.sampleAt(water, localX, localY, timeSec);
        vertices[iy * cols + ix] = sample;
        const absDz = Math.abs(sample.displacement.z);
        if (absDz > maxVerticalDisplacementM) {
          maxVerticalDisplacementM = absDz;
        }
      }
    }

    const indices: number[] = new Array<number>(this.segmentsX * this.segmentsY * 6);
    let ptr = 0;
    for (let iy = 0; iy < this.segmentsY; iy += 1) {
      for (let ix = 0; ix < this.segmentsX; ix += 1) {
        const i00 = iy * cols + ix;
        const i10 = i00 + 1;
        const i01 = i00 + cols;
        const i11 = i01 + 1;
        indices[ptr++] = i00;
        indices[ptr++] = i10;
        indices[ptr++] = i11;
        indices[ptr++] = i00;
        indices[ptr++] = i11;
        indices[ptr++] = i01;
      }
    }

    return {
      waterBodyId: water.id,
      liquidId: water.liquidId,
      mode: this.mode,
      wavesEnabled: this.enabled,
      affectsPhysics: false,
      visualOnlyLabel: this.visualOnlyLabel,
      honestyNotice: this.honestyNotice,
      physicalSurfaceElevationM: water.surfaceElevationM,
      timeSec,
      segmentsX: this.segmentsX,
      segmentsY: this.segmentsY,
      vertices,
      indices,
      maxVerticalDisplacementM,
      materialProvenance: PROCEDURAL_WATER_MATERIAL_PROVENANCE,
    };
  }

  /**
   * Project the visual-only wave mesh rows into screen-space SVG polylines for `WorkbenchViewport`.
   * Returns empty ribbons when `this.enabled === false`.
   */
  renderFrame(
    water: NormalizedWaterBody,
    camera: CameraState,
    viewport: ViewportSize,
    timeSec: number,
  ): WaterWaveRenderFrame {
    const mesh = this.buildMesh(water, timeSec);
    if (!this.enabled) {
      return {
        waterBodyId: water.id,
        wavesEnabled: false,
        affectsPhysics: false,
        visualOnlyLabel: this.visualOnlyLabel,
        honestyNotice: null,
        physicalSurfaceElevationM: water.surfaceElevationM,
        timeSec,
        ribbons: [],
        mesh,
      };
    }

    const cols = this.segmentsX + 1;
    const rows = this.segmentsY + 1;
    const ribbons: ProjectedWaveRibbon[] = [];

    // Emit interior horizontal wave ribbons (skipping outer boundary edges drawn by the flat surface polygon)
    for (let iy = 1; iy < rows - 1; iy += 1) {
      const points: ProjectedPoint[] = [];
      const segments: string[] = [];

      for (let ix = 0; ix < cols; ix += 1) {
        const sample = mesh.vertices[iy * cols + ix]!;
        const projected = projectWorldToScreen(sample.displayPoint, camera, viewport);
        if (!projected.visible) {
          points.length = 0;
          segments.length = 0;
          break;
        }
        points.push(projected);
        const cmd = ix === 0 ? "M" : "L";
        segments.push(`${cmd}${projected.x.toFixed(1)} ${projected.y.toFixed(1)}`);
      }

      if (segments.length >= 2) {
        ribbons.push({
          rowIndex: iy - 1,
          points,
          pathD: segments.join(" "),
        });
      }
    }

    return {
      waterBodyId: water.id,
      wavesEnabled: true,
      affectsPhysics: false,
      visualOnlyLabel: this.visualOnlyLabel,
      honestyNotice: this.honestyNotice,
      physicalSurfaceElevationM: water.surfaceElevationM,
      timeSec,
      ribbons,
      mesh,
    };
  }

  /**
   * Build the physical water payload handed to the simulation engine.
   * Intentionally strips all visual wave configuration so waves-on and waves-off runs receive
   * byte-identical physical inputs (FL-04a trajectory-hash invariance contract).
   */
  extractPhysicalWaterPayload(
    waterBodies: readonly NormalizedWaterBody[],
  ): readonly PhysicalWaterBodyPayload[] {
    return buildPhysicalWaterPayload(waterBodies, { enabled: this.enabled });
  }
}

/**
 * Verify FL-04a physics invariance by executing a caller-supplied deterministic trajectory runner
 * once with visual waves OFF and once with visual waves ON, checking that both the physical water
 * payload and the resulting trajectory hash are identical.
 */
export function verifyWaveTrajectoryInvariance(
  waterBodies: readonly NormalizedWaterBody[],
  runPhysicsTrajectoryHash: (physicalPayload: readonly PhysicalWaterBodyPayload[]) => string,
  rendererOn: WaterWaveRenderer = new WaterWaveRenderer({ enabled: true }),
  timeSec = 1.25,
): WavePhysicsInvarianceReport {
  const rendererOff = rendererOn.withConfig({ enabled: false });

  // Exercise visual mesh generation in both modes to prove rendering never mutates waterBodies.
  for (const wb of waterBodies) {
    rendererOff.buildMesh(wb, timeSec);
    rendererOn.buildMesh(wb, timeSec);
  }

  const payloadOff = rendererOff.extractPhysicalWaterPayload(waterBodies);
  const payloadOn = rendererOn.extractPhysicalWaterPayload(waterBodies);

  const wavesOffPhysicalPayloadJson = JSON.stringify(payloadOff);
  const wavesOnPhysicalPayloadJson = JSON.stringify(payloadOn);

  const wavesOffTrajectoryHash = runPhysicsTrajectoryHash(payloadOff);
  const wavesOnTrajectoryHash = runPhysicsTrajectoryHash(payloadOn);

  const invariant =
    wavesOffPhysicalPayloadJson === wavesOnPhysicalPayloadJson &&
    wavesOffTrajectoryHash === wavesOnTrajectoryHash;

  return {
    invariant,
    wavesOffTrajectoryHash,
    wavesOnTrajectoryHash,
    wavesOffPhysicalPayloadJson,
    wavesOnPhysicalPayloadJson,
  };
}

/**
 * Summarize measured frame durations [ms] into deterministic FPS metrics for FL-04a evidence.
 */
export function summarizeWaveFrameTimingsMs(timingsMs: readonly number[]): WaveFrameRateSummary {
  if (timingsMs.length === 0) {
    throw new Error("summarizeWaveFrameTimingsMs requires at least one frame timing sample");
  }
  let totalMs = 0;
  let maxFrameMs = 0;
  for (const dt of timingsMs) {
    if (!Number.isFinite(dt) || dt < 0) {
      throw new Error(`Frame timing must be finite and >= 0, got ${String(dt)}`);
    }
    totalMs += dt;
    if (dt > maxFrameMs) maxFrameMs = dt;
  }
  const meanFrameMs = totalMs / timingsMs.length;
  const estimatedFps = meanFrameMs > 0 ? MS_PER_SECOND / meanFrameMs : Number.POSITIVE_INFINITY;
  return {
    frameCount: timingsMs.length,
    totalMs,
    meanFrameMs,
    maxFrameMs,
    estimatedFps,
  };
}
