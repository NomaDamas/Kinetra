import { cleanQuat } from "../../gizmo/math.ts";
import {
  GHOST_PREVIEW_HONESTY_NOTE,
  type ProposalGhostDiff,
} from "../../proposal/index.ts";
import {
  evaluateAcceptGate,
  type ProposalActionState,
  type ProposalChangeItem,
} from "../../proposal-actions/index.ts";
import {
  add3,
  conjugateQuat,
  distance3,
  length3,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  sub3,
} from "../../viewport/math.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import { isFinitePose } from "../grab/math.ts";
import type { WorkbenchRayYUp, WorkbenchTransform } from "../workbench/contract.ts";
import {
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  quatFromYawYUp,
  viewerHorizontalForwardYUp,
} from "../workbench/math.ts";
import {
  SC11_XR_PROPOSAL_METRICS,
  type XRProposalActionConfig,
  type XRProposalCardEntry,
  type XRProposalInteractionAction,
  type XRProposalSpatialButton,
  type XRProposalSpatialMetrics,
  type XRSpatialComShift,
  type XRSpatialGhostNode,
  type XRSpatialGhostScene,
} from "./contract.ts";

/**
 * Pure spatial geometry, ghost projection, and hand/controller hit-testing for the XR Proposal
 * Action Card (`XR-03c`, Issue #216).
 *
 * Responsibilities:
 * - Project `ProposalGhostDiff` instances and CoM shift into XR stage `+Y-up` room coordinates
 *   using `WorkbenchTransform` (never mutating `baseProject` or `previewProject`, D1/D7).
 * - Compute world-anchored spatial card poses in front of the viewer or above the proposal ghost
 *   (`headLocked: false`, SC-11 §6).
 * - Compute physical spatial action buttons on the card surface and perform direct-touch + ray
 *   hit-testing so hand tracking (pinch) and tracked controllers (trigger) produce identical
 *   press-and-release ("뗄 때 확정") interactions (SC-11 §2, S16).
 */

const EPS = 1e-9;

function cleanZero(v: number): number {
  return v === 0 ? 0 : v;
}

/** Transform a panel-local point `(x, y, z)` [m] into XR stage `+Y-up` coordinates. */
export function proposalPanelLocalToStageYUp(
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
export function stagePointToProposalPanelLocalM(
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
 * Collect instance IDs touched by the currently selected `ProposalChangeItem`s so spatial
 * ghost nodes reflect partial-accept checkboxes cleanly.
 */
export function collectSelectedInstanceIds(
  items: readonly ProposalChangeItem[],
  selectedItemIds: readonly string[],
): ReadonlySet<string> {
  const selectedSet = new Set(selectedItemIds);
  const instanceIds = new Set<string>();
  for (const item of items) {
    if (!selectedSet.has(item.id)) continue;
    for (const key of [...item.creates, ...item.modifies, ...item.removes]) {
      if (key.startsWith("instance:")) {
        instanceIds.add(key.slice("instance:".length));
      }
    }
    for (const removedId of item.removedInstanceIds) {
      instanceIds.add(removedId);
    }
  }
  return instanceIds;
}

/**
 * Project a `ProposalGhostDiff` into XR stage `+Y-up` coordinates using `workbenchTransform`.
 *
 * Pure function: never mutates `diff`, `actionState`, or any `Project` (D1, D7).
 */
export function projectProposalGhostToStageYUp(params: {
  readonly proposalId: string;
  readonly diff: ProposalGhostDiff;
  readonly actionState: ProposalActionState;
  readonly visible: boolean;
  readonly highlightedInstanceId: string | null;
  readonly workbenchTransform: WorkbenchTransform;
}): XRSpatialGhostScene {
  const { diff, actionState, workbenchTransform } = params;
  const allSelected =
    actionState.graph.items.length === 0 ||
    actionState.selectedItemIds.length === actionState.graph.items.length;
  const selectedInstances = allSelected
    ? null
    : collectSelectedInstanceIds(actionState.graph.items, actionState.selectedItemIds);

  const nodes: XRSpatialGhostNode[] = [];
  let sumX = 0;
  let sumY = 0;
  let sumZ = 0;
  let centerCount = 0;

  for (const change of diff.allChanges) {
    const beforeStagePoseYUp = change.before
      ? kinetraPoseToStageYUp(
          change.before.position,
          change.before.orientation,
          workbenchTransform,
        )
      : null;
    const afterStagePoseYUp = change.after
      ? kinetraPoseToStageYUp(
          change.after.position,
          change.after.orientation,
          workbenchTransform,
        )
      : null;

    const anchorPose = afterStagePoseYUp ?? beforeStagePoseYUp;
    if (anchorPose) {
      sumX += anchorPose.position.x;
      sumY += anchorPose.position.y;
      sumZ += anchorPose.position.z;
      centerCount += 1;
    }

    const includedInSelection = selectedInstances === null || selectedInstances.has(change.id);

    nodes.push({
      id: change.id,
      kind: change.kind,
      partId: change.partId,
      partName: change.partName,
      beforePickable: change.before,
      afterPickable: change.after,
      beforeStagePoseYUp,
      afterStagePoseYUp,
      stageScale: workbenchTransform.scale,
      translationDeltaM: change.translationDeltaM,
      rotationDeltaRad: change.rotationDeltaRad,
      highlighted: params.highlightedInstanceId === change.id,
      includedInSelection,
      outOfCatalog: change.outOfCatalog,
      diff: change,
    });
  }

  let comShift: XRSpatialComShift | null = null;
  if (diff.baseMass && diff.previewMass) {
    const beforeKinetraM = diff.baseMass.centerOfMassM;
    const afterKinetraM = diff.previewMass.centerOfMassM;
    comShift = {
      beforeKinetraM,
      afterKinetraM,
      beforeStageYUp: kinetraPointToStageYUp(beforeKinetraM, workbenchTransform),
      afterStageYUp: kinetraPointToStageYUp(afterKinetraM, workbenchTransform),
      shiftDistanceM: distance3(beforeKinetraM, afterKinetraM),
    };
  }

  const stageCenterYUp: XRVector3Tuple | null =
    centerCount > 0
      ? {
          x: cleanZero(sumX / centerCount),
          y: cleanZero(sumY / centerCount),
          z: cleanZero(sumZ / centerCount),
        }
      : comShift
        ? { ...comShift.afterStageYUp }
        : null;

  return {
    proposalId: params.proposalId,
    visible: params.visible,
    nodes,
    addedCount: diff.added.length,
    movedCount: diff.moved.length,
    modifiedCount: diff.modified.length,
    removedCount: diff.removed.length,
    comShift,
    stageCenterYUp,
    workbenchScale: workbenchTransform.scale,
    honestyNote: GHOST_PREVIEW_HONESTY_NOTE,
    projectMutated: false,
  };
}

/**
 * Compute a world-anchored floating pose for the XR Proposal Card (`headLocked: false`, SC-11 §6).
 *
 * - `"spatial"` (default): positioned in front of the viewer and slightly to the right so it sits
 *   beside the left wrist library palette (`XR-03a`) without blocking the workpiece.
 * - `"proposal-anchored"`: placed above the ghost centroid, facing the viewer horizontally.
 * - `"hand-anchored"`: hovers cleanly above the supplied hand pose along `+Y`.
 */
export function computeProposalCardPoseYUp(params: {
  readonly anchorMode: XRProposalActionConfig["anchorMode"];
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly ghostStageCenterYUp?: XRVector3Tuple | null;
  readonly handPoseYUp?: XRPoseTransform | null;
  readonly metrics?: XRProposalSpatialMetrics;
}): XRPoseTransform | null {
  const metrics = params.metrics ?? SC11_XR_PROPOSAL_METRICS;

  if (params.anchorMode === "hand-anchored" && isFinitePose(params.handPoseYUp)) {
    const ori = normalizeQuat(params.handPoseYUp.orientation);
    return {
      position: {
        x: cleanZero(params.handPoseYUp.position.x),
        y: cleanZero(params.handPoseYUp.position.y + 0.16),
        z: cleanZero(params.handPoseYUp.position.z),
      },
      orientation: cleanQuat(ori),
    };
  }

  if (params.anchorMode === "proposal-anchored" && params.ghostStageCenterYUp) {
    const pos: XRVector3Tuple = {
      x: cleanZero(params.ghostStageCenterYUp.x),
      y: cleanZero(Math.max(0.35, params.ghostStageCenterYUp.y + metrics.proposalAnchorClearanceM)),
      z: cleanZero(params.ghostStageCenterYUp.z),
    };
    if (isFinitePose(params.viewerPoseYUp)) {
      const dx = params.viewerPoseYUp.position.x - pos.x;
      const dz = params.viewerPoseYUp.position.z - pos.z;
      const yawRad = Math.hypot(dx, dz) > EPS ? Math.atan2(dx, dz) : 0;
      return {
        position: pos,
        orientation: cleanQuat(quatFromYawYUp(yawRad)),
      };
    }
    return {
      position: pos,
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    };
  }

  if (!isFinitePose(params.viewerPoseYUp)) {
    return null;
  }

  const forward = viewerHorizontalForwardYUp(params.viewerPoseYUp.orientation);
  // Right-handed +Y-up: right = forward x up = (-forward.z, 0, forward.x)
  const rightRaw: XRVector3Tuple = { x: -forward.z, y: 0, z: forward.x };
  const right = length3(rightRaw) > EPS ? normalize3(rightRaw) : { x: 1, y: 0, z: 0 };

  const position: XRVector3Tuple = {
    x: cleanZero(
      params.viewerPoseYUp.position.x +
        forward.x * metrics.spatialStandOffM +
        right.x * metrics.spatialLateralOffsetM,
    ),
    y: cleanZero(
      Math.max(0.3, params.viewerPoseYUp.position.y + metrics.spatialVerticalOffsetM),
    ),
    z: cleanZero(
      params.viewerPoseYUp.position.z +
        forward.z * metrics.spatialStandOffM +
        right.z * metrics.spatialLateralOffsetM,
    ),
  };

  // Orient panel +Z normal to face toward the viewer horizontally.
  const yawRad = Math.atan2(-forward.x, -forward.z);
  return {
    position,
    orientation: cleanQuat(quatFromYawYUp(yawRad)),
  };
}

/**
 * Lay out the spatial action buttons for the active proposal card in panel-local & XR stage space.
 * Strictly zero `"primary"` buttons (SC-11 §0 #3).
 */
export function computeProposalSpatialButtons(params: {
  readonly entry: XRProposalCardEntry | null;
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly metrics?: XRProposalSpatialMetrics;
}): readonly XRProposalSpatialButton[] {
  const { entry, panelPoseStageYUp } = params;
  if (!entry) return [];

  const metrics = params.metrics ?? SC11_XR_PROPOSAL_METRICS;
  const { actionState, ghostVisible, partialModeOpen } = entry;
  const status = actionState.status;

  interface ButtonSpec {
    readonly id: XRProposalInteractionAction;
    readonly label: string;
    readonly enabled: boolean;
    readonly variant: "secondary" | "ghost" | "danger";
  }

  const specs: ButtonSpec[] = [];

  if (status === "pending") {
    if (partialModeOpen) {
      const partialGate = evaluateAcceptGate(actionState, "partial");
      const hasRemovals = partialGate.needsRemovalConfirmation || entry.diff.hasRemovals;
      specs.push(
        {
          id: "accept_partial",
          label: `${actionState.selectedItemIds.length}개 적용`,
          enabled: partialGate.allowed,
          variant: hasRemovals ? "danger" : "secondary",
        },
        {
          id: "cancel_partial",
          label: "취소",
          enabled: true,
          variant: "ghost",
        },
      );
    } else {
      const allGate = evaluateAcceptGate(actionState, "all");
      specs.push(
        {
          id: "toggle_ghost",
          label: ghostVisible ? "미리보기 끄기" : "미리보기",
          enabled: true,
          variant: "secondary",
        },
        {
          id: "accept_all",
          label: "수락",
          enabled: allGate.allowed,
          variant: entry.diff.hasRemovals ? "danger" : "secondary",
        },
        {
          id: "open_partial",
          label: "부분 수락",
          enabled: actionState.graph.items.length > 0,
          variant: "secondary",
        },
        {
          id: "reject",
          label: "거절",
          enabled: true,
          variant: "ghost",
        },
      );
    }
  } else if (status === "accepted_all" || status === "accepted_partial") {
    specs.push({
      id: "undo",
      label: "되돌리기",
      enabled: true,
      variant: "secondary",
    });
  } else if (status === "rejected" || status === "undone") {
    specs.push({
      id: "reopen",
      label: "다시 열기",
      enabled: true,
      variant: "ghost",
    });
  }

  const count = specs.length;
  if (count === 0) return [];

  const gap = metrics.buttonGapStageM;
  const maxAvailableW = metrics.panelWidthStageM - 0.04;
  const btnW = Math.min(
    metrics.buttonWidthStageM,
    (maxAvailableW - gap * (count - 1)) / count,
  );
  const btnH = metrics.buttonHeightStageM;
  const totalW = count * btnW + (count - 1) * gap;
  const startX = -totalW * 0.5 + btnW * 0.5;
  // Footer bar near bottom edge of spatial panel
  const rowY = -metrics.panelHeightStageM * 0.5 + btnH * 0.5 + 0.024;

  return specs.map((spec, index) => {
    const localCenterM: XRVector3Tuple = {
      x: cleanZero(startX + index * (btnW + gap)),
      y: cleanZero(rowY),
      z: 0,
    };
    const stageCenterYUp = panelPoseStageYUp
      ? proposalPanelLocalToStageYUp(localCenterM, panelPoseStageYUp)
      : null;

    return {
      id: spec.id,
      label: spec.label,
      enabled: spec.enabled,
      variant: spec.variant,
      localCenterM,
      stageCenterYUp,
      widthStageM: btnW,
      heightStageM: btnH,
    };
  });
}

export interface XRProposalButtonHit {
  readonly button: XRProposalSpatialButton;
  readonly mode: "direct" | "ray";
  readonly distanceStageM: number;
  readonly hitPointStageYUp: XRVector3Tuple;
}

/**
 * Hit-test a hand pose or controller target ray against the spatial proposal card buttons.
 * Prefers direct proximity touch and falls back to ray intersection with the panel plane (`z_local = 0`).
 */
export function hitTestProposalButtons(params: {
  readonly buttons: readonly XRProposalSpatialButton[];
  readonly panelPoseStageYUp: XRPoseTransform | null;
  readonly pointerStagePoseYUp?: XRPoseTransform | null;
  readonly rayStageYUp?: WorkbenchRayYUp | null;
  readonly metrics?: XRProposalSpatialMetrics;
}): XRProposalButtonHit | null {
  if (!params.panelPoseStageYUp || params.buttons.length === 0) return null;
  if (!isFinitePose(params.panelPoseStageYUp)) return null;

  const metrics = params.metrics ?? SC11_XR_PROPOSAL_METRICS;
  const directRadius = metrics.directTouchRadiusStageM;
  const maxRayDist = metrics.maxRayDistanceStageM;

  // 1. Direct touch against button bounding boxes in panel-local space
  if (isFinitePose(params.pointerStagePoseYUp)) {
    const localPt = stagePointToProposalPanelLocalM(
      params.pointerStagePoseYUp.position,
      params.panelPoseStageYUp,
    );
    if (Math.abs(localPt.z) <= directRadius) {
      let bestDirect: XRProposalButtonHit | null = null;
      for (const button of params.buttons) {
        const halfW = button.widthStageM * 0.5;
        const halfH = button.heightStageM * 0.5;
        const dx = Math.max(0, Math.abs(localPt.x - button.localCenterM.x) - halfW);
        const dy = Math.max(0, Math.abs(localPt.y - button.localCenterM.y) - halfH);
        const dist = Math.hypot(dx, dy, localPt.z);
        if (dist <= directRadius) {
          if (!bestDirect || dist < bestDirect.distanceStageM) {
            bestDirect = {
              button,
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

  // 2. Ray intersection against panel plane (`z_local = 0`)
  if (params.rayStageYUp) {
    const invOri = conjugateQuat(normalizeQuat(params.panelPoseStageYUp.orientation));
    const localOrigin = stagePointToProposalPanelLocalM(
      params.rayStageYUp.origin,
      params.panelPoseStageYUp,
    );
    const localDir = normalize3(rotateVec3ByQuat(params.rayStageYUp.direction, invOri));
    if (Math.abs(localDir.z) > EPS) {
      const t = -localOrigin.z / localDir.z;
      if (t >= 0 && t <= maxRayDist) {
        const hitX = localOrigin.x + localDir.x * t;
        const hitY = localOrigin.y + localDir.y * t;
        for (const button of params.buttons) {
          const halfW = button.widthStageM * 0.5;
          const halfH = button.heightStageM * 0.5;
          if (
            Math.abs(hitX - button.localCenterM.x) <= halfW + EPS &&
            Math.abs(hitY - button.localCenterM.y) <= halfH + EPS
          ) {
            const hitStage = proposalPanelLocalToStageYUp(
              { x: hitX, y: hitY, z: 0 },
              params.panelPoseStageYUp,
            );
            return {
              button,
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
