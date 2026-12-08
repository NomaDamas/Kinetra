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
import type { SnapCommitResult, SnapJointOptions } from "../../snap/commands.ts";
import type { SnapMatchConfig, SnapRejection } from "../../snap/rules.ts";
import type { SnapPreviewState } from "../../snap/session.ts";
import type { Vec3 } from "../../viewport/math.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import type { WorkbenchRayYUp } from "../workbench/contract.ts";

/**
 * WebXR Direct & Ray Grab / Release Contract (`XR-02a`, Issue #209).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` G4, C1, C2, D1, I4):
 * - Supports both hand tracking (thumb-index pinch) and tracked controllers (grip squeeze / trigger).
 * - Supports both direct proximity grab (within `directGrabRadiusStageM`) and ray grab
 *   (fallback along the hand/controller target ray up to `rayMaxDistanceStageM`).
 * - Rigid pose tracking operates in canonical Kinetra +Z-up SI metres and unit quaternions,
 *   while remaining fully workbench-scale and workbench-yaw aware via `WorkbenchTransform`.
 * - Never mutates the read-only `Project` copy (D1) and emits zero commands during motion (I4).
 * - On release, emits exactly ONE atomic `Publish` message with `origin: "xr"` (either
 *   `move_instance` / `CommandBatch` of `move_instance`, or an atomic snap `CommandBatch`
 *   including `add_joint` when snap alignment is engaged).
 * - Cancel / tracking loss / session exit cleanly rolls back local preview state and emits nothing.
 */

export const XR_GRAB_HANDS = ["left", "right"] as const;
export type XRGrabHand = (typeof XR_GRAB_HANDS)[number];

export const XR_GRAB_INPUT_KINDS = ["hand-pinch", "controller-grip"] as const;
export type XRGrabInputKind = (typeof XR_GRAB_INPUT_KINDS)[number];

export const XR_GRAB_MODES = ["direct", "ray"] as const;
export type XRGrabMode = (typeof XR_GRAB_MODES)[number];

export type XRGrabCancelReason =
  | "user_cancel"
  | "tracking_lost"
  | "session_ended"
  | "target_removed"
  | "invalid_pose"
  | "drop_rejected";

export type XRGrabReleaseStatus =
  | "idle"
  | "committed"
  | "noop"
  | "cancelled"
  | "rejected";

/**
 * Provenance metadata for XR grab ergonomic interaction defaults (DoD #7 / V5).
 * These thresholds are ergonomic UI interaction defaults, not physical material/planet constants.
 */
export interface XRGrabDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_GRAB_DEFAULT_PROVENANCE: XRGrabDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-02a ergonomic grab/pinch thresholds (stage grab radius, pinch hysteresis, ray range)",
  }),
});

export interface XRGrabConfig {
  /** Direct proximity grab sphere radius in XR stage metres (default `0.06` m = 6 cm). */
  readonly directGrabRadiusStageM: number;
  /** Maximum ray grab reach in XR stage metres (default `8.0` m). */
  readonly rayMaxDistanceStageM: number;
  /** Allow direct proximity grabbing when hand/controller touches or nears a part (default `true`). */
  readonly allowDirectGrab: boolean;
  /** Allow ray-based grabbing from a distance when no part is within direct reach (default `true`). */
  readonly allowRayGrab: boolean;
  /** Thumb-tip to index-tip distance [m] in stage space at or below which pinch engages (default `0.025` m). */
  readonly pinchEngageDistanceM: number;
  /** Thumb-tip to index-tip distance [m] in stage space above which an active pinch releases (default `0.04` m). */
  readonly pinchReleaseDistanceM: number;
  /** Normalized pinch strength [0..1] at or above which pinch engages when joints are not supplied (default `0.75`). */
  readonly pinchEngageStrength: number;
  /** Normalized pinch strength [0..1] below which an active pinch releases (default `0.45`). */
  readonly pinchReleaseStrength: number;
  /** Controller squeeze/trigger axis [0..1] at or above which grip engages (default `0.65`). */
  readonly gripEngageThreshold: number;
  /** Controller squeeze/trigger axis [0..1] below which an active grip releases (default `0.35`). */
  readonly gripReleaseThreshold: number;
  /** Allow controller primary trigger as an alternate grab actuator in addition to grip squeeze (default `true`). */
  readonly allowControllerTriggerGrab: boolean;
  /** Evaluate snap alignment during hold and commit snap + joint on release when a valid candidate exists (default `false`). */
  readonly enableSnapOnRelease: boolean;
  /** Carry instances already connected via joints along with the grabbed instance (default `false`). */
  readonly moveConnectedAssembly: boolean;
  /** Optional overrides forwarded to snap matching when `enableSnapOnRelease` is enabled. */
  readonly snapConfig?: Partial<SnapMatchConfig>;
  /** Optional joint options forwarded when committing a snapped release. */
  readonly snapJointOptions?: SnapJointOptions;
  /** Minimum SI translation [m] required before emitting a `move_instance` command (default `1e-9` m). */
  readonly minPositionChangeM: number;
  /** Minimum rotation [rad] required before emitting a `move_instance` command (default `1e-9` rad). */
  readonly minAngleChangeRad: number;
  /**
   * When `true` and `enableSnapOnRelease` is enabled, dropping onto a rejected snap target rolls back
   * instead of committing a free-space move (default `false`: falls back to free-space move).
   */
  readonly rejectDropOnSnapConflict: boolean;
}

export const DEFAULT_XR_GRAB_CONFIG: XRGrabConfig = Object.freeze({
  directGrabRadiusStageM: 0.06,
  rayMaxDistanceStageM: 8.0,
  allowDirectGrab: true,
  allowRayGrab: true,
  pinchEngageDistanceM: 0.025,
  pinchReleaseDistanceM: 0.04,
  pinchEngageStrength: 0.75,
  pinchReleaseStrength: 0.45,
  gripEngageThreshold: 0.65,
  gripReleaseThreshold: 0.35,
  allowControllerTriggerGrab: true,
  enableSnapOnRelease: false,
  moveConnectedAssembly: false,
  minPositionChangeM: 1e-9,
  minAngleChangeRad: 1e-9,
  rejectDropOnSnapConflict: false,
});

/** Canonical rigid pose in Kinetra +Z-up SI metres and normalized `{ x, y, z, w }` quaternion. */
export interface XRGrabPoseKinetra {
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
}

/**
 * Hand-tracking input sample for one hand in XR stage (`local-floor` +Y-up) space.
 * Callers may supply either explicit `thumbTipPoseYUp` + `indexTipPoseYUp` (standard WebXR Hand Input)
 * or a precomputed `pinchPoseYUp` + `pinchStrength` (`[0..1]`).
 */
export interface XRHandGrabSample {
  readonly hand: XRGrabHand;
  readonly inputKind: "hand-pinch";
  /** False when WebXR hand tracking loses confidence; triggers safe rollback if currently holding. */
  readonly tracked?: boolean;
  readonly thumbTipPoseYUp?: XRPoseTransform | null;
  readonly indexTipPoseYUp?: XRPoseTransform | null;
  /** Optional wrist/palm pose used for orientation when tip poses omit orientation. */
  readonly wristPoseYUp?: XRPoseTransform | null;
  /** Explicit pinch pose override in XR stage +Y-up space. */
  readonly pinchPoseYUp?: XRPoseTransform | null;
  /** Optional precomputed normalized pinch strength in `[0..1]`. */
  readonly pinchStrength?: number;
  /** Optional explicit boolean pinch state (overrides distance/strength thresholds when supplied). */
  readonly pinching?: boolean;
  /** Optional pointer ray in XR stage +Y-up space for ray grabbing. */
  readonly targetRayYUp?: WorkbenchRayYUp | null;
  /** Set true to cancel/rollback an active grab (e.g. menu gesture or secondary cancel button). */
  readonly cancelPressed?: boolean;
}

/**
 * Tracked controller input sample for one hand in XR stage (`local-floor` +Y-up) space.
 */
export interface XRControllerGrabSample {
  readonly hand: XRGrabHand;
  readonly inputKind: "controller-grip";
  /** False when controller tracking is lost; triggers safe rollback if currently holding. */
  readonly tracked?: boolean;
  readonly gripPoseYUp: XRPoseTransform;
  /** Optional controller target ray in XR stage +Y-up space; derived from grip pose `-Z` if omitted. */
  readonly targetRayYUp?: WorkbenchRayYUp | null;
  /** Analog grip/squeeze value in `[0..1]`. */
  readonly squeeze?: number;
  /** Analog trigger value in `[0..1]`. */
  readonly trigger?: number;
  /** Optional explicit boolean grab state (overrides analog thresholds when supplied). */
  readonly grabbing?: boolean;
  /** Set true to cancel/rollback an active grab (e.g. B/Y button or thumbstick cancel). */
  readonly cancelPressed?: boolean;
}

export type XRGrabInputSample = XRHandGrabSample | XRControllerGrabSample;

export interface XRResolvedPointer {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly tracked: boolean;
  readonly poseStageYUp: XRPoseTransform;
  readonly rayStageYUp: WorkbenchRayYUp;
  readonly pinchDistanceM: number | null;
  readonly actuatorValue: number;
  readonly engaged: boolean;
  readonly cancelPressed: boolean;
}

export interface XRGrabCandidate {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly mode: XRGrabMode;
  /** Surface or ray-hit distance measured in XR stage metres. */
  readonly distanceStageM: number;
  /** Surface or ray-hit distance measured in canonical Kinetra SI metres. */
  readonly distanceKinetraM: number;
  /** Hit / closest-approach point in Kinetra +Z-up SI metres. */
  readonly hitPointKinetra: Vec3;
}

export interface XRGrabActiveSession {
  readonly hand: XRGrabHand;
  readonly inputKind: XRGrabInputKind;
  readonly mode: XRGrabMode;
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly startPoseKinetra: XRGrabPoseKinetra;
  readonly currentPoseKinetra: XRGrabPoseKinetra;
  readonly currentPoseStageYUp: XRPoseTransform;
  /** Pointer pose in canonical Kinetra +Z-up SI space at grab start. */
  readonly startPointerPoseKinetra: XRGrabPoseKinetra;
  /** Rigid local translation of instance origin expressed in pointer's Kinetra frame. */
  readonly localOffsetPosKinetra: Vec3;
  /** Rigid local orientation of instance expressed in pointer's Kinetra frame. */
  readonly localOffsetQuatKinetra: Quaternion;
  /** Connected assembly member start poses (non-empty when `moveConnectedAssembly` is enabled). */
  readonly connectedStartPoses: readonly InstancePoseSnapshot[];
  /** Current preview poses for all carried instances (includes `instanceId` and any connected members). */
  readonly previewPosesKinetra: Readonly<Record<string, XRGrabPoseKinetra>>;
  /** Latest snap evaluation when `enableSnapOnRelease` is active; null otherwise. */
  readonly snapPreview: SnapPreviewState | null;
  readonly startedAtMs: number;
  readonly lastUpdatedAtMs: number;
}

export interface XRGrabReleaseOutcome {
  readonly status: XRGrabReleaseStatus;
  readonly hand: XRGrabHand;
  readonly instanceId: string | null;
  readonly inputKind: XRGrabInputKind | null;
  readonly mode: XRGrabMode | null;
  readonly snapped: boolean;
  readonly finalPoseKinetra: XRGrabPoseKinetra | null;
  readonly finalPoseStageYUp: XRPoseTransform | null;
  readonly movedInstanceIds: readonly string[];
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly snapCommit: SnapCommitResult | null;
  readonly snapRejection: SnapRejection | null;
  readonly cancelReason: XRGrabCancelReason | null;
}

export interface XRGrabState {
  readonly hoveredByHand: Readonly<Record<XRGrabHand, XRGrabCandidate | null>>;
  readonly activeByHand: Readonly<Record<XRGrabHand, XRGrabActiveSession | null>>;
  /** Live visual preview poses in canonical Kinetra +Z-up SI coordinates (zero Project mutation). */
  readonly previewPosesKinetra: Readonly<Record<string, XRGrabPoseKinetra>>;
  /** Live visual preview poses in XR stage +Y-up coordinates for the active workbench transform. */
  readonly previewPosesStageYUp: Readonly<Record<string, XRPoseTransform>>;
  readonly lastOutcome: XRGrabReleaseOutcome | null;
  readonly grabCount: number;
  readonly commitCount: number;
  readonly cancelCount: number;
  readonly revision: number;
}

export interface XRGrabProjectContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
}

export interface XRGrabVisualPreview {
  readonly instanceId: string;
  readonly kinetraPose: XRGrabPoseKinetra;
  readonly stagePoseYUp: XRPoseTransform;
  readonly snapped: boolean;
  readonly stagePositionYUp: XRVector3Tuple;
}
