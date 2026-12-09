/**
 * Public entry point for `@kinetra/studio` WebXR Run View & Replay (`XR-05`, Issue #220).
 *
 * Exports:
 * - Contracts, SC-11 S10 spatial metrics, honesty labels, V5 provenance defaults (`contract.ts`)
 * - Pure spatial pose projection, trajectory trails, V5 spatial badge overlays, world-anchored
 *   L1 honesty banner, and performance budget evaluation (`spatial.ts`)
 * - Stateful `XRRunViewController` bridging `XRSessionManager`, `SharedSceneAdapter`,
 *   `TimelineController`, and `XRWorkbenchController` (`controller.ts`)
 * - Self-contained React component `XRRunView` (`XRRunView.tsx`)
 */

export {
  DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG,
  DEFAULT_XR_RUN_REQUEST_CONFIG,
  DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG,
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  FORBIDDEN_XR_RUN_VIEW_PHRASES,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  SC11_XR_RUN_VIEW_METRICS,
  XR_RUN_VIEW_ACTIONS,
  XR_RUN_VIEW_COPY,
  XR_RUN_VIEW_DEFAULT_PROVENANCE,
  XR_RUN_VIEW_UI_PROVENANCE,
  type XRBodyTrajectoryTrail,
  type XRPerformanceBudgetConfig,
  type XRPerformanceBudgetSnapshot,
  type XRPerformanceBudgetStatus,
  type XRPerformanceMeasurementOrigin,
  type XRRunBodyPoseMap,
  type XRRunBodyRefList,
  type XRRunDefaultRequestConfig,
  type XRRunFrame,
  type XRRunProject,
  type XRRunResolvedPose,
  type XRRunSpatialNodePose,
  type XRRunViewAction,
  type XRRunViewBadgeInspection,
  type XRRunViewDefaultProvenance,
  type XRRunViewMode,
  type XRRunViewSpatialMetrics,
  type XRRunViewState,
  type XRRunViewUiProvenance,
  type XRSpatialHonestyBanner,
  type XRSpatialV5BadgeOverlay,
  type XRTrajectoryPoint,
  type XRTrajectoryTrailConfig,
} from "./contract.ts";

export {
  auditXRRunViewText,
  buildXRRunSpatialNodes,
  buildXRSpatialV5BadgeOverlays,
  buildXRTrajectoryTrails,
  computeXRPerformanceBudget,
  computeXRSpatialHonestyBanner,
  DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM,
  type XRRunSpatialNodesResult,
} from "./spatial.ts";

export {
  XRRunViewController,
  type StartSingleRunOptions,
  type XRRunViewControllerOptions,
} from "./controller.ts";

export { XRRunView, type XRRunViewProps } from "./XRRunView.tsx";
