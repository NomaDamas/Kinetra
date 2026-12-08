import type {
  Badge,
  Command,
  Publish,
  Quaternion,
  Request,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import type { XRActionKind } from "../actions/contract.ts";
import type {
  XRPoseTransform,
  XRQuaternionTuple,
  XRVector3Tuple,
} from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";

/**
 * OpenXR Runtime Adapter Contract (`GD-04`, Issue #252).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` G2, G4, I1, I2, I3, I4, V1, V5):
 * - G2: Renderer/runtime-agnostic adapter boundary between Kinetra canonical Core commands
 *   and an OpenXR 1.0/1.1 runtime (such as Godot 4.x `OpenXRInterface` or any compliant loader).
 * - G4: Exact right-handed SI pose mapping between Kinetra canonical `+Z`-up world
 *   (`+X` right, `+Y` forward, `+Z` up) and OpenXR stage `+Y`-up (`+X` right, `+Y` up, `-Z` forward),
 *   with optional `WorkbenchTransform` scale/yaw/relocation stage projection.
 * - I1/I2/I4: OpenXR grab, rotate, snap, menu (delete/duplicate/undo/redo), and voice-trigger
 *   inputs resolve into the exact same Core Hub `Command` (`Publish` / `Request`, `origin: "xr"`)
 *   as WebXR and desktop — raw OpenXR poses, rays, and action states NEVER cross the Core boundary.
 * - V1/Honesty: Runtime capability probing never fakes an active headset; unavailable or
 *   uninitialized OpenXR runtimes transition cleanly to desktop fallback with structured reason,
 *   evidence badge, and `[확인 필요]` hardware-verification honesty when not measured on device.
 */

export const OPENXR_REFERENCE_SPACES = ["STAGE", "LOCAL_FLOOR", "LOCAL", "VIEW"] as const;
export type OpenXRReferenceSpace = (typeof OPENXR_REFERENCE_SPACES)[number];

export const OPENXR_ACTION_VALUE_TYPES = ["boolean", "float", "vector2", "pose", "haptic"] as const;
export type OpenXRActionValueType = (typeof OPENXR_ACTION_VALUE_TYPES)[number];

export const OPENXR_SEMANTIC_ACTIONS = [
  "grab_grip",
  "grab_trigger",
  "rotate_twist",
  "rotate_snap_toggle",
  "menu_toggle",
  "menu_delete",
  "menu_duplicate",
  "menu_undo",
  "menu_redo",
  "voice_push_to_talk",
  "aim_pose",
  "grip_pose",
  "haptic_pulse",
] as const;
export type OpenXRSemanticAction = (typeof OPENXR_SEMANTIC_ACTIONS)[number];

export const OPENXR_ACTION_GROUPS = ["grab", "rotate", "menu", "voice", "pose", "haptic"] as const;
export type OpenXRActionGroup = (typeof OPENXR_ACTION_GROUPS)[number];

export const OPENXR_INTERACTION_PROFILES = [
  "/interaction_profiles/khr/simple_controller",
  "/interaction_profiles/oculus/touch_controller",
  "/interaction_profiles/meta/touch_pro_controller",
  "/interaction_profiles/valve/index_controller",
  "/interaction_profiles/htc/vive_controller",
  "/interaction_profiles/ext/hand_interaction_ext",
] as const;
export type OpenXRInteractionProfile = (typeof OPENXR_INTERACTION_PROFILES)[number];

export const OPENXR_SESSION_STATES = [
  "UNKNOWN",
  "IDLE",
  "READY",
  "SYNCHRONIZED",
  "VISIBLE",
  "FOCUSED",
  "STOPPING",
  "LOSS_PENDING",
  "EXITING",
] as const;
export type OpenXRSessionState = (typeof OPENXR_SESSION_STATES)[number];

export type OpenXRRuntimeStatus =
  | "ready"
  | "fallback_desktop"
  | "initializing"
  | "active"
  | "stopping"
  | "error";

export type OpenXRFallbackReason =
  | "none"
  | "runtime_absent"
  | "loader_init_failed"
  | "hmd_not_connected"
  | "reference_space_unsupported"
  | "action_set_binding_failed"
  | "session_lost"
  | "gd_track_gate_closed";

/**
 * Provenance metadata for OpenXR adapter ergonomic defaults (DoD #7 / V5).
 */
export interface OpenXRDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const OPENXR_ADAPTER_DEFAULT_PROVENANCE: OpenXRDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra GD-04 OpenXR 1.0/1.1 adapter ergonomic defaults (stage reference space, Khronos interaction profiles, action thresholds)",
  }),
});

/**
 * Canonical right-handed +Y-up OpenXR stage pose (metres, unit quaternion `{ x, y, z, w }`).
 * Matches OpenXR `XrPosef` (`position` in metres, `orientation` unit quaternion) and Godot `Transform3D` basis.
 */
export interface OpenXRStagePose {
  readonly position: XRVector3Tuple;
  readonly orientation: XRQuaternionTuple;
  readonly referenceSpace: OpenXRReferenceSpace;
  readonly positionValid: boolean;
  readonly orientationValid: boolean;
}

/**
 * Canonical Kinetra +Z-up SI pose (`WorldPosition` [m], unit `Quaternion`).
 */
export interface KinetraSiPose {
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
}

export interface OpenXRActionBindingPath {
  readonly profile: OpenXRInteractionProfile;
  readonly hand: XRGrabHand | "both";
  readonly path: string;
}

export interface OpenXRActionDescriptor {
  readonly id: OpenXRSemanticAction;
  readonly openxrName: string;
  readonly localizedName: string;
  readonly group: OpenXRActionGroup;
  readonly valueType: OpenXRActionValueType;
  readonly subactionPaths: readonly ("/user/hand/left" | "/user/hand/right")[];
  /** Core Hub action or interaction category that this OpenXR action drives (I1). */
  readonly coreTarget:
    | "move_instance"
    | "snap_joint_batch"
    | XRActionKind
    | "menu_visibility"
    | "rotate_snap_step"
    | "voice_transcribe"
    | "pose_tracking"
    | "haptic_feedback";
  readonly bindings: readonly OpenXRActionBindingPath[];
}

export interface OpenXRActionMapDescriptor {
  readonly schemaVersion: "1.0.0";
  readonly actionSetName: string;
  readonly localizedActionSetName: string;
  readonly priority: number;
  readonly referenceSpace: OpenXRReferenceSpace;
  readonly supportedProfiles: readonly OpenXRInteractionProfile[];
  readonly actions: readonly OpenXRActionDescriptor[];
  readonly provenance: OpenXRDefaultProvenance;
}

/**
 * Raw capability snapshot returned by a host OpenXR runtime bridge (e.g. Godot `OpenXRInterface`,
 * native C++ OpenXR loader, or deterministic test harness).
 */
export interface OpenXRRuntimeProbeSnapshot {
  /** Whether an OpenXR loader/runtime binary is installed and visible to the host. */
  readonly runtimeAvailable: boolean;
  /** Whether `xrCreateInstance` / `OpenXRInterface.initialize()` succeeded. */
  readonly initialized: boolean;
  /** Runtime display name (e.g. `"Monado"`, `"SteamVR/OpenXR"`, `"Meta Quest OpenXR"`), or null. */
  readonly runtimeName: string | null;
  /** OpenXR API version string (e.g. `"1.0.34"` or `"1.1.38"`), or null. */
  readonly apiVersion: string | null;
  /** Detected HMD / system name, or null when no headset is connected. */
  readonly systemName: string | null;
  /** Supported reference spaces reported by `xrEnumerateReferenceSpaces`. */
  readonly supportedReferenceSpaces: readonly OpenXRReferenceSpace[];
  /** Enabled OpenXR extensions (e.g. `XR_EXT_hand_tracking`, `XR_EXT_hand_interaction`). */
  readonly enabledExtensions: readonly string[];
  /** Reported nominal display refresh rates [Hz] if available (empty when unavailable). */
  readonly supportedRefreshRatesHz: readonly number[];
  /** Whether this probe reflects a physical headset (`true`) or synthetic/unverified host (`false`). */
  readonly hardwareVerified: boolean;
  /** Optional raw diagnostic detail from the loader when initialization failed. */
  readonly errorDetail?: string | null;
}

/**
 * Structural runtime bridge interface allowing Godot `OpenXRInterface` wrappers, native loaders,
 * or deterministic test harnesses to plug into `OpenXRRuntimeAdapter` without binding to native FFI.
 */
export interface OpenXRRuntimeBridgeLike {
  probeCapabilities(): Promise<OpenXRRuntimeProbeSnapshot> | OpenXRRuntimeProbeSnapshot;
  initializeSession?(config: {
    readonly referenceSpace: OpenXRReferenceSpace;
    readonly actionMap: OpenXRActionMapDescriptor;
  }): Promise<{ readonly sessionId: string; readonly state: OpenXRSessionState }> | {
    readonly sessionId: string;
    readonly state: OpenXRSessionState;
  };
  endSession?(sessionId: string): Promise<void> | void;
}

export interface OpenXRCapabilityReport {
  readonly probed: boolean;
  readonly runtimeAvailable: boolean;
  readonly initialized: boolean;
  readonly canEnterOpenXR: boolean;
  readonly fallbackToDesktop: boolean;
  readonly fallbackReason: OpenXRFallbackReason;
  readonly fallbackMessage: string | null;
  readonly runtimeName: string | null;
  readonly apiVersion: string | null;
  readonly systemName: string | null;
  readonly selectedReferenceSpace: OpenXRReferenceSpace | null;
  readonly supportedReferenceSpaces: readonly OpenXRReferenceSpace[];
  readonly supportsHandTracking: boolean;
  readonly supportsEyeGaze: boolean;
  readonly supportsPassthrough: boolean;
  readonly enabledExtensions: readonly string[];
  readonly supportedRefreshRatesHz: readonly number[];
  /** Honesty tag: true only when measured on a physical OpenXR headset; false otherwise. */
  readonly hardwareVerified: boolean;
  readonly hardwareVerificationNotice: string;
}

export interface OpenXRInputFrameSample {
  readonly timestampMs: number;
  readonly headPoseStage: OpenXRStagePose | null;
  readonly hands: Readonly<
    Partial<
      Record<
        XRGrabHand,
        {
          readonly gripPoseStage?: OpenXRStagePose | null;
          readonly aimPoseStage?: OpenXRStagePose | null;
          readonly gripValue?: number;
          readonly triggerValue?: number;
          readonly menuPressed?: boolean;
          readonly actionsPressed?: readonly OpenXRSemanticAction[];
        }
      >
    >
  >;
}

export interface OpenXRResolvedHandFrame {
  readonly hand: XRGrabHand;
  readonly gripPoseStage: OpenXRStagePose | null;
  readonly gripPoseKinetra: KinetraSiPose | null;
  readonly aimPoseStage: OpenXRStagePose | null;
  readonly aimPoseKinetra: KinetraSiPose | null;
  readonly gripEngaged: boolean;
  readonly triggerEngaged: boolean;
  readonly menuPressed: boolean;
  readonly activeActions: readonly OpenXRSemanticAction[];
}

export interface OpenXRResolvedFrame {
  readonly timestampMs: number;
  readonly headPoseStage: OpenXRStagePose | null;
  readonly headPoseKinetra: KinetraSiPose | null;
  readonly hands: Readonly<Partial<Record<XRGrabHand, OpenXRResolvedHandFrame>>>;
}

export interface OpenXRAdapterState {
  readonly status: OpenXRRuntimeStatus;
  readonly sessionState: OpenXRSessionState;
  readonly sessionId: string | null;
  readonly capabilities: OpenXRCapabilityReport;
  readonly actionMap: OpenXRActionMapDescriptor;
  readonly fallbackActive: boolean;
  readonly fallbackReason: OpenXRFallbackReason;
  readonly fallbackMessage: string | null;
  readonly activeReferenceSpace: OpenXRReferenceSpace | null;
  readonly workbenchTransform: WorkbenchTransform | null;
  readonly lastFrameTimestampMs: number | null;
  readonly emittedCommandCount: number;
}

export interface OpenXRCoreCommandResult {
  readonly kind: "publish" | "request";
  readonly semanticAction: OpenXRSemanticAction;
  readonly publish?: Publish;
  readonly request?: Request;
  readonly command?: Command;
}

export interface OpenXRStagePosePair {
  readonly kinetra: KinetraSiPose;
  readonly webxrYUp: XRPoseTransform;
  readonly openxrStage: OpenXRStagePose;
}
