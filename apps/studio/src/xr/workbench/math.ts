import type { MoveInstance, Quaternion, WorldPosition } from "@kinetra/schemas";
import {
  aabbCenter,
  aabbCorners,
  aabbFromPoints,
  aabbSize,
  clamp,
  conjugateQuat,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  type Aabb3,
  type Mat4,
  type Vec3,
} from "../../viewport/math.ts";
import { computeSceneBounds } from "../../viewport/picking.ts";
import type {
  SharedSceneSnapshot,
  XRPoseTransform,
  XRQuaternionTuple,
  XRVector3Tuple,
} from "../contract.ts";
import {
  kinetraPoseToXrYUp,
  kinetraPosToXrYUp,
  kinetraQuatToXrYUp,
  xrYUpPoseToKinetra,
  xrYUpPosToKinetra,
  xrYUpQuatToKinetra,
} from "../coordinates.ts";
import { createXrMoveInstanceCommand } from "../sharedScene.ts";
import {
  DEFAULT_WORKBENCH_CONSTRAINTS,
  WORKBENCH_SCALE_STOPS,
  type WorkbenchConstraints,
  type WorkbenchRayYUp,
  type WorkbenchRayZUp,
  type WorkbenchScaleMode,
  type WorkbenchStageNode,
  type WorkbenchStageScene,
  type WorkbenchTransform,
} from "./contract.ts";

/**
 * Pure mathematics & projection helpers for the XR Workbench Scale & Relocation subsystem
 * (`XR-01d`, Issue #207).
 *
 * Coordinate pipeline:
 *   Kinetra Project (`+Z` up, SI m)
 *     ──[kinetraPosToXrYUp / kinetraQuatToXrYUp]──▶ Project-Y-up (`+Y` up, SI m)
 *     ──[WorkbenchTransform: T * R_y(yaw) * S(scale)]──▶ XR Stage (`+Y` up, `local-floor` room m)
 *
 * Every forward transform has an exact analytical inverse so grabbing, dragging, or raycasting
 * a part at ANY scale (`0.02x .. 10x`) or relocation pose converts losslessly back to canonical
 * Kinetra SI metres without mutating the Project or duplicating physics.
 */

const EPS = 1e-9;

function cleanZero(v: number): number {
  return v === 0 ? 0 : v;
}

/** Normalize an angle to `(-π, π]`. */
export function normalizeYawRad(angleRad: number): number {
  if (!Number.isFinite(angleRad)) return 0;
  let wrapped = (angleRad + Math.PI) % (2 * Math.PI);
  if (wrapped <= 0) wrapped += 2 * Math.PI;
  const result = wrapped - Math.PI;
  return cleanZero(result);
}

/** Construct a unit quaternion for a pure yaw rotation around WebXR `+Y`. */
export function quatFromYawYUp(yawRad: number): XRQuaternionTuple {
  const half = normalizeYawRad(yawRad) * 0.5;
  return {
    x: 0,
    y: cleanZero(Math.sin(half)),
    z: 0,
    w: cleanZero(Math.cos(half)),
  };
}

/** Rotate a +Y-up vector around the vertical `+Y` axis by `yawRad` (right-handed). */
export function rotateYUpVecByYaw(v: XRVector3Tuple, yawRad: number): XRVector3Tuple {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return {
    x: cleanZero(v.x * c + v.z * s),
    y: cleanZero(v.y),
    z: cleanZero(-v.x * s + v.z * c),
  };
}

/**
 * Extract the horizontal heading (yaw around `+Y`, radians) from a +Y-up orientation quaternion.
 * Convention: identity orientation faces `-Z` in WebXR (`yaw = 0`), rotating left (+CCW around +Y)
 * gives positive yaw matching `rotateYUpVecByYaw`.
 */
export function extractYawFromYUpQuat(q: XRQuaternionTuple): number {
  const nq = normalizeQuat(q);
  // Rotate WebXR forward vector (0, 0, -1) by nq:
  // v' = v + 2*w*(q_v x v) + 2*(q_v x (q_v x v))
  const fx = -(2 * (nq.x * nq.z + nq.w * nq.y));
  const fz = -(1 - 2 * (nq.x * nq.x + nq.y * nq.y));
  const horizLen = Math.hypot(fx, fz);
  if (!Number.isFinite(horizLen) || horizLen < 1e-6) {
    return 0;
  }
  // rotateYUpVecByYaw({0, 0, -1}, yaw) = (-sin(yaw), 0, -cos(yaw))
  return normalizeYawRad(Math.atan2(-fx, -fz));
}

/**
 * Extract horizontal unit forward direction `{ x, y: 0, z }` on the XZ floor plane from a viewer pose.
 * Falls back to `{ x: 0, y: 0, z: -1 }` if the viewer is looking straight up/down.
 */
export function viewerHorizontalForwardYUp(viewerOrientation: XRQuaternionTuple): XRVector3Tuple {
  const nq = normalizeQuat(viewerOrientation);
  const fx = -(2 * (nq.x * nq.z + nq.w * nq.y));
  const fz = -(1 - 2 * (nq.x * nq.x + nq.y * nq.y));
  const len = Math.hypot(fx, fz);
  if (!Number.isFinite(len) || len < 1e-6) {
    return { x: 0, y: 0, z: -1 };
  }
  return {
    x: cleanZero(fx / len),
    y: 0,
    z: cleanZero(fz / len),
  };
}

/** Clamp a `WorkbenchTransform` to safe finite ergonomic bounds. */
export function clampWorkbenchTransform(
  transform: WorkbenchTransform,
  constraints: WorkbenchConstraints = DEFAULT_WORKBENCH_CONSTRAINTS,
): WorkbenchTransform {
  const scale = clamp(transform.scale, constraints.minScale, constraints.maxScale);
  const yawRad = normalizeYawRad(transform.yawRad);
  const y = clamp(transform.positionYUp.y, constraints.minStageY, constraints.maxStageY);

  let x = Number.isFinite(transform.positionYUp.x) ? transform.positionYUp.x : 0;
  let z = Number.isFinite(transform.positionYUp.z) ? transform.positionYUp.z : 0;
  const radius = Math.hypot(x, z);
  if (radius > constraints.maxStageRadiusM && radius > EPS) {
    const ratio = constraints.maxStageRadiusM / radius;
    x *= ratio;
    z *= ratio;
  }

  return {
    positionYUp: { x: cleanZero(x), y: cleanZero(y), z: cleanZero(z) },
    yawRad,
    scale,
  };
}

/**
 * Build the column-major 4x4 TRS matrix `T(positionYUp) * R_y(yawRad) * S(scale)` in XR +Y-up space.
 * Compatible with Three.js `Matrix4.fromArray` and OpenGL/WebGL column-major uniforms.
 */
export function buildWorkbenchMatrixYUp(transform: WorkbenchTransform): Mat4 {
  const s = transform.scale;
  const c = Math.cos(transform.yawRad);
  const sn = Math.sin(transform.yawRad);
  const { x, y, z } = transform.positionYUp;

  return [
    cleanZero(c * s),
    0,
    cleanZero(-sn * s),
    0,
    0,
    cleanZero(s),
    0,
    0,
    cleanZero(sn * s),
    0,
    cleanZero(c * s),
    0,
    cleanZero(x),
    cleanZero(y),
    cleanZero(z),
    1,
  ];
}

/** Project a point in Project-Y-up space (SI m) to XR stage space (`local-floor`, m). */
export function projectYUpPointToStage(
  pointYUp: XRVector3Tuple,
  transform: WorkbenchTransform,
): XRVector3Tuple {
  const scaled: XRVector3Tuple = {
    x: pointYUp.x * transform.scale,
    y: pointYUp.y * transform.scale,
    z: pointYUp.z * transform.scale,
  };
  const rotated = rotateYUpVecByYaw(scaled, transform.yawRad);
  return {
    x: cleanZero(transform.positionYUp.x + rotated.x),
    y: cleanZero(transform.positionYUp.y + rotated.y),
    z: cleanZero(transform.positionYUp.z + rotated.z),
  };
}

/** Inverse-project a point in XR stage space (`local-floor`, m) back to Project-Y-up space (SI m). */
export function stagePointToProjectYUp(
  stagePointYUp: XRVector3Tuple,
  transform: WorkbenchTransform,
): XRVector3Tuple {
  const invScale = 1 / Math.max(transform.scale, EPS);
  const delta: XRVector3Tuple = {
    x: stagePointYUp.x - transform.positionYUp.x,
    y: stagePointYUp.y - transform.positionYUp.y,
    z: stagePointYUp.z - transform.positionYUp.z,
  };
  const unrotated = rotateYUpVecByYaw(delta, -transform.yawRad);
  return {
    x: cleanZero(unrotated.x * invScale),
    y: cleanZero(unrotated.y * invScale),
    z: cleanZero(unrotated.z * invScale),
  };
}

/** Project a Project-Y-up orientation quaternion into XR stage orientation. */
export function projectYUpQuatToStage(
  orientationYUp: XRQuaternionTuple,
  transform: WorkbenchTransform,
): XRQuaternionTuple {
  const qYaw = quatFromYawYUp(transform.yawRad);
  const combined = normalizeQuat(multiplyQuat(qYaw, normalizeQuat(orientationYUp)));
  return {
    x: cleanZero(combined.x),
    y: cleanZero(combined.y),
    z: cleanZero(combined.z),
    w: cleanZero(combined.w),
  };
}

/** Inverse-project an XR stage orientation quaternion back to Project-Y-up orientation. */
export function stageQuatToProjectYUp(
  stageOrientationYUp: XRQuaternionTuple,
  transform: WorkbenchTransform,
): XRQuaternionTuple {
  const invYaw = conjugateQuat(quatFromYawYUp(transform.yawRad));
  const combined = normalizeQuat(multiplyQuat(invYaw, normalizeQuat(stageOrientationYUp)));
  return {
    x: cleanZero(combined.x),
    y: cleanZero(combined.y),
    z: cleanZero(combined.z),
    w: cleanZero(combined.w),
  };
}

/** Project a canonical Kinetra +Z-up point (SI m) directly into XR stage +Y-up space. */
export function kinetraPointToStageYUp(
  kinetraPoint: Pick<WorldPosition, "x" | "y" | "z">,
  transform: WorkbenchTransform,
): XRVector3Tuple {
  return projectYUpPointToStage(kinetraPosToXrYUp(kinetraPoint), transform);
}

/** Inverse-project an XR stage +Y-up point back into canonical Kinetra +Z-up SI metres. */
export function stagePointYUpToKinetra(
  stagePointYUp: XRVector3Tuple,
  transform: WorkbenchTransform,
): WorldPosition {
  return xrYUpPosToKinetra(stagePointToProjectYUp(stagePointYUp, transform));
}

/** Project a full canonical Kinetra +Z-up pose into XR stage +Y-up space. */
export function kinetraPoseToStageYUp(
  position: Pick<WorldPosition, "x" | "y" | "z">,
  orientation: Quaternion,
  transform: WorkbenchTransform,
): XRPoseTransform {
  const projectYUp = kinetraPoseToXrYUp(position, orientation);
  return {
    position: projectYUpPointToStage(projectYUp.position, transform),
    orientation: projectYUpQuatToStage(projectYUp.orientation, transform),
  };
}

/** Inverse-project a full XR stage +Y-up pose back to canonical Kinetra +Z-up SI metres + quaternion. */
export function stagePoseYUpToKinetra(
  stagePoseYUp: XRPoseTransform,
  transform: WorkbenchTransform,
): { readonly position: WorldPosition; readonly orientation: Quaternion } {
  const projectPoseYUp: XRPoseTransform = {
    position: stagePointToProjectYUp(stagePoseYUp.position, transform),
    orientation: stageQuatToProjectYUp(stagePoseYUp.orientation, transform),
  };
  return xrYUpPoseToKinetra(projectPoseYUp);
}

/**
 * Convert a controller/hand stage-space ray (`+Y` up) into a canonical Kinetra `+Z` up ray
 * so desktop/Core raycasting (`raycastInstances`) works seamlessly at any workbench scale.
 */
export function stageRayYUpToKinetraRay(
  stageRayYUp: WorkbenchRayYUp,
  transform: WorkbenchTransform,
): WorkbenchRayZUp {
  const originProjectYUp = stagePointToProjectYUp(stageRayYUp.origin, transform);
  const dirUnrotatedYUp = rotateYUpVecByYaw(stageRayYUp.direction, -transform.yawRad);
  const dirKinetra = normalize3(xrYUpPosToKinetra(dirUnrotatedYUp));
  return {
    origin: xrYUpPosToKinetra(originProjectYUp),
    direction: dirKinetra,
  };
}

/**
 * Convert an XR stage-space translation delta `(dx, dy, dz)` [m] into the corresponding
 * Kinetra +Z-up Project translation delta [SI m], properly undoing both workbench scale and yaw.
 */
export function stageDeltaYUpToKinetraDelta(
  stageDeltaYUp: XRVector3Tuple,
  transform: WorkbenchTransform,
): Vec3 {
  const invScale = 1 / Math.max(transform.scale, EPS);
  const unrotated = rotateYUpVecByYaw(stageDeltaYUp, -transform.yawRad);
  const scaled: XRVector3Tuple = {
    x: unrotated.x * invScale,
    y: unrotated.y * invScale,
    z: unrotated.z * invScale,
  };
  return xrYUpPosToKinetra(scaled);
}

/**
 * Build a Core Hub `move_instance` command from an XR stage-space target pose (`local-floor` +Y-up),
 * automatically undoing the current workbench scale/relocation so the published command is always
 * in exact canonical Project SI metres.
 */
export function createWorkbenchMoveInstanceCommand(params: {
  readonly instanceId: string;
  readonly stagePoseYUp: XRPoseTransform;
  readonly transform: WorkbenchTransform;
}): MoveInstance {
  const projectPoseYUp: XRPoseTransform = {
    position: stagePointToProjectYUp(params.stagePoseYUp.position, params.transform),
    orientation: stageQuatToProjectYUp(params.stagePoseYUp.orientation, params.transform),
  };
  return createXrMoveInstanceCommand({
    instanceId: params.instanceId,
    targetPoseYUp: projectPoseYUp,
  });
}

/**
 * Pivot-preserving uniform scale update: changes `transform.scale` to `nextScale` while keeping
 * `pivotStageYUp` stationary in the user's hands / room (prevents the assembly from jumping away
 * during scale toggles or two-hand pinch scaling).
 */
export function scaleTransformAroundStagePivot(
  transform: WorkbenchTransform,
  nextScale: number,
  pivotStageYUp: XRVector3Tuple,
  constraints: WorkbenchConstraints = DEFAULT_WORKBENCH_CONSTRAINTS,
): WorkbenchTransform {
  const clampedScale = clamp(nextScale, constraints.minScale, constraints.maxScale);
  const pivotProjectYUp = stagePointToProjectYUp(pivotStageYUp, transform);
  const rotatedScaled = rotateYUpVecByYaw(
    {
      x: pivotProjectYUp.x * clampedScale,
      y: pivotProjectYUp.y * clampedScale,
      z: pivotProjectYUp.z * clampedScale,
    },
    transform.yawRad,
  );
  return clampWorkbenchTransform(
    {
      positionYUp: {
        x: pivotStageYUp.x - rotatedScaled.x,
        y: pivotStageYUp.y - rotatedScaled.y,
        z: pivotStageYUp.z - rotatedScaled.z,
      },
      yawRad: transform.yawRad,
      scale: clampedScale,
    },
    constraints,
  );
}

/**
 * Compute an ergonomic tabletop scale factor for a given canonical Project +Z-up bounding box.
 * - Large assemblies (e.g., 8 m rocket) scale down so they span ~`tabletopTargetSpanM` (0.8 m)
 *   within arm's reach.
 * - Tiny assemblies (e.g., 0.04 m micro-gear) scale up (up to `tabletopMaxAutoScale`) so small
 *   parts are easy to grab with controllers or hands.
 * - Empty scenes fall back to `constraints.defaultTabletopScale`.
 */
export function computeErgonomicTabletopScale(
  boundsZUp: Aabb3 | null,
  constraints: WorkbenchConstraints = DEFAULT_WORKBENCH_CONSTRAINTS,
): number {
  if (!boundsZUp) {
    return constraints.defaultTabletopScale;
  }
  const size = aabbSize(boundsZUp);
  const maxExtent = Math.max(size.x, size.y, size.z);
  if (!Number.isFinite(maxExtent) || maxExtent <= 1e-4) {
    return constraints.defaultTabletopScale;
  }
  const raw = constraints.tabletopTargetSpanM / maxExtent;
  const maxFit = Math.min(constraints.maxScale, constraints.tabletopMaxAutoScale);
  return clamp(raw, constraints.minScale, maxFit);
}

/**
 * Compute a clean recentered workbench transform in front of the viewer's horizontal gaze.
 * - In `tabletop` mode: places the bottom of the scaled assembly at `tabletopHeightM` (waist/desk
 *   height) at `tabletopDistanceM` in front of the viewer, facing the viewer.
 * - In `real-world` (1:1) mode: sets `scale = 1.0`, rests the assembly's lowest point on the
 *   floor (`y = 0`) if `boundsZUp.min.z < 0` or keeps `y = 0` ground alignment, and offsets it in
 *   front of the viewer with enough clearance (`max(realWorldMinDistanceM, radius + clearance)`)
 *   so the user never spawns inside a full-scale vehicle.
 */
export function computeRecenteredTransform(params: {
  readonly mode: WorkbenchScaleMode;
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly boundsZUp?: Aabb3 | null;
  readonly preferredScale?: number;
  readonly constraints?: WorkbenchConstraints;
}): WorkbenchTransform {
  const constraints = params.constraints ?? DEFAULT_WORKBENCH_CONSTRAINTS;
  const viewerPos: XRVector3Tuple = params.viewerPoseYUp?.position ?? { x: 0, y: 1.65, z: 0 };
  const viewerOri: XRQuaternionTuple = params.viewerPoseYUp?.orientation ?? { x: 0, y: 0, z: 0, w: 1 };

  const forward = viewerHorizontalForwardYUp(viewerOri);
  const yawRad = extractYawFromYUpQuat(viewerOri);

  const scale =
    params.mode === "real-world"
      ? 1.0
      : clamp(
          params.preferredScale ?? computeErgonomicTabletopScale(params.boundsZUp ?? null, constraints),
          constraints.minScale,
          constraints.maxScale,
        );

  const bounds = params.boundsZUp ?? null;
  const centerZUp = bounds ? aabbCenter(bounds) : { x: 0, y: 0, z: 0 };
  const sizeZUp = bounds ? aabbSize(bounds) : { x: 0, y: 0, z: 0 };
  // Horizontal radius of assembly in canonical XY (stage XZ).
  const horizRadiusM = 0.5 * Math.hypot(sizeZUp.x, sizeZUp.y);

  // Anchor point in Project-Y-up space that we want to place at the target stage spot:
  // horizontally centered on the assembly, vertically at the assembly bottom (min.z in Z-up => min.y in Y-up).
  const anchorProjectYUp: XRVector3Tuple = bounds
    ? kinetraPosToXrYUp({ x: centerZUp.x, y: centerZUp.y, z: bounds.min.z })
    : { x: 0, y: 0, z: 0 };

  const distanceM =
    params.mode === "real-world"
      ? Math.max(constraints.realWorldMinDistanceM, horizRadiusM + constraints.realWorldClearanceM)
      : constraints.tabletopDistanceM;

  const targetAnchorStageYUp: XRVector3Tuple = {
    x: viewerPos.x + forward.x * distanceM,
    y: params.mode === "real-world" ? 0 : constraints.tabletopHeightM,
    z: viewerPos.z + forward.z * distanceM,
  };

  const rotatedAnchor = rotateYUpVecByYaw(
    {
      x: anchorProjectYUp.x * scale,
      y: anchorProjectYUp.y * scale,
      z: anchorProjectYUp.z * scale,
    },
    yawRad,
  );

  return clampWorkbenchTransform(
    {
      positionYUp: {
        x: targetAnchorStageYUp.x - rotatedAnchor.x,
        y: targetAnchorStageYUp.y - rotatedAnchor.y,
        z: targetAnchorStageYUp.z - rotatedAnchor.z,
      },
      yawRad,
      scale,
    },
    constraints,
  );
}

/**
 * Step up (`+1`) or down (`-1`) through the discrete ergonomic scale stops (`WORKBENCH_SCALE_STOPS`).
 */
export function stepScaleStop(
  currentScale: number,
  direction: 1 | -1,
  stops: readonly number[] = WORKBENCH_SCALE_STOPS,
  constraints: WorkbenchConstraints = DEFAULT_WORKBENCH_CONSTRAINTS,
): number {
  const validStops = stops.filter((s) => s >= constraints.minScale && s <= constraints.maxScale);
  if (validStops.length === 0) return clamp(currentScale, constraints.minScale, constraints.maxScale);

  const tol = 1e-4;
  if (direction > 0) {
    for (const stop of validStops) {
      if (stop > currentScale + tol) {
        return stop;
      }
    }
    return validStops[validStops.length - 1]!;
  }

  for (let i = validStops.length - 1; i >= 0; i -= 1) {
    const stop = validStops[i]!;
    if (stop < currentScale - tol) {
      return stop;
    }
  }
  return validStops[0]!;
}

/** Format a human-readable scale badge label (e.g., `1:1 (실물)`, `1:4 (0.25x)`, `4:1 (4x)`). */
export function formatWorkbenchScaleLabel(scale: number): string {
  if (!Number.isFinite(scale) || scale <= 0) return "1:1 (실물)";
  if (Math.abs(scale - 1) <= 1e-3) {
    return "1:1 (실물)";
  }
  if (scale < 1) {
    const ratio = 1 / scale;
    const roundedRatio = Math.abs(ratio - Math.round(ratio)) < 0.05 ? Math.round(ratio).toString() : ratio.toFixed(1);
    const pct = Number((scale * 100).toFixed(1));
    return `1:${roundedRatio} (${pct}%)`;
  }
  const rounded = Math.abs(scale - Math.round(scale)) < 0.05 ? Math.round(scale).toString() : scale.toFixed(1);
  return `${rounded}:1 (${rounded}x)`;
}

/** Compute the stage-space AABB (+Y-up) of a canonical Project +Z-up AABB under `transform`. */
export function projectBoundsZUpToStageYUp(
  boundsZUp: Aabb3 | null,
  transform: WorkbenchTransform,
): Aabb3 | null {
  if (!boundsZUp) return null;
  const cornersStage = aabbCorners(boundsZUp).map((corner) =>
    kinetraPointToStageYUp(corner, transform),
  );
  return aabbFromPoints(cornersStage);
}

/**
 * Project an entire `SharedSceneSnapshot` (from `XR-01a`) through a `WorkbenchTransform`.
 *
 * Guarantees:
 * - Neither `snapshot` nor any `SharedSceneNode` or underlying `Project` is mutated.
 * - Every node retains its unmodified `kinetraPosition` / `kinetraOrientation` (SI metres)
 *   alongside its view-only `stagePositionYUp`, `stageOrientationYUp`, and `stageScale`.
 */
export function projectSharedSceneToWorkbenchStage(
  snapshot: SharedSceneSnapshot,
  transform: WorkbenchTransform,
  mode: WorkbenchScaleMode,
): WorkbenchStageScene {
  const nodes: WorkbenchStageNode[] = [];
  const nodeById: Record<string, WorkbenchStageNode> = {};

  for (const node of snapshot.nodes) {
    const stagePose = kinetraPoseToStageYUp(
      node.kinetraPosition,
      node.kinetraOrientation,
      transform,
    );
    const stageNode: WorkbenchStageNode = {
      instanceId: node.instanceId,
      partId: node.partId,
      partName: node.partName,
      materialId: node.materialId,
      bodyId: node.bodyId,
      poseSource: node.poseSource,
      kinetraPosition: { ...node.kinetraPosition },
      kinetraOrientation: { ...node.kinetraOrientation },
      stagePositionYUp: stagePose.position,
      stageOrientationYUp: stagePose.orientation,
      stageScale: transform.scale,
    };
    nodes.push(stageNode);
    nodeById[stageNode.instanceId] = stageNode;
  }

  const projectBoundsZUp = computeSceneBounds(snapshot.nodes.map((n) => n.pickable));
  const stageBoundsYUp = projectBoundsZUpToStageYUp(projectBoundsZUp, transform);

  return {
    projectId: snapshot.projectId,
    revision: snapshot.revision,
    mode,
    transform,
    rootMatrixYUp: buildWorkbenchMatrixYUp(transform),
    rootOrientationYUp: quatFromYawYUp(transform.yawRad),
    projectBoundsZUp,
    stageBoundsYUp,
    nodes,
    nodeById,
    projectDimensionsMutated: false,
    physicsDuplicated: false,
  };
}

/**
 * Helper to verify that two Kinetra poses are identical within floating-point tolerance.
 * Useful for asserting zero drift across scale round-trips.
 */
export function poseDistanceKinetraM(
  a: Pick<WorldPosition, "x" | "y" | "z">,
  b: Pick<WorldPosition, "x" | "y" | "z">,
): number {
  return Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
}

/** Extract the Kinetra +Z-up orientation from a stage pose, applying only the inverse workbench yaw. */
export function stageQuatYUpToKinetra(
  stageOrientationYUp: XRQuaternionTuple,
  transform: WorkbenchTransform,
): Quaternion {
  return xrYUpQuatToKinetra(stageQuatToProjectYUp(stageOrientationYUp, transform));
}

/** Project a Kinetra +Z-up orientation directly into XR stage +Y-up space. */
export function kinetraQuatToStageYUp(
  orientation: Quaternion,
  transform: WorkbenchTransform,
): XRQuaternionTuple {
  return projectYUpQuatToStage(kinetraQuatToXrYUp(orientation), transform);
}
