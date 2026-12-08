/**
 * Public entry point for `@kinetra/studio` WebXR Delete, Duplicate, and Undo/Redo (`XR-02d`, Issue #212).
 *
 * Exports:
 * - XR action contracts, default bindings, and ergonomic default provenance (`contract.ts`)
 * - Atomic `origin: "xr"` Core Hub `Publish` & `Request` builders (`commands.ts`)
 * - Pure wrist-menu palm visibility & button/gesture rising-edge resolvers (`gestures.ts`)
 * - Stateful `XRActionsController` with confirmation gating, dangling-joint cleanup,
 *   deterministic duplicate, and shared linear history undo/redo (`controller.ts`)
 * - Self-contained React wrist action menu (`XRWristActionMenu.tsx`)
 */

export {
  DEFAULT_XR_ACTIONS_CONFIG,
  DEFAULT_XR_CONTROLLER_BINDINGS,
  DEFAULT_XR_DUPLICATE_OFFSET_M,
  DEFAULT_XR_HAND_GESTURE_BINDINGS,
  XR_ACTION_INPUT_SOURCES,
  XR_ACTION_KINDS,
  XR_ACTIONS_DEFAULT_PROVENANCE,
  XR_CONTROLLER_BUTTONS,
  XR_HAND_ACTION_GESTURES,
  type XRActionDefaultProvenance,
  type XRActionInputSource,
  type XRActionKind,
  type XRActionOutcome,
  type XRActionProjectContext,
  type XRActionReasonCode,
  type XRActionsConfig,
  type XRActionsHistoryAvailability,
  type XRActionsState,
  type XRControllerActionSample,
  type XRControllerButtonBinding,
  type XRControllerButtonName,
  type XRDeleteConfirmationPolicy,
  type XRHandActionGesture,
  type XRHandActionSample,
  type XRHandGestureBinding,
  type XRPendingDeleteConfirmation,
  type XRActionStatus,
  type XRWristMenuItemState,
  type XRWristMenuState,
} from "./contract.ts";

export {
  buildXrDeletePublish,
  buildXrDuplicatePublish,
  buildXrHistoryRequest,
  createXrActionPoseProvenance,
  DEFAULT_XR_ACTION_SOURCE_REF,
  isXrOriginMessage,
  type BuildXrDeletePublishParams,
  type BuildXrDuplicatePublishParams,
} from "./commands.ts";

export {
  evaluateWristMenuVisibility,
  normalizeTargetInstanceIds,
  resolveControllerButtonRisingEdges,
  resolveHandGestureRisingEdges,
  type XRResolvedBindingAction,
  type XRTriggeredControllerBinding,
  type XRTriggeredHandGesture,
  type XRWristMenuVisibilityEvaluation,
} from "./gestures.ts";

export {
  XRActionsController,
  type XRActionInvokeOptions,
  type XRActionsControllerOptions,
  type XRInputStepOptions,
} from "./controller.ts";

export {
  XRWristActionMenu,
  type XRWristActionMenuProps,
} from "./XRWristActionMenu.tsx";
