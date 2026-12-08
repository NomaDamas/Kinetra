/**
 * Public entry point for `@kinetra/studio` WebXR Session & Shared Scene (`XR-01a`, Issue #204).
 *
 * Exports:
 * - Feature detection & `immersive-vr` / `immersive-ar` lifecycle (`XRSessionManager`, `detectWebXRCapabilities`)
 * - Shared Project & Core Hub protocol adapter (`SharedSceneAdapter`, zero physics duplication)
 * - Right-handed +Z-up ↔ WebXR +Y-up rigid pose transforms (`coordinates.ts`)
 * - Deterministic emulator & `@pmndrs/xr` store harness (`EmulatedXRSystem`, `EmulatedXRSession`, `createEmulatedPmndrsStore`)
 * - Self-contained React controls (`XRSessionControls`)
 */

export {
  XR_REFERENCE_SPACE_TYPES,
  XR_SESSION_MODES,
  type DesktopCameraSyncHint,
  type PmndrsXRStoreLike,
  type PmndrsXRStoreStateLike,
  type SharedRunState,
  type SharedSceneNode,
  type SharedScenePoseUpdate,
  type SharedSceneSnapshot,
  type XRCapabilitySnapshot,
  type XRFallbackReason,
  type XRFrameLike,
  type XRFrameSample,
  type XRHandedness,
  type XRInputSourceLike,
  type XRInputSourceSnapshot,
  type XRPoseLike,
  type XRPoseTransform,
  type XRProtocolCommandEnvelope,
  type XRQuaternionTuple,
  type XRReferenceSpaceLike,
  type XRReferenceSpaceType,
  type XRRigidTransformLike,
  type XRRuntimeSource,
  type XRSessionInitConfig,
  type XRSessionLike,
  type XRSessionMetrics,
  type XRSessionMode,
  type XRSessionPhase,
  type XRSessionState,
  type XRSpaceLike,
  type XRSystemLike,
  type XRVector3Tuple,
} from "./contract.ts";

export {
  composeKinetraPose,
  kinetraPoseToXrYUp,
  kinetraPosToXrYUp,
  kinetraQuatToXrYUp,
  xrYUpPoseToKinetra,
  xrYUpPosToKinetra,
  xrYUpQuatToKinetra,
  Y_UP_TO_Z_UP_QUAT,
  Z_UP_TO_Y_UP_QUAT,
} from "./coordinates.ts";

export {
  createXrHistoryRequestMessage,
  createXrMoveInstanceCommand,
  createXrPublishMessage,
  DEFAULT_XR_POSE_SOURCE,
  SharedSceneAdapter,
  XR_SINGLE_RUN_HONESTY_LABEL,
  type SharedSceneAdapterOptions,
  type SharedSceneSocketLike,
} from "./sharedScene.ts";

export {
  createUncheckedCapabilities,
  DEFAULT_PMNDRS_XR_OPTIONS,
  DEFAULT_XR_REFERENCE_SPACE,
  describeFallbackReason,
  detectWebXRCapabilities,
  XRSessionManager,
  type XREnvironmentProbe,
  type XRSessionManagerOptions,
} from "./sessionManager.ts";

export {
  createEmulatedPmndrsStore,
  EmulatedXRSession,
  EmulatedXRSystem,
  type EmulatedControllerState,
  type EmulatedPmndrsStore,
  type EmulatedWebXROptions,
} from "./emulator.ts";

export {
  XRSessionControls,
  type XRSessionControlsProps,
} from "./XRSessionControls.tsx";
