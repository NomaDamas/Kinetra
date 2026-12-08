import type {
  Badge,
  CommandBatch,
  JointKind,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  SnapRef,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import type { SnapCommitResult, SnapJointOptions } from "../../snap/commands.ts";
import type { SnapCandidate } from "../../snap/matcher.ts";
import type {
  SnapFacing,
  SnapFacingRule,
  SnapMatchConfig,
  SnapRejection,
  SnapRejectionCode,
} from "../../snap/rules.ts";
import type { SnapPreviewState, SnapSessionStatus } from "../../snap/session.ts";
import type { Vec3 } from "../../viewport/math.ts";
import type { XRPoseTransform, XRVector3Tuple } from "../contract.ts";
import type { XRGrabHand, XRGrabPoseKinetra } from "../grab/contract.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";

/**
 * WebXR Snap Join & Ghost Feedback Contract (`XR-02c`, Issue #211).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` G2, G4, C1, C2, D1, D7, I4;
 * `docs/plan/values.md` V2, V5):
 * - Reuses the exact same canonical desktop snap rules (`apps/studio/src/snap/`) for mutual
 *   kind/accepts compatibility, occupancy, axis facing, distance capture, closed-loop prevention,
 *   ground clearance, and rigid-body overlap checks — zero duplicated or divergent snap rules.
 * - Produces renderer-agnostic ghost preview poses & snap-point indicators in BOTH canonical
 *   Kinetra +Z-up SI coordinates and XR stage +Y-up coordinates (workbench scale & yaw aware).
 * - Never communicates valid vs rejected state by color alone: always exposes explicit Korean
 *   acceptance/rejection feedback text (`messageKo`), machine-readable `SnapRejectionCode`,
 *   and semantic visual tone (`valid` | `rejected` | `idle`) plus distinct cue glyph/pattern.
 * - Emits structured haptic pulse descriptors (`XRHapticPulseDescriptor`) for state transitions
 *   (hover/acquire valid snap, switch target snap, incompatible rejection, join commit) ready
 *   for WebXR `GamepadHapticActuator.pulse(intensity, durationMs)` or emulator capture.
 * - Emits zero `Publish` commands during motion/hover (D7, I4); on valid release emits exactly
 *   ONE atomic `CommandBatch` (`[move_instance..., add_joint]` or `[add_part_def?, add_instance, add_joint]`)
 *   wrapped in a `Publish` message with `origin: "xr"`, so one Core `undo` reverses the whole join.
 * - On rejected release, emits ZERO commands and preserves explicit Korean rejection feedback.
 */

export const XR_SNAP_FEEDBACK_TONES = ["idle", "valid", "rejected"] as const;
export type XRSnapFeedbackTone = (typeof XR_SNAP_FEEDBACK_TONES)[number];

export const XR_SNAP_HAPTIC_EVENTS = [
  "snap_acquired",
  "snap_target_changed",
  "snap_rejected",
  "snap_committed",
] as const;
export type XRSnapHapticEvent = (typeof XR_SNAP_HAPTIC_EVENTS)[number];

/**
 * Provenance metadata for XR snap ghost & haptic ergonomic defaults (DoD #7 / V5).
 * These numbers are ergonomic visual/tactile interaction defaults, not physical constants.
 */
export interface XRSnapFeedbackDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE: XRSnapFeedbackDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-02c ergonomic snap ghost & haptic pulse defaults (opacity, axis indicator length, pulse intensity/duration, cooldown)",
  }),
});

/**
 * Renderer-agnostic haptic pulse descriptor mapped cleanly to WebXR
 * `XRInputSource.gamepad.hapticActuators[0].pulse(intensity, durationMs)`.
 */
export interface XRHapticPulseDescriptor {
  readonly event: XRSnapHapticEvent;
  readonly hand: XRGrabHand;
  /** Normalized vibration intensity in `[0, 1]`. */
  readonly intensity: number;
  /** Single-pulse duration in milliseconds (> 0). */
  readonly durationMs: number;
  /** Number of pulses in the pattern (1 = crisp click, 2 = distinct rejection double-tap). */
  readonly repeatCount: number;
  /** Gap between repeated pulses in milliseconds (0 when `repeatCount === 1`). */
  readonly repeatGapMs: number;
  /** Provenance badge/source for the ergonomic default pulse profile. */
  readonly provenance: XRSnapFeedbackDefaultProvenance;
}

/**
 * Minimal structural interface for a WebXR `GamepadHapticActuator` (`pulse(value, duration)`).
 * Allows dispatching haptic descriptors directly to headset controllers or deterministic test fakes.
 */
export interface XRHapticActuatorLike {
  pulse(value: number, durationMs: number): Promise<boolean> | boolean | void;
}

export interface XRSnapHapticProfileConfig {
  /** Intensity `[0..1]` when locking onto a compatible snap point (default `0.45`). */
  readonly acquireIntensity: number;
  /** Duration [ms] when locking onto a compatible snap point (default `24`). */
  readonly acquireDurationMs: number;
  /** Intensity `[0..1]` when switching from one compatible snap target to another (default `0.35`). */
  readonly targetChangeIntensity: number;
  /** Duration [ms] when switching between compatible snap targets (default `18`). */
  readonly targetChangeDurationMs: number;
  /** Intensity `[0..1]` for an incompatible / rejected snap warning pulse (default `0.65`). */
  readonly rejectIntensity: number;
  /** Duration [ms] per tap of the rejection warning double-pulse (default `45`). */
  readonly rejectDurationMs: number;
  /** Gap [ms] between taps of the rejection warning double-pulse (default `40`). */
  readonly rejectRepeatGapMs: number;
  /** Intensity `[0..1]` for a confirmed release-to-join commit thump (default `0.8`). */
  readonly commitIntensity: number;
  /** Duration [ms] for a confirmed release-to-join commit thump (default `40`). */
  readonly commitDurationMs: number;
  /** Minimum cooldown [ms] between repeated rejection pulses for the same pair (default `250`). */
  readonly rejectCooldownMs: number;
}

export interface XRSnapFeedbackConfig {
  /** Optional overrides forwarded directly to canonical desktop `findSnapCandidates` (`DEFAULT_SNAP_MATCH_CONFIG`). */
  readonly snapConfig?: Partial<SnapMatchConfig>;
  /** Translucent ghost opacity `[0..1]` when a compatible snap candidate is locked (default `0.55`). */
  readonly validGhostOpacity: number;
  /** Translucent ghost opacity `[0..1]` when a nearby target is rejected (default `0.35`). */
  readonly rejectedGhostOpacity: number;
  /** Snap-axis indicator arrow length in canonical Kinetra SI metres (default `0.08` m). */
  readonly axisIndicatorLengthM: number;
  /** Carry instances already joined to the dragged instance when committing snap-join (default `true`). */
  readonly moveConnectedAssembly: boolean;
  /** Optional joint options forwarded when committing a snap-join `CommandBatch`. */
  readonly jointOptions?: SnapJointOptions;
  /** Optional facing rule override forwarded to desktop snap matcher. */
  readonly facingRule?: SnapFacingRule;
  /** Optional explicit roll angle [rad] around the joining axis. */
  readonly rollRad?: number;
  /** Ergonomic haptic pulse profile settings. */
  readonly haptics: XRSnapHapticProfileConfig;
}

export const DEFAULT_XR_SNAP_HAPTIC_PROFILE: XRSnapHapticProfileConfig = Object.freeze({
  acquireIntensity: 0.45,
  acquireDurationMs: 24,
  targetChangeIntensity: 0.35,
  targetChangeDurationMs: 18,
  rejectIntensity: 0.65,
  rejectDurationMs: 45,
  rejectRepeatGapMs: 40,
  commitIntensity: 0.8,
  commitDurationMs: 40,
  rejectCooldownMs: 250,
});

export const DEFAULT_XR_SNAP_FEEDBACK_CONFIG: XRSnapFeedbackConfig = Object.freeze({
  validGhostOpacity: 0.55,
  rejectedGhostOpacity: 0.35,
  axisIndicatorLengthM: 0.08,
  moveConnectedAssembly: true,
  haptics: DEFAULT_XR_SNAP_HAPTIC_PROFILE,
});

/**
 * Input describing a part currently held or positioned in XR space (either an existing Project
 * instance being dragged or a new library part pulled from the wrist palette).
 */
export interface XRSnapMovingInput {
  readonly hand: XRGrabHand;
  readonly instanceId: string;
  readonly partDef: PartDef;
  readonly isNewInstance: boolean;
  /** Current raw (un-snapped) pose of the held part in canonical Kinetra +Z-up SI space. */
  readonly poseKinetra: XRGrabPoseKinetra;
  readonly parameters?: readonly ParamValue[];
  readonly material?: string | null;
  /** Instance IDs excluded from target & overlap checks (e.g. carried connected members). */
  readonly excludedInstanceIds?: readonly string[];
}

/**
 * Ghost preview pose of the held part ready for XR rendering.
 * When `status === "snapped"`, `poseKinetra` / `poseStageYUp` represent the exact closed-form
 * magnetically aligned mating pose; when `status === "rejected"`, they reflect the raw held pose
 * with explicit rejection styling and Korean reason.
 */
export interface XRSnapGhostPreview {
  readonly visible: boolean;
  readonly tone: XRSnapFeedbackTone;
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly opacity: number;
  /** Non-color visual pattern cue so valid vs rejected never relies on hue alone. */
  readonly wirePattern: "solid-translucent" | "dashed-warning" | "none";
  /** Ghost pose in canonical Kinetra +Z-up SI space. */
  readonly poseKinetra: XRGrabPoseKinetra;
  /** Ghost pose projected into XR stage +Y-up space under the active workbench transform. */
  readonly poseStageYUp: XRPoseTransform;
  /** Uniform render scale matching the active workbench transform. */
  readonly stageScale: number;
}

/**
 * 3D snap-point & axis alignment indicator for XR overlays / spatial badges.
 */
export interface XRSnapIndicator {
  readonly visible: boolean;
  readonly tone: XRSnapFeedbackTone;
  /** Semantic token key from `@kinetra/ui/tokens.css` (never a raw hex literal). */
  readonly colorToken:
    | "--kin-color-accent-primary"
    | "--kin-color-status-danger"
    | "--kin-color-text-secondary";
  /** Non-color glyph prefix for spatial accessibility (`✓` valid, `✕` rejected, `·` idle). */
  readonly glyph: "✓" | "✕" | "·";
  readonly movingRef: SnapRef | null;
  readonly targetRef: SnapRef | null;
  readonly jointKind: JointKind | null;
  readonly facing: SnapFacing | null;
  readonly distanceM: number | null;
  readonly axisErrorRad: number | null;
  /** Anchor point in canonical Kinetra +Z-up SI metres (target snap point when known, else moving pose). */
  readonly anchorKinetra: WorldPosition;
  /** Anchor point in XR stage +Y-up metres. */
  readonly anchorStageYUp: XRVector3Tuple;
  /** Unit snap axis +Z in Kinetra +Z-up space (non-null when a target snap frame is resolved). */
  readonly axisDirectionKinetra: Vec3 | null;
  /** Axis tip in Kinetra +Z-up space (`anchorKinetra + axisDirectionKinetra * axisIndicatorLengthM`). */
  readonly axisTipKinetra: WorldPosition | null;
  /** Axis tip in XR stage +Y-up metres. */
  readonly axisTipStageYUp: XRVector3Tuple | null;
}

/**
 * Explicit Korean spatial banner / tooltip feedback payload so users always know WHY a snap
 * will join or WHY it was rejected (never color-only).
 */
export interface XRSnapFeedbackLabel {
  readonly tone: XRSnapFeedbackTone;
  /** Short Korean status title (e.g. `"스냅 결합 준비"`, `"스냅 결합 불가"`). */
  readonly titleKo: string;
  /** Detailed Korean sentence naming snap IDs, joint kind, or exact rejection reason. */
  readonly messageKo: string;
  /** Machine-readable rejection code when `tone === "rejected"`; null otherwise. */
  readonly rejectionCode: SnapRejectionCode | null;
  /** Short Korean action hint (e.g. `"놓으면 고정(fixed) 결합"`, `"호환되는 스냅 포인트로 옮기세요"`). */
  readonly actionHintKo: string | null;
}

/**
 * Full per-hand XR snap feedback snapshot produced on each evaluation frame.
 * Pure local preview state (D1/D7/I4: zero `Project` mutation, zero commands emitted).
 */
export interface XRSnapFeedbackSnapshot {
  readonly hand: XRGrabHand;
  readonly status: SnapSessionStatus;
  readonly tone: XRSnapFeedbackTone;
  readonly isNewInstance: boolean;
  /** Underlying canonical desktop `SnapPreviewState` from `apps/studio/src/snap/`. */
  readonly snapPreview: SnapPreviewState;
  readonly activeCandidate: SnapCandidate | null;
  readonly rejection: SnapRejection | null;
  readonly ghost: XRSnapGhostPreview | null;
  readonly indicator: XRSnapIndicator | null;
  readonly label: XRSnapFeedbackLabel;
  /** Haptic pulse descriptor emitted on state transition for this frame, or null if steady. */
  readonly hapticPulse: XRHapticPulseDescriptor | null;
  /** Active workbench scale used to project stage-space ghost/indicator coordinates. */
  readonly workbenchScale: number;
  readonly evaluatedAtMs: number;
}

export type XRSnapReleaseStatus = "idle" | "joined" | "rejected";

/**
 * Outcome returned when releasing a held part through `XRSnapFeedbackController.releaseToJoin`.
 */
export interface XRSnapReleaseOutcome {
  readonly status: XRSnapReleaseStatus;
  readonly hand: XRGrabHand;
  readonly joined: boolean;
  readonly instanceId: string | null;
  readonly jointId: string | null;
  readonly jointKind: JointKind | null;
  readonly movedInstanceIds: readonly string[];
  readonly addedInstanceId: string | null;
  /** Canonical aligned pose in Kinetra +Z-up SI space when `joined === true`. */
  readonly alignedPoseKinetra: XRGrabPoseKinetra | null;
  /** Canonical aligned pose projected into XR stage +Y-up space when `joined === true`. */
  readonly alignedPoseStageYUp: XRPoseTransform | null;
  /** Atomic `CommandBatch` emitted on join (`[move_instance..., add_joint]` or `[add_part_def?, add_instance, add_joint]`). */
  readonly command: CommandBatch | null;
  /** Wrapped `Publish` message with `origin: "xr"`, or `null` when rejected/idle. */
  readonly publish: Publish | null;
  readonly snapCommit: SnapCommitResult | null;
  readonly rejection: SnapRejection | null;
  readonly label: XRSnapFeedbackLabel;
  /** Haptic pulse descriptor for commit thump or rejection warning. */
  readonly hapticPulse: XRHapticPulseDescriptor | null;
}

export interface XRSnapFeedbackState {
  readonly byHand: Readonly<Record<XRGrabHand, XRSnapFeedbackSnapshot | null>>;
  readonly lastRelease: XRSnapReleaseOutcome | null;
  readonly joinCount: number;
  readonly rejectionCount: number;
  readonly revision: number;
}

export interface XRSnapProjectContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
}

export interface XRSnapEvaluateOptions {
  readonly project?: Project | null;
  readonly workbenchTransform?: WorkbenchTransform;
  readonly timeMs?: number;
  readonly configOverride?: Partial<SnapMatchConfig>;
  readonly jointKind?: JointKind;
  readonly facingRule?: SnapFacingRule;
  readonly rollRad?: number;
}

export interface XRSnapReleaseOptions {
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly workbenchTransform?: WorkbenchTransform;
  readonly jointOptions?: SnapJointOptions;
  readonly moveConnectedAssembly?: boolean;
  readonly timeMs?: number;
}
