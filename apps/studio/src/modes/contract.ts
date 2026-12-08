import type {
  BodyPose,
  BodyRef,
  Project,
  Quaternion,
  RunEnd,
  RunKind,
  WorldPosition,
} from "@kinetra/schemas";
import type { StudioMode } from "../state.ts";

/**
 * Assemble ↔ Run mode transition contract (`B-05d`, Issue #113).
 *
 * Core guarantees:
 * - V1 (정직한 판정): Single-run execution is strictly an L1 preview ("1회 실행. 판정이 아닙니다")
 *   and NEVER produces an L2 verdict, `p_success`, or confidence interval.
 * - D1 / C7: Running physics and receiving live `Frame` streams NEVER mutates the read-only
 *   `Project` document. Returning to assemble mode restores every instance to its exact
 *   design-time `Project` pose with zero drift (exact bit-for-bit values).
 * - Mode separation:
 *   - `build` (조립): physics is OFF (`physicsActive: false`), editing is UNLOCKED
 *     (`editingLocked: false`), poses are bound to `Project` design poses, evidence is `L0`.
 *   - `run` (실행): editing is LOCKED (`editingLocked: true`) for gizmos, part placement,
 *     deletion, parameter edits, and undo/redo; live `Frame` poses bind onto viewport
 *     instances; evidence is `L1` with the non-dismissible phrase "1회 실행. 판정이 아닙니다".
 */

/** Canonical workspace modes handled by the assemble ↔ run state machine. */
export type WorkbenchMode = Extract<StudioMode, "build" | "run">;

/** Lifecycle sub-phase of the assemble ↔ run transition machine. */
export type ModeTransitionPhase =
  | "assemble_idle"
  | "run_starting"
  | "run_streaming"
  | "run_completed"
  | "run_stopped"
  | "run_failed";

/** Evidence badge level displayed in the top bar for assemble vs run mode. */
export type ModeEvidenceLevel = "L0" | "L1";

/** Non-dismissible honesty phrases & labels for assemble (L0) and run (L1) modes. */
export const MODE_HONESTY_COPY = {
  assemble: {
    mode: "build" as const,
    modeLabel: "조립",
    evidenceLevel: "L0" as const,
    evidenceName: "조립",
    evidenceSummary: "질량, 무게중심, 정역학 경고",
    physicsBanner: "조립 중에는 물리가 꺼져 있습니다",
    dismissible: false as const,
  },
  run: {
    mode: "run" as const,
    modeLabel: "실행",
    evidenceLevel: "L1" as const,
    evidenceName: "미리보기",
    honestyPhrase: "1회 실행. 판정이 아닙니다",
    honestyPhraseNarrow: "1회 실행 · 판정 아님",
    editLockedBanner: "실행 중에는 편집이 잠깁니다. 조립 모드로 돌아가면 수정할 수 있습니다",
    dismissible: false as const,
  },
} as const;

/** Exact canonical L1 single-run honesty phrase required by V1 and Issue #113 / SC-01. */
export const L1_HONESTY_LABEL = MODE_HONESTY_COPY.run.honestyPhrase;

/** Narrow variant of L1 honesty phrase for compact top-bar widths (phrase is never hidden). */
export const L1_HONESTY_LABEL_NARROW = MODE_HONESTY_COPY.run.honestyPhraseNarrow;

/** Forbidden verdict terms that MUST NEVER appear in assemble or single-run L1 labels. */
export const FORBIDDEN_SINGLE_RUN_VERDICT_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "95% CI",
  "현실과 동일",
] as const;

/**
 * Operations gated by the mode edit-lock guard (`guardEditOperation`).
 * Every structural/document edit is permitted in `build` mode and blocked in `run` mode.
 */
export type EditableOperationKind =
  | "place_part"
  | "gizmo_translate"
  | "gizmo_rotate"
  | "delete_instance"
  | "duplicate_instance"
  | "mirror_instance"
  | "edit_parameter"
  | "edit_material"
  | "edit_joint"
  | "edit_schedule"
  | "edit_assumption"
  | "publish_command"
  | "undo"
  | "redo";

export type EditLockReasonCode = "run_mode_edit_locked" | "run_starting_edit_locked";

export interface EditGuardAllowed {
  readonly allowed: true;
  readonly operation: EditableOperationKind;
}

export interface EditGuardBlocked {
  readonly allowed: false;
  readonly operation: EditableOperationKind;
  readonly code: EditLockReasonCode;
  readonly message: string;
}

export type EditGuardDecision = EditGuardAllowed | EditGuardBlocked;

/** Capability matrix derived from the current mode & transition phase. */
export interface ModeCapabilities {
  /** True when physics stepping/streaming is active (`false` in `build` mode). */
  readonly physicsActive: boolean;
  /** True when live physics frames are currently being stepped on the core. */
  readonly physicsStreaming: boolean;
  /** True when all document/gizmo/library/undo-redo edits are locked (`true` in `run` mode). */
  readonly editingLocked: boolean;
  /** True when gizmo handles may be shown and dragged (`false` in `run` mode). */
  readonly gizmoEnabled: boolean;
  /** True when parts may be dropped from the library (`false` in `run` mode). */
  readonly libraryPlacementEnabled: boolean;
  /** True when undo/redo requests may be sent (`false` in `run` mode). */
  readonly historyEnabled: boolean;
  /** True when viewport selection & inspection remain allowed (always true in assemble & run). */
  readonly inspectionEnabled: boolean;
  /** True when manual drive controls may send `control` messages (`run_streaming` only). */
  readonly manualControlEnabled: boolean;
  /** True when viewport poses are read from live run frames instead of Project design poses. */
  readonly poseSource: "design" | "live_frame";
}

/** Evidence badge state for the top bar mode indicator. */
export interface ModeEvidenceBadgeDescriptor {
  readonly mode: WorkbenchMode;
  readonly modeLabel: string;
  readonly level: ModeEvidenceLevel;
  readonly strength: 1 | 2;
  readonly name: string;
  readonly phrase: string;
  readonly phraseNarrow: string;
  readonly dismissible: false;
  readonly verdict: null;
  readonly ariaLabel: string;
  readonly announcement: string;
}

/** Immutable snapshot of a single instance's canonical pose (+Z up, SI m, unit quat x,y,z,w). */
export interface PoseSnapshot {
  readonly instanceId: string;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
}

/** Pose of one instance as bound for viewport rendering, tagged with its authoritative source. */
export interface ResolvedInstancePose {
  readonly instanceId: string;
  readonly partId: string;
  readonly bodyId: string | null;
  readonly position: WorldPosition;
  readonly orientation: Quaternion;
  readonly source: "design" | "live_frame";
  readonly tick: number | null;
  readonly simTimeS: number | null;
}

/** Relative rigid offset of a welded instance inside its parent rigid body (Kinetra +Z-up frame). */
export interface WeldedBodyOffset {
  readonly localPosition: WorldPosition;
  readonly localOrientation: Quaternion;
}

/** Snapshot of all Project instance poses captured on entering run mode for drift verification. */
export interface DesignPoseBaseline {
  readonly revision: number | null;
  readonly capturedAtMode: "build";
  readonly posesByInstanceId: Readonly<Record<string, PoseSnapshot>>;
  readonly instanceOrder: readonly string[];
}

/** Active or completed single-run stream state held separately from the read-only Project. */
export interface LiveRunBindingState {
  readonly runId: string | null;
  readonly kind: RunKind | null;
  readonly revision: number | null;
  readonly definitionHash: string | null;
  readonly planet: string | null;
  readonly seed: number | null;
  readonly timestepS: number | null;
  readonly frameEveryTicks: number | null;
  readonly bodies: readonly BodyRef[];
  readonly bodyOrder: readonly string[];
  readonly instanceToBody: Readonly<Record<string, string>>;
  readonly weldedOffsets: Readonly<Record<string, WeldedBodyOffset>>;
  readonly latestPosesByBody: Readonly<Record<string, BodyPose>>;
  readonly tick: number | null;
  readonly simTimeS: number | null;
  readonly frameCount: number;
  readonly ended: RunEnd | null;
  readonly modelLabels: readonly string[];
  readonly endLabels: readonly string[];
  /** Always `null`: single preview run NEVER produces an L2 verdict (V1, F6). */
  readonly verdict: null;
  /** Non-dismissible L1 honesty phrase. */
  readonly honestyLabel: typeof L1_HONESTY_LABEL;
}

/** Record of a rejected edit attempt while editing is locked in run mode. */
export interface BlockedEditAttempt {
  readonly operation: EditableOperationKind;
  readonly code: EditLockReasonCode;
  readonly message: string;
  readonly count: number;
}

/** Full state of the Assemble ↔ Run mode transition state machine (`B-05d`). */
export interface ModeTransitionState {
  readonly mode: WorkbenchMode;
  readonly phase: ModeTransitionPhase;
  readonly capabilities: ModeCapabilities;
  readonly evidence: ModeEvidenceBadgeDescriptor;
  readonly designBaseline: DesignPoseBaseline | null;
  readonly liveRun: LiveRunBindingState;
  readonly lastBlockedEdit: BlockedEditAttempt | null;
  readonly blockedEditCount: number;
  readonly transitionSeq: number;
  readonly lastError: string | null;
}

/** Result of checking whether a Project still matches its pre-run design baseline (zero drift). */
export interface DesignDriftReport {
  readonly drifted: boolean;
  readonly maxPositionDriftM: number;
  readonly maxOrientationDriftRad: number;
  readonly missingInstanceIds: readonly string[];
  readonly addedInstanceIds: readonly string[];
}

/** Bound scene poses ready for viewport rendering plus active mode metadata. */
export interface BoundScenePoses {
  readonly mode: WorkbenchMode;
  readonly phase: ModeTransitionPhase;
  readonly source: "design" | "live_frame";
  readonly tick: number | null;
  readonly simTimeS: number | null;
  readonly poses: readonly ResolvedInstancePose[];
  readonly byInstanceId: Readonly<Record<string, ResolvedInstancePose>>;
  readonly designDrift: DesignDriftReport | null;
  /** The read-only Project reference is passed through untouched (D1). */
  readonly project: Project | null;
}
