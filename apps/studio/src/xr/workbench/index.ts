/**
 * Public entry point for `@kinetra/studio` XR Workbench Scale & Relocation (`XR-01d`, Issue #207).
 *
 * Exports:
 * - View-only stage transform contracts & ergonomic default provenance (`contract.ts`)
 * - Invertible Kinetra +Z-up ↔ XR Stage +Y-up similarity transforms, ray/delta unprojection,
 *   auto-fit tabletop sizing, and shared-scene projection (`math.ts`)
 * - Stateful `XRWorkbenchController` supporting tabletop ↔ 1:1 switching, single-hand drag,
 *   two-hand grab (translate + yaw + pinch-scale), recentering, and SI-preserving XR commands (`controller.ts`)
 * - Self-contained React controls (`XRWorkbenchControls.tsx`)
 */

export {
  DEFAULT_WORKBENCH_CONSTRAINTS,
  WORKBENCH_ERGONOMIC_DEFAULT_PROVENANCE,
  WORKBENCH_SCALE_MODES,
  WORKBENCH_SCALE_STOPS,
  WORKBENCH_VIEW_ONLY_NOTICE,
  type WorkbenchConstraints,
  type WorkbenchDefaultProvenance,
  type WorkbenchInteractionKind,
  type WorkbenchInteractionState,
  type WorkbenchRayYUp,
  type WorkbenchRayZUp,
  type WorkbenchScaleMode,
  type WorkbenchStageNode,
  type WorkbenchStageScene,
  type WorkbenchState,
  type WorkbenchTransform,
} from "./contract.ts";

export {
  buildWorkbenchMatrixYUp,
  clampWorkbenchTransform,
  computeErgonomicTabletopScale,
  computeRecenteredTransform,
  createWorkbenchMoveInstanceCommand,
  extractYawFromYUpQuat,
  formatWorkbenchScaleLabel,
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  kinetraQuatToStageYUp,
  normalizeYawRad,
  poseDistanceKinetraM,
  projectBoundsZUpToStageYUp,
  projectSharedSceneToWorkbenchStage,
  projectYUpPointToStage,
  projectYUpQuatToStage,
  quatFromYawYUp,
  rotateYUpVecByYaw,
  scaleTransformAroundStagePivot,
  stageDeltaYUpToKinetraDelta,
  stagePointToProjectYUp,
  stagePointYUpToKinetra,
  stagePoseYUpToKinetra,
  stageQuatToProjectYUp,
  stageQuatYUpToKinetra,
  stageRayYUpToKinetraRay,
  stepScaleStop,
  viewerHorizontalForwardYUp,
} from "./math.ts";

export {
  XRWorkbenchController,
  type WorkbenchModeSwitchOptions,
  type WorkbenchRecenterOptions,
  type XRWorkbenchControllerOptions,
} from "./controller.ts";

export {
  XRWorkbenchControls,
  type XRWorkbenchControlsProps,
} from "./XRWorkbenchControls.tsx";
