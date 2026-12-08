import type { Quaternion, WorldPosition } from "@kinetra/schemas";
import {
  applyRotationAroundPivot,
  cleanQuat,
  cleanVec3,
  cleanZero,
  quatAngleBetween,
  quatFromAxisAngle,
  snapScalar,
} from "../../gizmo/math.ts";
import {
  add3,
  clamp,
  conjugateQuat,
  cross3,
  dot3,
  IDENTITY_QUAT,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  scale3,
  sub3,
  type Vec3,
} from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import {
  computeCarriedAssemblyPoses,
  hasPoseChangedBeyondTolerance,
  IDENTITY_WORKBENCH_TRANSFORM,
  normalizeKinetraPose,
} from "../grab/math.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import { stagePoseYUpToKinetra } from "../workbench/math.ts";
import {
  DEFAULT_XR_ROTATE_CONFIG,
  DEFAULT_XR_ROTATE_SNAP_CONFIG,
  type XRRotateAxisLock,
  type XRRotateConfig,
  type XRRotateDeltaResult,
  type XRRotatePoseKinetra,
  type XRRotateSnapConfig,
} from "./contract.ts";

/**
 * Pure WebXR Rotation Mathematics (`XR-02b`, Issue #210).
 *
 * Conventions (`docs/architecture/client-adapter.md` G4):
 * - All canonical calculations operate in Kinetra right-handed +Z-up SI metres & unit quaternions.
 * - Stage inputs (`local-floor` +Y-up) are converted via `stagePoseYUpToKinetra` so rotation axes
 *   and angles remain invariant across any `WorkbenchTransform` scale or yaw.
 * - Twist/swing decomposition uses exact analytical quaternion algebra (zero Euler gimbal lock).
 */

const EPS = 1e-9;
const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const DEFAULT_AXIS_Z: Vec3 = Object.freeze({ x: 0, y: 0, z: 1 });

export function degToRad(deg: number): number {
  return Number.isFinite(deg) ? deg * DEG_TO_RAD : 0;
}

export function radToDeg(rad: number): number {
  return Number.isFinite(rad) ? rad * RAD_TO_DEG : 0;
}

/** Resolve a world-space unit axis vector for an `XRRotateAxisLock` (null when `"free"`). */
export function axisLockVectorKinetra(axisLock: XRRotateAxisLock): Vec3 | null {
  if (axisLock === "x") return { x: 1, y: 0, z: 0 };
  if (axisLock === "y") return { x: 0, y: 1, z: 0 };
  if (axisLock === "z") return { x: 0, y: 0, z: 1 };
  return null;
}

/**
 * Extract the canonical shortest-arc axis and angle (`angleRad` in `[0, pi]`) from a quaternion.
 * Returns `{ axis: +Z, angleRad: 0 }` for identity or near-identity rotations.
 */
export function quatToAxisAngle(q: Quaternion): {
  readonly axis: Vec3;
  readonly angleRad: number;
} {
  const nq = cleanQuat(q); // ensures w >= 0 (shortest arc)
  const sinHalf = Math.hypot(nq.x, nq.y, nq.z);
  if (!Number.isFinite(sinHalf) || sinHalf <= EPS) {
    return { axis: DEFAULT_AXIS_Z, angleRad: 0 };
  }
  const angleRad = cleanZero(2 * Math.atan2(sinHalf, clamp(nq.w, -1, 1)));
  return {
    axis: cleanVec3({
      x: nq.x / sinHalf,
      y: nq.y / sinHalf,
      z: nq.z / sinHalf,
    }),
    angleRad,
  };
}

/**
 * Compute the signed twist angle [rad] in `(-pi, pi]` of quaternion `q` around unit `axis`
 * using exact swing-twist decomposition (`q = swing * twist`).
 */
export function extractTwistAngleAroundAxis(q: Quaternion, axis: Vec3): number {
  const unitAxis = normalize3(axis);
  if (length3(unitAxis) <= EPS) return 0;

  const nq = cleanQuat(q);
  const proj = nq.x * unitAxis.x + nq.y * unitAxis.y + nq.z * unitAxis.z;
  const twistLen = Math.hypot(proj, nq.w);
  if (!Number.isFinite(twistLen) || twistLen <= EPS) {
    return 0;
  }
  const angle = 2 * Math.atan2(proj, nq.w);
  return cleanZero(normalizeSignedAngleRad(angle));
}

/** Normalize an angle in radians to `(-pi, pi]`. */
export function normalizeSignedAngleRad(angleRad: number): number {
  if (!Number.isFinite(angleRad)) return 0;
  let wrapped = (angleRad + Math.PI) % (2 * Math.PI);
  if (wrapped <= 0) wrapped += 2 * Math.PI;
  const result = wrapped - Math.PI;
  return cleanZero(Math.abs(result + Math.PI) < 1e-12 ? Math.PI : result);
}

/**
 * Construct the shortest-arc quaternion rotating unit vector `fromDir` onto unit vector `toDir`.
 * Handles antiparallel (`dot <= -1 + eps`) inputs deterministically using an orthogonal fallback axis.
 */
export function shortestArcQuat(
  fromDir: Vec3,
  toDir: Vec3,
  fallbackAxis?: Vec3,
): Quaternion {
  const u = normalize3(fromDir);
  const v = normalize3(toDir);
  if (length3(u) <= EPS || length3(v) <= EPS) {
    return IDENTITY_QUAT;
  }

  const d = clamp(dot3(u, v), -1, 1);
  if (d >= 1 - 1e-12) {
    return IDENTITY_QUAT;
  }

  if (d <= -1 + 1e-9) {
    // 180-degree rotation: choose a stable axis perpendicular to u.
    let ortho: Vec3 = { x: 0, y: 0, z: 0 };
    if (fallbackAxis && length3(fallbackAxis) > EPS) {
      const f = normalize3(fallbackAxis);
      const proj = scale3(u, dot3(f, u));
      ortho = normalize3(sub3(f, proj));
    }
    if (length3(ortho) <= EPS) {
      const ref: Vec3 = Math.abs(u.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 };
      ortho = normalize3(cross3(u, ref));
    }
    return quatFromAxisAngle(ortho, Math.PI);
  }

  const c = cross3(u, v);
  return cleanQuat({
    x: c.x,
    y: c.y,
    z: c.z,
    w: 1 + d,
  });
}

/**
 * Scale a quaternion rotation by `gain` (`q^gain` along its shortest-arc axis).
 */
export function scaleRotationQuat(q: Quaternion, gain: number): Quaternion {
  if (!Number.isFinite(gain) || Math.abs(gain) <= EPS) {
    return IDENTITY_QUAT;
  }
  if (Math.abs(gain - 1) <= 1e-12) {
    return cleanQuat(q);
  }
  const { axis, angleRad } = quatToAxisAngle(q);
  if (Math.abs(angleRad) <= EPS) return IDENTITY_QUAT;
  return quatFromAxisAngle(axis, angleRad * gain);
}

/**
 * Apply optional world-axis lock and discrete angle snapping (`15°`, `45°`, `90°`, or custom degrees)
 * to a raw Kinetra +Z-up rotation delta quaternion.
 *
 * - When `axisLock` is `"x" | "y" | "z"`: extracts the exact twist component around that world axis
 *   via swing-twist decomposition and snaps that signed angle when snapping is enabled.
 * - When `axisLock` is `"free"`: snaps the rotation angle around the delta's instantaneous axis.
 * - Zero drift: when snapping is disabled and `axisLock === "free"`, returns the exact `rawDeltaQuat`.
 */
export function applyRotationConstraintsAndSnap(params: {
  readonly rawDeltaQuat: Quaternion;
  readonly snap?: XRRotateSnapConfig;
  readonly axisLock?: XRRotateAxisLock;
}): XRRotateDeltaResult {
  const snap = params.snap ?? DEFAULT_XR_ROTATE_SNAP_CONFIG;
  const axisLock = params.axisLock ?? "free";
  const rawClean = cleanQuat(params.rawDeltaQuat);
  const validStepDeg = snap.enabled && Number.isFinite(snap.stepDeg) && snap.stepDeg > 0
    ? snap.stepDeg
    : null;
  const stepRad = validStepDeg !== null ? degToRad(validStepDeg) : 0;

  const lockedAxis = axisLockVectorKinetra(axisLock);
  if (lockedAxis) {
    const rawSignedAngle = extractTwistAngleAroundAxis(rawClean, lockedAxis);
    const appliedSignedAngle =
      validStepDeg !== null
        ? snapScalar(rawSignedAngle, stepRad, true)
        : rawSignedAngle;
    const appliedQuat = quatFromAxisAngle(lockedAxis, appliedSignedAngle);
    return {
      rawDeltaQuat: rawClean,
      appliedDeltaQuat: appliedQuat,
      axisKinetra: lockedAxis,
      rawAngleRad: rawSignedAngle,
      appliedAngleRad: appliedSignedAngle,
      appliedAngleDeg: cleanZero(radToDeg(appliedSignedAngle)),
      angleSnapped: validStepDeg !== null,
      snapStepDeg: validStepDeg,
    };
  }

  const { axis, angleRad: rawAngleRad } = quatToAxisAngle(rawClean);
  if (validStepDeg === null) {
    return {
      rawDeltaQuat: rawClean,
      appliedDeltaQuat: rawClean,
      axisKinetra: axis,
      rawAngleRad,
      appliedAngleRad: rawAngleRad,
      appliedAngleDeg: cleanZero(radToDeg(rawAngleRad)),
      angleSnapped: false,
      snapStepDeg: null,
    };
  }

  const appliedAngleRad = snapScalar(rawAngleRad, stepRad, true);
  const appliedDeltaQuat = quatFromAxisAngle(axis, appliedAngleRad);
  return {
    rawDeltaQuat: rawClean,
    appliedDeltaQuat,
    axisKinetra: axis,
    rawAngleRad,
    appliedAngleRad,
    appliedAngleDeg: cleanZero(radToDeg(appliedAngleRad)),
    angleSnapped: true,
    snapStepDeg: validStepDeg,
  };
}

/**
 * Compute one-hand wrist twist rotation delta in canonical Kinetra +Z-up world space.
 *
 * Given the hand/controller orientation at gesture start (`startHandQuatKinetra`) and current
 * orientation (`currentHandQuatKinetra`), the world-space orientation delta is:
 *   `q_delta = q_curr * conj(q_start)`
 * optionally scaled by `wristTwistGain`, axis-locked, and angle-snapped.
 */
export function computeWristTwistDeltaKinetra(params: {
  readonly startHandQuatKinetra: Quaternion;
  readonly currentHandQuatKinetra: Quaternion;
  readonly wristTwistGain?: number;
  readonly snap?: XRRotateSnapConfig;
  readonly axisLock?: XRRotateAxisLock;
}): XRRotateDeltaResult {
  const startQ = normalizeQuat(params.startHandQuatKinetra);
  const currQ = normalizeQuat(params.currentHandQuatKinetra);
  const rawDelta = cleanQuat(multiplyQuat(currQ, conjugateQuat(startQ)));
  const gain = params.wristTwistGain ?? DEFAULT_XR_ROTATE_CONFIG.wristTwistGain;
  const scaledDelta = scaleRotationQuat(rawDelta, gain);

  return applyRotationConstraintsAndSnap({
    rawDeltaQuat: scaledDelta,
    snap: params.snap,
    axisLock: params.axisLock,
  });
}

/**
 * Compute two-hand rotation delta in canonical Kinetra +Z-up world space.
 *
 * Combines two physically intuitive components:
 * 1. **Inter-hand line swing** (`q_swing`): shortest-arc rotation taking the initial hand-to-hand
 *    unit baseline `u0 = normalize(pB0 - pA0)` onto the current baseline `u1 = normalize(pB1 - pA1)`.
 *    (Turning the two hands like a steering wheel or crank rotates directly around the axis
 *    perpendicular to both baselines.)
 * 2. **Optional inter-hand axial roll** (`q_roll`, when `includeTwoHandRoll` is true):
 *    average wrist twist of both hands around the inter-hand axis, allowing users to roll a rod
 *    or wheel around the line connecting their two hands while holding it at opposite ends.
 *    Combined world delta: `q_raw = q_roll * q_swing`.
 *
 * Returns `null` if either the start or current hand separation is below `minSeparationKinetraM`.
 */
export function computeTwoHandRotationDeltaKinetra(params: {
  readonly startPrimaryKinetra: XRRotatePoseKinetra;
  readonly startSecondaryKinetra: XRRotatePoseKinetra;
  readonly currentPrimaryKinetra: XRRotatePoseKinetra;
  readonly currentSecondaryKinetra: XRRotatePoseKinetra;
  readonly minSeparationKinetraM?: number;
  readonly includeTwoHandRoll?: boolean;
  readonly snap?: XRRotateSnapConfig;
  readonly axisLock?: XRRotateAxisLock;
}): XRRotateDeltaResult | null {
  const minSep = Math.max(params.minSeparationKinetraM ?? 1e-4, EPS);
  const startSpan = sub3(params.startSecondaryKinetra.position, params.startPrimaryKinetra.position);
  const currSpan = sub3(params.currentSecondaryKinetra.position, params.currentPrimaryKinetra.position);
  const startLen = length3(startSpan);
  const currLen = length3(currSpan);

  if (startLen < minSep || currLen < minSep) {
    return null;
  }

  const u0 = scale3(startSpan, 1 / startLen);
  const u1 = scale3(currSpan, 1 / currLen);
  const qSwing = shortestArcQuat(u0, u1);

  let qRaw = qSwing;
  if (params.includeTwoHandRoll !== false) {
    // Residual hand orientation change after accounting for the baseline swing:
    // q_res_i = q_curr_i * conj(q_swing * q_start_i)
    const expectedPrimaryQ = normalizeQuat(multiplyQuat(qSwing, normalizeQuat(params.startPrimaryKinetra.orientation)));
    const expectedSecondaryQ = normalizeQuat(multiplyQuat(qSwing, normalizeQuat(params.startSecondaryKinetra.orientation)));

    const resPrimary = cleanQuat(
      multiplyQuat(normalizeQuat(params.currentPrimaryKinetra.orientation), conjugateQuat(expectedPrimaryQ)),
    );
    const resSecondary = cleanQuat(
      multiplyQuat(normalizeQuat(params.currentSecondaryKinetra.orientation), conjugateQuat(expectedSecondaryQ)),
    );

    const rollPrimary = extractTwistAngleAroundAxis(resPrimary, u1);
    const rollSecondary = extractTwistAngleAroundAxis(resSecondary, u1);
    const avgRoll = normalizeSignedAngleRad(0.5 * (rollPrimary + rollSecondary));

    if (Math.abs(avgRoll) > EPS) {
      const qRoll = quatFromAxisAngle(u1, avgRoll);
      qRaw = cleanQuat(multiplyQuat(qRoll, qSwing));
    }
  }

  return applyRotationConstraintsAndSnap({
    rawDeltaQuat: qRaw,
    snap: params.snap,
    axisLock: params.axisLock,
  });
}

/**
 * Evaluate a rotated instance pose in Kinetra +Z-up coordinates given a phase start pose,
 * pivot point, and world-space rotation delta quaternion.
 *
 * When `pivot === phaseStartPose.position`, position stays strictly invariant (`cleanVec3`)
 * and orientation becomes `appliedDeltaQuat * phaseStartPose.orientation`.
 */
export function evaluateRotatedPoseKinetra(params: {
  readonly phaseStartPoseKinetra: XRRotatePoseKinetra;
  readonly pivotKinetra: Vec3;
  readonly appliedDeltaQuat: Quaternion;
}): XRRotatePoseKinetra {
  const rotated = applyRotationAroundPivot(
    params.phaseStartPoseKinetra.position,
    params.phaseStartPoseKinetra.orientation,
    params.pivotKinetra,
    params.appliedDeltaQuat,
  );
  return normalizeKinetraPose(rotated.position, rotated.orientation);
}

/** Midpoint of two 3D points in Kinetra +Z-up space. */
export function midpointVec3(a: Vec3, b: Vec3): Vec3 {
  return cleanVec3({
    x: (a.x + b.x) * 0.5,
    y: (a.y + b.y) * 0.5,
    z: (a.z + b.z) * 0.5,
  });
}

/**
 * Convenience helper: convert an XR stage (+Y-up) hand/controller pose into a canonical
 * Kinetra (+Z-up) `XRRotatePoseKinetra` using the active workbench transform.
 */
export function stageHandPoseToKinetra(
  stagePoseYUp: XRPoseTransform,
  workbenchTransform: WorkbenchTransform = IDENTITY_WORKBENCH_TRANSFORM,
): XRRotatePoseKinetra {
  const k = stagePoseYUpToKinetra(stagePoseYUp, workbenchTransform);
  return normalizeKinetraPose(k.position, k.orientation);
}

/**
 * Compute an identity `XRRotateDeltaResult` for newly started rotation phases.
 */
export function createIdentityRotateDelta(snap: XRRotateSnapConfig = DEFAULT_XR_ROTATE_SNAP_CONFIG): XRRotateDeltaResult {
  const validStepDeg = snap.enabled && Number.isFinite(snap.stepDeg) && snap.stepDeg > 0
    ? snap.stepDeg
    : null;
  return {
    rawDeltaQuat: IDENTITY_QUAT,
    appliedDeltaQuat: IDENTITY_QUAT,
    axisKinetra: DEFAULT_AXIS_Z,
    rawAngleRad: 0,
    appliedAngleRad: 0,
    appliedAngleDeg: 0,
    angleSnapped: validStepDeg !== null,
    snapStepDeg: validStepDeg,
  };
}

/**
 * Verify whether a rotated pose actually changed beyond no-op tolerances relative to its initial pose.
 */
export function hasRotationChangedBeyondTolerance(
  initialPose: XRRotatePoseKinetra,
  currentPose: XRRotatePoseKinetra,
  config: Pick<XRRotateConfig, "minPositionChangeM" | "minAngleChangeRad"> = DEFAULT_XR_ROTATE_CONFIG,
): boolean {
  return hasPoseChangedBeyondTolerance(initialPose, currentPose, config);
}

/**
 * Compute the total angular displacement [rad] between initial and final orientations.
 */
export function totalRotationAngleRad(initialOrientation: Quaternion, finalOrientation: Quaternion): number {
  return cleanZero(quatAngleBetween(initialOrientation, finalOrientation));
}

/**
 * Re-export carried assembly pose propagation so rotating an instance with
 * `rotateConnectedAssembly: true` rigidly rotates all joint-connected parts together.
 */
export { computeCarriedAssemblyPoses, IDENTITY_WORKBENCH_TRANSFORM, normalizeKinetraPose };

/**
 * Rotate a world-space point around `pivot` by `deltaQuat` (exposed for HUD arc rendering & tests).
 */
export function rotatePointAroundPivot(
  point: WorldPosition,
  pivot: Vec3,
  deltaQuat: Quaternion,
): WorldPosition {
  return cleanVec3(add3(pivot, rotateVec3ByQuat(sub3(point, pivot), normalizeQuat(deltaQuat))));
}
