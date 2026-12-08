import type {
  Badge,
  Command,
  Project,
  Publish,
  Request,
  Source,
} from "@kinetra/schemas";
import type { DeleteInstancesResult, DuplicateInstancesResult } from "../../assembly/ops.ts";
import type { Vec3 } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";

/**
 * WebXR Delete, Duplicate, and Undo/Redo Contract (`XR-02d`, Issue #212).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` C1, C2, D1, G4, V5):
 * - Delete, duplicate, and undo/redo are accessible via both the XR wrist menu
 *   (palm-up hand gesture or docked menu panel) and tracked controller buttons /
 *   hand gesture bindings.
 * - Delete supports confirmation gating (required by default when deleting parts with
 *   connected joints/actuators or multiple parts, or unconditionally when configured)
 *   and always performs explicit dangling-joint and editable bound-assumption cleanup
 *   inside ONE atomic `Publish` (`origin: "xr"`).
 * - Duplicate reuses canonical `@kinetra/studio` assembly planning (`planDuplicateInstances`)
 *   with a deterministic world-space offset and deterministic `ID_PATTERN`-compliant IDs,
 *   preserving internal joints and actuators inside ONE atomic `Publish` (`origin: "xr"`).
 * - Undo and redo emit Core Hub `Request` messages (`{ type: "request", action: "undo" | "redo",
 *   origin: "xr" }`) so XR shares the exact same linear project history as desktop, voice,
 *   agent, and MCP edits (C-02b).
 * - Client never mutates the read-only `Project` snapshot directly (D1).
 */

export const XR_ACTION_KINDS = ["delete", "duplicate", "undo", "redo"] as const;
export type XRActionKind = (typeof XR_ACTION_KINDS)[number];

export const XR_ACTION_INPUT_SOURCES = [
  "wrist-menu",
  "controller-button",
  "hand-gesture",
  "imperative",
] as const;
export type XRActionInputSource = (typeof XR_ACTION_INPUT_SOURCES)[number];

export const XR_CONTROLLER_BUTTONS = [
  "a",
  "b",
  "x",
  "y",
  "thumbstick-press",
  "menu",
] as const;
export type XRControllerButtonName = (typeof XR_CONTROLLER_BUTTONS)[number];

export const XR_HAND_ACTION_GESTURES = [
  "palm-up-menu",
  "pinch-wrist-delete",
  "pinch-wrist-duplicate",
  "pinch-wrist-undo",
  "pinch-wrist-redo",
  "wrist-flick-undo",
  "wrist-flick-redo",
] as const;
export type XRHandActionGesture = (typeof XR_HAND_ACTION_GESTURES)[number];

export type XRDeleteConfirmationPolicy = "always" | "when-destructive" | "never";

export type XRActionStatus =
  | "emitted"
  | "awaiting_confirmation"
  | "cancelled"
  | "blocked"
  | "noop"
  | "debounced";

export type XRActionReasonCode =
  | "ok"
  | "confirmation_required"
  | "confirmation_expired"
  | "confirmation_cancelled"
  | "no_project"
  | "no_target_selected"
  | "target_not_found"
  | "blocked_non_editable_assumptions"
  | "nothing_to_undo"
  | "nothing_to_redo"
  | "debounce_cooldown"
  | "no_pending_confirmation";

/**
 * Provenance metadata for XR action ergonomic defaults (DoD #7 / V5).
 * These thresholds are ergonomic XR UI interaction defaults (wrist menu orientation angle,
 * confirmation window, button debounce, duplicate offset), not physical material/planet constants.
 */
export interface XRActionDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_ACTIONS_DEFAULT_PROVENANCE: XRActionDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-02d ergonomic action defaults (wrist-menu palm visibility cosine, confirmation timeout, repeat debounce, duplicate offset)",
  }),
});

/**
 * Default deterministic duplicate offset [m] in Kinetra +Z-up SI space (UI default, +0.25 m along +X,
 * matching workbench `DEFAULT_DUPLICATE_OFFSET_M`).
 */
export const DEFAULT_XR_DUPLICATE_OFFSET_M: Vec3 = Object.freeze({ x: 0.25, y: 0, z: 0 });

export interface XRControllerButtonBinding {
  readonly hand: XRGrabHand;
  readonly button: XRControllerButtonName;
  /** Optional chord modifier (e.g. holding grip/squeeze while pressing B for redo). */
  readonly requireSqueeze?: boolean;
  readonly action: XRActionKind | "confirm" | "cancel";
}

export interface XRHandGestureBinding {
  readonly hand: XRGrabHand;
  readonly gesture: XRHandActionGesture;
  readonly action: XRActionKind | "confirm" | "cancel";
}

/**
 * Default ergonomic controller button bindings (Quest / OpenXR Touch layout):
 * - Left X: undo (or Left Grip + X: redo)
 * - Left Y: redo (or cancel pending delete confirmation)
 * - Right A: duplicate (or confirm pending delete)
 * - Right B: delete (requests confirmation when required; pressing Right B again or Right A confirms)
 */
export const DEFAULT_XR_CONTROLLER_BINDINGS: readonly XRControllerButtonBinding[] = Object.freeze([
  Object.freeze({ hand: "left", button: "x", requireSqueeze: true, action: "redo" }),
  Object.freeze({ hand: "left", button: "x", requireSqueeze: false, action: "undo" }),
  Object.freeze({ hand: "left", button: "y", requireSqueeze: false, action: "redo" }),
  Object.freeze({ hand: "right", button: "a", requireSqueeze: false, action: "duplicate" }),
  Object.freeze({ hand: "right", button: "b", requireSqueeze: false, action: "delete" }),
]);

/** Default hand-tracking gesture bindings for wrist-menu taps and wrist-flick undo/redo. */
export const DEFAULT_XR_HAND_GESTURE_BINDINGS: readonly XRHandGestureBinding[] = Object.freeze([
  Object.freeze({ hand: "left", gesture: "pinch-wrist-delete", action: "delete" }),
  Object.freeze({ hand: "left", gesture: "pinch-wrist-duplicate", action: "duplicate" }),
  Object.freeze({ hand: "left", gesture: "pinch-wrist-undo", action: "undo" }),
  Object.freeze({ hand: "left", gesture: "pinch-wrist-redo", action: "redo" }),
  Object.freeze({ hand: "left", gesture: "wrist-flick-undo", action: "undo" }),
  Object.freeze({ hand: "left", gesture: "wrist-flick-redo", action: "redo" }),
]);

export interface XRActionsConfig {
  /** Which hand hosts the virtual wrist menu (default `"left"` so the dominant right hand taps it). */
  readonly wristMenuHand: XRGrabHand;
  /**
   * Minimum dot product between the wrist palm normal and the direction toward the viewer head
   * required to show the wrist menu (`cos(55°) ≈ 0.57`, default `0.55`).
   */
  readonly wristMenuVisibilityCosThreshold: number;
  /**
   * Confirmation policy for delete actions (default `"always"` in XR so accidental controller
   * bumps or pinch slips inside a headset do not silently destroy assembly parts).
   */
  readonly deleteConfirmationPolicy: XRDeleteConfirmationPolicy;
  /** Time window [ms] a pending delete confirmation remains valid before auto-expiring (default `8000` ms). */
  readonly deleteConfirmationTimeoutMs: number;
  /** Minimum interval [ms] between repeated trigger edges for the same action to prevent double-fires (default `180` ms). */
  readonly actionDebounceMs: number;
  /** Deterministic SI offset [m] applied to duplicated instances when no explicit offset is supplied. */
  readonly duplicateOffsetM: Vec3;
  /** ID suffix used for duplicated instances/joints/actuators (default `"copy"`). */
  readonly duplicateIdSuffix: string;
  /** Emit explicit `remove_joint` commands before `remove_instance` for dangling joints (default `true`). */
  readonly explicitJointCleanup: boolean;
  /** Emit `remove_assumption` for editable instance-bound assumptions on delete (default `true`). */
  readonly cleanupBoundAssumptions: boolean;
  /** Recreate internal joints when duplicating a multi-part selection (default `true`). */
  readonly preserveInternalJoints: boolean;
  /** Recreate actuators belonging to duplicated instances/joints (default `true`). */
  readonly preserveActuators: boolean;
  /** Controller button bindings evaluated on rising edges by `stepControllerButtons`. */
  readonly controllerBindings: readonly XRControllerButtonBinding[];
  /** Hand gesture bindings evaluated on rising edges by `stepHandGestures`. */
  readonly handGestureBindings: readonly XRHandGestureBinding[];
}

export const DEFAULT_XR_ACTIONS_CONFIG: XRActionsConfig = Object.freeze({
  wristMenuHand: "left",
  wristMenuVisibilityCosThreshold: 0.55,
  deleteConfirmationPolicy: "always",
  deleteConfirmationTimeoutMs: 8000,
  actionDebounceMs: 180,
  duplicateOffsetM: DEFAULT_XR_DUPLICATE_OFFSET_M,
  duplicateIdSuffix: "copy",
  explicitJointCleanup: true,
  cleanupBoundAssumptions: true,
  preserveInternalJoints: true,
  preserveActuators: true,
  controllerBindings: DEFAULT_XR_CONTROLLER_BINDINGS,
  handGestureBindings: DEFAULT_XR_HAND_GESTURE_BINDINGS,
});

export interface XRActionProjectContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
}

/**
 * Snapshot of controller button state for one hand during an XR frame.
 * Rising-edge transitions (`false -> true`) fire bound actions deterministically.
 */
export interface XRControllerActionSample {
  readonly hand: XRGrabHand;
  readonly tracked?: boolean;
  readonly squeezePressed?: boolean;
  readonly buttons: Readonly<Partial<Record<XRControllerButtonName, boolean>>>;
}

/**
 * Snapshot of hand-tracking wrist/gesture state for one hand during an XR frame.
 */
export interface XRHandActionSample {
  readonly hand: XRGrabHand;
  readonly tracked?: boolean;
  /** Wrist pose in XR stage +Y-up space; used to evaluate wrist-menu gaze/palm-up visibility. */
  readonly wristPoseYUp?: XRPoseTransform | null;
  /**
   * Optional explicit unit palm normal in XR stage +Y-up space.
   * When omitted, derived from `wristPoseYUp.orientation` rotating local `+Y` (palm-up convention).
   */
  readonly palmNormalStageYUp?: Vec3 | null;
  /** Active gestures detected on this frame; rising edges trigger bound actions. */
  readonly activeGestures?: readonly XRHandActionGesture[];
}

/** Preview of what a pending delete confirmation will remove if confirmed. */
export interface XRPendingDeleteConfirmation {
  readonly confirmationId: string;
  readonly targetInstanceIds: readonly string[];
  readonly removedJointIds: readonly string[];
  readonly affectedActuatorIds: readonly string[];
  readonly removedAssumptionKeys: readonly string[];
  readonly blockedAssumptionKeys: readonly string[];
  readonly requestedAtMs: number;
  readonly expiresAtMs: number;
  readonly requestedVia: XRActionInputSource;
  readonly summaryLabel: string;
}

export interface XRWristMenuItemState {
  readonly action: XRActionKind;
  readonly label: string;
  readonly enabled: boolean;
  readonly active: boolean;
  readonly badgeText: string | null;
}

export interface XRWristMenuState {
  readonly hand: XRGrabHand;
  readonly visible: boolean;
  readonly pinnedOpen: boolean;
  readonly palmAlignmentCos: number | null;
  readonly items: readonly XRWristMenuItemState[];
}

export interface XRActionOutcome {
  readonly action: XRActionKind;
  readonly status: XRActionStatus;
  readonly reason: XRActionReasonCode;
  readonly inputSource: XRActionInputSource;
  readonly timeMs: number;
  readonly targetInstanceIds: readonly string[];
  readonly createdInstanceIds: readonly string[];
  readonly removedJointIds: readonly string[];
  readonly affectedActuatorIds: readonly string[];
  readonly removedAssumptionKeys: readonly string[];
  readonly blockedAssumptionKeys: readonly string[];
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly request: Request | null;
  readonly deletePlan: DeleteInstancesResult | null;
  readonly duplicatePlan: DuplicateInstancesResult | null;
  readonly pendingConfirmation: XRPendingDeleteConfirmation | null;
  readonly message: string;
}

export interface XRActionsHistoryAvailability {
  /** Whether undo is known to be available (`null` when not tracked locally, allowing server-authoritative request). */
  readonly canUndo: boolean | null;
  /** Whether redo is known to be available (`null` when not tracked locally, allowing server-authoritative request). */
  readonly canRedo: boolean | null;
}

export interface XRActionsState {
  readonly selectedInstanceIds: readonly string[];
  readonly pendingDelete: XRPendingDeleteConfirmation | null;
  readonly wristMenu: XRWristMenuState;
  readonly history: XRActionsHistoryAvailability;
  readonly lastOutcome: XRActionOutcome | null;
  readonly emittedPublishCount: number;
  readonly emittedRequestCount: number;
  readonly revision: number;
}
