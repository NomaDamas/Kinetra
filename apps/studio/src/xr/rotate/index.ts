/**
 * Public entry point for `@kinetra/studio` WebXR Rotation (`XR-02b`, Issue #210).
 *
 * Exports:
 * - One-hand wrist twist, two-hand rotation, and 15°/45°/90° angle-snap contracts & provenance (`contract.ts`)
 * - Pure canonical Kinetra +Z-up quaternion rotation, swing-twist, two-hand & snapping math (`math.ts`)
 * - Atomic `origin: "xr"` Core Hub `move_instance` / `CommandBatch` `Publish` builders (`commands.ts`)
 * - Stateful `XRRotateController` with seamless 1-hand ↔ 2-hand transitions and cancel rollback (`controller.ts`)
 */

export {
  DEFAULT_XR_ROTATE_CONFIG,
  DEFAULT_XR_ROTATE_SNAP_CONFIG,
  XR_ROTATE_AXIS_LOCKS,
  XR_ROTATE_DEFAULT_PROVENANCE,
  XR_ROTATE_MODES,
  XR_ROTATE_PIVOT_MODES,
  XR_ROTATE_SNAP_PRESETS_DEG,
  type XRRotateActiveSession,
  type XRRotateAxisLock,
  type XRRotateCancelReason,
  type XRRotateConfig,
  type XRRotateDefaultProvenance,
  type XRRotateDeltaResult,
  type XRRotateHandAnchorKinetra,
  type XRRotateInputSample,
  type XRRotateMode,
  type XRRotatePivotMode,
  type XRRotatePoseKinetra,
  type XRRotateProjectContext,
  type XRRotateReleaseOutcome,
  type XRRotateReleaseStatus,
  type XRRotateSnapConfig,
  type XRRotateSnapPresetDeg,
  type XRRotateState,
} from "./contract.ts";

export {
  applyRotationConstraintsAndSnap,
  axisLockVectorKinetra,
  computeCarriedAssemblyPoses,
  computeTwoHandRotationDeltaKinetra,
  computeWristTwistDeltaKinetra,
  createIdentityRotateDelta,
  degToRad,
  evaluateRotatedPoseKinetra,
  extractTwistAngleAroundAxis,
  hasRotationChangedBeyondTolerance,
  IDENTITY_WORKBENCH_TRANSFORM,
  midpointVec3,
  normalizeKinetraPose,
  normalizeSignedAngleRad,
  quatToAxisAngle,
  radToDeg,
  rotatePointAroundPivot,
  scaleRotationQuat,
  shortestArcQuat,
  stageHandPoseToKinetra,
  totalRotationAngleRad,
} from "./math.ts";

export {
  buildXrRotatePublish,
  createXrRotatePoseProvenance,
  DEFAULT_XR_ROTATE_SOURCE_REF,
} from "./commands.ts";

export {
  XRRotateController,
  type XRBeginTwoHandRotateParams,
  type XRBeginWristTwistParams,
  type XRRotateControllerOptions,
  type XRRotateStepOptions,
} from "./controller.ts";
