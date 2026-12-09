import type { Badge, BodyPose, Frame, Source } from "@kinetra/schemas";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import {
  CAMERA_COORDINATE_FRAME,
  clampCameraState,
  createDefaultCamera,
  DEFAULT_CAMERA_CONSTRAINTS,
  normalizeAngleRad,
  type CameraConstraints,
  type CameraState,
} from "../viewport/camera.ts";
import {
  aabbBoundingRadius,
  aabbCenter,
  add3,
  clamp,
  length3,
  rotateVec3ByQuat,
  scale3,
  sub3,
  ZERO_VEC3,
  type Aabb3,
  type Vec3,
} from "../viewport/math.ts";

/**
 * H-01a Camera Presets & Viewpoint Keyframe Transition Manager (Issue #189).
 *
 * Implements the four Halo / Studio camera preset modes (SC-08, Issue #189):
 * - `follow` (`추적`): follows a target body (or assembly centroid) while maintaining a
 *   configurable spherical offset, optional velocity/orientation heading alignment, and
 *   deterministic framing.
 * - `fixed` (`고정`): stationary world-space camera pose (target, distance, azimuth, elevation,
 *   FOV) that never moves with the assembly.
 * - `orbit` (`궤도`): continuously orbits around a target body or world anchor at a configured
 *   angular velocity (`orbitSpeedRadPerS` [rad/s]).
 * - `part_closeup` (`부품 근접`): tight framing locked onto a specific part/body with optional
 *   local-frame offset and bounding-box distance fit.
 *
 * Guarantees:
 * - V4 (보여줄 수 있는 결과): Camera evaluation is strictly read-only over recorded replay
 *   `Frame` / `BodyPose` trajectories. It NEVER mutates frames, body poses, timestamps, or
 *   trajectory hashes (`verifyTrajectoryUnchanged`).
 * - V5 (깨끗한 출처): Every built-in preset, user-saved preset, and keyframe carries an explicit
 *   V5 provenance record (`badge`: `"default"` | `"declared"`, `source`: `{ ref, ... }`).
 * - D7 (`docs/architecture/client-adapter.md`): Camera presets and keyframes are local
 *   client/Halo presentation state, serialized independently of the core `Project` document.
 * - G4 (`docs/architecture/client-adapter.md`): Right-handed +Z up SI coordinates (metres,
 *   radians, seconds).
 */

export { CAMERA_COORDINATE_FRAME };

/** Canonical H-01a camera preset kinds matching SC-08 (`추적`, `고정`, `궤도`, `부품 근접`). */
export const CAMERA_PRESET_KINDS = [
  "follow",
  "fixed",
  "orbit",
  "part_closeup",
] as const;

export type CameraPresetKind = (typeof CAMERA_PRESET_KINDS)[number];

/** Canonical Korean UI labels for the 4 camera preset kinds (SC-08 S9). */
export const CAMERA_PRESET_KIND_LABELS: Readonly<Record<CameraPresetKind, string>> = Object.freeze({
  follow: "추적",
  fixed: "고정",
  orbit: "궤도",
  part_closeup: "부품 근접",
});

/** Supported smooth transition easing curves between camera viewpoints / keyframes. */
export const CAMERA_EASING_KINDS = [
  "linear",
  "ease_in_out_cubic",
  "smoothstep",
  "smootherstep",
  "step",
] as const;

export type CameraEasingKind = (typeof CAMERA_EASING_KINDS)[number];

/** Honesty notice surfaced whenever camera presets or keyframes are edited (SC-08 S2, V4). */
export const CAMERA_V4_HONESTY_NOTICE = "카메라는 궤적을 바꾸지 않습니다" as const;

/** Serialization schema tag for saved `CameraPresets` state. */
export const CAMERA_PRESETS_SCHEMA_VERSION = 1 as const;

/** Default transition duration [s] when switching viewpoints or inserting keyframes. */
export const DEFAULT_TRANSITION_DURATION_S = 0.6;

/** Default orbit angular speed [rad/s] (~18 deg/s, 20 s per full revolution). */
export const DEFAULT_ORBIT_SPEED_RAD_PER_S = (2 * Math.PI) / 20;

/** Default closeup framing distance multiplier over bounding sphere radius. */
export const DEFAULT_CLOSEUP_PADDING = 1.45;

/** Provenance metadata attached to every preset and keyframe (V5). */
export interface CameraProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

/** Explicit camera framing parameters in SI units (metres, radians). */
export interface CameraFraming {
  readonly target: Vec3;
  readonly distanceM: number;
  readonly azimuthRad: number;
  readonly elevationRad: number;
  readonly fovYRad: number;
  readonly nearM: number;
  readonly farM: number;
}

/**
 * Named camera preset definition.
 *
 * - `follow`: tracks `targetBodyId` (or scene centroid when `null`) plus `targetOffsetM`.
 * - `fixed`: uses `framing` directly in world coordinates.
 * - `orbit`: orbits `targetBodyId` (or `framing.target` when `null`) at `orbitSpeedRadPerS` [rad/s].
 * - `part_closeup`: tracks `targetBodyId` (required for specific part; falls back to first body
 *   if absent at runtime) with optional local offset `localOffsetM` and `framingPadding`.
 */
export interface CameraPreset {
  readonly id: string;
  readonly name: string;
  readonly kind: CameraPresetKind;
  readonly builtIn: boolean;
  readonly framing: CameraFraming;
  /** Target body/instance id for `follow`, `orbit`, or `part_closeup` (`null` = assembly centroid or world target). */
  readonly targetBodyId: string | null;
  /** World-frame offset [m] added to tracked target position (`follow` / `orbit`). */
  readonly targetOffsetM: Vec3;
  /** Body-local offset [m] rotated by body orientation (`part_closeup` / `follow` when `alignToBodyHeading` is true). */
  readonly localOffsetM: Vec3;
  /** When true on `follow` / `part_closeup`, azimuth is measured relative to body forward (+X) heading. */
  readonly alignToBodyHeading: boolean;
  /** Angular speed [rad/s] around +Z for `orbit` presets (0 for non-orbit presets). */
  readonly orbitSpeedRadPerS: number;
  /** Padding multiplier when auto-fitting a part's bounding box in `part_closeup`. */
  readonly framingPadding: number;
  readonly provenance: CameraProvenance;
}

/** Input shape for creating or updating a named camera preset. */
export interface SaveCameraPresetInput {
  readonly id?: string;
  readonly name: string;
  readonly kind: CameraPresetKind;
  readonly framing: Partial<CameraFraming>;
  readonly targetBodyId?: string | null;
  readonly targetOffsetM?: Vec3;
  readonly localOffsetM?: Vec3;
  readonly alignToBodyHeading?: boolean;
  readonly orbitSpeedRadPerS?: number;
  readonly framingPadding?: number;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  readonly sourceRef?: string;
  readonly provenance?: CameraProvenance;
}

/**
 * Viewpoint transition keyframe on the replay timeline (SC-08 S9, Issue #189).
 *
 * At `simTimeS`, the camera has finished transitioning to `presetId`.
 * The transition from the previous keyframe's camera pose begins at
 * `max(prev.simTimeS, simTimeS - transitionDurationS)` and completes at `simTimeS`.
 */
export interface CameraKeyframe {
  readonly id: string;
  readonly simTimeS: number;
  readonly presetId: string;
  readonly transitionDurationS: number;
  readonly easing: CameraEasingKind;
  readonly provenance: CameraProvenance;
}

/** Input shape for adding a viewpoint transition keyframe. */
export interface AddCameraKeyframeInput {
  readonly id?: string;
  readonly simTimeS: number;
  readonly presetId: string;
  readonly transitionDurationS?: number;
  readonly easing?: CameraEasingKind;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  readonly sourceRef?: string;
  readonly provenance?: CameraProvenance;
}

/** Active imperative smooth transition between two viewpoints (interactive camera switch). */
export interface ActiveCameraTransition {
  readonly fromPresetId: string | null;
  readonly toPresetId: string;
  readonly fromState: CameraState;
  readonly startTimeS: number;
  readonly durationS: number;
  readonly easing: CameraEasingKind;
}

/** Read-only replay context supplied to camera evaluation. Never mutated (V4). */
export interface CameraEvaluationContext {
  /** Current simulation time [s] for orbit phase and keyframe evaluation. */
  readonly simTimeS: number;
  /** Optional recorded replay frame whose body poses are inspected read-only. */
  readonly frame?: Frame | null;
  /** Optional body poses keyed by body id (used when caller already indexed poses). */
  readonly posesByBody?: Readonly<Record<string, BodyPose>>;
  /** Optional per-body world bounding boxes [m] for `part_closeup` auto-fit. */
  readonly bodyBounds?: Readonly<Record<string, Aabb3>>;
  /** Optional aspect ratio (width / height) for `part_closeup` FOV distance fit (default 16/9). */
  readonly viewportAspect?: number;
}

/** Result of evaluating a camera preset or keyframe timeline at a given time. */
export interface EvaluatedCameraView {
  readonly state: CameraState;
  readonly activePresetId: string;
  readonly activePresetKind: CameraPresetKind;
  readonly transitioning: boolean;
  readonly fromPresetId: string | null;
  readonly transitionProgress: number;
  readonly resolvedTargetBodyId: string | null;
  readonly provenance: CameraProvenance;
}

/** Serializable snapshot for saving and restoring `CameraPresets` state. */
export interface CameraPresetsSnapshot {
  readonly version: typeof CAMERA_PRESETS_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly activePresetId: string;
  readonly presets: readonly CameraPreset[];
  readonly keyframes: readonly CameraKeyframe[];
}

/** V4 trajectory invariance audit result proving camera operations left replay data intact. */
export interface TrajectoryInvarianceCheck {
  readonly unchanged: boolean;
  readonly beforeHash: Sha256Digest;
  readonly afterHash: Sha256Digest;
  readonly frameCount: number;
  readonly notice: typeof CAMERA_V4_HONESTY_NOTICE;
}

/** Default V5 provenance for built-in camera presets (`badge: "default"`). */
function makeBuiltInProvenance(ref: string, locator: string): CameraProvenance {
  return Object.freeze({
    badge: "default",
    source: Object.freeze({
      ref,
      locator,
      url: null,
      license: null,
      declared_by: null,
      declared_at: null,
    }),
  });
}

/** Default V5 provenance for user-declared camera presets / keyframes (`badge: "declared"`). */
export function createDeclaredCameraProvenance(options: {
  readonly ref: string;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  readonly locator?: string | null;
}): CameraProvenance {
  const ref = options.ref.trim().length > 0 ? options.ref.trim() : "사용자 선언 카메라 프리셋";
  return Object.freeze({
    badge: "declared",
    source: Object.freeze({
      ref,
      locator: options.locator ?? null,
      url: null,
      license: null,
      declared_by: options.declaredBy ?? "studio-user",
      declared_at: options.declaredAt ?? null,
    }),
  });
}

const BUILTIN_REF = "Kinetra Studio H-01a built-in camera presets (SC-08, right-handed +Z up SI)";

/** Built-in preset IDs (stable identifiers referenced by Halo editor & keyframes). */
export const BUILTIN_PRESET_IDS = Object.freeze({
  follow: "preset-follow",
  fixed: "preset-fixed",
  orbit: "preset-orbit",
  partCloseup: "preset-part-closeup",
} as const);

function freezeVec3(v: Vec3): Vec3 {
  return Object.freeze({
    x: Number.isFinite(v.x) ? v.x : 0,
    y: Number.isFinite(v.y) ? v.y : 0,
    z: Number.isFinite(v.z) ? v.z : 0,
  });
}

function freezeFraming(
  partial: Partial<CameraFraming>,
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraFraming {
  const clamped = createDefaultCamera(partial, constraints);
  return Object.freeze({
    target: freezeVec3(clamped.target),
    distanceM: clamped.distanceM,
    azimuthRad: clamped.azimuthRad,
    elevationRad: clamped.elevationRad,
    fovYRad: clamped.fovYRad,
    nearM: clamped.nearM,
    farM: clamped.farM,
  });
}

/** Canonical four built-in H-01a presets (`추적`, `고정`, `궤도`, `부품 근접`). */
export const BUILTIN_CAMERA_PRESETS: readonly CameraPreset[] = Object.freeze([
  Object.freeze({
    id: BUILTIN_PRESET_IDS.follow,
    name: CAMERA_PRESET_KIND_LABELS.follow,
    kind: "follow" as const,
    builtIn: true,
    framing: freezeFraming({
      target: { x: 0, y: 0, z: 0.35 },
      distanceM: 3.2,
      azimuthRad: -Math.PI * 0.25,
      elevationRad: (22 * Math.PI) / 180,
      fovYRad: (45 * Math.PI) / 180,
    }),
    targetBodyId: null,
    targetOffsetM: freezeVec3({ x: 0, y: 0, z: 0.15 }),
    localOffsetM: ZERO_VEC3,
    alignToBodyHeading: false,
    orbitSpeedRadPerS: 0,
    framingPadding: DEFAULT_CLOSEUP_PADDING,
    provenance: makeBuiltInProvenance(BUILTIN_REF, "preset:follow"),
  }),
  Object.freeze({
    id: BUILTIN_PRESET_IDS.fixed,
    name: CAMERA_PRESET_KIND_LABELS.fixed,
    kind: "fixed" as const,
    builtIn: true,
    framing: freezeFraming({
      target: { x: 0, y: 0, z: 0.3 },
      distanceM: 4.5,
      azimuthRad: -Math.PI * 0.25,
      elevationRad: (26 * Math.PI) / 180,
      fovYRad: (45 * Math.PI) / 180,
    }),
    targetBodyId: null,
    targetOffsetM: ZERO_VEC3,
    localOffsetM: ZERO_VEC3,
    alignToBodyHeading: false,
    orbitSpeedRadPerS: 0,
    framingPadding: DEFAULT_CLOSEUP_PADDING,
    provenance: makeBuiltInProvenance(BUILTIN_REF, "preset:fixed"),
  }),
  Object.freeze({
    id: BUILTIN_PRESET_IDS.orbit,
    name: CAMERA_PRESET_KIND_LABELS.orbit,
    kind: "orbit" as const,
    builtIn: true,
    framing: freezeFraming({
      target: { x: 0, y: 0, z: 0.35 },
      distanceM: 3.5,
      azimuthRad: -Math.PI * 0.25,
      elevationRad: (28 * Math.PI) / 180,
      fovYRad: (45 * Math.PI) / 180,
    }),
    targetBodyId: null,
    targetOffsetM: ZERO_VEC3,
    localOffsetM: ZERO_VEC3,
    alignToBodyHeading: false,
    orbitSpeedRadPerS: DEFAULT_ORBIT_SPEED_RAD_PER_S,
    framingPadding: DEFAULT_CLOSEUP_PADDING,
    provenance: makeBuiltInProvenance(BUILTIN_REF, "preset:orbit"),
  }),
  Object.freeze({
    id: BUILTIN_PRESET_IDS.partCloseup,
    name: CAMERA_PRESET_KIND_LABELS.part_closeup,
    kind: "part_closeup" as const,
    builtIn: true,
    framing: freezeFraming({
      target: { x: 0, y: 0, z: 0.2 },
      distanceM: 0.9,
      azimuthRad: -Math.PI * 0.2,
      elevationRad: (18 * Math.PI) / 180,
      fovYRad: (38 * Math.PI) / 180,
    }),
    targetBodyId: null,
    targetOffsetM: ZERO_VEC3,
    localOffsetM: ZERO_VEC3,
    alignToBodyHeading: true,
    orbitSpeedRadPerS: 0,
    framingPadding: DEFAULT_CLOSEUP_PADDING,
    provenance: makeBuiltInProvenance(BUILTIN_REF, "preset:part_closeup"),
  }),
]);

/** Pure easing function mapping normalized progress `t ∈ [0, 1]` to eased progress `∈ [0, 1]`. */
export function applyCameraEasing(t: number, easing: CameraEasingKind): number {
  const u = clamp(Number.isFinite(t) ? t : 0, 0, 1);
  switch (easing) {
    case "linear":
      return u;
    case "step":
      return u >= 1 ? 1 : 0;
    case "smoothstep":
      return u * u * (3 - 2 * u);
    case "smootherstep":
      return u * u * u * (u * (u * 6 - 15) + 10);
    case "ease_in_out_cubic":
      return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
  }
}

/**
 * Shortest-arc angular interpolation between two angles [rad], wrapped to `[-π, π)`.
 */
export function lerpAngleRad(fromRad: number, toRad: number, alpha: number): number {
  const a = normalizeAngleRad(fromRad);
  const b = normalizeAngleRad(toRad);
  const delta = normalizeAngleRad(b - a);
  return normalizeAngleRad(a + delta * alpha);
}

/**
 * Smoothly interpolate between two `CameraState` poses using shortest-arc azimuth blending,
 * logarithmic distance blending for perceptual zoom speed, and clamped constraints.
 */
export function interpolateCameraStates(
  from: CameraState,
  to: CameraState,
  t: number,
  easing: CameraEasingKind = "ease_in_out_cubic",
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): CameraState {
  const alpha = applyCameraEasing(t, easing);
  if (alpha <= 0) return clampCameraState(from, constraints);
  if (alpha >= 1) return clampCameraState(to, constraints);

  const lerp = (a: number, b: number): number => a + (b - a) * alpha;

  // Logarithmic distance interpolation yields constant perceived zoom rate across large scales.
  const safeFromDist = Math.max(constraints.minDistanceM, from.distanceM);
  const safeToDist = Math.max(constraints.minDistanceM, to.distanceM);
  const distanceM = Math.exp(lerp(Math.log(safeFromDist), Math.log(safeToDist)));

  return clampCameraState(
    {
      target: {
        x: lerp(from.target.x, to.target.x),
        y: lerp(from.target.y, to.target.y),
        z: lerp(from.target.z, to.target.z),
      },
      distanceM,
      azimuthRad: lerpAngleRad(from.azimuthRad, to.azimuthRad, alpha),
      elevationRad: lerp(from.elevationRad, to.elevationRad),
      fovYRad: lerp(from.fovYRad, to.fovYRad),
      nearM: lerp(from.nearM, to.nearM),
      farM: lerp(from.farM, to.farM),
    },
    constraints,
  );
}

/** Compute canonical SHA-256 hash of a replay frame sequence for V4 invariance checks. */
export function computeTrajectoryHash(frames: readonly Frame[]): Sha256Digest {
  return hashJson(frames);
}

/**
 * Verify V4 invariant: camera preset/keyframe evaluation did not alter a recorded trajectory.
 */
export function verifyTrajectoryUnchanged(
  beforeHash: Sha256Digest,
  framesAfter: readonly Frame[],
): TrajectoryInvarianceCheck {
  const afterHash = computeTrajectoryHash(framesAfter);
  return {
    unchanged: beforeHash === afterHash,
    beforeHash,
    afterHash,
    frameCount: framesAfter.length,
    notice: CAMERA_V4_HONESTY_NOTICE,
  };
}

function collectPoses(context: CameraEvaluationContext): readonly BodyPose[] {
  if (context.frame && context.frame.poses.length > 0) {
    return context.frame.poses;
  }
  if (context.posesByBody) {
    return Object.values(context.posesByBody);
  }
  return [];
}

function findBodyPose(
  bodyId: string | null,
  context: CameraEvaluationContext,
): BodyPose | null {
  if (!bodyId) return null;
  if (context.posesByBody && context.posesByBody[bodyId]) {
    return context.posesByBody[bodyId] ?? null;
  }
  if (context.frame) {
    for (const pose of context.frame.poses) {
      if (pose.body === bodyId) return pose;
    }
  }
  return null;
}

function computePosesCentroid(poses: readonly BodyPose[]): Vec3 | null {
  if (poses.length === 0) return null;
  let sx = 0;
  let sy = 0;
  let sz = 0;
  for (const pose of poses) {
    sx += pose.position.x;
    sy += pose.position.y;
    sz += pose.position.z;
  }
  const inv = 1 / poses.length;
  return { x: sx * inv, y: sy * inv, z: sz * inv };
}

/** Extract heading azimuth [rad] in XY plane from a body's orientation quaternion (+X forward). */
function bodyHeadingAzimuthRad(pose: BodyPose): number {
  const forwardWorld = rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, pose.orientation);
  const xyLen = Math.hypot(forwardWorld.x, forwardWorld.y);
  if (xyLen <= 1e-9) return 0;
  return Math.atan2(forwardWorld.y, forwardWorld.x);
}

/**
 * Resolve a single `CameraPreset` into a concrete `CameraState` at `context.simTimeS`,
 * strictly reading (never mutating) `context.frame` / `context.posesByBody`.
 */
export function evaluateCameraPreset(
  preset: CameraPreset,
  context: CameraEvaluationContext,
  constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
): { readonly state: CameraState; readonly resolvedTargetBodyId: string | null } {
  const simTimeS = Number.isFinite(context.simTimeS) ? context.simTimeS : 0;
  const base = preset.framing;

  if (preset.kind === "fixed") {
    return {
      state: clampCameraState(
        {
          target: { ...base.target },
          distanceM: base.distanceM,
          azimuthRad: base.azimuthRad,
          elevationRad: base.elevationRad,
          fovYRad: base.fovYRad,
          nearM: base.nearM,
          farM: base.farM,
        },
        constraints,
      ),
      resolvedTargetBodyId: null,
    };
  }

  const allPoses = collectPoses(context);
  const explicitPose = findBodyPose(preset.targetBodyId, context);

  if (preset.kind === "follow") {
    const pose = explicitPose;
    const baseTarget: Vec3 = pose
      ? { x: pose.position.x, y: pose.position.y, z: pose.position.z }
      : (computePosesCentroid(allPoses) ?? base.target);

    const rotatedLocal =
      pose && length3(preset.localOffsetM) > 0
        ? rotateVec3ByQuat(preset.localOffsetM, pose.orientation)
        : preset.localOffsetM;

    const target = add3(add3(baseTarget, preset.targetOffsetM), rotatedLocal);
    const headingOffset =
      preset.alignToBodyHeading && pose ? bodyHeadingAzimuthRad(pose) : 0;

    return {
      state: clampCameraState(
        {
          target,
          distanceM: base.distanceM,
          azimuthRad: base.azimuthRad + headingOffset,
          elevationRad: base.elevationRad,
          fovYRad: base.fovYRad,
          nearM: base.nearM,
          farM: base.farM,
        },
        constraints,
      ),
      resolvedTargetBodyId: pose ? pose.body : null,
    };
  }

  if (preset.kind === "orbit") {
    const pose = explicitPose;
    const anchor: Vec3 = pose
      ? { x: pose.position.x, y: pose.position.y, z: pose.position.z }
      : (computePosesCentroid(allPoses) ?? base.target);
    const target = add3(anchor, preset.targetOffsetM);
    const orbitDelta = preset.orbitSpeedRadPerS * simTimeS;

    return {
      state: clampCameraState(
        {
          target,
          distanceM: base.distanceM,
          azimuthRad: base.azimuthRad + orbitDelta,
          elevationRad: base.elevationRad,
          fovYRad: base.fovYRad,
          nearM: base.nearM,
          farM: base.farM,
        },
        constraints,
      ),
      resolvedTargetBodyId: pose ? pose.body : null,
    };
  }

  // `part_closeup`: focus tightly on the specified part/body (or first body if targetBodyId is null).
  const targetPose = explicitPose ?? (preset.targetBodyId === null ? (allPoses[0] ?? null) : null);
  const resolvedId = targetPose ? targetPose.body : preset.targetBodyId;
  const bounds = resolvedId && context.bodyBounds ? context.bodyBounds[resolvedId] : undefined;

  let target: Vec3;
  if (bounds) {
    target = add3(aabbCenter(bounds), preset.targetOffsetM);
  } else if (targetPose) {
    const worldLocalOffset =
      length3(preset.localOffsetM) > 0
        ? rotateVec3ByQuat(preset.localOffsetM, targetPose.orientation)
        : ZERO_VEC3;
    target = add3(
      add3(
        { x: targetPose.position.x, y: targetPose.position.y, z: targetPose.position.z },
        worldLocalOffset,
      ),
      preset.targetOffsetM,
    );
  } else {
    target = add3(base.target, preset.targetOffsetM);
  }

  let distanceM = base.distanceM;
  if (bounds) {
    const radius = Math.max(aabbBoundingRadius(bounds), 0.05);
    const aspect =
      context.viewportAspect && Number.isFinite(context.viewportAspect) && context.viewportAspect > 0
        ? Math.max(context.viewportAspect, 0.25)
        : 16 / 9;
    const halfFovY = base.fovYRad * 0.5;
    const halfFovX = Math.atan(Math.tan(halfFovY) * aspect);
    const limitingHalfFov = Math.min(halfFovY, halfFovX);
    const padding =
      Number.isFinite(preset.framingPadding) && preset.framingPadding > 0
        ? preset.framingPadding
        : DEFAULT_CLOSEUP_PADDING;
    distanceM = (radius * padding) / Math.sin(limitingHalfFov);
  }

  const headingOffset =
    preset.alignToBodyHeading && targetPose ? bodyHeadingAzimuthRad(targetPose) : 0;

  return {
    state: clampCameraState(
      {
        target,
        distanceM,
        azimuthRad: base.azimuthRad + headingOffset,
        elevationRad: base.elevationRad,
        fovYRad: base.fovYRad,
        nearM: base.nearM,
        farM: base.farM,
      },
      constraints,
    ),
    resolvedTargetBodyId: targetPose ? targetPose.body : null,
  };
}

function validateProvenance(provenance: CameraProvenance): CameraProvenance {
  const validBadges: readonly Badge[] = ["sim", "cite", "default", "declared", "estimate"];
  if (!validBadges.includes(provenance.badge)) {
    throw new Error(`Invalid V5 provenance badge: ${String(provenance.badge)}`);
  }
  if (!provenance.source || typeof provenance.source.ref !== "string" || provenance.source.ref.trim().length === 0) {
    throw new Error("V5 provenance requires a non-empty source.ref");
  }
  return Object.freeze({
    badge: provenance.badge,
    source: Object.freeze({
      ref: provenance.source.ref.trim(),
      locator: provenance.source.locator ?? null,
      url: provenance.source.url ?? null,
      license: provenance.source.license ?? null,
      declared_by: provenance.source.declared_by ?? null,
      declared_at: provenance.source.declared_at ?? null,
    }),
  });
}

function sanitizeIdSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 48) : "view";
}

function validatePresetKind(kind: CameraPresetKind): void {
  if (!CAMERA_PRESET_KINDS.includes(kind)) {
    throw new Error(`Unsupported camera preset kind: ${String(kind)}`);
  }
}

function validateEasing(easing: CameraEasingKind): void {
  if (!CAMERA_EASING_KINDS.includes(easing)) {
    throw new Error(`Unsupported camera easing kind: ${String(easing)}`);
  }
}

export interface CameraPresetsOptions {
  readonly constraints?: CameraConstraints;
  readonly initialPresets?: readonly CameraPreset[];
  readonly initialActivePresetId?: string;
  readonly initialKeyframes?: readonly CameraKeyframe[];
}

/**
 * Stateful Camera Presets & Viewpoint Keyframe Manager (`H-01a`, Issue #189).
 *
 * Manages:
 * - Built-in presets (`follow`, `fixed`, `orbit`, `part_closeup`) + custom named viewpoints.
 * - Save/restore of arbitrary camera states as named presets with V5 provenance.
 * - Smooth interactive transitions between viewpoints (`selectPreset` + `evaluateTransition`).
 * - Timeline viewpoint transition keyframes (`addKeyframe` / `removeKeyframe` / `evaluateAtTime`).
 * - Deterministic JSON snapshot export/import (`toSnapshot` / `CameraPresets.fromSnapshot`).
 *
 * Strictly read-only with respect to physics trajectories and `Project` documents (V4 / D7).
 */
export class CameraPresets {
  readonly constraints: CameraConstraints;
  private readonly presetsById = new Map<string, CameraPreset>();
  private keyframesList: CameraKeyframe[] = [];
  private activeId: string;
  private activeTransition: ActiveCameraTransition | null = null;
  private nextCustomCounter = 1;
  private nextKeyframeCounter = 1;

  constructor(options: CameraPresetsOptions = {}) {
    this.constraints = options.constraints ?? DEFAULT_CAMERA_CONSTRAINTS;

    const seeds = options.initialPresets ?? BUILTIN_CAMERA_PRESETS;
    if (seeds.length === 0) {
      throw new Error("CameraPresets requires at least one preset");
    }
    for (const preset of seeds) {
      validatePresetKind(preset.kind);
      const normalized = this.freezePreset(preset);
      this.presetsById.set(normalized.id, normalized);
    }

    const defaultActive = options.initialActivePresetId ?? seeds[0]!.id;
    if (!this.presetsById.has(defaultActive)) {
      throw new Error(`Initial active preset not found: ${defaultActive}`);
    }
    this.activeId = defaultActive;

    if (options.initialKeyframes) {
      for (const kf of options.initialKeyframes) {
        this.addKeyframe({
          id: kf.id,
          simTimeS: kf.simTimeS,
          presetId: kf.presetId,
          transitionDurationS: kf.transitionDurationS,
          easing: kf.easing,
          provenance: kf.provenance,
        });
      }
    }
  }

  /** Restore a `CameraPresets` manager from a previously exported snapshot. */
  static fromSnapshot(
    snapshot: CameraPresetsSnapshot,
    constraints: CameraConstraints = DEFAULT_CAMERA_CONSTRAINTS,
  ): CameraPresets {
    if (snapshot.version !== CAMERA_PRESETS_SCHEMA_VERSION) {
      throw new Error(`Unsupported CameraPresets snapshot version: ${String(snapshot.version)}`);
    }
    if (snapshot.coordinateFrame !== CAMERA_COORDINATE_FRAME) {
      throw new Error(`Incompatible camera coordinate frame: ${String(snapshot.coordinateFrame)}`);
    }
    return new CameraPresets({
      constraints,
      initialPresets: snapshot.presets,
      initialActivePresetId: snapshot.activePresetId,
      initialKeyframes: snapshot.keyframes,
    });
  }

  /** Export a deep-frozen serializable snapshot of all presets, active selection, and keyframes. */
  toSnapshot(): CameraPresetsSnapshot {
    return Object.freeze({
      version: CAMERA_PRESETS_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      activePresetId: this.activeId,
      presets: Object.freeze(this.listPresets()),
      keyframes: Object.freeze(this.listKeyframes()),
    });
  }

  /** List all presets (built-in and user-saved) in registration order. */
  listPresets(): readonly CameraPreset[] {
    return Array.from(this.presetsById.values());
  }

  /** List presets filtered by one of the four H-01a kinds. */
  listPresetsByKind(kind: CameraPresetKind): readonly CameraPreset[] {
    validatePresetKind(kind);
    return this.listPresets().filter((preset) => preset.kind === kind);
  }

  /** Look up a preset by id. */
  getPreset(id: string): CameraPreset | undefined {
    return this.presetsById.get(id);
  }

  /** Look up a preset by exact display name (case-sensitive). */
  findPresetByName(name: string): CameraPreset | undefined {
    const trimmed = name.trim();
    for (const preset of this.presetsById.values()) {
      if (preset.name === trimmed) return preset;
    }
    return undefined;
  }

  /** Currently selected preset ID. */
  getActivePresetId(): string {
    return this.activeId;
  }

  /** Currently selected preset object. */
  getActivePreset(): CameraPreset {
    return this.presetsById.get(this.activeId)!;
  }

  /** Active interactive transition metadata, or `null` when settled. */
  getActiveTransition(): ActiveCameraTransition | null {
    return this.activeTransition;
  }

  /**
   * Save a new named viewpoint preset or update an existing non-built-in preset.
   *
   * Built-in presets (`builtIn: true`) cannot be overwritten in-place; saving under a new id
   * creates a `declared` preset preserving V5 provenance distinction (`기본값` vs `사용자 선언`).
   */
  savePreset(input: SaveCameraPresetInput): CameraPreset {
    validatePresetKind(input.kind);
    const trimmedName = input.name.trim();
    if (trimmedName.length === 0) {
      throw new Error("Camera preset name must be non-empty");
    }

    const id = input.id?.trim() || this.generatePresetId(trimmedName);
    const existing = this.presetsById.get(id);
    if (existing?.builtIn) {
      throw new Error(`Cannot overwrite built-in camera preset: ${id}`);
    }

    const provenance = input.provenance
      ? validateProvenance(input.provenance)
      : createDeclaredCameraProvenance({
          ref: input.sourceRef ?? `사용자 선언 카메라 프리셋: ${trimmedName}`,
          declaredBy: input.declaredBy ?? "studio-user",
          declaredAt: input.declaredAt ?? null,
          locator: `preset:${id}`,
        });

    const orbitSpeedRadPerS =
      input.kind === "orbit"
        ? Number.isFinite(input.orbitSpeedRadPerS)
          ? input.orbitSpeedRadPerS!
          : DEFAULT_ORBIT_SPEED_RAD_PER_S
        : 0;

    const framingPadding =
      input.framingPadding !== undefined && Number.isFinite(input.framingPadding) && input.framingPadding > 0
        ? input.framingPadding
        : DEFAULT_CLOSEUP_PADDING;

    const preset = this.freezePreset({
      id,
      name: trimmedName,
      kind: input.kind,
      builtIn: false,
      framing: freezeFraming(input.framing, this.constraints),
      targetBodyId: input.targetBodyId ?? null,
      targetOffsetM: freezeVec3(input.targetOffsetM ?? ZERO_VEC3),
      localOffsetM: freezeVec3(input.localOffsetM ?? ZERO_VEC3),
      alignToBodyHeading: Boolean(input.alignToBodyHeading),
      orbitSpeedRadPerS,
      framingPadding,
      provenance,
    });

    this.presetsById.set(preset.id, preset);
    return preset;
  }

  /**
   * Convenience helper: capture an arbitrary live `CameraState` as a named `fixed` viewpoint
   * (or any specified preset kind) with explicit `declared` V5 provenance.
   */
  saveViewpointFromState(
    name: string,
    state: CameraState,
    options: {
      readonly id?: string;
      readonly kind?: CameraPresetKind;
      readonly targetBodyId?: string | null;
      readonly orbitSpeedRadPerS?: number;
      readonly declaredBy?: string | null;
      readonly declaredAt?: string | null;
    } = {},
  ): CameraPreset {
    return this.savePreset({
      id: options.id,
      name,
      kind: options.kind ?? "fixed",
      framing: {
        target: state.target,
        distanceM: state.distanceM,
        azimuthRad: state.azimuthRad,
        elevationRad: state.elevationRad,
        fovYRad: state.fovYRad,
        nearM: state.nearM,
        farM: state.farM,
      },
      targetBodyId: options.targetBodyId ?? null,
      orbitSpeedRadPerS: options.orbitSpeedRadPerS,
      declaredBy: options.declaredBy,
      declaredAt: options.declaredAt,
    });
  }

  /**
   * Delete a user-saved preset. Built-in presets and presets referenced by keyframes cannot
   * be silently deleted (removes keyframes only when `cascadeKeyframes` is explicitly true).
   */
  deletePreset(id: string, options: { readonly cascadeKeyframes?: boolean } = {}): boolean {
    const existing = this.presetsById.get(id);
    if (!existing) return false;
    if (existing.builtIn) {
      throw new Error(`Cannot delete built-in camera preset: ${id}`);
    }

    const referencing = this.keyframesList.filter((kf) => kf.presetId === id);
    if (referencing.length > 0 && !options.cascadeKeyframes) {
      throw new Error(
        `Cannot delete camera preset "${id}": referenced by ${referencing.length} keyframe(s)`,
      );
    }
    if (options.cascadeKeyframes && referencing.length > 0) {
      this.keyframesList = this.keyframesList.filter((kf) => kf.presetId !== id);
    }

    this.presetsById.delete(id);
    if (this.activeId === id) {
      const fallback = this.presetsById.keys().next().value;
      if (fallback) {
        this.activeId = fallback;
      }
      this.activeTransition = null;
    }
    return true;
  }

  /**
   * Restore/select a preset by id, optionally initiating a smooth transition from the current
   * camera pose `fromState` starting at `startTimeS`.
   */
  selectPreset(
    presetId: string,
    options: {
      readonly fromState?: CameraState;
      readonly startTimeS?: number;
      readonly transitionDurationS?: number;
      readonly easing?: CameraEasingKind;
    } = {},
  ): CameraPreset {
    const preset = this.presetsById.get(presetId);
    if (!preset) {
      throw new Error(`Unknown camera preset: ${presetId}`);
    }
    const previousId = this.activeId;
    this.activeId = preset.id;

    const durationS = options.transitionDurationS ?? 0;
    const easing = options.easing ?? "ease_in_out_cubic";
    validateEasing(easing);

    if (options.fromState && Number.isFinite(durationS) && durationS > 0) {
      this.activeTransition = Object.freeze({
        fromPresetId: previousId,
        toPresetId: preset.id,
        fromState: clampCameraState(options.fromState, this.constraints),
        startTimeS: Number.isFinite(options.startTimeS) ? options.startTimeS! : 0,
        durationS,
        easing,
      });
    } else {
      this.activeTransition = null;
    }

    return preset;
  }

  /** Immediately restore a named preset's `CameraState` without starting a transition. */
  restorePreset(presetId: string, context: CameraEvaluationContext = { simTimeS: 0 }): EvaluatedCameraView {
    const preset = this.selectPreset(presetId);
    const { state, resolvedTargetBodyId } = evaluateCameraPreset(preset, context, this.constraints);
    return {
      state,
      activePresetId: preset.id,
      activePresetKind: preset.kind,
      transitioning: false,
      fromPresetId: null,
      transitionProgress: 1,
      resolvedTargetBodyId,
      provenance: preset.provenance,
    };
  }

  /** Cancel any in-progress interactive transition, snapping to the active preset. */
  cancelTransition(): void {
    this.activeTransition = null;
  }

  /**
   * Evaluate the currently selected preset at `context`, smoothly blending any active
   * interactive transition initiated via `selectPreset(..., { fromState, transitionDurationS })`.
   */
  evaluateActive(context: CameraEvaluationContext, wallOrSimTimeS?: number): EvaluatedCameraView {
    const preset = this.getActivePreset();
    const { state: targetState, resolvedTargetBodyId } = evaluateCameraPreset(
      preset,
      context,
      this.constraints,
    );

    const transition = this.activeTransition;
    if (!transition || transition.toPresetId !== preset.id) {
      return {
        state: targetState,
        activePresetId: preset.id,
        activePresetKind: preset.kind,
        transitioning: false,
        fromPresetId: null,
        transitionProgress: 1,
        resolvedTargetBodyId,
        provenance: preset.provenance,
      };
    }

    const nowS = wallOrSimTimeS ?? context.simTimeS;
    const elapsedS = nowS - transition.startTimeS;
    if (!Number.isFinite(elapsedS) || elapsedS >= transition.durationS) {
      this.activeTransition = null;
      return {
        state: targetState,
        activePresetId: preset.id,
        activePresetKind: preset.kind,
        transitioning: false,
        fromPresetId: null,
        transitionProgress: 1,
        resolvedTargetBodyId,
        provenance: preset.provenance,
      };
    }

    const rawT = clamp(elapsedS / transition.durationS, 0, 1);
    const blended = interpolateCameraStates(
      transition.fromState,
      targetState,
      rawT,
      transition.easing,
      this.constraints,
    );
    return {
      state: blended,
      activePresetId: preset.id,
      activePresetKind: preset.kind,
      transitioning: true,
      fromPresetId: transition.fromPresetId,
      transitionProgress: rawT,
      resolvedTargetBodyId,
      provenance: preset.provenance,
    };
  }

  // -------------------------------------------------------------------------
  // Viewpoint Transition Keyframes (SC-08 S9, Issue #189)
  // -------------------------------------------------------------------------

  /** Return all keyframes sorted in ascending `simTimeS` order. */
  listKeyframes(): readonly CameraKeyframe[] {
    return [...this.keyframesList];
  }

  /** Look up a keyframe by id. */
  getKeyframe(id: string): CameraKeyframe | undefined {
    return this.keyframesList.find((kf) => kf.id === id);
  }

  /**
   * Add or update a viewpoint transition keyframe on the replay timeline.
   *
   * - `simTimeS` must be finite and `>= 0`.
   * - `transitionDurationS` must be finite and `>= 0` (0 = instant cut).
   * - `presetId` must reference an existing preset.
   * - If a keyframe already exists at the exact same `simTimeS` (within 1e-9 s) with a different id,
   *   it is rejected to prevent ambiguous cuts.
   */
  addKeyframe(input: AddCameraKeyframeInput): CameraKeyframe {
    if (!Number.isFinite(input.simTimeS) || input.simTimeS < 0) {
      throw new Error(`Keyframe simTimeS must be finite and >= 0, got: ${String(input.simTimeS)}`);
    }
    if (!this.presetsById.has(input.presetId)) {
      throw new Error(`Keyframe references unknown camera preset: ${input.presetId}`);
    }
    const durationS = input.transitionDurationS ?? DEFAULT_TRANSITION_DURATION_S;
    if (!Number.isFinite(durationS) || durationS < 0) {
      throw new Error(
        `Keyframe transitionDurationS must be finite and >= 0, got: ${String(durationS)}`,
      );
    }
    const easing = input.easing ?? "ease_in_out_cubic";
    validateEasing(easing);

    const id = input.id?.trim() || this.generateKeyframeId();
    const conflict = this.keyframesList.find(
      (kf) => kf.id !== id && Math.abs(kf.simTimeS - input.simTimeS) <= 1e-9,
    );
    if (conflict) {
      throw new Error(
        `Duplicate camera keyframe at simTimeS=${input.simTimeS} (conflicts with ${conflict.id})`,
      );
    }

    const provenance = input.provenance
      ? validateProvenance(input.provenance)
      : createDeclaredCameraProvenance({
          ref: input.sourceRef ?? `사용자 선언 시점 전환 키프레임 (${input.simTimeS.toFixed(2)} s)`,
          declaredBy: input.declaredBy ?? "studio-user",
          declaredAt: input.declaredAt ?? null,
          locator: `keyframe:${id}`,
        });

    const keyframe: CameraKeyframe = Object.freeze({
      id,
      simTimeS: input.simTimeS,
      presetId: input.presetId,
      transitionDurationS: durationS,
      easing,
      provenance,
    });

    this.keyframesList = [
      ...this.keyframesList.filter((kf) => kf.id !== id),
      keyframe,
    ].sort((a, b) => a.simTimeS - b.simTimeS);

    return keyframe;
  }

  /** Remove a viewpoint keyframe by id. */
  removeKeyframe(id: string): boolean {
    const before = this.keyframesList.length;
    this.keyframesList = this.keyframesList.filter((kf) => kf.id !== id);
    return this.keyframesList.length !== before;
  }

  /** Remove all viewpoint keyframes. */
  clearKeyframes(): void {
    this.keyframesList = [];
  }

  /**
   * Deterministically evaluate the camera state at `context.simTimeS` across the keyframe track.
   *
   * - If no keyframes are defined, evaluates the active preset directly.
   * - For `t <= first.simTimeS`, evaluates `first.presetId`.
   * - For `t >= last.simTimeS`, evaluates `last.presetId`.
   * - Between adjacent keyframes `prev` and `next`:
   *   - Transition window is `[transitionStart, next.simTimeS]` where
   *     `transitionStart = max(prev.simTimeS, next.simTimeS - next.transitionDurationS)`.
   *   - Before `transitionStart`, holds `prev.presetId`.
   *   - Inside `[transitionStart, next.simTimeS]`, smoothly interpolates between live evaluations
   *     of `prev.presetId` and `next.presetId` at `context` using `next.easing`.
   *
   * Because evaluation is a pure function of `(presets, keyframes, context)`, scrubbing forward,
   * backward, or jumping to any frame always yields the exact same camera pose (deterministic
   * for H-01b frame capture and V4 replay).
   */
  evaluateAtTime(context: CameraEvaluationContext): EvaluatedCameraView {
    const kfs = this.keyframesList;
    if (kfs.length === 0) {
      return this.evaluateActive(context);
    }

    const t = Number.isFinite(context.simTimeS) ? context.simTimeS : 0;
    const first = kfs[0]!;
    if (t <= first.simTimeS || kfs.length === 1) {
      const preset = this.presetsById.get(first.presetId)!;
      const evaluated = evaluateCameraPreset(preset, context, this.constraints);
      return {
        state: evaluated.state,
        activePresetId: preset.id,
        activePresetKind: preset.kind,
        transitioning: false,
        fromPresetId: null,
        transitionProgress: 1,
        resolvedTargetBodyId: evaluated.resolvedTargetBodyId,
        provenance: first.provenance,
      };
    }

    const last = kfs[kfs.length - 1]!;
    if (t >= last.simTimeS) {
      const preset = this.presetsById.get(last.presetId)!;
      const evaluated = evaluateCameraPreset(preset, context, this.constraints);
      return {
        state: evaluated.state,
        activePresetId: preset.id,
        activePresetKind: preset.kind,
        transitioning: false,
        fromPresetId: null,
        transitionProgress: 1,
        resolvedTargetBodyId: evaluated.resolvedTargetBodyId,
        provenance: last.provenance,
      };
    }

    // Locate interval [prev, next] such that prev.simTimeS <= t < next.simTimeS.
    let prev = first;
    let next = kfs[1]!;
    for (let i = 1; i < kfs.length; i += 1) {
      const candidate = kfs[i]!;
      if (t < candidate.simTimeS) {
        prev = kfs[i - 1]!;
        next = candidate;
        break;
      }
    }

    const prevPreset = this.presetsById.get(prev.presetId)!;
    const nextPreset = this.presetsById.get(next.presetId)!;

    const spanS = next.simTimeS - prev.simTimeS;
    const effectiveDurationS = Math.min(next.transitionDurationS, spanS);
    const transitionStartS = next.simTimeS - effectiveDurationS;

    if (effectiveDurationS <= 1e-12 || t <= transitionStartS) {
      const evaluated = evaluateCameraPreset(prevPreset, context, this.constraints);
      return {
        state: evaluated.state,
        activePresetId: prevPreset.id,
        activePresetKind: prevPreset.kind,
        transitioning: false,
        fromPresetId: null,
        transitionProgress: 1,
        resolvedTargetBodyId: evaluated.resolvedTargetBodyId,
        provenance: prev.provenance,
      };
    }

    const rawProgress = clamp((t - transitionStartS) / effectiveDurationS, 0, 1);
    const fromEval = evaluateCameraPreset(prevPreset, context, this.constraints);
    const toEval = evaluateCameraPreset(nextPreset, context, this.constraints);
    const blended = interpolateCameraStates(
      fromEval.state,
      toEval.state,
      rawProgress,
      next.easing,
      this.constraints,
    );

    return {
      state: blended,
      activePresetId: nextPreset.id,
      activePresetKind: nextPreset.kind,
      transitioning: true,
      fromPresetId: prevPreset.id,
      transitionProgress: rawProgress,
      resolvedTargetBodyId: toEval.resolvedTargetBodyId ?? fromEval.resolvedTargetBodyId,
      provenance: next.provenance,
    };
  }

  private freezePreset(preset: CameraPreset): CameraPreset {
    return Object.freeze({
      id: preset.id,
      name: preset.name,
      kind: preset.kind,
      builtIn: preset.builtIn,
      framing: freezeFraming(preset.framing, this.constraints),
      targetBodyId: preset.targetBodyId ?? null,
      targetOffsetM: freezeVec3(preset.targetOffsetM),
      localOffsetM: freezeVec3(preset.localOffsetM),
      alignToBodyHeading: Boolean(preset.alignToBodyHeading),
      orbitSpeedRadPerS:
        preset.kind === "orbit" && Number.isFinite(preset.orbitSpeedRadPerS)
          ? preset.orbitSpeedRadPerS
          : 0,
      framingPadding:
        Number.isFinite(preset.framingPadding) && preset.framingPadding > 0
          ? preset.framingPadding
          : DEFAULT_CLOSEUP_PADDING,
      provenance: validateProvenance(preset.provenance),
    });
  }

  private generatePresetId(name: string): string {
    const slug = sanitizeIdSlug(name);
    let candidate = `preset-${slug}`;
    while (this.presetsById.has(candidate)) {
      candidate = `preset-${slug}-${this.nextCustomCounter}`;
      this.nextCustomCounter += 1;
    }
    return candidate;
  }

  private generateKeyframeId(): string {
    let candidate = `kf-${this.nextKeyframeCounter}`;
    this.nextKeyframeCounter += 1;
    while (this.keyframesList.some((kf) => kf.id === candidate)) {
      candidate = `kf-${this.nextKeyframeCounter}`;
      this.nextKeyframeCounter += 1;
    }
    return candidate;
  }
}

/**
 * Convenience helper to compute the angular difference [rad] between two camera states
 * (used in tests and transition diagnostics).
 */
export function cameraStateDifference(a: CameraState, b: CameraState): {
  readonly targetDistanceM: number;
  readonly distanceDiffM: number;
  readonly azimuthDiffRad: number;
  readonly elevationDiffRad: number;
  readonly fovDiffRad: number;
} {
  return {
    targetDistanceM: length3(sub3(a.target, b.target)),
    distanceDiffM: Math.abs(a.distanceM - b.distanceM),
    azimuthDiffRad: Math.abs(normalizeAngleRad(a.azimuthRad - b.azimuthRad)),
    elevationDiffRad: Math.abs(a.elevationRad - b.elevationRad),
    fovDiffRad: Math.abs(a.fovYRad - b.fovYRad),
  };
}

/**
 * Helper to create a follow preset targeting a specific body with an explicit world offset.
 */
export function createBodyFollowPresetInput(
  name: string,
  targetBodyId: string,
  options: {
    readonly distanceM?: number;
    readonly azimuthRad?: number;
    readonly elevationRad?: number;
    readonly targetOffsetM?: Vec3;
    readonly alignToBodyHeading?: boolean;
    readonly declaredBy?: string | null;
  } = {},
): SaveCameraPresetInput {
  return {
    name,
    kind: "follow",
    targetBodyId,
    targetOffsetM: options.targetOffsetM ?? scale3(ZERO_VEC3, 1),
    alignToBodyHeading: options.alignToBodyHeading ?? false,
    framing: {
      distanceM: options.distanceM ?? 3.2,
      azimuthRad: options.azimuthRad ?? -Math.PI * 0.25,
      elevationRad: options.elevationRad ?? (22 * Math.PI) / 180,
    },
    declaredBy: options.declaredBy,
  };
}
