import type { Quaternion, WorldPosition } from "@kinetra/schemas";
import { normalizeQuat } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import {
  kinetraPoseToXrYUp,
  kinetraPosToXrYUp,
  kinetraQuatToXrYUp,
  xrYUpPoseToKinetra,
  xrYUpPosToKinetra,
  xrYUpQuatToKinetra,
} from "../coordinates.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import {
  kinetraPoseToStageYUp,
  projectYUpPointToStage,
  projectYUpQuatToStage,
  stagePointToProjectYUp,
  stagePoseYUpToKinetra,
  stageQuatToProjectYUp,
} from "../workbench/math.ts";
import type {
  KinetraSiPose,
  OpenXRReferenceSpace,
  OpenXRStagePose,
  OpenXRStagePosePair,
} from "./contract.ts";

/**
 * Exact right-handed coordinate transforms between:
 * - Kinetra canonical world (`+Z` up, `+X` right, `+Y` forward, SI metres)
 * - WebXR / Three.js space (`+Y` up, `+X` right, `-Z` forward, SI metres)
 * - OpenXR stage space (`+Y` up, `+X` right, `-Z` forward, SI metres; `STAGE` / `LOCAL_FLOOR`),
 *   optionally composed with a client-only `WorkbenchTransform` (scale, yaw around `+Y`, offset).
 *
 * Mathematical basis (`docs/architecture/client-adapter.md` G4):
 * - OpenXR 1.0/1.1 (`XrPosef`) and WebXR both define a right-handed `+Y` up, `+X` right, `-Z` forward
 *   coordinate system in SI metres.
 * - Therefore, Kinetra `+Z`-up → OpenXR `+Y`-up is the exact rigid rotation $R_x(-\pi/2)$:
 *     $v_{\text{OpenXR}} = (v_x,\; v_z,\; -v_y)$
 *     $q_{\text{OpenXR}} = (q_x,\; q_z,\; -q_y,\; q_w)$ (normalized)
 *   and its analytical inverse OpenXR `+Y`-up → Kinetra `+Z`-up is $R_x(+\pi/2)$:
 *     $v_{\text{Kinetra}} = (v_x,\; -v_z,\; v_y)$
 *     $q_{\text{Kinetra}} = (q_x,\; -q_z,\; q_y,\; q_w)$ (normalized)
 * - When a `WorkbenchTransform` is supplied, stage projection applies `T * R_y(yaw) * S(scale)`
 *   on top of the `+Y`-up project pose without ever mutating canonical SI project coordinates.
 */

export const DEFAULT_OPENXR_STAGE_REFERENCE_SPACE: OpenXRReferenceSpace = "STAGE";

function isFinitePoseFields(
  p: { readonly x: number; readonly y: number; readonly z: number },
  q: { readonly x: number; readonly y: number; readonly z: number; readonly w: number },
): boolean {
  if (
    !Number.isFinite(p.x) ||
    !Number.isFinite(p.y) ||
    !Number.isFinite(p.z) ||
    !Number.isFinite(q.x) ||
    !Number.isFinite(q.y) ||
    !Number.isFinite(q.z) ||
    !Number.isFinite(q.w)
  ) {
    return false;
  }
  const norm = Math.hypot(q.x, q.y, q.z, q.w);
  return Number.isFinite(norm) && norm > 1e-9;
}

export function isFiniteOpenXRStagePose(pose: OpenXRStagePose | null | undefined): pose is OpenXRStagePose {
  if (!pose || !pose.positionValid || !pose.orientationValid) return false;
  return isFinitePoseFields(pose.position, pose.orientation);
}

export function isFiniteKinetraSiPose(pose: KinetraSiPose | null | undefined): pose is KinetraSiPose {
  if (!pose) return false;
  return isFinitePoseFields(pose.position, pose.orientation);
}

/**
 * Map a Kinetra canonical `+Z`-up SI pose into an OpenXR `+Y`-up stage pose.
 * When `workbench` is provided, applies the view-only workbench transform (`scale`, `yawRad`, `positionYUp`).
 */
export function kinetraSiPoseToOpenXRStage(
  position: Pick<WorldPosition, "x" | "y" | "z">,
  orientation: Quaternion,
  options?: {
    readonly referenceSpace?: OpenXRReferenceSpace;
    readonly workbench?: WorkbenchTransform | null;
  },
): OpenXRStagePose {
  const referenceSpace = options?.referenceSpace ?? DEFAULT_OPENXR_STAGE_REFERENCE_SPACE;
  const transformed = options?.workbench
    ? kinetraPoseToStageYUp(position, orientation, options.workbench)
    : kinetraPoseToXrYUp(position, orientation);

  return {
    position: transformed.position,
    orientation: transformed.orientation,
    referenceSpace,
    positionValid: true,
    orientationValid: true,
  };
}

/**
 * Map an OpenXR `+Y`-up stage pose back into Kinetra canonical `+Z`-up SI coordinates.
 * Returns `null` when the pose is untracked (`!positionValid || !orientationValid`) or non-finite.
 */
export function openXRStagePoseToKinetraSi(
  stagePose: OpenXRStagePose | null | undefined,
  options?: {
    readonly workbench?: WorkbenchTransform | null;
  },
): KinetraSiPose | null {
  if (!isFiniteOpenXRStagePose(stagePose)) {
    return null;
  }
  const yUpPose: XRPoseTransform = {
    position: stagePose.position,
    orientation: normalizeQuat(stagePose.orientation),
  };
  return options?.workbench
    ? stagePoseYUpToKinetra(yUpPose, options.workbench)
    : xrYUpPoseToKinetra(yUpPose);
}

/**
 * Map a WebXR `+Y`-up pose into an OpenXR `+Y`-up stage pose (exact identity when no workbench
 * offset is applied; composes `WorkbenchTransform` when present).
 */
export function webXrYUpPoseToOpenXRStage(
  webXrPose: XRPoseTransform,
  options?: {
    readonly referenceSpace?: OpenXRReferenceSpace;
    readonly workbench?: WorkbenchTransform | null;
  },
): OpenXRStagePose {
  const referenceSpace = options?.referenceSpace ?? DEFAULT_OPENXR_STAGE_REFERENCE_SPACE;
  const position = options?.workbench
    ? projectYUpPointToStage(webXrPose.position, options.workbench)
    : { ...webXrPose.position };
  const orientation = options?.workbench
    ? projectYUpQuatToStage(webXrPose.orientation, options.workbench)
    : normalizeQuat(webXrPose.orientation);

  return {
    position,
    orientation,
    referenceSpace,
    positionValid: true,
    orientationValid: true,
  };
}

/**
 * Map an OpenXR `+Y`-up stage pose back into a WebXR `+Y`-up pose (unprojecting `WorkbenchTransform`
 * when supplied). Returns `null` when the OpenXR pose is invalid or untracked.
 */
export function openXRStagePoseToWebXrYUp(
  stagePose: OpenXRStagePose | null | undefined,
  options?: {
    readonly workbench?: WorkbenchTransform | null;
  },
): XRPoseTransform | null {
  if (!isFiniteOpenXRStagePose(stagePose)) {
    return null;
  }
  const position = options?.workbench
    ? stagePointToProjectYUp(stagePose.position, options.workbench)
    : { ...stagePose.position };
  const orientation = options?.workbench
    ? stageQuatToProjectYUp(stagePose.orientation, options.workbench)
    : normalizeQuat(stagePose.orientation);

  return { position, orientation };
}

/**
 * Build a synchronized pose bundle `(kinetra +Z-up, webxr +Y-up, openxr stage +Y-up)` from
 * a canonical Kinetra SI pose so adapters can inspect or verify cross-runtime parity.
 */
export function buildOpenXRStagePosePair(
  kinetraPose: KinetraSiPose,
  options?: {
    readonly referenceSpace?: OpenXRReferenceSpace;
    readonly workbench?: WorkbenchTransform | null;
  },
): OpenXRStagePosePair {
  const normalizedKinetra: KinetraSiPose = {
    position: {
      x: kinetraPose.position.x,
      y: kinetraPose.position.y,
      z: kinetraPose.position.z,
    },
    orientation: normalizeQuat(kinetraPose.orientation),
  };
  const webxrYUp: XRPoseTransform = {
    position: kinetraPosToXrYUp(normalizedKinetra.position),
    orientation: kinetraQuatToXrYUp(normalizedKinetra.orientation),
  };
  const openxrStage = webXrYUpPoseToOpenXRStage(webxrYUp, options);
  return {
    kinetra: normalizedKinetra,
    webxrYUp,
    openxrStage,
  };
}

/**
 * Re-export exact vector/quaternion primitives for callers working directly with OpenXR tuples.
 */
export {
  kinetraPosToXrYUp as kinetraPosToOpenXRStageYUp,
  kinetraQuatToXrYUp as kinetraQuatToOpenXRStageYUp,
  xrYUpPosToKinetra as openXRStageYUpPosToKinetra,
  xrYUpQuatToKinetra as openXRStageYUpQuatToKinetra,
};
