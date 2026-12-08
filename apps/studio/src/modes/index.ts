/**
 * Public entry point for Assemble ↔ Run Mode Transition (`B-05d`, Issue #113).
 *
 * Exports:
 * - State machine & controller (`modeTransitionReducer`, `ModeTransitionController`,
 *   `guardEditOperation`, `deriveModeCapabilities`, `deriveModeEvidenceBadge`, `buildPreviewRunRequest`)
 * - Pose binding & zero-drift design restoration (`captureDesignPoseBaseline`,
 *   `resolveBoundScenePoses`, `verifyDesignPoseDrift`, `buildRunBodyMappings`, `mergeFramePoses`)
 * - L0 / L1 honesty constants (`L1_HONESTY_LABEL`, `MODE_HONESTY_COPY`,
 *   `FORBIDDEN_SINGLE_RUN_VERDICT_TERMS`)
 * - Self-contained top-bar UI component (`ModeStatusBar`)
 */

export {
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  MODE_HONESTY_COPY,
  type BlockedEditAttempt,
  type BoundScenePoses,
  type DesignDriftReport,
  type DesignPoseBaseline,
  type EditableOperationKind,
  type EditGuardAllowed,
  type EditGuardBlocked,
  type EditGuardDecision,
  type EditLockReasonCode,
  type LiveRunBindingState,
  type ModeCapabilities,
  type ModeEvidenceBadgeDescriptor,
  type ModeEvidenceLevel,
  type ModeTransitionPhase,
  type ModeTransitionState,
  type PoseSnapshot,
  type ResolvedInstancePose,
  type WeldedBodyOffset,
  type WorkbenchMode,
} from "./contract.ts";

export {
  buildRunBodyMappings,
  captureDesignPoseBaseline,
  composeBodyAndWeldedOffset,
  mergeFramePoses,
  resolveBoundScenePoses,
  verifyDesignPoseDrift,
} from "./poseBinding.ts";

export {
  buildPreviewRunRequest,
  createIdleLiveRunState,
  createInitialModeTransitionState,
  deriveModeCapabilities,
  deriveModeEvidenceBadge,
  guardEditOperation,
  isEditingLockedForMode,
  ModeTransitionController,
  modeTransitionReducer,
  type ModeTransitionAction,
  type ModeTransitionControllerOptions,
} from "./stateMachine.ts";

export { ModeStatusBar, type ModeStatusBarProps } from "./ModeStatusBar.tsx";
