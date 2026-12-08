/**
 * Public entry point for `@kinetra/studio` WebXR Snap Join & Ghost Feedback (`XR-02c`, Issue #211).
 *
 * Exports:
 * - Ghost preview pose, 3D snap-point indicator, Korean valid/rejection feedback, haptic pulse
 *   descriptor, and release-to-join `CommandBatch` contracts (`contract.ts`)
 * - Pure snap feedback evaluation, ghost/indicator projection (workbench-scale aware), Korean
 *   label builders, and WebXR haptic pulse helpers reusing desktop `src/snap/` rules (`feedback.ts`)
 * - Stateful `XRSnapFeedbackController` with per-hand state tracking, haptic transition pulses,
 *   `XRGrabActiveSession` bridge, and atomic `origin: "xr"` `CommandBatch` emission (`controller.ts`)
 */

export {
  DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
  DEFAULT_XR_SNAP_HAPTIC_PROFILE,
  XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
  XR_SNAP_FEEDBACK_TONES,
  XR_SNAP_HAPTIC_EVENTS,
  type XRHapticActuatorLike,
  type XRHapticPulseDescriptor,
  type XRSnapEvaluateOptions,
  type XRSnapFeedbackConfig,
  type XRSnapFeedbackDefaultProvenance,
  type XRSnapFeedbackLabel,
  type XRSnapFeedbackSnapshot,
  type XRSnapFeedbackState,
  type XRSnapFeedbackTone,
  type XRSnapGhostPreview,
  type XRSnapHapticEvent,
  type XRSnapHapticProfileConfig,
  type XRSnapIndicator,
  type XRSnapMovingInput,
  type XRSnapProjectContext,
  type XRSnapReleaseOptions,
  type XRSnapReleaseOutcome,
  type XRSnapReleaseStatus,
} from "./contract.ts";

export {
  buildSnapCandidateKey,
  buildSnapRejectionKey,
  buildXrSnapFeedbackLabel,
  buildXrSnapVisualFeedback,
  createXrSnapHapticPulse,
  dispatchHapticPulseToActuator,
  evaluateXrSnapFeedback,
} from "./feedback.ts";

export {
  XRSnapFeedbackController,
  type XRSnapFeedbackControllerOptions,
} from "./controller.ts";
