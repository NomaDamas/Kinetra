/**
 * Public entry point for `@kinetra/studio` WebXR Direct & Ray Grab / Release (`XR-02a`, Issue #209).
 *
 * Exports:
 * - Hand-tracking pinch & tracked-controller grip contracts and ergonomic default provenance (`contract.ts`)
 * - Pure rigid pose tracking, workbench-scale-aware direct/ray picking, and hysteresis resolvers (`math.ts`)
 * - Atomic `origin: "xr"` Core Hub `move_instance` / `CommandBatch` `Publish` builders (`commands.ts`)
 * - Stateful `XRGrabController` with direct/ray grab, optional snap alignment, and cancel/drop rollback (`controller.ts`)
 */

export {
  DEFAULT_XR_GRAB_CONFIG,
  XR_GRAB_DEFAULT_PROVENANCE,
  XR_GRAB_HANDS,
  XR_GRAB_INPUT_KINDS,
  XR_GRAB_MODES,
  type XRControllerGrabSample,
  type XRGrabActiveSession,
  type XRGrabCancelReason,
  type XRGrabCandidate,
  type XRGrabConfig,
  type XRGrabDefaultProvenance,
  type XRGrabHand,
  type XRGrabInputKind,
  type XRGrabInputSample,
  type XRGrabMode,
  type XRGrabPoseKinetra,
  type XRGrabProjectContext,
  type XRGrabReleaseOutcome,
  type XRGrabReleaseStatus,
  type XRGrabState,
  type XRGrabVisualPreview,
  type XRHandGrabSample,
  type XRResolvedPointer,
} from "./contract.ts";

export {
  computeCarriedAssemblyPoses,
  computeGrabLocalOffsetKinetra,
  evaluateGrabbedPoseKinetra,
  findDirectGrabCandidate,
  findGrabCandidate,
  findRayGrabCandidate,
  hasPoseChangedBeyondTolerance,
  IDENTITY_WORKBENCH_TRANSFORM,
  isFinitePose,
  isFiniteQuat,
  isFiniteVec3,
  normalizeKinetraPose,
  resolveGrabInputPointer,
} from "./math.ts";

export {
  buildXrGrabReleasePublish,
  createXrGrabPoseProvenance,
  DEFAULT_XR_GRAB_SOURCE_REF,
} from "./commands.ts";

export {
  XRGrabController,
  type XRBeginGrabParams,
  type XRGrabControllerOptions,
  type XRGrabStepOptions,
} from "./controller.ts";
