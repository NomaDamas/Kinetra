import type { Badge, MassProperties, Project, Source } from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import type { DesignDriftReport } from "../../modes/contract.ts";
import { distance3, normalizeQuat } from "../../viewport/math.ts";
import { TIMELINE_MS_PER_SECOND, type TimelineFrameEntry, type TimelineState } from "../../timeline/contract.ts";
import { resolveTimelineScenePoses } from "../../timeline/engine.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import {
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  quatFromYawYUp,
  viewerHorizontalForwardYUp,
} from "../workbench/math.ts";
import {
  DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG,
  DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG,
  FORBIDDEN_XR_RUN_VIEW_PHRASES,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  SC11_XR_RUN_VIEW_METRICS,
  XR_RUN_VIEW_COPY,
  type XRBodyTrajectoryTrail,
  type XRPerformanceBudgetConfig,
  type XRPerformanceBudgetSnapshot,
  type XRPerformanceBudgetStatus,
  type XRPerformanceMeasurementOrigin,
  type XRRunSpatialNodePose,
  type XRSpatialHonestyBanner,
  type XRSpatialV5BadgeOverlay,
  type XRTrajectoryPoint,
  type XRTrajectoryTrailConfig,
} from "./contract.ts";

/**
 * Pure Spatial Projection, Trajectory Trails, V5 Badge Overlays, Spatial L1 Honesty Banner,
 * and Performance Budget Calculations for `XRRunView` (`XR-05`, Issue #220).
 *
 * Guarantees:
 * - Zero mutation of `Project`, `TimelineState`, or buffered `Frame` objects (D1 / V4).
 * - Zero client-side physics duplication or extrapolation: every spatial pose and trajectory
 *   trail vertex comes exclusively from Core Hub frames buffered in `TimelineState`.
 * - Exact coordinate conversion: Kinetra canonical +Z-up SI metres -> XR Stage +Y-up via
 *   `WorkbenchTransform` (`XR-01d`).
 * - World-anchored overlays (`headLocked: false`, SC-11 §6) and non-dismissible L1 honesty banner.
 */

const DESIGN_DISPLACEMENT_EPSILON_M = 1e-4;
const OVERLAY_VERTICAL_CLEARANCE_STAGE_M = 0.12;
const CORE_SIM_TRAIL_SOURCE: Source = Object.freeze({
  ref: "kinetra:core:run-stream:trajectory-trail",
  locator: "코어 허브 실행 프레임에서 기록된 강체 궤적 (보기 전용)",
});
const CORE_SIM_POSE_SOURCE: Source = Object.freeze({
  ref: "kinetra:core:run-stream:body-pose",
  locator: "코어 허브 실행 프레임에서 받은 현재 시뮬레이션 변위",
});

/** Resolved spatial node projection bundle returned by `buildXRRunSpatialNodes`. */
export interface XRRunSpatialNodesResult {
  readonly nodes: readonly XRRunSpatialNodePose[];
  readonly nodeById: Readonly<Record<string, XRRunSpatialNodePose>>;
  readonly designDrift: DesignDriftReport | null;
}

/** Default identity workbench transform (1:1 scale at stage origin, zero yaw). */
export const DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM: WorkbenchTransform = Object.freeze({
  positionYUp: Object.freeze({ x: 0, y: 0, z: 0 }),
  yawRad: 0,
  scale: 1,
});

function mapSchemaBadgeToValueBadge(badge: Badge | undefined | null): ValueBadgeKind {
  switch (badge) {
    case "sim":
    case "cite":
    case "default":
    case "declared":
    case "estimate":
      return badge;
    default:
      return "default";
  }
}

/**
 * Resolve every project instance's current pose from `TimelineState` and project it into XR stage
 * `+Y-up` coordinates using the view-only `WorkbenchTransform`.
 */
export function buildXRRunSpatialNodes(params: {
  readonly timeline: TimelineState;
  readonly project: Project | null;
  readonly workbenchTransform: WorkbenchTransform;
}): XRRunSpatialNodesResult {
  const { timeline, project, workbenchTransform } = params;
  const resolved = resolveTimelineScenePoses(timeline, project);

  const partNameById = new Map<string, string>();
  for (const part of project?.design?.parts ?? []) {
    partNameById.set(part.id, part.name);
  }

  const baselineById = timeline.designBaseline?.posesByInstanceId ?? {};
  const nodes: XRRunSpatialNodePose[] = [];
  const nodeById: Record<string, XRRunSpatialNodePose> = {};

  for (const pose of resolved.poses) {
    const stagePose = kinetraPoseToStageYUp(
      pose.position,
      pose.orientation,
      workbenchTransform,
    );
    const baseline = baselineById[pose.instanceId];
    const displacementFromDesignM = baseline
      ? distance3(pose.position, baseline.position)
      : 0;
    const displacedFromDesign = displacementFromDesignM > DESIGN_DISPLACEMENT_EPSILON_M;

    const node: XRRunSpatialNodePose = {
      instanceId: pose.instanceId,
      partId: pose.partId,
      partName: partNameById.get(pose.partId) ?? pose.partId,
      bodyId: pose.bodyId,
      poseSource: pose.source,
      tick: pose.tick,
      simTimeS: pose.simTimeS,
      kinetraPosition: pose.position,
      kinetraOrientation: pose.orientation,
      stagePositionYUp: stagePose.position,
      stageOrientationYUp: stagePose.orientation,
      displacedFromDesign,
      displacementFromDesignM,
    };
    nodes.push(node);
    nodeById[node.instanceId] = node;
  }

  return {
    nodes,
    nodeById,
    designDrift: resolved.designDrift,
  };
}

/**
 * Build spatial trajectory trails for every simulated body from recorded Core Hub frames up to the
 * active playback cursor (`timeline.currentIndex`).
 *
 * - Returns an empty array when `trailsEnabled` is false, when reset to `design_pose`, or when no
 *   frames are buffered.
 * - Never alters recorded ticks or positions; subsamples only redundant stationary points below
 *   `minSegmentLengthM` (always keeping the first and active cursor samples) and caps each trail
 *   at `maxPointsPerBody` for XR frame-budget discipline.
 */
export function buildXRTrajectoryTrails(params: {
  readonly timeline: TimelineState;
  readonly project: Project | null;
  readonly workbenchTransform: WorkbenchTransform;
  readonly enabled: boolean;
  readonly config?: Partial<XRTrajectoryTrailConfig>;
}): readonly XRBodyTrajectoryTrail[] {
  const { timeline, project, workbenchTransform, enabled } = params;
  if (!enabled) return [];
  if (timeline.playbackStatus === "design_pose") return [];
  if (timeline.frames.length === 0 || timeline.currentIndex < 0) return [];

  const maxPoints = Math.max(
    2,
    Math.floor(params.config?.maxPointsPerBody ?? DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG.maxPointsPerBody),
  );
  const minSegmentM = Math.max(
    0,
    params.config?.minSegmentLengthM ?? DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG.minSegmentLengthM,
  );

  const partNameByInstance = new Map<string, string>();
  const partNameById = new Map<string, string>();
  for (const part of project?.design?.parts ?? []) {
    partNameById.set(part.id, part.name);
  }
  for (const inst of project?.design?.instances ?? []) {
    partNameByInstance.set(inst.id, partNameById.get(inst.part) ?? inst.part);
  }

  const endIndex = Math.min(timeline.currentIndex, timeline.frames.length - 1);
  const visibleFrames: readonly TimelineFrameEntry[] = timeline.frames.slice(0, endIndex + 1);

  const bodyOrder: readonly string[] =
    timeline.run.bodyOrder.length > 0
      ? timeline.run.bodyOrder
      : Object.keys(visibleFrames[0]?.posesByBody ?? {});

  const bodyRefById = new Map(timeline.run.bodies.map((b) => [b.id, b] as const));

  const trails: XRBodyTrajectoryTrail[] = [];

  for (const bodyId of bodyOrder) {
    const bodyRef = bodyRefById.get(bodyId);
    const instanceIds = bodyRef?.instances ?? [];
    const primaryLabel =
      instanceIds.length > 0
        ? (partNameByInstance.get(instanceIds[0]!) ?? instanceIds[0]!)
        : bodyId;

    const rawPoints: XRTrajectoryPoint[] = [];
    let totalArcLengthM = 0;
    let peakSpeedMps = 0;
    let prevAccepted: XRTrajectoryPoint | null = null;
    let prevRawPos: { readonly x: number; readonly y: number; readonly z: number } | null = null;
    let prevRawTimeS: number | null = null;

    for (let i = 0; i < visibleFrames.length; i += 1) {
      const entry = visibleFrames[i]!;
      const pose = entry.posesByBody[bodyId];
      if (!pose) continue;

      let speedMps = 0;
      if (prevRawPos !== null && prevRawTimeS !== null) {
        const dt = entry.simTimeS - prevRawTimeS;
        const ds = distance3(pose.position, prevRawPos);
        totalArcLengthM += ds;
        if (dt > 1e-9 && Number.isFinite(ds)) {
          speedMps = ds / dt;
          if (speedMps > peakSpeedMps) {
            peakSpeedMps = speedMps;
          }
        }
      }
      prevRawPos = pose.position;
      prevRawTimeS = entry.simTimeS;

      const isFirst = rawPoints.length === 0;
      const isLast = i === visibleFrames.length - 1;
      const distFromPrevAccepted = prevAccepted
        ? distance3(pose.position, prevAccepted.kinetraPosition)
        : Infinity;

      if (isFirst || isLast || distFromPrevAccepted >= minSegmentM) {
        const pt: XRTrajectoryPoint = {
          tick: entry.tick,
          simTimeS: entry.simTimeS,
          kinetraPosition: {
            x: pose.position.x,
            y: pose.position.y,
            z: pose.position.z,
          },
          stagePositionYUp: kinetraPointToStageYUp(pose.position, workbenchTransform),
          speedMps,
        };
        rawPoints.push(pt);
        prevAccepted = pt;
      }
    }

    if (rawPoints.length === 0) continue;

    let finalPoints = rawPoints;
    let truncated = false;
    if (rawPoints.length > maxPoints) {
      truncated = true;
      finalPoints = rawPoints.slice(rawPoints.length - maxPoints);
    }

    trails.push({
      bodyId,
      label: primaryLabel,
      instanceIds,
      points: finalPoints,
      totalArcLengthM,
      peakSpeedMps,
      truncated,
      badge: "sim",
      source: CORE_SIM_TRAIL_SOURCE,
    });
  }

  return trails;
}

/**
 * Build world-anchored spatial V5 provenance badge overlays for running bodies (`headLocked: false`).
 *
 * Surfaces:
 * - Live displacement readout (`badge: "sim"`, unit `"m"`) when a body is currently driven
 *   by Core Hub frames (`poseSource === "live_frame"`),
 * - Authoritative server `MassProperties` per instance (`mass.badge`, unit `"kg"`) when
 *   at design pose and server mass properties are supplied, OR
 * - Declared/default pose provenance from the read-only `Project`.
 *
 * Never invents physics values when server `MassProperties` is absent.
 */
export function buildXRSpatialV5BadgeOverlays(params: {
  readonly nodes: readonly XRRunSpatialNodePose[];
  readonly project: Project | null;
  readonly massPropertiesByInstance?: Readonly<Record<string, MassProperties>> | null;
  readonly engineOnline: boolean;
  readonly enabled: boolean;
}): readonly XRSpatialV5BadgeOverlay[] {
  const { nodes, project, massPropertiesByInstance, engineOnline, enabled } = params;
  if (!enabled || nodes.length === 0) return [];

  const instanceById = new Map(
    (project?.design?.instances ?? []).map((inst) => [inst.id, inst] as const),
  );
  const overlays: XRSpatialV5BadgeOverlay[] = [];

  for (const node of nodes) {
    const inst = instanceById.get(node.instanceId);
    const serverMass = massPropertiesByInstance?.[node.instanceId] ?? null;
    const rawY = node.stagePositionYUp.y + OVERLAY_VERTICAL_CLEARANCE_STAGE_M;
    const anchorPos: XRVector3Tuple = {
      x: node.stagePositionYUp.x === 0 ? 0 : node.stagePositionYUp.x,
      y: rawY === 0 ? 0 : rawY,
      z: node.stagePositionYUp.z === 0 ? 0 : node.stagePositionYUp.z,
    };

    if (node.poseSource === "live_frame") {
      overlays.push({
        id: `v5-sim-disp-${node.instanceId}`,
        targetKind: "run_metric",
        instanceId: node.instanceId,
        bodyId: node.bodyId,
        label: `${node.partName} 변위`,
        valueText: node.displacementFromDesignM.toFixed(2),
        unit: "m",
        badge: "sim",
        stale: !engineOnline,
        source: CORE_SIM_POSE_SOURCE,
        stagePositionYUp: anchorPos,
        headLocked: false,
      });
    } else if (serverMass && Number.isFinite(serverMass.mass.value)) {
      const badge = mapSchemaBadgeToValueBadge(serverMass.mass.badge);
      overlays.push({
        id: `v5-mass-${node.instanceId}`,
        targetKind: "instance",
        instanceId: node.instanceId,
        bodyId: node.bodyId,
        label: `${node.partName} 질량`,
        valueText: serverMass.mass.value.toFixed(2),
        unit: serverMass.mass.unit || "kg",
        badge,
        stale: badge === "sim" && !engineOnline,
        source: serverMass.mass.source,
        stagePositionYUp: anchorPos,
        headLocked: false,
      });
    } else if (inst) {
      const badge = mapSchemaBadgeToValueBadge(inst.pose.badge);
      overlays.push({
        id: `v5-pose-${node.instanceId}`,
        targetKind: "instance",
        instanceId: node.instanceId,
        bodyId: node.bodyId,
        label: `${node.partName} 배치`,
        valueText: `z ${node.kinetraPosition.z.toFixed(2)}`,
        unit: "m",
        badge,
        stale: false,
        source: inst.pose.source,
        stagePositionYUp: anchorPos,
        headLocked: false,
      });
    }
  }

  return overlays;
}

/**
 * Compute the world-anchored spatial L1 honesty banner (`"1회 실행. 판정이 아닙니다"`).
 *
 * Always positioned in XR stage space (`headLocked: false`, SC-11 §6) either directly in front of
 * the viewer at ergonomic stand-off or above the workbench origin, facing horizontally toward the
 * viewer without locking to head pitch/roll.
 */
export function computeXRSpatialHonestyBanner(params: {
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly workbenchTransform: WorkbenchTransform;
}): XRSpatialHonestyBanner {
  const { viewerPoseYUp, workbenchTransform } = params;
  let poseStageYUp: XRPoseTransform;

  if (viewerPoseYUp) {
    const forward = viewerHorizontalForwardYUp(viewerPoseYUp.orientation);
    const yawToFaceViewer = Math.atan2(-forward.x, -forward.z);
    const bx = viewerPoseYUp.position.x + forward.x * SC11_XR_RUN_VIEW_METRICS.bannerStandOffM;
    const by = viewerPoseYUp.position.y + SC11_XR_RUN_VIEW_METRICS.bannerVerticalOffsetM;
    const bz = viewerPoseYUp.position.z + forward.z * SC11_XR_RUN_VIEW_METRICS.bannerStandOffM;
    poseStageYUp = {
      position: {
        x: bx === 0 ? 0 : bx,
        y: by === 0 ? 0 : by,
        z: bz === 0 ? 0 : bz,
      },
      orientation: normalizeQuat(quatFromYawYUp(yawToFaceViewer)),
    };
  } else {
    const bx = workbenchTransform.positionYUp.x;
    const by = Math.max(workbenchTransform.positionYUp.y, 0.85) + SC11_XR_RUN_VIEW_METRICS.bannerVerticalOffsetM;
    const bz = workbenchTransform.positionYUp.z - SC11_XR_RUN_VIEW_METRICS.bannerStandOffM * 0.5;
    poseStageYUp = {
      position: {
        x: bx === 0 ? 0 : bx,
        y: by === 0 ? 0 : by,
        z: bz === 0 ? 0 : bz,
      },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    };
  }

  return {
    visible: true,
    dismissible: false,
    headLocked: false,
    level: "L1",
    strengthBars: 2,
    phrase: L1_HONESTY_LABEL,
    narrowPhrase: L1_HONESTY_LABEL_NARROW,
    l3Notice: L3_HONESTY_LABEL,
    verdict: null,
    poseStageYUp,
    widthStageM: SC11_XR_RUN_VIEW_METRICS.bannerWidthStageM,
    heightStageM: SC11_XR_RUN_VIEW_METRICS.bannerHeightStageM,
  };
}

/**
 * Evaluate XR frame pacing and scene complexity against the active headset refresh-rate budget.
 *
 * Explicitly labels emulated or unmeasured frames with `needsHardwareVerification: true` and
 * `[확인 필요]` (`docs/decisions/headset.md` A0-07 / XR-06 honesty rule).
 */
export function computeXRPerformanceBudget(params: {
  readonly frameDeltasMs: readonly number[];
  readonly nominalFrameRateHz: number | null;
  readonly measurementOrigin: XRPerformanceMeasurementOrigin;
  readonly bodyCount: number;
  readonly trailVertexCount: number;
  readonly config?: Partial<XRPerformanceBudgetConfig>;
}): XRPerformanceBudgetSnapshot {
  const cfg: XRPerformanceBudgetConfig = {
    ...DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG,
    ...params.config,
  };

  const hasSessionRate =
    params.nominalFrameRateHz !== null &&
    Number.isFinite(params.nominalFrameRateHz) &&
    params.nominalFrameRateHz > 0;
  const targetFps = hasSessionRate ? params.nominalFrameRateHz! : cfg.defaultTargetFps;
  const targetFpsBadge: ValueBadgeKind = hasSessionRate ? "cite" : "default";
  const targetFpsSource: Source = hasSessionRate
    ? Object.freeze({
        ref: "webxr:session.frameRate",
        locator: "활성 WebXR 세션 공칭 주사율",
      })
    : cfg.provenance.source;

  const frameBudgetMs = TIMELINE_MS_PER_SECOND / targetFps;
  const validSamples = params.frameDeltasMs.filter((d) => Number.isFinite(d) && d > 0);
  const sampleCount = validSamples.length;
  const sceneComplexityWarning =
    params.bodyCount > cfg.recommendedMaxBodies ||
    params.trailVertexCount > cfg.recommendedMaxTrailVertices;

  const needsHardwareVerification = params.measurementOrigin !== "native";

  if (sampleCount === 0) {
    return {
      status: "unmeasured",
      measurementOrigin: params.measurementOrigin,
      targetFps,
      targetFpsBadge,
      targetFpsSource,
      frameBudgetMs,
      averageFrameTimeMs: null,
      p95FrameTimeMs: null,
      measuredFps: null,
      budgetUtilization: null,
      droppedFrameCount: 0,
      sampleCount: 0,
      bodyCount: params.bodyCount,
      trailVertexCount: params.trailVertexCount,
      sceneComplexityWarning,
      needsHardwareVerification,
      honestyNote: XR_RUN_VIEW_COPY.waitingPerfSample,
    };
  }

  const sumMs = validSamples.reduce((acc, v) => acc + v, 0);
  const averageFrameTimeMs = sumMs / sampleCount;
  const sorted = [...validSamples].sort((a, b) => a - b);
  const p95Index = Math.min(sorted.length - 1, Math.floor(0.95 * (sorted.length - 1)));
  const p95FrameTimeMs = sorted[p95Index]!;
  const measuredFps = TIMELINE_MS_PER_SECOND / averageFrameTimeMs;
  const budgetUtilization = averageFrameTimeMs / frameBudgetMs;
  // Allow tiny 1% floating-point slack when checking frame drops against nominal interval.
  const dropCutoffMs = frameBudgetMs * 1.01;
  const droppedFrameCount = validSamples.filter((d) => d > dropCutoffMs).length;

  let status: XRPerformanceBudgetStatus;
  if (budgetUtilization > cfg.overBudgetUtilizationRatio) {
    status = "over_budget";
  } else if (budgetUtilization >= cfg.warningUtilizationRatio || sceneComplexityWarning) {
    status = "warning";
  } else {
    status = "within_budget";
  }

  const honestyNote = needsHardwareVerification
    ? XR_RUN_VIEW_COPY.emulatorPerfCaveat
    : `실기 WebXR 세션 측정값 (목표 ${Math.round(targetFps)} Hz · 예산 ${frameBudgetMs.toFixed(1)} ms)`;

  return {
    status,
    measurementOrigin: params.measurementOrigin,
    targetFps,
    targetFpsBadge,
    targetFpsSource,
    frameBudgetMs,
    averageFrameTimeMs,
    p95FrameTimeMs,
    measuredFps,
    budgetUtilization,
    droppedFrameCount,
    sampleCount,
    bodyCount: params.bodyCount,
    trailVertexCount: params.trailVertexCount,
    sceneComplexityWarning,
    needsHardwareVerification,
    honestyNote,
  };
}

/**
 * Audit arbitrary rendered text from `XRRunView` against `FORBIDDEN_XR_RUN_VIEW_PHRASES` (V1 / SC-11 §4).
 * Returns any matched forbidden terms (empty array = clean).
 */
export function auditXRRunViewText(text: string): readonly string[] {
  const hits: string[] = [];
  for (const phrase of FORBIDDEN_XR_RUN_VIEW_PHRASES) {
    if (text.includes(phrase)) {
      hits.push(phrase);
    }
  }
  return hits;
}
