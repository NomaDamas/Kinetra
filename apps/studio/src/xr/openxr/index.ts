/**
 * Public entry point for `@kinetra/studio` OpenXR Runtime Adapter (`GD-04`, Issue #252).
 *
 * Exports:
 * - OpenXR runtime adapter contract types & provenance (`contract.ts`)
 * - Exact Kinetra `+Z`-up SI ↔ WebXR `+Y`-up ↔ OpenXR `+Y`-up stage pose mapping (`poses.ts`)
 * - OpenXR 1.0/1.1 action-map descriptor, profile binding suggestions & validator (`actionMap.ts`)
 * - Runtime capability probe with honest hardware status & graceful desktop fallback (`probe.ts`)
 * - Stateful `OpenXRRuntimeAdapter` emitting canonical `origin: "xr"` Core Hub commands (`adapter.ts`)
 */

export {
  OPENXR_ACTION_GROUPS,
  OPENXR_ACTION_VALUE_TYPES,
  OPENXR_ADAPTER_DEFAULT_PROVENANCE,
  OPENXR_INTERACTION_PROFILES,
  OPENXR_REFERENCE_SPACES,
  OPENXR_SEMANTIC_ACTIONS,
  OPENXR_SESSION_STATES,
  type KinetraSiPose,
  type OpenXRActionBindingPath,
  type OpenXRActionDescriptor,
  type OpenXRActionGroup,
  type OpenXRActionMapDescriptor,
  type OpenXRActionValueType,
  type OpenXRAdapterState,
  type OpenXRCapabilityReport,
  type OpenXRCoreCommandResult,
  type OpenXRDefaultProvenance,
  type OpenXRFallbackReason,
  type OpenXRInputFrameSample,
  type OpenXRInteractionProfile,
  type OpenXRReferenceSpace,
  type OpenXRResolvedFrame,
  type OpenXRResolvedHandFrame,
  type OpenXRRuntimeBridgeLike,
  type OpenXRRuntimeProbeSnapshot,
  type OpenXRRuntimeStatus,
  type OpenXRSemanticAction,
  type OpenXRSessionState,
  type OpenXRStagePose,
  type OpenXRStagePosePair,
} from "./contract.ts";

export {
  buildOpenXRStagePosePair,
  DEFAULT_OPENXR_STAGE_REFERENCE_SPACE,
  isFiniteKinetraSiPose,
  isFiniteOpenXRStagePose,
  kinetraPosToOpenXRStageYUp,
  kinetraQuatToOpenXRStageYUp,
  kinetraSiPoseToOpenXRStage,
  openXRStagePoseToKinetraSi,
  openXRStagePoseToWebXrYUp,
  openXRStageYUpPosToKinetra,
  openXRStageYUpQuatToKinetra,
  webXrYUpPoseToOpenXRStage,
} from "./poses.ts";

export {
  buildOpenXRInteractionProfileSuggestions,
  createDefaultOpenXRActionMap,
  DEFAULT_OPENXR_ACTIONS,
  findOpenXRAction,
  getOpenXRProfileBindings,
  OPENXR_ACTION_SET_LOCALIZED_NAME,
  OPENXR_ACTION_SET_NAME,
  OPENXR_HAND_SUBACTION_PATHS,
  validateOpenXRActionMap,
  type OpenXRActionMapValidationResult,
  type OpenXRRuntimeProfileSuggestion,
} from "./actionMap.ts";

export {
  createUnprobedOpenXRCapabilityReport,
  DEFAULT_OPENXR_REFERENCE_SPACE_ORDER,
  describeOpenXRFallbackReason,
  evaluateOpenXRProbeSnapshot,
  OPENXR_EXTENSION_EYE_GAZE,
  OPENXR_EXTENSION_FB_PASSTHROUGH,
  OPENXR_EXTENSION_HAND_INTERACTION,
  OPENXR_EXTENSION_HAND_TRACKING,
  OPENXR_HARDWARE_UNVERIFIED_NOTICE,
  OPENXR_HARDWARE_VERIFIED_NOTICE,
  probeOpenXRCapabilities,
  selectPreferredOpenXRReferenceSpace,
} from "./probe.ts";

export {
  OPENXR_COMMAND_SOURCE_REF,
  OpenXRRuntimeAdapter,
  type OpenXRRuntimeAdapterOptions,
} from "./adapter.ts";
