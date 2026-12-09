import type { PartDef, Quaternion, WorldPosition } from "@kinetra/schemas";
import { cleanQuat, cleanVec3 } from "../../gizmo/math.ts";
import { computeGroundSeatZ } from "../../gizmo/placement.ts";
import {
  add3,
  conjugateQuat,
  dot3,
  IDENTITY_QUAT,
  length3,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  scale3,
  sub3,
} from "../../viewport/math.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import type { XRGrabHand, XRGrabPoseKinetra } from "../grab/contract.ts";
import { isFinitePose } from "../grab/math.ts";
import type { WorkbenchRayYUp, WorkbenchTransform } from "../workbench/contract.ts";
import {
  kinetraPoseToStageYUp,
  quatFromYawYUp,
  stagePoseYUpToKinetra,
  viewerHorizontalForwardYUp,
} from "../workbench/math.ts";
import {
  SC11_XR_PALETTE_METRICS,
  type XRPaletteGridSlot,
  type XRPaletteSpatialMetrics,
} from "./contract.ts";

/**
 * Pure spatial geometry for the XR Library Palette (`XR-03a`, Issue #214).
 *
 * Responsibilities:
 * - Compute non-head-locked world/wrist panel poses in XR stage `+Y-up` space (SC-11 §6).
 * - Compute deterministic 2D spatial grid cell poses on the palette surface.
 * - Perform direct-touch and target-ray hit-testing against palette grid slots so users can
 *   grab parts directly off the spatial palette with either hand tracking or controllers.
 * - Evaluate palette return-zone proximity (dropping back onto the palette cancels cleanly)
 *   and workbench-scale-aware ground seating in canonical Kinetra `+Z-up` SI metres.
 */

const EPS = 1e-9;

function cleanZero(v: number): number {
  return v === 0 ? 0 : v;
}

/**
 * Compute the spatial pose of the palette when anchored to the user's wrist (`anchorMode: "wrist"`).
 * Offsets slightly along the wrist's palm normal (`+Y` in wrist local frame) so the panel hovers
 * cleanly above the forearm without clipping the hand mesh.
 */
export function computeWristPalettePoseYUp(
  wristPoseYUp: XRPoseTransform,
  metrics: XRPaletteSpatialMetrics = SC11_XR_PALETTE_METRICS,
): XRPoseTransform {
  const orientation = normalizeQuat(wristPoseYUp.orientation);
  const palmNormal = rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, orientation);
  const offset = scale3(palmNormal, metrics.wristOffsetNormalM);
  const pos = add3(wristPoseYUp.position, offset);
  return {
    position: {
      x: cleanZero(pos.x),
      y: cleanZero(pos.y),
      z: cleanZero(pos.z),
    },
    orientation: cleanQuat(orientation),
  };
}

/**
 * Compute a world-anchored floating palette pose in front of the viewer (`anchorMode: "spatial"`).
 * Computed ONCE on demand (open / recenter / switch mode) and NEVER head-locked frame-by-frame
 * (SC-11 §6: "패널을 시선에 고정(head-locked)하지 않는다").
 */
export function computeFloatingPalettePoseYUp(params: {
  readonly viewerPoseYUp: XRPoseTransform;
  readonly side?: XRGrabHand;
  readonly metrics?: XRPaletteSpatialMetrics;
}): XRPoseTransform {
  const metrics = params.metrics ?? SC11_XR_PALETTE_METRICS;
  const side = params.side ?? "left";
  const forward = viewerHorizontalForwardYUp(params.viewerPoseYUp.orientation);
  // In right-handed +Y-up space, right = forward x up = (-forward.z, 0, forward.x)
  const rightRaw: XRVector3Tuple = { x: -forward.z, y: 0, z: forward.x };
  const right = length3(rightRaw) > EPS ? normalize3(rightRaw) : { x: 1, y: 0, z: 0 };
  const lateralSign = side === "left" ? -1 : 1;

  const position: XRVector3Tuple = {
    x: cleanZero(
      params.viewerPoseYUp.position.x +
        forward.x * metrics.spatialStandOffM +
        right.x * (lateralSign * metrics.spatialLateralOffsetM),
    ),
    y: cleanZero(
      Math.max(0.25, params.viewerPoseYUp.position.y + metrics.spatialVerticalOffsetM),
    ),
    z: cleanZero(
      params.viewerPoseYUp.position.z +
        forward.z * metrics.spatialStandOffM +
        right.z * (lateralSign * metrics.spatialLateralOffsetM),
    ),
  };

  // Orient panel +Z normal to face toward the viewer horizontally (no roll/pitch motion sickness).
  const toViewerX = -forward.x;
  const toViewerZ = -forward.z;
  // Panel local +Z rotated by yaw around +Y is (sin(yaw), 0, cos(yaw))
  const yawRad = Math.atan2(toViewerX, toViewerZ);
  return {
    position,
    orientation: cleanQuat(quatFromYawYUp(yawRad)),
  };
}

/** Transform a panel-local point `(x, y, z)` [m] into XR stage `+Y-up` coordinates. */
export function panelLocalPointToStageYUp(
  localPointM: XRVector3Tuple,
  panelPoseStageYUp: XRPoseTransform,
): XRVector3Tuple {
  const rotated = rotateVec3ByQuat(localPointM, normalizeQuat(panelPoseStageYUp.orientation));
  const world = add3(panelPoseStageYUp.position, rotated);
  return {
    x: cleanZero(world.x),
    y: cleanZero(world.y),
    z: cleanZero(world.z),
  };
}

/** Inverse-transform an XR stage `+Y-up` point into panel-local coordinates `(x, y, z)` [m]. */
export function stagePointToPanelLocalM(
  stagePointYUp: XRVector3Tuple,
  panelPoseStageYUp: XRPoseTransform,
): XRVector3Tuple {
  const invOri = conjugateQuat(normalizeQuat(panelPoseStageYUp.orientation));
  const delta = sub3(stagePointYUp, panelPoseStageYUp.position);
  const local = rotateVec3ByQuat(delta, invOri);
  return {
    x: cleanZero(local.x),
    y: cleanZero(local.y),
    z: cleanZero(local.z),
  };
}

/**
 * Lay out visible palette items onto a uniform spatial grid in panel-local metres
 * (and project each cell center into XR stage space when `panelPoseStageYUp` is known).
 */
export function computePaletteGridSlots(params: {
  readonly itemKind: "part" | "saved-assembly";
  readonly itemIds: readonly string[];
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly metrics?: XRPaletteSpatialMetrics;
}): readonly XRPaletteGridSlot[] {
  const metrics = params.metrics ?? SC11_XR_PALETTE_METRICS;
  const cols = Math.max(1, Math.floor(metrics.gridColumns));
  const cellW = metrics.tileWidthStageM;
  const cellH = metrics.tileHeightStageM;
  const gap = metrics.tileGapStageM;

  const totalGridW = cols * cellW + (cols - 1) * gap;
  const startX = -totalGridW * 0.5 + cellW * 0.5;
  // Start below header & category strip (top 22% of panel height).
  const topY = metrics.panelHeightStageM * 0.28 - cellH * 0.5;

  return params.itemIds.map((id, index) => {
    const row = Math.floor(index / cols);
    const column = index % cols;
    const localCenterM: XRVector3Tuple = {
      x: cleanZero(startX + column * (cellW + gap)),
      y: cleanZero(topY - row * (cellH + gap)),
      z: 0,
    };
    const stageCenterYUp = params.panelPoseStageYUp
      ? panelLocalPointToStageYUp(localCenterM, params.panelPoseStageYUp)
      : null;

    return {
      itemKind: params.itemKind,
      id,
      row,
      column,
      localCenterM,
      stageCenterYUp,
      widthStageM: cellW,
      heightStageM: cellH,
    };
  });
}

export interface XRPaletteSlotHit {
  readonly slot: XRPaletteGridSlot;
  readonly mode: "direct" | "ray";
  readonly distanceStageM: number;
  readonly hitPointStageYUp: XRVector3Tuple;
}

/**
 * Hit-test a hand/controller pose or target ray against the spatial palette grid slots.
 * Prefers direct proximity touch (when the fingertip/grip is within `directRadiusStageM` of a tile)
 * and falls back to ray intersection with the panel plane (`z_local = 0`).
 */
export function hitTestPaletteGrid(params: {
  readonly slots: readonly XRPaletteGridSlot[];
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly pointerStagePoseYUp?: XRPoseTransform | null;
  readonly rayStageYUp?: WorkbenchRayYUp | null;
  readonly directRadiusStageM?: number;
  readonly maxRayDistanceStageM?: number;
}): XRPaletteSlotHit | null {
  if (!params.panelPoseStageYUp || params.slots.length === 0) return null;
  if (!isFinitePose(params.panelPoseStageYUp)) return null;

  const directRadius = params.directRadiusStageM ?? 0.045;
  const maxRayDist = params.maxRayDistanceStageM ?? 4.0;

  // 1. Direct proximity hit against tile rectangle in panel-local space
  if (isFinitePose(params.pointerStagePoseYUp)) {
    const localPt = stagePointToPanelLocalM(
      params.pointerStagePoseYUp.position,
      params.panelPoseStageYUp,
    );
    if (Math.abs(localPt.z) <= directRadius) {
      let bestDirect: XRPaletteSlotHit | null = null;
      for (const slot of params.slots) {
        const halfW = slot.widthStageM * 0.5;
        const halfH = slot.heightStageM * 0.5;
        const dx = Math.max(0, Math.abs(localPt.x - slot.localCenterM.x) - halfW);
        const dy = Math.max(0, Math.abs(localPt.y - slot.localCenterM.y) - halfH);
        const dist = Math.hypot(dx, dy, localPt.z);
        if (dist <= directRadius) {
          if (!bestDirect || dist < bestDirect.distanceStageM) {
            bestDirect = {
              slot,
              mode: "direct",
              distanceStageM: dist,
              hitPointStageYUp: { ...params.pointerStagePoseYUp.position },
            };
          }
        }
      }
      if (bestDirect) return bestDirect;
    }
  }

  // 2. Ray intersection against the panel plane (z_local = 0)
  if (params.rayStageYUp) {
    const invOri = conjugateQuat(normalizeQuat(params.panelPoseStageYUp.orientation));
    const localOrigin = stagePointToPanelLocalM(params.rayStageYUp.origin, params.panelPoseStageYUp);
    const localDir = normalize3(rotateVec3ByQuat(params.rayStageYUp.direction, invOri));
    if (Math.abs(localDir.z) > EPS) {
      const t = -localOrigin.z / localDir.z;
      if (t >= 0 && t <= maxRayDist) {
        const hitX = localOrigin.x + localDir.x * t;
        const hitY = localOrigin.y + localDir.y * t;
        for (const slot of params.slots) {
          const halfW = slot.widthStageM * 0.5;
          const halfH = slot.heightStageM * 0.5;
          if (
            Math.abs(hitX - slot.localCenterM.x) <= halfW + EPS &&
            Math.abs(hitY - slot.localCenterM.y) <= halfH + EPS
          ) {
            const hitStage = panelLocalPointToStageYUp(
              { x: hitX, y: hitY, z: 0 },
              params.panelPoseStageYUp,
            );
            return {
              slot,
              mode: "ray",
              distanceStageM: t,
              hitPointStageYUp: hitStage,
            };
          }
        }
      }
    }
  }

  return null;
}

/**
 * Check whether a stage-space pointer position is still inside the palette's cancel/return zone.
 * Releasing a grabbed part while still over the palette cancels placement cleanly without emitting
 * a command (prevents accidental duplicate spawns when tapping a tile).
 */
export function isPointInPaletteReturnZone(params: {
  readonly stagePointYUp: XRVector3Tuple;
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly metrics?: XRPaletteSpatialMetrics;
}): boolean {
  if (!params.panelPoseStageYUp || !isFinitePose(params.panelPoseStageYUp)) {
    return false;
  }
  const metrics = params.metrics ?? SC11_XR_PALETTE_METRICS;
  const local = stagePointToPanelLocalM(params.stagePointYUp, params.panelPoseStageYUp);
  const halfW = metrics.panelWidthStageM * 0.5 + metrics.paletteReturnZoneRadiusM * 0.5;
  const halfH = metrics.panelHeightStageM * 0.5 + metrics.paletteReturnZoneRadiusM * 0.5;
  return (
    Math.abs(local.x) <= halfW &&
    Math.abs(local.y) <= halfH &&
    Math.abs(local.z) <= metrics.paletteReturnZoneRadiusM
  );
}

/**
 * Convert a held hand/controller stage pose (`+Y-up`) into canonical Kinetra `+Z-up` SI placement
 * coordinates, optionally seating the part flush onto `z = groundZM` when released near or below
 * the workbench ground plane (prevents ground penetration on drop).
 */
export function resolvePaletteDropPoseKinetra(params: {
  readonly pointerStagePoseYUp: XRPoseTransform;
  readonly workbenchTransform: WorkbenchTransform;
  readonly partDef?: PartDef;
  readonly seatNearGroundPlane: boolean;
  readonly groundSnapClearanceM: number;
  readonly groundZM: number;
}): {
  readonly poseKinetra: XRGrabPoseKinetra;
  readonly poseStageYUp: XRPoseTransform;
  readonly seatedOnGround: boolean;
} {
  const rawKinetra = stagePoseYUpToKinetra(params.pointerStagePoseYUp, params.workbenchTransform);
  const orientation: Quaternion = cleanQuat(normalizeQuat(rawKinetra.orientation));
  let position: WorldPosition = cleanVec3(rawKinetra.position);
  let seatedOnGround = false;

  if (params.seatNearGroundPlane) {
    const seatZ = computeGroundSeatZ(params.partDef, orientation, params.groundZM);
    // If the part's bottom would penetrate the ground or is within groundSnapClearanceM above it,
    // seat it cleanly flush on z = groundZM.
    if (position.z <= seatZ + params.groundSnapClearanceM) {
      position = cleanVec3({ x: position.x, y: position.y, z: seatZ });
      seatedOnGround = true;
    }
  }

  const poseKinetra: XRGrabPoseKinetra = { position, orientation };
  const poseStageYUp = kinetraPoseToStageYUp(position, orientation, params.workbenchTransform);
  return { poseKinetra, poseStageYUp, seatedOnGround };
}

/**
 * Compute a safe default quick-place stage pose in front of the panel or workbench origin
 * when a user triggers placement via button/keyboard without a tracked 3D pointer pose.
 */
export function computeDefaultQuickPlaceStagePoseYUp(params: {
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly workbenchTransform: WorkbenchTransform;
  readonly standoffM?: number;
}): XRPoseTransform {
  const standoff = params.standoffM ?? 0.25;
  if (params.panelPoseStageYUp && isFinitePose(params.panelPoseStageYUp)) {
    const ori = normalizeQuat(params.panelPoseStageYUp.orientation);
    const panelForward = rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, ori);
    const pos = add3(params.panelPoseStageYUp.position, scale3(panelForward, standoff));
    return {
      position: { x: cleanZero(pos.x), y: cleanZero(pos.y), z: cleanZero(pos.z) },
      orientation: IDENTITY_QUAT,
    };
  }
  return {
    position: {
      x: cleanZero(params.workbenchTransform.positionYUp.x),
      y: cleanZero(params.workbenchTransform.positionYUp.y + 0.05),
      z: cleanZero(params.workbenchTransform.positionYUp.z),
    },
    orientation: IDENTITY_QUAT,
  };
}

/** Compute palm-normal alignment cosine toward viewer (delegatable helper for wrist reveal). */
export function computePalmViewerDot(
  wristPoseYUp: XRPoseTransform,
  viewerPoseYUp: XRPoseTransform,
): number {
  const palmNormal = normalize3(
    rotateVec3ByQuat({ x: 0, y: 1, z: 0 }, normalizeQuat(wristPoseYUp.orientation)),
  );
  const toViewer = normalize3(sub3(viewerPoseYUp.position, wristPoseYUp.position));
  return dot3(palmNormal, toViewer);
}
