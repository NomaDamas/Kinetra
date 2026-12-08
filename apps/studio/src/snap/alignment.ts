import type {
  Instance,
  ParamValue,
  PartDef,
  PartRole,
  Quaternion,
  SnapPoint,
  SnapRef,
  WorldPosition,
} from "@kinetra/schemas";
import { cleanQuat, cleanVec3, quatFromAxisAngle } from "../gizmo/math.ts";
import {
  add3,
  clamp,
  conjugateQuat,
  cross3,
  dot3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  resolveParameterMap,
  rotateVec3ByQuat,
  sub3,
  type Vec3,
} from "../viewport/index.ts";
import type { SnapFacing, SnapFacingRule } from "./rules.ts";

/**
 * Closed-form snap-point world frame evaluation and rigid-body mating pose alignment (`B-04b`).
 *
 * Conventions (`packages/core/src/kinetra_core/conventions.py`, `agent/snapmath.py`):
 * - Right-handed +Z up SI coordinates (metres, radians), unit quaternions `{ x, y, z, w }`.
 * - Each `SnapPoint` defines a local frame `(localPosition, localOrientation)` inside its part;
 *   its local `+Z` is the snap axis (outward normal on surfaces/ends/edges, rotation/slide axis on shafts/springs).
 * - Mating moving snap `M` to target snap `T`:
 *     q_snap_world = q_T * q_facing * Rz(roll)
 *       where q_facing = I (`aligned`, +Z_M == +Z_T) or Rx(pi) (`opposed`, +Z_M == -+Z_T)
 *     q_inst_new   = q_snap_world * conj(q_M_local)
 *     p_inst_new   = p_T_world - rotate(p_M_local, q_inst_new)
 * - Because `q_inst_new` aligns `p_M_local` onto `p_T_world` in closed form, the residual world
 *   gap is `< 1e-12 m` (six orders of magnitude below `kinetra_core.validator.PLACEMENT_TOLERANCE`).
 */

export interface LocalSnapFrame {
  readonly snap: SnapPoint;
  readonly localPosition: Vec3;
  readonly localOrientation: Quaternion;
}

export interface WorldSnapFrame {
  readonly ref: SnapRef;
  readonly instanceId: string;
  readonly partId: string;
  readonly partRole: PartRole | null;
  readonly snap: SnapPoint;
  readonly localPosition: Vec3;
  readonly localOrientation: Quaternion;
  readonly worldPosition: WorldPosition;
  readonly worldOrientation: Quaternion;
  /** Unit world-space +X axis of this snap frame. */
  readonly axisX: Vec3;
  /** Unit world-space +Y axis of this snap frame. */
  readonly axisY: Vec3;
  /** Unit world-space +Z axis (normal / joint axis) of this snap frame. */
  readonly axisZ: Vec3;
}

export interface AxisAlignmentEvaluation {
  readonly facing: SnapFacing;
  /** Angle [rad] in `[0, pi]` between moving snap's current world +Z and required mated world +Z. */
  readonly axisErrorRad: number;
  /** Signed cosine `dot(movingAxisZ, targetAxisZ)` in `[-1, 1]`. */
  readonly cosineZ: number;
}

export interface AlignedSnapPose {
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly facing: SnapFacing;
  /** Roll angle [rad] in `(-pi, pi]` around the mated snap's +Z axis. */
  readonly rollRad: number;
  /** Resulting world-space snap frame of the moving part after alignment. */
  readonly matedSnapWorldPosition: WorldPosition;
  readonly matedSnapWorldAxisZ: Vec3;
}

/** 180-degree rotation about local +X (`(x, y, z) -> (x, -y, -z)`), identical to `snapmath.RX_PI`. */
export const QUAT_RX_PI: Quaternion = Object.freeze({ x: 1, y: 0, z: 0, w: 0 });

const UNIT_X: Vec3 = Object.freeze({ x: 1, y: 0, z: 0 });
const UNIT_Y: Vec3 = Object.freeze({ x: 0, y: 1, z: 0 });
const UNIT_Z: Vec3 = Object.freeze({ x: 0, y: 0, z: 1 });

/** Normalize an angle in radians into `(-pi, pi]`. */
export function wrapAngleRad(angleRad: number): number {
  if (!Number.isFinite(angleRad)) return 0;
  let wrapped = (angleRad + Math.PI) % (2 * Math.PI);
  if (wrapped < 0) wrapped += 2 * Math.PI;
  const result = wrapped - Math.PI;
  return Math.abs(result + Math.PI) < 1e-12 ? Math.PI : Math.abs(result) < 1e-12 ? 0 : result;
}

/** Evaluate a `SnapPoint`'s local frame `(position, orientation)` at resolved part parameters. */
export function evaluateLocalSnapFrame(
  part: PartDef,
  snap: SnapPoint,
  instanceParameters?: readonly ParamValue[],
): LocalSnapFrame {
  const values = resolveParameterMap(part, instanceParameters);
  const localPosition: Vec3 = cleanVec3({
    x: evaluateAxisExpr(snap.position.x, values),
    y: evaluateAxisExpr(snap.position.y, values),
    z: evaluateAxisExpr(snap.position.z, values),
  });
  const localOrientation = cleanQuat(snap.orientation ?? IDENTITY_QUAT);
  return { snap, localPosition, localOrientation };
}

/** Evaluate a single snap point of a placed (or ghost) part into world coordinates. */
export function evaluateWorldSnapFrame(params: {
  readonly instanceId: string;
  readonly part: PartDef;
  readonly snap: SnapPoint;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly instanceParameters?: readonly ParamValue[];
}): WorldSnapFrame {
  const local = evaluateLocalSnapFrame(params.part, params.snap, params.instanceParameters);
  const instQ = normalizeQuat(params.orientation);
  const worldPosition = cleanVec3(
    add3(rotateVec3ByQuat(local.localPosition, instQ), params.position),
  );
  const worldOrientation = cleanQuat(multiplyQuat(instQ, local.localOrientation));
  const axisX = normalize3(rotateVec3ByQuat(UNIT_X, worldOrientation));
  const axisY = normalize3(rotateVec3ByQuat(UNIT_Y, worldOrientation));
  const axisZ = normalize3(rotateVec3ByQuat(UNIT_Z, worldOrientation));

  return {
    ref: { instance: params.instanceId, snap_point: params.snap.id },
    instanceId: params.instanceId,
    partId: params.part.id,
    partRole: params.part.role ?? null,
    snap: params.snap,
    localPosition: local.localPosition,
    localOrientation: local.localOrientation,
    worldPosition,
    worldOrientation,
    axisX,
    axisY,
    axisZ,
  };
}

/** Evaluate every snap point on a part at `(position, orientation)` into world frames. */
export function evaluatePartWorldSnapFrames(params: {
  readonly instanceId: string;
  readonly part: PartDef;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly instanceParameters?: readonly ParamValue[];
}): readonly WorldSnapFrame[] {
  const snaps = params.part.snap_points ?? [];
  return snaps.map((snap) =>
    evaluateWorldSnapFrame({
      instanceId: params.instanceId,
      part: params.part,
      snap,
      position: params.position,
      orientation: params.orientation,
      instanceParameters: params.instanceParameters,
    }),
  );
}

/** Convenience wrapper evaluating all world snap frames of an existing `Instance`. */
export function evaluateInstanceWorldSnapFrames(
  part: PartDef,
  instance: Instance,
  poseOverride?: { readonly position: WorldPosition; readonly orientation: Quaternion },
): readonly WorldSnapFrame[] {
  return evaluatePartWorldSnapFrames({
    instanceId: instance.id,
    part,
    position: poseOverride?.position ?? instance.pose.position,
    orientation: poseOverride?.orientation ?? instance.pose.orientation,
    instanceParameters: instance.parameters,
  });
}

/**
 * Measure axis alignment error `[0, pi]` between `movingAxisZ` and `targetAxisZ` under `facingRule`.
 * - `"opposed"`: requires `movingAxisZ ≈ -targetAxisZ` (error = `acos(-dot)`).
 * - `"aligned"`: requires `movingAxisZ ≈ +targetAxisZ` (error = `acos(+dot)`).
 * - `"either"`: picks whichever facing (`opposed` vs `aligned`) has the smaller angular error
 *   (ties break deterministically to `"opposed"`).
 */
export function evaluateAxisAlignment(
  movingAxisZ: Vec3,
  targetAxisZ: Vec3,
  facingRule: SnapFacingRule,
): AxisAlignmentEvaluation {
  const zm = normalize3(movingAxisZ);
  const zt = normalize3(targetAxisZ);
  const cosZ = clamp(dot3(zm, zt), -1, 1);

  if (facingRule === "opposed") {
    return {
      facing: "opposed",
      axisErrorRad: Math.acos(clamp(-cosZ, -1, 1)),
      cosineZ: cosZ,
    };
  }
  if (facingRule === "aligned") {
    return {
      facing: "aligned",
      axisErrorRad: Math.acos(clamp(cosZ, -1, 1)),
      cosineZ: cosZ,
    };
  }

  const opposedErr = Math.acos(clamp(-cosZ, -1, 1));
  const alignedErr = Math.acos(clamp(cosZ, -1, 1));
  if (alignedErr + 1e-9 < opposedErr) {
    return {
      facing: "aligned",
      axisErrorRad: alignedErr,
      cosineZ: cosZ,
    };
  }
  return {
    facing: "opposed",
    axisErrorRad: opposedErr,
    cosineZ: cosZ,
  };
}

/**
 * Compute the roll angle [rad] in `(-pi, pi]` around the mated snap's +Z axis that brings the
 * base mated orientation (`q_T * q_facing`) closest to the moving snap's current world orientation.
 */
export function computeClosestSnapRollRad(params: {
  readonly movingSnap: WorldSnapFrame;
  readonly targetSnap: WorldSnapFrame;
  readonly facing: SnapFacing;
  readonly quantizeRoll?: boolean;
  readonly rollStepRad?: number;
}): number {
  const qFacing = params.facing === "opposed" ? QUAT_RX_PI : IDENTITY_QUAT;
  const qBase = normalizeQuat(multiplyQuat(params.targetSnap.worldOrientation, qFacing));

  const baseX = normalize3(rotateVec3ByQuat(UNIT_X, qBase));
  const baseY = normalize3(rotateVec3ByQuat(UNIT_Y, qBase));
  const baseZ = normalize3(rotateVec3ByQuat(UNIT_Z, qBase));

  // Project moving snap's current world +X onto the plane perpendicular to baseZ.
  const mx = params.movingSnap.axisX;
  const projX = sub3(mx, {
    x: baseZ.x * dot3(mx, baseZ),
    y: baseZ.y * dot3(mx, baseZ),
    z: baseZ.z * dot3(mx, baseZ),
  });
  let refDir = normalize3(projX);

  // If moving +X was nearly collinear with baseZ, derive from moving +Y rotated -90 deg about baseZ.
  if (dot3(refDir, refDir) < 1e-9) {
    const my = params.movingSnap.axisY;
    const projY = sub3(my, {
      x: baseZ.x * dot3(my, baseZ),
      y: baseZ.y * dot3(my, baseZ),
      z: baseZ.z * dot3(my, baseZ),
    });
    const unitY = normalize3(projY);
    refDir = dot3(unitY, unitY) < 1e-9 ? baseX : normalize3(cross3(unitY, baseZ));
  }

  let rollRad = wrapAngleRad(Math.atan2(dot3(refDir, baseY), dot3(refDir, baseX)));
  const quantize = params.quantizeRoll ?? true;
  const step = params.rollStepRad ?? Math.PI / 2;
  if (quantize && Number.isFinite(step) && step > 1e-9) {
    rollRad = wrapAngleRad(Math.round(rollRad / step) * step);
  }
  return rollRad;
}

/**
 * Compute the exact world `(position, orientation)` of the moving part so that `movingSnap`
 * mates cleanly onto `targetSnap` with the specified `facing` and `rollRad`.
 */
export function computeAlignedSnapPose(params: {
  readonly movingSnap: WorldSnapFrame;
  readonly targetSnap: WorldSnapFrame;
  readonly facing: SnapFacing;
  readonly rollRad?: number;
  readonly quantizeRoll?: boolean;
  readonly rollStepRad?: number;
}): AlignedSnapPose {
  const rollRad =
    params.rollRad !== undefined
      ? wrapAngleRad(params.rollRad)
      : computeClosestSnapRollRad({
          movingSnap: params.movingSnap,
          targetSnap: params.targetSnap,
          facing: params.facing,
          quantizeRoll: params.quantizeRoll,
          rollStepRad: params.rollStepRad,
        });

  const qFacing = params.facing === "opposed" ? QUAT_RX_PI : IDENTITY_QUAT;
  const qRoll = quatFromAxisAngle(UNIT_Z, rollRad);
  const qSnapWorld = normalizeQuat(
    multiplyQuat(multiplyQuat(params.targetSnap.worldOrientation, qFacing), qRoll),
  );

  // R_inst = R_snap_world * R_moving_local^T
  const orientation = cleanQuat(
    multiplyQuat(qSnapWorld, conjugateQuat(normalizeQuat(params.movingSnap.localOrientation))),
  );

  // t_inst = p_target_world - R_inst * p_moving_local
  const rotatedLocalPos = rotateVec3ByQuat(params.movingSnap.localPosition, orientation);
  const position = cleanVec3(sub3(params.targetSnap.worldPosition, rotatedLocalPos));

  const matedSnapWorldPosition = cleanVec3(
    add3(rotateVec3ByQuat(params.movingSnap.localPosition, orientation), position),
  );
  const matedSnapWorldOrientation = cleanQuat(
    multiplyQuat(orientation, params.movingSnap.localOrientation),
  );
  const matedSnapWorldAxisZ = normalize3(rotateVec3ByQuat(UNIT_Z, matedSnapWorldOrientation));

  return {
    position,
    orientation,
    facing: params.facing,
    rollRad,
    matedSnapWorldPosition,
    matedSnapWorldAxisZ,
  };
}
