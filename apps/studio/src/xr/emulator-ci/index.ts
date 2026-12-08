/**
 * Public entry point for `@kinetra/studio` WebXR Emulator Dev & CI Path (`XR-01b`, Issue #205).
 *
 * Exports:
 * - Emulator device profiles & V5 tool provenance/license registry (`provenance.ts`)
 * - Local dev & Playwright CI runtime config, resource-guard check, loopback audit & `navigator.xr` bridge (`runtime.ts`)
 * - Deterministic Node/Vitest XR emulator CI harness (`XREmulatorCIHarness`, `harness.ts`)
 * - Scripted controller/pose scenarios (`buildGrabMoveReleaseScenario`, `runGrabMoveReleaseScenario`, `runViewerWalkAndInterruptionScenario`)
 */

export type {
  XRCheckpointRecord,
  XRControllerButtonName,
  XRControllerHand,
  XREmulatorBridgeCommand,
  XREmulatorBridgeState,
  XREmulatorDeviceProfile,
  XREmulatorDevRuntimeConfig,
  XREmulatorToolProvenance,
  XRFramePacingSummary,
  XRGrabInteractionEvent,
  XRPlaywrightRuntimeSpec,
  XRScenarioCheck,
  XRScenarioDefinition,
  XRScenarioEvidence,
  XRScenarioStep,
} from "./contract.ts";

export {
  DEFAULT_GRAB_RADIUS_M,
  getEmulatorDeviceProfile,
  META_QUEST_3_PROFILE,
  META_QUEST_3_PROFILE_ID,
  META_QUEST_PRO_AR_PROFILE,
  META_QUEST_PRO_AR_PROFILE_ID,
  validateEmulatorToolProvenance,
  XR_EMULATOR_DEVICE_PROFILES,
  XR_EMULATOR_TOOL_PROVENANCE,
  type ProvenanceValidationResult,
} from "./provenance.ts";

export {
  buildPlaywrightInitPayload,
  checkEmulatorCiGuard,
  createDevRuntimeConfig,
  createPlaywrightRuntimeSpec,
  DEFAULT_DEV_FRAME_INTERVAL_MS,
  DEFAULT_LOCAL_PROFILES_PATH,
  installEmulatedNavigatorXr,
  validateLoopbackRequests,
  XR_CI_GUARD_EXIT_CODE,
  type BrowserEmulatorTarget,
  type DevRuntimeConfigOptions,
  type GuardCheckResult,
  type InstallBridgeResult,
  type LoopbackRequestAudit,
  type PlaywrightRuntimeSpecOptions,
} from "./runtime.ts";

export {
  expectedGrabFinalPositionYUp,
  maxAxisErrorM,
  summarizeFramePacing,
  XR_BUTTON_PRESS_THRESHOLD,
  XR_POSITION_TOLERANCE_M,
  XREmulatorCIHarness,
  type XRControllerButtonState,
  type XREmulatorCIHarnessOptions,
} from "./harness.ts";

export {
  buildGrabMoveReleaseScenario,
  buildViewerWalkAndInterruptionScenario,
  DEFAULT_FRAME_PACING_SAMPLES,
  DEFAULT_GRAB_MOVE_LEGS_Y_UP,
  DEFAULT_STEPS_PER_LEG,
  runGrabMoveReleaseScenario,
  runViewerWalkAndInterruptionScenario,
  type GrabMoveScenarioOptions,
} from "./scenarios.ts";
