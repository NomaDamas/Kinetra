import type {
  Badge,
  Command,
  Project,
  Publish,
  Quaternion,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import type { InstancePoseSnapshot } from "../../gizmo/lifecycle.ts";
import type { Vec3 } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import type {
  XRGrabHand,
  XRGrabInputKind,
  XRGrabInputSample,
  XRGrabPoseKinetra,
  XRGrabProjectContext,
} from "../grab/contract.ts";

/**
 * WebXR Rotation Contract (`XR-02b`, Issue #210).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` G4, C1, C2, D1, I4):
 * - Supports one-hand wrist twist (dominant single-hand orientation delta in Kinetra +Z-up)
 *   and two-hand rotation (inter-hand vector swing + average roll around the inter-hand axis,
 *   pivoting around either the part origin or the two-hand midpoint).
 * - Supports optional discrete angle snapping with standard ergonomic increments (`15°`, `45°`, `90°`),
 *   configurable at runtime or toggled per gesture.
 * - Operates in canonical Kinetra +Z-up SI metres and unit quaternions, fully workbench-scale
 *   and workbench-yaw aware via `WorkbenchTransform`.
 * - Never mutates the read-only `Project` copy (D1) and emits zero commands during motion (I4).
 * - On release/commit, emits exactly ONE atomic `Publish` message with `origin: "xr"` carrying
 *   a `move_instance` (or `CommandBatch` of `move_instance` when rotating a connected assembly).
 * - Cancel / tracking loss / session end cleanly rolls back preview state and emits nothing.
 */

export const XR_ROTATE_MODES = ["wrist-twist", "two-hand"] as const;
export type XRRotateMode = (typeof XR_ROTATE_MODES)[number];

/** Standard ergonomic angle snap presets in degrees (`15°`, `45°`, `90°`). */
export const XR_ROTATE_SNAP_PRESETS_DEG = [15, 45, 90] as const;
export type XRRotateSnapPresetDeg = (typeof XR_ROTATE_SNAP_PRESETS_DEG)[number];

export const XR_ROTATE_PIVOT_MODES = ["part-origin", "two-hand-midpoint"] as const;
export type XRRotatePivotMode = (typeof XR_ROTATE_PIVOT_MODES)[number];

export const XR_ROTATE_AXIS_LOCKS = ["free", "x", "y", "z"] as const;
export type XRRotateAxisLock = (typeof XR_ROTATE_AXIS_LOCKS)[number];

export type XRRotateCancelReason =
  | "user_cancel"
  | "tracking_lost"
  | "session_ended"
  | "target_removed"
  | "invalid_pose"
  | "hands_too_close";

export type XRRotateReleaseStatus =
  | "idle"
  | "committed"
  | "noop"
  | "cancelled";

/**
 * Provenance metadata for XR rotation ergonomic interaction defaults (DoD #7 / V5).
 * These angle snap increments and minimum hand baselines are ergonomic UI defaults,
 * not physical material or planetary constants.
 */
export interface XRRotateDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_ROTATE_DEFAULT_PROVENANCE: XRRotateDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-02b ergonomic rotation defaults (15/45/90 deg snap increments, wrist gain, two-hand min span)",
  }),
});

export interface XRRotateSnapConfig {
  /** Whether discrete angular snapping is active (default `false`). */
  readonly enabled: boolean;
  /** Snap angle increment in degrees — typically `15`, `45`, or `90` (default `15`). */
  readonly stepDeg: number;
}

export const DEFAULT_XR_ROTATE_SNAP_CONFIG: XRRotateSnapConfig = Object.freeze({
  enabled: false,
  stepDeg: 15,
});

export interface XRRotateConfig {
  /** Discrete angle snap settings (`15°` / `45°` / `90°` or custom positive degrees). */
  readonly snap: XRRotateSnapConfig;
  /** Axis constraint in Kinetra +Z-up world frame (`"free"` allows full 3D rotation). */
  readonly axisLock: XRRotateAxisLock;
  /** Pivot choice for two-hand rotation (`"part-origin"` rotates in place; `"two-hand-midpoint"` orbits around midpoint). */
  readonly twoHandPivotMode: XRRotatePivotMode;
  /** Angular gain multiplier for one-hand wrist twist (default `1.0`). */
  readonly wristTwistGain: number;
  /** Minimum separation [m] in XR stage space between both hands for stable two-hand rotation (default `0.04` m). */
  readonly minTwoHandSeparationStageM: number;
  /** Include axial twist (average hand roll around the inter-hand line) during two-hand rotation (default `true`). */
  readonly includeTwoHandRoll: boolean;
  /** Carry instances already connected via joints along with the rotated instance (default `false`). */
  readonly rotateConnectedAssembly: boolean;
  /** Minimum SI translation [m] required before emitting a `move_instance` command (default `1e-9` m). */
  readonly minPositionChangeM: number;
  /** Minimum rotation [rad] required before emitting a `move_instance` command (default `1e-9` rad). */
  readonly minAngleChangeRad: number;
  /** Direct proximity grab radius [m] in XR stage space used when acquiring targets via `stepFrame` (default `0.06` m). */
  readonly directGrabRadiusStageM: number;
  /** Max ray reach [m] in XR stage space used when acquiring targets via `stepFrame` (default `8.0` m). */
  readonly rayMaxDistanceStageM: number;
  /** Allow direct proximity acquisition in `stepFrame` (default `true`). */
  readonly allowDirectGrab: boolean;
  /** Allow ray acquisition in `stepFrame` (default `true`). */
  readonly allowRayGrab: boolean;
}

export const DEFAULT_XR_ROTATE_CONFIG: XRRotateConfig = Object.freeze({
  snap: DEFAULT_XR_ROTATE_SNAP_CONFIG,
  axisLock: "free",
  twoHandPivotMode: "part-origin",
  wristTwistGain: 1.0,
  minTwoHandSeparationStageM: 0.04,
  includeTwoHandRoll: true,
  rotateConnectedAssembly: false,
  minPositionChangeM: 1e-9,
  minAngleChangeRad: 1e-9,
  directGrabRadiusStageM: 0.06,
  rayMaxDistanceStageM: 8.0,
  allowDirectGrab: true,
  allowRayGrab: true,
});

/** Canonical rigid pose in Kinetra +Z-up SI metres and normalized `{ x, y, z, w }` quaternion. */
export type XRRotatePoseKinetra = XRGrabPoseKinetra;

/** Result of evaluating an angle-snapped or unsnapped rotation delta in Kinetra +Z-up space. */
export interface XRRotateDeltaResult {
  /** Unsnapped rotation delta quaternion in Kinetra +Z-up world space. */
  readonly rawDeltaQuat: Quaternion;
  /** Final (snapped if enabled) rotation delta quaternion in Kinetra +Z-up world space. */
  readonly appliedDeltaQuat: Quaternion;
  /** Unit rotation axis of the applied delta in Kinetra +Z-up space (or `+Z` when angle is 0). */
  readonly axisKinetra: Vec3;
  /** Unsnapped rotation angle [rad] in `[0, pi]` (or signed when axis-locked). */
  readonly rawAngleRad: number;
  /** Applied (snapped if enabled) rotation angle [rad]. */
  readonly appliedAngleRad: number;
  /** Applied angle in degrees for HUD / badge display. */
  readonly appliedAngleDeg: number;
  /** True when discrete angle snapping was enabled and applied. */
  readonly angleSnapped: boolean;
  /** Active snap step in degrees when `angleSnapped` is true; null otherwise. */
  readonly snapStepDeg: number | null;
}

/** Input sample accepted by `XRRotateController.stepFrame` — reuses `XRGrabInputSample` with optional per-frame snap toggle. */
export type XRRotateInputSample = XRGrabInputSample & {
  /** Optional per-frame override to temporarily engage angle snapping while holding a modifier button/gesture. */
  readonly snapModifierPressed?: boolean;
};

/** Snapshot of one hand's pose in Kinetra +Z-up space at the start of a rotation phase. */
export interface XRRotateHandAnchorKinetra {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly poseKinetra: XRRotatePoseKinetra;
}

/** Live active rotation session (either one-hand wrist twist or two-hand rotation). */
export interface XRRotateActiveSession {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly mode: XRRotateMode;
  readonly primaryHand: XRGrabHand;
  readonly secondaryHand: XRGrabHand | null;
  readonly inputKind: XRGrabInputKind;
  /** Original instance pose in Kinetra +Z-up when the entire rotation gesture began (used for cancel rollback & no-op check). */
  readonly initialPoseKinetra: XRRotatePoseKinetra;
  /** Instance pose in Kinetra +Z-up at the start of the current mode phase (updated seamlessly on 1-hand <-> 2-hand transitions). */
  readonly phaseStartPoseKinetra: XRRotatePoseKinetra;
  /** Current live preview pose of the rotated instance in Kinetra +Z-up space. */
  readonly currentPoseKinetra: XRRotatePoseKinetra;
  /** Current live preview pose of the rotated instance in XR stage +Y-up space. */
  readonly currentPoseStageYUp: XRPoseTransform;
  /** Pivot point in Kinetra +Z-up space for the current phase. */
  readonly pivotKinetra: Vec3;
  /** Primary hand anchor pose at phase start in Kinetra +Z-up space. */
  readonly primaryAnchorKinetra: XRRotateHandAnchorKinetra;
  /** Secondary hand anchor pose at phase start in Kinetra +Z-up space (non-null in `two-hand` mode). */
  readonly secondaryAnchorKinetra: XRRotateHandAnchorKinetra | null;
  /** Latest rotation delta telemetry (raw vs snapped angle, axis, snap state). */
  readonly lastDelta: XRRotateDeltaResult;
  /** Connected assembly member start poses (non-empty when `rotateConnectedAssembly` is enabled). */
  readonly connectedStartPoses: readonly InstancePoseSnapshot[];
  /** Current preview poses for all carried instances (includes `instanceId` and any connected members). */
  readonly previewPosesKinetra: Readonly<Record<string, XRRotatePoseKinetra>>;
  readonly startedAtMs: number;
  readonly lastUpdatedAtMs: number;
}

export interface XRRotateReleaseOutcome {
  readonly status: XRRotateReleaseStatus;
  readonly mode: XRRotateMode | null;
  readonly primaryHand: XRGrabHand | null;
  readonly secondaryHand: XRGrabHand | null;
  readonly inputKind: XRGrabInputKind | null;
  readonly instanceId: string | null;
  readonly angleSnapped: boolean;
  readonly snapStepDeg: number | null;
  readonly totalAngleRad: number;
  readonly totalAngleDeg: number;
  readonly finalPoseKinetra: XRRotatePoseKinetra | null;
  readonly finalPoseStageYUp: XRPoseTransform | null;
  readonly movedInstanceIds: readonly string[];
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly cancelReason: XRRotateCancelReason | null;
}

export interface XRRotateState {
  readonly active: XRRotateActiveSession | null;
  /** Live visual preview poses in canonical Kinetra +Z-up SI coordinates (zero Project mutation). */
  readonly previewPosesKinetra: Readonly<Record<string, XRRotatePoseKinetra>>;
  /** Live visual preview poses in XR stage +Y-up coordinates for the active workbench transform. */
  readonly previewPosesStageYUp: Readonly<Record<string, XRPoseTransform>>;
  readonly snap: XRRotateSnapConfig;
  readonly axisLock: XRRotateAxisLock;
  readonly twoHandPivotMode: XRRotatePivotMode;
  readonly lastOutcome: XRRotateReleaseOutcome | null;
  readonly rotateCount: number;
  readonly commitCount: number;
  readonly cancelCount: number;
  readonly revision: number;
}

export type XRRotateProjectContext = XRGrabProjectContext;
