import type { Quaternion, WorldPosition } from "@kinetra/schemas";
import { cleanQuat, cleanVec3, quatAngleBetween } from "../../gizmo/math.ts";
import type { InstancePoseSnapshot } from "../../gizmo/lifecycle.ts";
import {
  add3,
  clamp,
  conjugateQuat,
  distance3,
  IDENTITY_QUAT,
  inverseTransformPoint,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  sub3,
  transformPoint,
  type Aabb3,
  type Vec3,
} from "../../viewport/math.ts";
import {
  raycastInstances,
  type PickableInstance,
  type ResolvedShapeVolume,
} from "../../viewport/picking.ts";
import type { XRPoseTransform, XRQuaternionTuple, XRVector3Tuple } from "../contract.ts";
import type { WorkbenchRayYUp, WorkbenchTransform } from "../workbench/contract.ts";
import {
  stagePointYUpToKinetra,
  stagePoseYUpToKinetra,
  stageRayYUpToKinetraRay,
} from "../workbench/math.ts";
import {
  DEFAULT_XR_GRAB_CONFIG,
  type XRGrabCandidate,
  type XRGrabConfig,
  type XRGrabInputSample,
  type XRGrabPoseKinetra,
  type XRResolvedPointer,
} from "./contract.ts";

/**
 * Pure rigid-body grab mathematics, pinch/grip hysteresis resolution, and direct/ray picking
 * in canonical Kinetra +Z-up SI coordinates with full XR workbench scale/yaw awareness (`XR-02a`).
 */

const EPS = 1e-9;

/** Default 1:1 unrotated origin workbench transform when no `XRWorkbenchController` is attached. */
export const IDENTITY_WORKBENCH_TRANSFORM: WorkbenchTransform = Object.freeze({
  positionYUp: Object.freeze({ x: 0, y: 0, z: 0 }),
  yawRad: 0,
  scale: 1.0,
});

export function isFiniteVec3(v: XRVector3Tuple | null | undefined): v is XRVector3Tuple {
  return (
    v !== null &&
    v !== undefined &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

export function isFiniteQuat(q: XRQuaternionTuple | null | undefined): q is XRQuaternionTuple {
  if (!q) return false;
  if (!Number.isFinite(q.x) || !Number.isFinite(q.y) || !Number.isFinite(q.z) || !Number.isFinite(q.w)) {
    return false;
  }
  return Math.hypot(q.x, q.y, q.z, q.w) > EPS;
}

export function isFinitePose(pose: XRPoseTransform | null | undefined): pose is XRPoseTransform {
  return pose !== null && pose !== undefined && isFiniteVec3(pose.position) && isFiniteQuat(pose.orientation);
}

function deriveForwardRayFromPoseYUp(pose: XRPoseTransform): WorkbenchRayYUp {
  const dir = normalize3(rotateVec3ByQuat({ x: 0, y: 0, z: -1 }, normalizeQuat(pose.orientation)));
  return {
    origin: { ...pose.position },
    direction: length3(dir) > EPS ? dir : { x: 0, y: 0, z: -1 },
  };
}

function resolveStageRayYUp(
  explicitRay: WorkbenchRayYUp | null | undefined,
  fallbackPose: XRPoseTransform,
): WorkbenchRayYUp {
  if (explicitRay && isFiniteVec3(explicitRay.origin) && isFiniteVec3(explicitRay.direction)) {
    const dir = normalize3(explicitRay.direction);
    if (length3(dir) > EPS) {
      return {
        origin: { ...explicitRay.origin },
        direction: dir,
      };
    }
  }
  return deriveForwardRayFromPoseYUp(fallbackPose);
}

/**
 * Resolve a raw hand-tracking or controller input sample into a normalized pointer with
 * hysteresis-debounced grab engagement (`hand-pinch` or `controller-grip`).
 */
export function resolveGrabInputPointer(
  sample: XRGrabInputSample,
  currentlyEngaged: boolean,
  config: XRGrabConfig = DEFAULT_XR_GRAB_CONFIG,
): XRResolvedPointer {
  const cancelPressed = Boolean(sample.cancelPressed);
  const trackedFlag = sample.tracked !== false;

  if (sample.inputKind === "hand-pinch") {
    const hasThumb = isFinitePose(sample.thumbTipPoseYUp);
    const hasIndex = isFinitePose(sample.indexTipPoseYUp);
    const hasExplicitPinch = isFinitePose(sample.pinchPoseYUp);

    let poseStageYUp: XRPoseTransform | null = null;
    let pinchDistanceM: number | null = null;

    if (hasThumb && hasIndex) {
      const thumb = sample.thumbTipPoseYUp!;
      const index = sample.indexTipPoseYUp!;
      pinchDistanceM = distance3(thumb.position, index.position);
      const orientation = hasExplicitPinch
        ? normalizeQuat(sample.pinchPoseYUp!.orientation)
        : isFinitePose(sample.wristPoseYUp)
          ? normalizeQuat(sample.wristPoseYUp!.orientation)
          : normalizeQuat(index.orientation);
      poseStageYUp = {
        position: hasExplicitPinch
          ? { ...sample.pinchPoseYUp!.position }
          : {
              x: (thumb.position.x + index.position.x) * 0.5,
              y: (thumb.position.y + index.position.y) * 0.5,
              z: (thumb.position.z + index.position.z) * 0.5,
            },
        orientation,
      };
    } else if (hasExplicitPinch) {
      poseStageYUp = {
        position: { ...sample.pinchPoseYUp!.position },
        orientation: normalizeQuat(sample.pinchPoseYUp!.orientation),
      };
    } else if (isFinitePose(sample.wristPoseYUp)) {
      poseStageYUp = {
        position: { ...sample.wristPoseYUp!.position },
        orientation: normalizeQuat(sample.wristPoseYUp!.orientation),
      };
    }

    if (!trackedFlag || !poseStageYUp) {
      return {
        hand: sample.hand,
        inputKind: "hand-pinch",
        tracked: false,
        poseStageYUp: { position: { x: 0, y: 0, z: 0 }, orientation: IDENTITY_QUAT },
        rayStageYUp: { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 } },
        pinchDistanceM,
        actuatorValue: 0,
        engaged: false,
        cancelPressed,
      };
    }

    const releaseDist = Math.max(config.pinchReleaseDistanceM, config.pinchEngageDistanceM);
    let actuatorValue: number;
    if (sample.pinchStrength !== undefined && Number.isFinite(sample.pinchStrength)) {
      actuatorValue = clamp(sample.pinchStrength, 0, 1);
    } else if (pinchDistanceM !== null) {
      const span = Math.max(releaseDist - config.pinchEngageDistanceM, 1e-4);
      actuatorValue = clamp(1 - (pinchDistanceM - config.pinchEngageDistanceM) / span, 0, 1);
    } else {
      actuatorValue = sample.pinching ? 1 : 0;
    }

    let engaged: boolean;
    if (sample.pinching !== undefined) {
      engaged = Boolean(sample.pinching);
    } else if (pinchDistanceM !== null) {
      engaged = currentlyEngaged
        ? pinchDistanceM <= releaseDist + EPS
        : pinchDistanceM <= config.pinchEngageDistanceM + EPS;
    } else {
      engaged = currentlyEngaged
        ? actuatorValue >= config.pinchReleaseStrength - EPS
        : actuatorValue >= config.pinchEngageStrength - EPS;
    }

    return {
      hand: sample.hand,
      inputKind: "hand-pinch",
      tracked: true,
      poseStageYUp,
      rayStageYUp: resolveStageRayYUp(sample.targetRayYUp, poseStageYUp),
      pinchDistanceM,
      actuatorValue,
      engaged,
      cancelPressed,
    };
  }

  // Controller grip / trigger path
  if (!trackedFlag || !isFinitePose(sample.gripPoseYUp)) {
    return {
      hand: sample.hand,
      inputKind: "controller-grip",
      tracked: false,
      poseStageYUp: { position: { x: 0, y: 0, z: 0 }, orientation: IDENTITY_QUAT },
      rayStageYUp: { origin: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 0, z: -1 } },
      pinchDistanceM: null,
      actuatorValue: 0,
      engaged: false,
      cancelPressed,
    };
  }

  const poseStageYUp: XRPoseTransform = {
    position: { ...sample.gripPoseYUp.position },
    orientation: normalizeQuat(sample.gripPoseYUp.orientation),
  };
  const squeeze = sample.squeeze !== undefined && Number.isFinite(sample.squeeze)
    ? clamp(sample.squeeze, 0, 1)
    : 0;
  const trigger =
    config.allowControllerTriggerGrab &&
    sample.trigger !== undefined &&
    Number.isFinite(sample.trigger)
      ? clamp(sample.trigger, 0, 1)
      : 0;
  const actuatorValue = Math.max(squeeze, trigger);

  const engaged =
    sample.grabbing !== undefined
      ? Boolean(sample.grabbing)
      : currentlyEngaged
        ? actuatorValue >= config.gripReleaseThreshold - EPS
        : actuatorValue >= config.gripEngageThreshold - EPS;

  return {
    hand: sample.hand,
    inputKind: "controller-grip",
    tracked: true,
    poseStageYUp,
    rayStageYUp: resolveStageRayYUp(sample.targetRayYUp, poseStageYUp),
    pinchDistanceM: null,
    actuatorValue,
    engaged,
    cancelPressed,
  };
}

/** Closest point and surface distance [m] from `point` to an axis-aligned box `box`. */
function closestPointOnAabb(point: Vec3, box: Aabb3): { readonly point: Vec3; readonly distanceM: number } {
  const closest: Vec3 = {
    x: clamp(point.x, box.min.x, box.max.x),
    y: clamp(point.y, box.min.y, box.max.y),
    z: clamp(point.z, box.min.z, box.max.z),
  };
  return { point: closest, distanceM: distance3(point, closest) };
}

/** Exact closest point and surface distance [m] from `point` to a resolved primitive shape volume. */
function closestPointOnVolume(
  point: Vec3,
  vol: ResolvedShapeVolume,
): { readonly point: Vec3; readonly distanceM: number } {
  const p = vol.primitive;
  if (p.kind === "sphere") {
    const delta = sub3(point, vol.worldCenter);
    const dist = length3(delta);
    if (dist <= p.radius) {
      return { point, distanceM: 0 };
    }
    const dir = normalize3(delta);
    return {
      point: {
        x: vol.worldCenter.x + dir.x * p.radius,
        y: vol.worldCenter.y + dir.y * p.radius,
        z: vol.worldCenter.z + dir.z * p.radius,
      },
      distanceM: dist - p.radius,
    };
  }

  const local = inverseTransformPoint(point, vol.worldCenter, vol.worldOrientation);
  if (p.kind === "box") {
    const hx = p.sizeX * 0.5;
    const hy = p.sizeY * 0.5;
    const hz = p.sizeZ * 0.5;
    const clampedLocal: Vec3 = {
      x: clamp(local.x, -hx, hx),
      y: clamp(local.y, -hy, hy),
      z: clamp(local.z, -hz, hz),
    };
    return {
      point: transformPoint(clampedLocal, vol.worldCenter, vol.worldOrientation),
      distanceM: distance3(local, clampedLocal),
    };
  }

  // Cylinder aligned with local +Z axis
  const halfLen = p.length * 0.5;
  const clampedZ = clamp(local.z, -halfLen, halfLen);
  const radialLen = Math.hypot(local.x, local.y);
  let clampedX = local.x;
  let clampedY = local.y;
  if (radialLen > p.radius && radialLen > EPS) {
    const ratio = p.radius / radialLen;
    clampedX *= ratio;
    clampedY *= ratio;
  }
  const clampedLocal: Vec3 = { x: clampedX, y: clampedY, z: clampedZ };
  return {
    point: transformPoint(clampedLocal, vol.worldCenter, vol.worldOrientation),
    distanceM: distance3(local, clampedLocal),
  };
}

/**
 * Find the nearest grabbable instance within `config.directGrabRadiusStageM` of `pointerStagePosYUp`,
 * accounting for the active workbench scale and yaw.
 */
export function findDirectGrabCandidate(params: {
  readonly pointerStagePosYUp: XRVector3Tuple;
  readonly pickables: readonly PickableInstance[];
  readonly workbenchTransform?: WorkbenchTransform;
  readonly config?: XRGrabConfig;
  readonly excludedInstanceIds?: ReadonlySet<string>;
}): XRGrabCandidate | null {
  const transform = params.workbenchTransform ?? IDENTITY_WORKBENCH_TRANSFORM;
  const config = params.config ?? DEFAULT_XR_GRAB_CONFIG;
  const scale = Math.max(transform.scale, EPS);
  const maxRadiusStageM = Math.max(0, config.directGrabRadiusStageM);
  const pointerKinetra = stagePointYUpToKinetra(params.pointerStagePosYUp, transform);

  let best: {
    readonly candidate: XRGrabCandidate;
    readonly centerDistKinetra: number;
  } | null = null;

  for (const inst of params.pickables) {
    if (params.excludedInstanceIds?.has(inst.id)) continue;

    let surface = closestPointOnAabb(pointerKinetra, inst.bounds);
    if (inst.volumes.length > 0) {
      let bestVol: { readonly point: Vec3; readonly distanceM: number } | null = null;
      for (const vol of inst.volumes) {
        const res = closestPointOnVolume(pointerKinetra, vol);
        if (!bestVol || res.distanceM < bestVol.distanceM) {
          bestVol = res;
        }
      }
      if (bestVol) {
        surface = bestVol;
      }
    }

    const distanceStageM = surface.distanceM * scale;
    if (distanceStageM > maxRadiusStageM + 1e-9) {
      continue;
    }

    const centerDistKinetra = distance3(pointerKinetra, inst.position);
    const candidate: XRGrabCandidate = {
      instanceId: inst.id,
      partId: inst.partId,
      partName: inst.partName,
      mode: "direct",
      distanceStageM,
      distanceKinetraM: surface.distanceM,
      hitPointKinetra: cleanVec3(surface.point),
    };

    if (!best) {
      best = { candidate, centerDistKinetra };
      continue;
    }

    const surfDiff = candidate.distanceStageM - best.candidate.distanceStageM;
    if (surfDiff < -1e-6) {
      best = { candidate, centerDistKinetra };
    } else if (Math.abs(surfDiff) <= 1e-6) {
      const centerDiff = centerDistKinetra - best.centerDistKinetra;
      if (centerDiff < -1e-6) {
        best = { candidate, centerDistKinetra };
      } else if (
        Math.abs(centerDiff) <= 1e-6 &&
        candidate.instanceId.localeCompare(best.candidate.instanceId) < 0
      ) {
        best = { candidate, centerDistKinetra };
      }
    }
  }

  return best?.candidate ?? null;
}

/**
 * Find the nearest grabbable instance intersected by `rayStageYUp` within `config.rayMaxDistanceStageM`,
 * unprojecting the stage ray into canonical Kinetra +Z-up space.
 */
export function findRayGrabCandidate(params: {
  readonly rayStageYUp: WorkbenchRayYUp;
  readonly pickables: readonly PickableInstance[];
  readonly workbenchTransform?: WorkbenchTransform;
  readonly config?: XRGrabConfig;
  readonly excludedInstanceIds?: ReadonlySet<string>;
}): XRGrabCandidate | null {
  const transform = params.workbenchTransform ?? IDENTITY_WORKBENCH_TRANSFORM;
  const config = params.config ?? DEFAULT_XR_GRAB_CONFIG;
  const scale = Math.max(transform.scale, EPS);
  const maxDistStageM = Math.max(0, config.rayMaxDistanceStageM);

  const filtered = params.excludedInstanceIds && params.excludedInstanceIds.size > 0
    ? params.pickables.filter((p) => !params.excludedInstanceIds!.has(p.id))
    : params.pickables;

  if (filtered.length === 0) return null;

  const kinetraRay = stageRayYUpToKinetraRay(params.rayStageYUp, transform);
  if (length3(kinetraRay.direction) <= EPS) return null;

  const hits = raycastInstances(kinetraRay, filtered);
  for (const hit of hits) {
    const distanceStageM = hit.distanceM * scale;
    if (distanceStageM > maxDistStageM + 1e-9) {
      continue;
    }
    const inst = filtered.find((p) => p.id === hit.instanceId);
    if (!inst) continue;
    return {
      instanceId: inst.id,
      partId: inst.partId,
      partName: inst.partName,
      mode: "ray",
      distanceStageM,
      distanceKinetraM: hit.distanceM,
      hitPointKinetra: cleanVec3(hit.point),
    };
  }
  return null;
}

/**
 * Resolve the highest-priority grab target for a hand/controller pointer:
 * direct proximity grab takes precedence over ray grab when both are enabled.
 */
export function findGrabCandidate(params: {
  readonly pointer: XRResolvedPointer;
  readonly pickables: readonly PickableInstance[];
  readonly workbenchTransform?: WorkbenchTransform;
  readonly config?: XRGrabConfig;
  readonly excludedInstanceIds?: ReadonlySet<string>;
}): XRGrabCandidate | null {
  const config = params.config ?? DEFAULT_XR_GRAB_CONFIG;
  if (!params.pointer.tracked) return null;

  if (config.allowDirectGrab) {
    const direct = findDirectGrabCandidate({
      pointerStagePosYUp: params.pointer.poseStageYUp.position,
      pickables: params.pickables,
      workbenchTransform: params.workbenchTransform,
      config,
      excludedInstanceIds: params.excludedInstanceIds,
    });
    if (direct) return direct;
  }

  if (config.allowRayGrab) {
    return findRayGrabCandidate({
      rayStageYUp: params.pointer.rayStageYUp,
      pickables: params.pickables,
      workbenchTransform: params.workbenchTransform,
      config,
      excludedInstanceIds: params.excludedInstanceIds,
    });
  }

  return null;
}

/**
 * Compute the rigid local offset of an instance pose relative to the pointer pose at grab start,
 * both expressed in canonical Kinetra +Z-up SI coordinates.
 *
 * Guarantees exact zero-jump handoff (`evaluateGrabbedPoseKinetra(startPointer, offset) === startInstance`).
 */
export function computeGrabLocalOffsetKinetra(
  startPointerPoseKinetra: XRGrabPoseKinetra,
  startInstancePoseKinetra: XRGrabPoseKinetra,
): { readonly localOffsetPos: Vec3; readonly localOffsetQuat: Quaternion } {
  const ptrQ = normalizeQuat(startPointerPoseKinetra.orientation);
  const ptrQInv = conjugateQuat(ptrQ);
  const deltaWorld = sub3(startInstancePoseKinetra.position, startPointerPoseKinetra.position);
  return {
    localOffsetPos: rotateVec3ByQuat(deltaWorld, ptrQInv),
    localOffsetQuat: normalizeQuat(multiplyQuat(ptrQInv, normalizeQuat(startInstancePoseKinetra.orientation))),
  };
}

/**
 * Evaluate the new canonical Kinetra +Z-up SI rigid pose of a grabbed instance from the
 * pointer's current XR stage pose and active workbench transform.
 *
 * Rigid attachment invariant:
 *   `p_obj = p_ptr + R(q_ptr) * localOffsetPos`
 *   `q_obj = q_ptr * localOffsetQuat`
 * where `(p_ptr, q_ptr) = stagePoseYUpToKinetra(pointerStagePoseYUp, workbenchTransform)`.
 */
export function evaluateGrabbedPoseKinetra(params: {
  readonly pointerStagePoseYUp: XRPoseTransform;
  readonly localOffsetPosKinetra: Vec3;
  readonly localOffsetQuatKinetra: Quaternion;
  readonly workbenchTransform?: WorkbenchTransform;
}): XRGrabPoseKinetra {
  const transform = params.workbenchTransform ?? IDENTITY_WORKBENCH_TRANSFORM;
  const ptrKinetra = stagePoseYUpToKinetra(params.pointerStagePoseYUp, transform);
  const ptrQ = normalizeQuat(ptrKinetra.orientation);
  const rotatedOffset = rotateVec3ByQuat(params.localOffsetPosKinetra, ptrQ);
  return {
    position: cleanVec3(add3(ptrKinetra.position, rotatedOffset)),
    orientation: cleanQuat(multiplyQuat(ptrQ, normalizeQuat(params.localOffsetQuatKinetra))),
  };
}

/**
 * Propagate a root instance's rigid motion `(startRoot -> currentRoot)` across all instances
 * rigidly carried with it (e.g. a sub-assembly joined by existing `Joint` edges).
 */
export function computeCarriedAssemblyPoses(params: {
  readonly rootInstanceId: string;
  readonly startRootPose: XRGrabPoseKinetra;
  readonly currentRootPose: XRGrabPoseKinetra;
  readonly members: readonly InstancePoseSnapshot[];
}): Readonly<Record<string, XRGrabPoseKinetra>> {
  const startQ = normalizeQuat(params.startRootPose.orientation);
  const currentQ = normalizeQuat(params.currentRootPose.orientation);
  const qDelta = normalizeQuat(multiplyQuat(currentQ, conjugateQuat(startQ)));

  const out: Record<string, XRGrabPoseKinetra> = {
    [params.rootInstanceId]: {
      position: cleanVec3(params.currentRootPose.position),
      orientation: cleanQuat(currentQ),
    },
  };

  for (const member of params.members) {
    if (member.id === params.rootInstanceId) continue;
    const relPos = sub3(member.position, params.startRootPose.position);
    const carriedPos = cleanVec3(add3(params.currentRootPose.position, rotateVec3ByQuat(relPos, qDelta)));
    const carriedQ = cleanQuat(multiplyQuat(qDelta, normalizeQuat(member.orientation)));
    out[member.id] = { position: carriedPos, orientation: carriedQ };
  }

  return out;
}

/** Return true if a pose moved or rotated beyond the configured no-op tolerances. */
export function hasPoseChangedBeyondTolerance(
  start: XRGrabPoseKinetra,
  end: XRGrabPoseKinetra,
  config: Pick<XRGrabConfig, "minPositionChangeM" | "minAngleChangeRad"> = DEFAULT_XR_GRAB_CONFIG,
): boolean {
  const dist = distance3(start.position, end.position);
  if (dist > config.minPositionChangeM) return true;
  const angle = quatAngleBetween(start.orientation, end.orientation);
  return angle > config.minAngleChangeRad;
}

/** Convert a Kinetra pose `{ position, orientation }` cleanly to a normalized `XRGrabPoseKinetra`. */
export function normalizeKinetraPose(
  position: WorldPosition,
  orientation: Quaternion,
): XRGrabPoseKinetra {
  return {
    position: cleanVec3(position),
    orientation: cleanQuat(orientation),
  };
}
