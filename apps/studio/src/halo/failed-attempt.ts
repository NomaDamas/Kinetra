import type {
  Badge,
  Frame,
  PlatformTag,
  Source,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import { computeTrajectoryHash } from "../camera/presets.ts";
import {
  auditTrajectoryIntegrity,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_V4_NOTICE,
  type TrajectoryIntegrityReport,
} from "../camera/frame-capture.ts";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  buildEndCardAttemptSummary,
  FORBIDDEN_HALO_HONESTY_PHRASES,
  HALO_FAILURE_CAUSE_KINDS,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HaloEditor,
  makeDeclaredHaloProvenance,
  makeDefaultHaloProvenance,
  type HaloAttemptIntegrity,
  type HaloCaptionLine,
  type HaloEndCardAttemptSummary,
  type HaloFailureCauseKind,
  type HaloRecordedAttempt,
  type HaloTrajectoryAudit,
  type HaloValueProvenance,
  type HaloVerdictContext,
} from "./editor/contract.ts";
import {
  auditHaloCaptionTrack,
  HALO_CAPTION_FORBIDDEN_PHRASES,
  HALO_CAPTION_HONESTY_LABELS,
  HaloCaptionGenerator,
  type HaloCaptionAuditReport,
  type HaloCaptionTextBounds,
  type HaloCaptionTrack,
  type HaloTimedCaptionCue,
} from "./captions.ts";
import {
  FAILURE_CAUSE_DESCRIPTORS,
  FAILURE_REPORT_COPY,
  formatFailureNumber,
  formatMarginRatioPercent,
  J06_CAUSE_RULE_KO,
  J06_NOT_VERDICT_KO,
  validateFailureCauseReport,
  type FailureCausePayload,
  type FailureCauseReportPayload,
  type FailureCauseSupplementalMeta,
  type FailureDisplayKind,
  type FailureReportValidationIssue,
} from "../verdict/failure-report.ts";

/**
 * H-06 Halo "시도" Segment Failed-Attempt Inclusion (`apps/studio/src/halo/failed-attempt.ts`, Issue #459).
 *
 * Allows selecting one or more recorded failed attempts alongside or instead of success runs
 * inside the Halo `"attempt"` (`시도`) segment while preserving strict V1 (정직한 판정),
 * V4 (보여줄 수 있는 결과), and V5 (깨끗한 출처) invariants.
 *
 * Core invariants (Issue #459 DoD, SC-08 S3 / S4 / S8 / E1~E3, PC-02):
 * - **Recorded trajectory preservation (V4 / H-04)**:
 *   - Every recorded attempt's `Frame[]` trajectory is strictly read-only.
 *   - Selection, ordering, mode switching, caption building, and editor synchronization NEVER
 *     mutate recorded `Frame[]` arrays; SHA-256 baseline hashes are captured at registration
 *     and re-verified via `computeTrajectoryHash` / `auditTrajectoryIntegrity` before and after
 *     every operation.
 * - **J-06 failure cause & timestamp pass-through (PC-02 / SC-08 4절)**:
 *   - Bridges J-06 `FailureCauseReportPayload` (`kinetra_judge.failure_cause.FailureCauseReport`)
 *     directly into `HaloRecordedAttempt` without recomputing or inventing causes.
 *   - Renders exact J-06 cause label + glyph (`▲` for `overturn` / `slip` / `torque_shortage` /
 *     `propellant_depleted` / `unclassified`; `✕` + `"단순화 모델"` for `break`) + simulation
 *     timestamp (`s`, V5 `sim` badge), plus optional timestep-sensitivity warning for breaks.
 * - **V1 honesty labels & end-card attempt counts (SC-08 7절 E1~E3)**:
 *   - Failed scenes carry locked J-06 cause + timestamp captions (`locked: true`, non-disableable).
 *   - Successful scenes carry locked `"표본 중 하나"` (regardless of verdict presence).
 *   - When failed attempts exist in the recorded set but are omitted (partially or completely)
 *     from the video, the end card MUST retain the locked attempt count summary
 *     (`"기록된 시도 성공 n / 전체 m · 영상에는 k건만 있음"`, variant `E2` or `E3` when no verdict).
 *   - Projects without a valid verdict (`verdict.kind === "none"`, or `invalid` with
 *     `allowExportWithoutVerdict`) keep `"판정 없음: 1회 실행"` verbatim on attempt scenes,
 *     verdict reveal, and end card with zero fabricated probability numbers.
 * - **V5 provenance & literal hygiene**:
 *   - Selection provenance is explicitly tracked (`default` vs `declared`), counts carry unit `"건"`
 *     and badge `"sim"`, timestamps carry unit `"s"` and badge `"sim"`.
 *   - Zero hardcoded planet gravity or liquid density literals anywhere in this module.
 */

export const HALO_FAILED_ATTEMPT_SCHEMA_VERSION = 1 as const;

/** Selection presets for populating the Halo `"attempt"` (`시도`) segment. */
export const HALO_ATTEMPT_SELECTION_MODES = [
  "include_all",
  "failures_and_success",
  "failures_only",
  "success_only",
  "custom",
] as const;

export type HaloAttemptSelectionMode = (typeof HALO_ATTEMPT_SELECTION_MODES)[number];

/** Ordering strategies for selected attempts inside the `"attempt"` (`시도`) segment. */
export const HALO_ATTEMPT_ORDERING_MODES = [
  "recorded_order",
  "failures_first",
  "chronological_failure_time",
] as const;

export type HaloAttemptOrderingMode = (typeof HALO_ATTEMPT_ORDERING_MODES)[number];

/** Canonical H-06 / SC-08 S3·S4·S8 V1/V4 honesty copy constants. */
export const HALO_FAILED_ATTEMPT_COPY = Object.freeze({
  noVerdict: HALO_HONESTY_COPY.noVerdict,
  sampleOfMany: HALO_HONESTY_COPY.sampleOfMany,
  l3Empty: HALO_HONESTY_COPY.l3Empty,
  invalidVerdict: HALO_HONESTY_COPY.invalidVerdict,
  recordedTrajectoryReadonly: HALO_HONESTY_COPY.recordedTrajectoryReadonly,
  captionLockedReason: HALO_HONESTY_COPY.captionLockedReason,
  attemptCountLockedReason: HALO_HONESTY_COPY.attemptCountLockedReason,
  attemptCountShownBadge: HALO_HONESTY_COPY.attemptCountShownBadge,
  trajectoryHashMatch: FRAME_CAPTURE_V4_NOTICE,
  hashMismatchTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  hashMismatchDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  j06NotCausationNote: J06_CAUSE_RULE_KO,
  j06NotVerdictNote: J06_NOT_VERDICT_KO,
  simplifiedModelBadge: FAILURE_REPORT_COPY.simplifiedModelBadge,
  timestepSensitiveBreakNotice: FAILURE_REPORT_COPY.timestepSensitiveBreakNotice,
  unclassifiedCauseLabel: HALO_FAILURE_CAUSE_LABELS.unclassified,
  omittedFailuresNotice: "실패 시도가 제외되어 엔드카드에 전체 시도 횟수가 표시됩니다",
  allFailuresIncludedNotice: "기록된 실패 시도가 모두 시도 구간에 포함되었습니다",
  failuresOnlyNotice: "실패한 시도만으로 시도 구간을 구성했습니다",
  noRecordedFailuresNotice: "기록된 실패 시도가 없습니다",
  nonVerdictSingleRunNote: "1회 실행 기록이며 판정이 아닙니다",
} as const);

/** Error codes thrown by `HaloFailedAttemptSelector` on contract/V1/V4 violations. */
export type HaloFailedAttemptErrorCode =
  | "UNKNOWN_ATTEMPT_RUN_ID"
  | "DUPLICATE_ATTEMPT_RUN_ID"
  | "EMPTY_SELECTION"
  | "NO_FAILED_ATTEMPTS_AVAILABLE"
  | "NO_SUCCESS_ATTEMPTS_AVAILABLE"
  | "INVALID_J06_REPORT"
  | "TRAJECTORY_HASH_MISMATCH"
  | "FORBIDDEN_HONESTY_PHRASE";

/** Structured error raised when H-06 selection or V4 integrity invariants fail. */
export class HaloFailedAttemptError extends Error {
  readonly code: HaloFailedAttemptErrorCode;
  readonly detail: string;
  readonly runIds: readonly string[];

  constructor(
    code: HaloFailedAttemptErrorCode,
    message: string,
    detail: string,
    runIds: readonly string[] = [],
  ) {
    super(message);
    this.name = "HaloFailedAttemptError";
    this.code = code;
    this.detail = detail;
    this.runIds = Object.freeze([...runIds]);
  }
}

/**
 * Rich input entry for registering a recorded simulation run with `HaloFailedAttemptSelector`.
 *
 * Accepts either direct `HaloRecordedAttempt` fields or a full J-06 `FailureCauseReportPayload`
 * (when present, cause kind, failure timestamp, subject, margin, and additional causes are
 * extracted strictly verbatim from J-06 without recomputing from raw frames).
 */
export interface HaloFailedAttemptInput {
  readonly runId: string;
  readonly label: string;
  readonly outcome?: "success" | "failure";
  readonly failureCause?: HaloFailureCauseKind;
  /** Simulation failure timestamp [s] (`sim`). */
  readonly failureTimeS?: number;
  /** Optional raw J-06 `FailureCauseReportPayload` (PC-02 authoritative source). */
  readonly failureReport?: FailureCauseReportPayload | null;
  /** Optional supplemental J-06 cause metadata (display names, X-10 break timestep sensitivity). */
  readonly supplementalMeta?: Readonly<Record<string, FailureCauseSupplementalMeta>>;
  /** Recorded trajectory frames (read-only, V4). */
  readonly frames: readonly Frame[];
  /** Optional authoritative trajectory evidence from `RunEnded` for H2 verification. */
  readonly expectedEvidence?: TrajectoryEvidence | null;
  /** Optional simulation seed for display provenance (V5). */
  readonly seed?: number | null;
  /** Optional recorded attempt index (1-based) preserved from run history. */
  readonly recordedIndex?: number;
}

/** Normalized J-06 cause summary attached to a recorded failed attempt for Halo captions. */
export interface HaloAttemptFailureCauseSummary {
  readonly kind: HaloFailureCauseKind;
  readonly labelKo: string;
  readonly glyphText: "▲" | "✕";
  readonly tick: number | null;
  readonly timeS: number | null;
  readonly formattedTimeS: string | null;
  readonly subject: string | null;
  readonly marginRatio: number | null;
  readonly marginPercentText: string | null;
  readonly measuredSummaryText: string | null;
  readonly thresholdSummaryText: string | null;
  readonly criterion: string | null;
  readonly isSimplifiedModel: boolean;
  readonly timestepSensitiveBreak: boolean;
  readonly isUnclassified: boolean;
  readonly badge: "sim";
  readonly unit: "s";
  /** Additional J-06 causes in the same run beyond the primary (earliest) cause. */
  readonly secondaryCauseCount: number;
  readonly secondaryCauseLabels: readonly string[];
  /** Validation issues returned by `validateFailureCauseReport` if a report was supplied. */
  readonly reportValidationIssues: readonly FailureReportValidationIssue[];
}

/**
 * Normalized recorded attempt entry managed by `HaloFailedAttemptSelector`.
 * Always preserves the original `frames` reference read-only alongside its baseline SHA-256 digest.
 */
export interface HaloManagedAttempt {
  readonly runId: string;
  readonly label: string;
  readonly outcome: "success" | "failure";
  readonly recordedIndex: number;
  readonly frames: readonly Frame[];
  readonly expectedEvidence: TrajectoryEvidence | null;
  readonly baselineTrajectoryHash: Sha256Digest;
  readonly failureSummary: HaloAttemptFailureCauseSummary | null;
  readonly failureReport: FailureCauseReportPayload | null;
  readonly seed: number | null;
  /** Conversion compatible with H-02a `HaloRecordedAttempt` (read-only). */
  readonly asRecordedAttempt: HaloRecordedAttempt;
}

/** Per-attempt caption bundle generated for one selected scene inside the `"attempt"` segment. */
export interface HaloAttemptSceneCaption {
  readonly runId: string;
  readonly label: string;
  readonly outcome: "success" | "failure";
  readonly slotIndex: number;
  readonly slotStartS: number;
  readonly slotEndS: number;
  readonly slotDurationS: number;
  /** Primary headline caption (`▲ 전복 · 3.1 s` / `✕ 파단 (단순화 모델) · 1.8 s` / `표본 중 하나`). */
  readonly primaryText: string;
  /** All locked V1/J-06 caption lines for this attempt scene. */
  readonly lines: readonly HaloCaptionLine[];
  readonly failureSummary: HaloAttemptFailureCauseSummary | null;
  readonly trajectoryHash: Sha256Digest;
}

/** SC-08 S3 attempt panel item descriptor for UI rendering or serialization. */
export interface HaloAttemptListItem {
  readonly runId: string;
  readonly label: string;
  readonly outcome: "success" | "failure";
  readonly selected: boolean;
  readonly selectedOrder: number | null;
  readonly glyphText: "▲" | "✕" | "●";
  readonly statusSummaryText: string;
  readonly causeLabelKo: string | null;
  readonly failureTimeText: string | null;
  readonly timeBadge: "sim" | null;
  readonly trajectoryHash: Sha256Digest;
  readonly trajectoryValid: boolean;
}

/** Aggregate count and honesty status across all recorded vs selected attempts (SC-08 S3 / E1~E3). */
export interface HaloAttemptSelectionStats {
  readonly totalRecorded: number;
  readonly recordedSuccessCount: number;
  readonly recordedFailureCount: number;
  readonly selectedCount: number;
  readonly selectedSuccessCount: number;
  readonly selectedFailureCount: number;
  readonly omittedFailureCount: number;
  readonly hasRecordedFailures: boolean;
  readonly hasIncludedFailures: boolean;
  readonly hasOmittedFailures: boolean;
  /** Short SC-08 S3 badge string for the `시도` segment card (e.g. `"기록된 시도 3 · 영상 2"`). */
  readonly segmentCardCountBadge: string;
  /** Explicit honesty status note describing failure inclusion/omission. */
  readonly honestyNote: string;
  readonly unit: "건";
  readonly badge: "sim";
}

/** Compliance audit verifying H-06 DoD invariants on a selection plan. */
export interface HaloFailedAttemptAuditReport {
  readonly valid: boolean;
  readonly violations: readonly string[];
  readonly v4TrajectoryValid: boolean;
  readonly mismatchedRunIds: readonly string[];
  readonly allFailedScenesHaveCauseCaption: boolean;
  readonly allSuccessScenesHaveSampleOfMany: boolean;
  readonly endCardPresentWhenFailuresOmitted: boolean;
  readonly endCardLocked: boolean;
  readonly noVerdictLabelPreserved: boolean;
  readonly forbiddenPhraseMatches: readonly string[];
}

/** Complete immutable output plan for the Halo `"attempt"` segment and end-card honesty contract. */
export interface HaloAttemptSelectionPlan {
  readonly schemaVersion: typeof HALO_FAILED_ATTEMPT_SCHEMA_VERSION;
  readonly mode: HaloAttemptSelectionMode;
  readonly ordering: HaloAttemptOrderingMode;
  readonly provenance: HaloValueProvenance;
  readonly verdict: HaloVerdictContext;
  readonly attemptSegmentDurationS: number;
  readonly recordedAttempts: readonly HaloManagedAttempt[];
  readonly selectedRunIds: readonly string[];
  readonly selectedAttempts: readonly HaloManagedAttempt[];
  readonly listItems: readonly HaloAttemptListItem[];
  readonly sceneCaptions: readonly HaloAttemptSceneCaption[];
  readonly endCardSummary: HaloEndCardAttemptSummary | null;
  readonly stats: HaloAttemptSelectionStats;
  readonly trajectoryAudit: HaloTrajectoryAudit;
  readonly audit: HaloFailedAttemptAuditReport;
  readonly planHash: Sha256Digest;
}

/** Options to initialize `HaloFailedAttemptSelector`. */
export interface HaloFailedAttemptSelectorOptions {
  readonly attempts?: readonly HaloFailedAttemptInput[];
  readonly initialSelectedRunIds?: readonly string[];
  readonly initialMode?: HaloAttemptSelectionMode;
  readonly ordering?: HaloAttemptOrderingMode;
  readonly verdict?: HaloVerdictContext;
  readonly attemptSegmentDurationS?: number;
  readonly currentPlatform?: PlatformTag | null;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  /** If true, reject malformed J-06 reports by throwing `INVALID_J06_REPORT` (default: true). */
  readonly strictJ06Validation?: boolean;
}

/** Options when generating a full 4-segment caption track via `HaloCaptionGenerator`. */
export interface HaloFailedAttemptCaptionTrackOptions {
  readonly projectName?: string;
  readonly planet?: PlanetId;
  readonly questionText?: string;
  readonly questionBadge?: "default" | "declared";
  readonly segmentDurationsS?: Partial<Record<"question" | "attempt" | "verdict_reveal" | "end_card", number>>;
  readonly textBounds?: Partial<HaloCaptionTextBounds>;
  readonly hasWaterBodies?: boolean;
  readonly currentPlatform?: PlatformTag | null;
}

const DEFAULT_ATTEMPT_SEGMENT_DURATION_S = 12.0;

const DEFAULT_H06_PROVENANCE_REF =
  "Kinetra Studio H-06 Halo failed-attempt selector defaults (SC-08 S3/S4/E1~E3)";

// ---------------------------------------------------------------------------
// 1. Pure J-06 -> HaloRecordedAttempt normalization helpers
// ---------------------------------------------------------------------------

function normalizeFailureCauseKind(raw: string | undefined | null): HaloFailureCauseKind {
  if (raw && (HALO_FAILURE_CAUSE_KINDS as readonly string[]).includes(raw)) {
    return raw as HaloFailureCauseKind;
  }
  return "unclassified";
}

function selectPrimaryJ06Cause(
  causes: readonly FailureCausePayload[],
): FailureCausePayload | null {
  if (causes.length === 0) return null;
  // Deterministic earliest cause by (tick asc, time_s asc, original index asc)
  let best = causes[0]!;
  for (let i = 1; i < causes.length; i += 1) {
    const candidate = causes[i]!;
    if (
      candidate.tick < best.tick ||
      (candidate.tick === best.tick && candidate.time_s < best.time_s)
    ) {
      best = candidate;
    }
  }
  return best;
}

function formatCauseSimValueText(value: number, unit: string): string {
  const formatted = formatFailureNumber(value);
  if (!unit || unit === "1") return formatted;
  const displayUnit =
    unit === "N*m"
      ? "N·m"
      : unit === "N*s"
        ? "N·s"
        : unit === "m/s^2"
          ? "m/s²"
          : unit;
  return `${formatted} ${displayUnit}`;
}

function formatFailureTimeSeconds(timeS: number | null | undefined): string | null {
  if (timeS === null || timeS === undefined || !Number.isFinite(timeS)) {
    return null;
  }
  const safe = timeS < 0 ? 0 : timeS;
  return `${safe.toFixed(1)} s`;
}

/**
 * Extract a normalized J-06 failure cause summary from a `FailureCauseReportPayload` or explicit
 * fallback cause fields without recomputing physics causes from raw frames (PC-02).
 */
export function extractAttemptFailureSummary(
  input: HaloFailedAttemptInput,
  options: { readonly strictJ06Validation?: boolean } = {},
): HaloAttemptFailureCauseSummary | null {
  const strict = options.strictJ06Validation ?? true;
  const report = input.failureReport ?? null;

  if (report !== null) {
    const issues = validateFailureCauseReport(report);
    if (strict && issues.length > 0) {
      throw new HaloFailedAttemptError(
        "INVALID_J06_REPORT",
        `J-06 실패 리포트(${report.run_id})가 계약을 위반했습니다: ${issues[0]!.message}`,
        issues.map((i) => `${i.path}: ${i.message}`).join("; "),
        [input.runId],
      );
    }

    if (report.goal_status !== "failed") {
      // PC-02: Non-failed runs ("met" / "undetermined" / null) MUST have 0 failure causes.
      return null;
    }

    const primary = selectPrimaryJ06Cause(report.causes);
    if (!primary || report.unclassified) {
      const timeS =
        report.failure_time_s !== undefined &&
        report.failure_time_s !== null &&
        Number.isFinite(report.failure_time_s)
          ? report.failure_time_s
          : input.failureTimeS !== undefined && Number.isFinite(input.failureTimeS)
            ? input.failureTimeS
            : null;
      return Object.freeze({
        kind: "unclassified" as const,
        labelKo: HALO_FAILURE_CAUSE_LABELS.unclassified,
        glyphText: "▲" as const,
        tick: report.failure_tick ?? null,
        timeS,
        formattedTimeS: formatFailureTimeSeconds(timeS),
        subject: null,
        marginRatio: null,
        marginPercentText: null,
        measuredSummaryText: null,
        thresholdSummaryText: null,
        criterion: null,
        isSimplifiedModel: false,
        timestepSensitiveBreak: false,
        isUnclassified: true,
        badge: "sim" as const,
        unit: "s" as const,
        secondaryCauseCount: 0,
        secondaryCauseLabels: Object.freeze([]),
        reportValidationIssues: Object.freeze([...issues]),
      });
    }

    const kind = normalizeFailureCauseKind(primary.kind);
    const descriptor = FAILURE_CAUSE_DESCRIPTORS[kind as FailureDisplayKind];
    const lookupKey = `${primary.kind}:${primary.tick}:${primary.subject}`;
    const meta = input.supplementalMeta?.[lookupKey];
    const subjectLabel = meta?.subjectDisplayName ?? primary.subject ?? null;
    const secondaryCauses = report.causes.filter((c) => c !== primary);
    const secondaryLabels = secondaryCauses.map((c) => {
      const k = normalizeFailureCauseKind(c.kind);
      const t = formatFailureTimeSeconds(c.time_s);
      return t ? `${HALO_FAILURE_CAUSE_LABELS[k]} (${t})` : HALO_FAILURE_CAUSE_LABELS[k];
    });

    return Object.freeze({
      kind,
      labelKo: HALO_FAILURE_CAUSE_LABELS[kind],
      glyphText: descriptor.glyphText,
      tick: primary.tick,
      timeS: primary.time_s,
      formattedTimeS: formatFailureTimeSeconds(primary.time_s),
      subject: subjectLabel,
      marginRatio: primary.margin_ratio,
      marginPercentText: formatMarginRatioPercent(primary.margin_ratio),
      measuredSummaryText: formatCauseSimValueText(primary.measured.value, primary.measured.unit),
      thresholdSummaryText: formatCauseSimValueText(
        primary.threshold.value,
        primary.threshold.unit,
      ),
      criterion: primary.criterion,
      isSimplifiedModel: descriptor.isSimplifiedModel,
      timestepSensitiveBreak: Boolean(kind === "break" && meta?.timestepSensitiveBreak),
      isUnclassified: false,
      badge: "sim" as const,
      unit: "s" as const,
      secondaryCauseCount: secondaryCauses.length,
      secondaryCauseLabels: Object.freeze(secondaryLabels),
      reportValidationIssues: Object.freeze([...issues]),
    });
  }

  // Fallback when no raw J-06 report object was supplied, using explicit HaloRecordedAttempt fields.
  const outcome = input.outcome ?? (input.failureCause ? "failure" : "success");
  if (outcome !== "failure") {
    return null;
  }

  const kind = normalizeFailureCauseKind(input.failureCause);
  const descriptor = FAILURE_CAUSE_DESCRIPTORS[kind as FailureDisplayKind];
  const timeS =
    input.failureTimeS !== undefined && Number.isFinite(input.failureTimeS)
      ? input.failureTimeS
      : null;

  return Object.freeze({
    kind,
    labelKo: HALO_FAILURE_CAUSE_LABELS[kind],
    glyphText: descriptor.glyphText,
    tick: null,
    timeS,
    formattedTimeS: formatFailureTimeSeconds(timeS),
    subject: null,
    marginRatio: null,
    marginPercentText: null,
    measuredSummaryText: null,
    thresholdSummaryText: null,
    criterion: null,
    isSimplifiedModel: descriptor.isSimplifiedModel,
    timestepSensitiveBreak: false,
    isUnclassified: kind === "unclassified",
    badge: "sim" as const,
    unit: "s" as const,
    secondaryCauseCount: 0,
    secondaryCauseLabels: Object.freeze([]),
    reportValidationIssues: Object.freeze([]),
  });
}

/**
 * Convert a `HaloFailedAttemptInput` (including an optional J-06 `FailureCauseReportPayload`)
 * into a standard H-02a `HaloRecordedAttempt` while preserving `frames` strictly read-only.
 */
export function buildRecordedAttemptFromJ06Report(
  input: HaloFailedAttemptInput,
  options: { readonly strictJ06Validation?: boolean } = {},
): HaloRecordedAttempt {
  const summary = extractAttemptFailureSummary(input, options);
  const resolvedOutcome: "success" | "failure" =
    input.failureReport !== undefined && input.failureReport !== null
      ? input.failureReport.goal_status === "failed"
        ? "failure"
        : "success"
      : input.outcome ?? (summary !== null ? "failure" : "success");

  if (resolvedOutcome === "failure") {
    return Object.freeze({
      runId: input.runId,
      label: input.label,
      outcome: "failure" as const,
      failureCause: summary?.kind ?? "unclassified",
      failureTimeS: summary?.timeS ?? undefined,
      frames: input.frames,
      expectedEvidence: input.expectedEvidence ?? null,
    });
  }

  return Object.freeze({
    runId: input.runId,
    label: input.label,
    outcome: "success" as const,
    frames: input.frames,
    expectedEvidence: input.expectedEvidence ?? null,
  });
}

// ---------------------------------------------------------------------------
// 2. Pure caption & honesty builders for `"attempt"` scenes
// ---------------------------------------------------------------------------

/**
 * Build the locked primary failure-cause caption text for a failed attempt scene (H-06 / SC-08 4절).
 *
 * Examples:
 * - `"▲ 전복 · 3.1 s"`
 * - `"▲ 추진제 고갈 · 2.4 s"`
 * - `"✕ 파단 (단순화 모델) · 1.8 s"`
 * - `"▲ 분류되지 않음 · 4.0 s"`
 */
export function formatFailedAttemptCaptionText(
  summary: HaloAttemptFailureCauseSummary,
): string {
  const timeSuffix = summary.formattedTimeS ? ` · ${summary.formattedTimeS}` : "";
  return `${summary.glyphText} ${summary.labelKo}${timeSuffix}`;
}

/**
 * Build the locked V1/J-06 caption lines for one attempt scene inside the Halo `"attempt"` segment.
 *
 * Guarantees (Issue #459 DoD, SC-08 S3 / S4):
 * - Failed scene: J-06 cause + timestamp (`s`, `sim`) is ALWAYS locked (`locked: true`, `editable: false`).
 *   - Includes J-06 subject/margin detail line when J-06 report supplied quantitative margin.
 *   - Includes X-10 timestep-sensitivity warning when flagged on a `break` cause.
 * - Success scene: `"표본 중 하나"` is ALWAYS locked (`locked: true`, `editable: false`),
 *   regardless of whether a verdict exists.
 * - Absent verdict (`verdict.kind === "none"`): `"판정 없음: 1회 실행"` is ALWAYS appended and locked.
 * - Invalidated verdict (`verdict.kind === "invalid"`): `"무효: 다시 판정해야 합니다"` is ALWAYS appended and locked.
 */
export function buildAttemptSceneCaptions(options: {
  readonly attempt: HaloManagedAttempt;
  readonly verdict: HaloVerdictContext;
  readonly includeQuantitativeDetail?: boolean;
}): { readonly primaryText: string; readonly lines: readonly HaloCaptionLine[] } {
  const { attempt, verdict, includeQuantitativeDetail = true } = options;
  const lines: HaloCaptionLine[] = [];
  let primaryText: string;

  if (attempt.outcome === "failure") {
    const summary: HaloAttemptFailureCauseSummary =
      attempt.failureSummary ?? {
        kind: "unclassified",
        labelKo: HALO_FAILURE_CAUSE_LABELS.unclassified,
        glyphText: "▲",
        tick: null,
        timeS: null,
        formattedTimeS: null,
        subject: null,
        marginRatio: null,
        marginPercentText: null,
        measuredSummaryText: null,
        thresholdSummaryText: null,
        criterion: null,
        isSimplifiedModel: false,
        timestepSensitiveBreak: false,
        isUnclassified: true,
        badge: "sim",
        unit: "s",
        secondaryCauseCount: 0,
        secondaryCauseLabels: Object.freeze([]),
        reportValidationIssues: Object.freeze([]),
      };

    primaryText = formatFailedAttemptCaptionText(summary);
    lines.push(
      Object.freeze({
        id: `caption-h06-failure-cause-${attempt.runId}`,
        segmentId: "attempt" as const,
        role: "failure_cause" as const,
        text: primaryText,
        editable: false,
        locked: true,
        lockReason: HALO_FAILED_ATTEMPT_COPY.captionLockedReason,
        badge: "sim" as const,
        unit: "s",
      }),
    );

    if (includeQuantitativeDetail && summary.measuredSummaryText && summary.thresholdSummaryText) {
      const subjectPrefix = summary.subject ? `${summary.subject} · ` : "";
      const marginSuffix = summary.marginPercentText
        ? ` (여유 ${summary.marginPercentText})`
        : "";
      lines.push(
        Object.freeze({
          id: `caption-h06-failure-detail-${attempt.runId}`,
          segmentId: "attempt" as const,
          role: "failure_cause" as const,
          text: `${subjectPrefix}${summary.measuredSummaryText} / 임계 ${summary.thresholdSummaryText}${marginSuffix}`,
          editable: false,
          locked: true,
          lockReason: HALO_FAILED_ATTEMPT_COPY.captionLockedReason,
          badge: "sim" as const,
        }),
      );
    }

    if (summary.timestepSensitiveBreak) {
      lines.push(
        Object.freeze({
          id: `caption-h06-break-sensitivity-${attempt.runId}`,
          segmentId: "attempt" as const,
          role: "failure_cause" as const,
          text: HALO_FAILED_ATTEMPT_COPY.timestepSensitiveBreakNotice,
          editable: false,
          locked: true,
          lockReason: HALO_FAILED_ATTEMPT_COPY.captionLockedReason,
          badge: "sim" as const,
        }),
      );
    }
  } else {
    primaryText = HALO_FAILED_ATTEMPT_COPY.sampleOfMany;
    lines.push(
      Object.freeze({
        id: `caption-h06-sample-${attempt.runId}`,
        segmentId: "attempt" as const,
        role: "sample_label" as const,
        text: primaryText,
        editable: false,
        locked: true,
        lockReason: HALO_FAILED_ATTEMPT_COPY.captionLockedReason,
      }),
    );
  }

  if (verdict.kind === "none") {
    lines.push(
      Object.freeze({
        id: `caption-h06-no-verdict-${attempt.runId}`,
        segmentId: "attempt" as const,
        role: "no_verdict" as const,
        text: HALO_FAILED_ATTEMPT_COPY.noVerdict,
        editable: false,
        locked: true,
        lockReason: HALO_FAILED_ATTEMPT_COPY.captionLockedReason,
      }),
    );
  } else if (verdict.kind === "invalid") {
    lines.push(
      Object.freeze({
        id: `caption-h06-invalid-verdict-${attempt.runId}`,
        segmentId: "attempt" as const,
        role: "invalid_verdict" as const,
        text: HALO_FAILED_ATTEMPT_COPY.invalidVerdict,
        editable: false,
        locked: true,
        lockReason: HALO_FAILED_ATTEMPT_COPY.captionLockedReason,
      }),
    );
  }

  return {
    primaryText,
    lines: Object.freeze(lines),
  };
}

/**
 * Audit a `HaloAttemptSelectionPlan` (excluding the audit field itself) against all H-06 DoD,
 * V1 honesty, and V4 trajectory integrity invariants.
 */
export function auditFailedAttemptPlan(
  plan: Omit<HaloAttemptSelectionPlan, "audit" | "planHash">,
): HaloFailedAttemptAuditReport {
  const violations: string[] = [];
  const forbiddenMatches = new Set<string>();

  const allTexts: string[] = [];
  for (const scene of plan.sceneCaptions) {
    for (const line of scene.lines) {
      allTexts.push(line.text);
    }
  }
  if (plan.endCardSummary) {
    allTexts.push(plan.endCardSummary.lineText);
  }
  const combinedText = allTexts.join("\n");

  for (const phrase of [...FORBIDDEN_HALO_HONESTY_PHRASES, ...HALO_CAPTION_FORBIDDEN_PHRASES]) {
    if (combinedText.includes(phrase)) {
      forbiddenMatches.add(phrase);
    }
  }
  if (forbiddenMatches.size > 0) {
    violations.push(`금지 문구가 감지되었습니다: ${Array.from(forbiddenMatches).join(", ")}`);
  }

  // V4: Trajectory integrity across all recorded attempts
  const v4TrajectoryValid = plan.trajectoryAudit.valid;
  if (!v4TrajectoryValid) {
    violations.push(
      `V4 궤적 해시 불일치: ${plan.trajectoryAudit.mismatchedRunIds.join(", ")}`,
    );
  }

  // Failed scenes MUST carry a locked J-06 cause caption
  const failedScenes = plan.sceneCaptions.filter((s) => s.outcome === "failure");
  const allFailedScenesHaveCauseCaption = failedScenes.every((s) => {
    const causeLine = s.lines.find((l) => l.role === "failure_cause");
    return Boolean(causeLine && causeLine.locked && !causeLine.editable && causeLine.badge === "sim");
  });
  if (!allFailedScenesHaveCauseCaption) {
    violations.push("실패 장면에 잠긴 J-06 원인·시점 자막이 누락되었습니다.");
  }

  // Success scenes MUST carry locked "표본 중 하나"
  const successScenes = plan.sceneCaptions.filter((s) => s.outcome === "success");
  const allSuccessScenesHaveSampleOfMany = successScenes.every((s) =>
    s.lines.some(
      (l) =>
        l.role === "sample_label" &&
        l.locked &&
        !l.editable &&
        l.text.includes(HALO_FAILED_ATTEMPT_COPY.sampleOfMany),
    ),
  );
  if (!allSuccessScenesHaveSampleOfMany) {
    violations.push('성공 장면에 잠긴 "표본 중 하나" 표시가 누락되었습니다.');
  }

  // When failures exist and are omitted, end card MUST show locked attempt count summary (E2/E3)
  let endCardPresentWhenFailuresOmitted = true;
  if (plan.stats.hasOmittedFailures) {
    const summary = plan.endCardSummary;
    const expectedCountText = `성공 ${plan.stats.recordedSuccessCount} / 전체 ${plan.stats.totalRecorded}`;
    endCardPresentWhenFailuresOmitted = Boolean(
      summary &&
        summary.hasOmittedFailures &&
        summary.lineText.includes(expectedCountText) &&
        summary.unit === "건" &&
        summary.badge === "sim",
    );
    if (!endCardPresentWhenFailuresOmitted) {
      violations.push(
        "실패 시도가 제외되었으나 엔드카드에 시도 횟수(성공 n / 전체 m)가 누락되었습니다.",
      );
    }
  }

  const endCardLocked =
    plan.endCardSummary === null
      ? true
      : Boolean(plan.endCardSummary.locked && plan.endCardSummary.lockReason);
  if (!endCardLocked) {
    violations.push("엔드카드 시도 횟수 줄이 잠금 상태가 아닙니다.");
  }

  // When verdict is absent ("none"), every scene caption MUST retain "판정 없음: 1회 실행" and ZERO %
  let noVerdictLabelPreserved = true;
  if (plan.verdict.kind === "none") {
    const allHaveNoVerdict = plan.sceneCaptions.every((s) =>
      s.lines.some(
        (l) =>
          l.role === "no_verdict" &&
          l.locked &&
          l.text.includes(HALO_FAILED_ATTEMPT_COPY.noVerdict),
      ),
    );
    const anyPercentInNoVerdict = plan.sceneCaptions.some((s) =>
      s.lines.some((l) => l.role === "no_verdict" && l.text.includes("%")),
    );
    const endCardVariantOk =
      plan.endCardSummary === null || plan.endCardSummary.variant === "E3";
    noVerdictLabelPreserved = allHaveNoVerdict && !anyPercentInNoVerdict && endCardVariantOk;
    if (!noVerdictLabelPreserved) {
      violations.push('판정 없음 프로젝트에서 "판정 없음: 1회 실행" 표시가 유지되지 않았습니다.');
    }
  }

  return Object.freeze({
    valid: violations.length === 0,
    violations: Object.freeze(violations),
    v4TrajectoryValid,
    mismatchedRunIds: plan.trajectoryAudit.mismatchedRunIds,
    allFailedScenesHaveCauseCaption,
    allSuccessScenesHaveSampleOfMany,
    endCardPresentWhenFailuresOmitted,
    endCardLocked,
    noVerdictLabelPreserved,
    forbiddenPhraseMatches: Object.freeze(Array.from(forbiddenMatches)),
  });
}

// ---------------------------------------------------------------------------
// 3. Primary Class: HaloFailedAttemptSelector (H-06)
// ---------------------------------------------------------------------------

/**
 * H-06 Halo `"시도"` Segment Failed-Attempt Selector (`HaloFailedAttemptSelector`, Issue #459).
 *
 * Manages recorded simulation runs (both failed and successful), supports selecting failed attempts
 * alongside or instead of success runs, attaches J-06 failure cause & timestamp captions, enforces
 * V1 honesty labels (`"표본 중 하나"`, `"판정 없음: 1회 실행"`, E1/E2/E3 end-card attempt counts),
 * and verifies V4 trajectory immutability via SHA-256 hashing before and after every operation.
 */
export class HaloFailedAttemptSelector {
  private readonly attempts: HaloManagedAttempt[];
  private readonly attemptById: Map<string, HaloManagedAttempt>;
  private readonly baselineHashes: Record<string, Sha256Digest>;
  private readonly currentPlatform: PlatformTag | null;
  private readonly declaredBy: string | null;
  private readonly declaredAt: string | null;
  private readonly strictJ06Validation: boolean;

  private selectedRunIds: readonly string[];
  private mode: HaloAttemptSelectionMode;
  private ordering: HaloAttemptOrderingMode;
  private verdict: HaloVerdictContext;
  private attemptSegmentDurationS: number;
  private provenance: HaloValueProvenance;

  constructor(options: HaloFailedAttemptSelectorOptions = {}) {
    this.currentPlatform = options.currentPlatform ?? null;
    this.declaredBy = options.declaredBy ?? null;
    this.declaredAt = options.declaredAt ?? null;
    this.strictJ06Validation = options.strictJ06Validation ?? true;
    this.verdict = options.verdict ?? { kind: "none" };
    this.ordering = options.ordering ?? "recorded_order";
    this.attemptSegmentDurationS =
      options.attemptSegmentDurationS !== undefined &&
      Number.isFinite(options.attemptSegmentDurationS) &&
      options.attemptSegmentDurationS > 0
        ? options.attemptSegmentDurationS
        : DEFAULT_ATTEMPT_SEGMENT_DURATION_S;

    this.attempts = [];
    this.attemptById = new Map();
    this.baselineHashes = {};

    const inputs = options.attempts ?? [];
    for (let idx = 0; idx < inputs.length; idx += 1) {
      this.registerAttemptInternal(inputs[idx]!, idx + 1);
    }

    if (options.initialSelectedRunIds) {
      this.assertKnownRunIds(options.initialSelectedRunIds);
      this.selectedRunIds = Object.freeze(this.dedupeAndOrder(options.initialSelectedRunIds));
      this.mode = options.initialMode ?? this.inferMode(this.selectedRunIds);
      this.provenance = makeDeclaredHaloProvenance({
        ref: "사용자 선언 Halo 시도 구간 실행 선택",
        locator: "segment:attempt:selection",
        declaredBy: this.declaredBy,
        declaredAt: this.declaredAt,
      });
    } else if (options.initialMode) {
      const ids = this.computeIdsForMode(options.initialMode);
      this.selectedRunIds = Object.freeze(this.dedupeAndOrder(ids));
      this.mode = options.initialMode;
      this.provenance = makeDeclaredHaloProvenance({
        ref: `사용자 선언 Halo 시도 구간 선택 모드 (${options.initialMode})`,
        locator: "segment:attempt:selection_mode",
        declaredBy: this.declaredBy,
        declaredAt: this.declaredAt,
      });
    } else {
      // Default H-06 behavior: include all recorded attempts (failures + successes) so failures are not hidden.
      this.selectedRunIds = Object.freeze(
        this.dedupeAndOrder(this.attempts.map((a) => a.runId)),
      );
      this.mode = "include_all";
      this.provenance = makeDefaultHaloProvenance("segment:attempt:selection");
    }
  }

  /**
   * Construct a `HaloFailedAttemptSelector` directly from an existing H-02a `HaloEditor` instance
   * without mutating editor state or recorded trajectories.
   */
  static fromEditor(
    editor: HaloEditor,
    options: {
      readonly failureReportsByRunId?: Readonly<Record<string, FailureCauseReportPayload>>;
      readonly supplementalMetaByRunId?: Readonly<
        Record<string, Readonly<Record<string, FailureCauseSupplementalMeta>>>
      >;
      readonly ordering?: HaloAttemptOrderingMode;
      readonly currentPlatform?: PlatformTag | null;
      readonly declaredBy?: string | null;
      readonly declaredAt?: string | null;
    } = {},
  ): HaloFailedAttemptSelector {
    const state = editor.getState();
    const inputs: HaloFailedAttemptInput[] = state.attempts.map((attempt, index) => ({
      runId: attempt.runId,
      label: attempt.label,
      outcome: attempt.outcome,
      failureCause: attempt.failureCause,
      failureTimeS: attempt.failureTimeS,
      failureReport: options.failureReportsByRunId?.[attempt.runId] ?? null,
      supplementalMeta: options.supplementalMetaByRunId?.[attempt.runId],
      frames: attempt.frames,
      expectedEvidence: attempt.expectedEvidence ?? null,
      recordedIndex: index + 1,
    }));

    return new HaloFailedAttemptSelector({
      attempts: inputs,
      initialSelectedRunIds: state.selectedAttemptRunIds,
      ordering: options.ordering ?? "recorded_order",
      verdict: editor.getEffectiveVerdict(),
      attemptSegmentDurationS: state.segments.attempt.durationS,
      currentPlatform: options.currentPlatform ?? null,
      declaredBy: options.declaredBy ?? null,
      declaredAt: options.declaredAt ?? null,
    });
  }

  /** Register an additional recorded simulation run (failure or success) read-only. */
  registerAttempt(
    input: HaloFailedAttemptInput,
    options: { readonly select?: boolean } = {},
  ): HaloManagedAttempt {
    const managed = this.registerAttemptInternal(input, this.attempts.length + 1);
    if (options.select ?? false) {
      this.selectedRunIds = Object.freeze(
        this.dedupeAndOrder([...this.selectedRunIds, managed.runId]),
      );
      this.mode = this.inferMode(this.selectedRunIds);
      this.markDeclared(`시도 추가 선택 (${managed.runId})`);
    }
    return managed;
  }

  /** List all recorded attempts managed by this selector. */
  listRecordedAttempts(): readonly HaloManagedAttempt[] {
    return Object.freeze([...this.attempts]);
  }

  /** List only recorded failed attempts. */
  listFailedAttempts(): readonly HaloManagedAttempt[] {
    return Object.freeze(this.attempts.filter((a) => a.outcome === "failure"));
  }

  /** List only recorded successful attempts. */
  listSuccessAttempts(): readonly HaloManagedAttempt[] {
    return Object.freeze(this.attempts.filter((a) => a.outcome === "success"));
  }

  /** Return the currently selected attempt run IDs in active playback order. */
  getSelectedRunIds(): readonly string[] {
    return this.selectedRunIds;
  }

  /** Return the baseline SHA-256 trajectory hash recorded for `runId`. */
  getBaselineTrajectoryHash(runId: string): Sha256Digest | null {
    return this.baselineHashes[runId] ?? null;
  }

  /** Update the verdict context (e.g. `"none"` vs `"valid"` vs `"invalid"`). */
  setVerdict(verdict: HaloVerdictContext): HaloAttemptSelectionPlan {
    this.verdict = verdict;
    return this.buildPlan();
  }

  /** Update the `"attempt"` segment duration [s] used to compute per-attempt scene cue timings. */
  setAttemptSegmentDuration(durationS: number): HaloAttemptSelectionPlan {
    if (!Number.isFinite(durationS) || durationS <= 0) {
      throw new RangeError(`Attempt segment duration must be a positive finite number (got ${durationS}).`);
    }
    this.attemptSegmentDurationS = durationS;
    return this.buildPlan();
  }

  /** Change playback ordering of selected attempts (`recorded_order` | `failures_first` | `chronological_failure_time`). */
  setOrdering(ordering: HaloAttemptOrderingMode): HaloAttemptSelectionPlan {
    this.ordering = ordering;
    this.selectedRunIds = Object.freeze(this.dedupeAndOrder(this.selectedRunIds));
    this.markDeclared(`시도 구간 순서 변경 (${ordering})`);
    return this.buildPlan();
  }

  /**
   * Include a specific recorded attempt (failed or successful) in the `"attempt"` segment.
   * Never mutates recorded `Frame[]` trajectories.
   */
  includeAttempt(runId: string): HaloAttemptSelectionPlan {
    this.assertKnownRunIds([runId]);
    if (!this.selectedRunIds.includes(runId)) {
      this.selectedRunIds = Object.freeze(this.dedupeAndOrder([...this.selectedRunIds, runId]));
      this.mode = this.inferMode(this.selectedRunIds);
      this.markDeclared(`시도 포함 (${runId})`);
    }
    return this.buildPlan();
  }

  /**
   * Exclude a specific recorded attempt from the `"attempt"` segment.
   * By default (`allowEmpty: false`), throws `EMPTY_SELECTION` if excluding would leave 0 selected
   * attempts when recorded attempts exist.
   */
  excludeAttempt(
    runId: string,
    options: { readonly allowEmpty?: boolean } = {},
  ): HaloAttemptSelectionPlan {
    this.assertKnownRunIds([runId]);
    const next = this.selectedRunIds.filter((id) => id !== runId);
    if (!options.allowEmpty && this.attempts.length > 0 && next.length === 0) {
      throw new HaloFailedAttemptError(
        "EMPTY_SELECTION",
        "시도 구간에는 기록된 실행을 하나 이상 남겨야 합니다.",
        `runId=${runId}를 제외하면 선택된 실행이 0건이 됩니다.`,
        [runId],
      );
    }
    this.selectedRunIds = Object.freeze(this.dedupeAndOrder(next));
    this.mode = this.inferMode(this.selectedRunIds);
    this.markDeclared(`시도 제외 (${runId})`);
    return this.buildPlan();
  }

  /** Toggle inclusion of a recorded attempt run ID. */
  toggleAttempt(
    runId: string,
    options: { readonly allowEmpty?: boolean } = {},
  ): HaloAttemptSelectionPlan {
    this.assertKnownRunIds([runId]);
    if (this.selectedRunIds.includes(runId)) {
      return this.excludeAttempt(runId, options);
    }
    return this.includeAttempt(runId);
  }

  /** Explicitly replace the selected attempt run IDs (order preserved when `ordering === "recorded_order"` unless custom). */
  setSelectedRunIds(
    runIds: readonly string[],
    options: { readonly allowEmpty?: boolean; readonly preserveExplicitOrder?: boolean } = {},
  ): HaloAttemptSelectionPlan {
    this.assertKnownRunIds(runIds);
    const deduped = Array.from(new Set(runIds));
    if (!options.allowEmpty && this.attempts.length > 0 && deduped.length === 0) {
      throw new HaloFailedAttemptError(
        "EMPTY_SELECTION",
        "시도 구간에 포함할 기록된 실행을 하나 이상 선택해야 합니다.",
        "빈 선택 목록은 시도 구간에 적용할 수 없습니다.",
      );
    }
    this.selectedRunIds = Object.freeze(
      options.preserveExplicitOrder ? deduped : this.dedupeAndOrder(deduped),
    );
    this.mode = this.inferMode(this.selectedRunIds);
    this.markDeclared(`시도 선택 목록 변경 (${this.selectedRunIds.length}건)`);
    return this.buildPlan();
  }

  /**
   * Select failed attempt runs alongside recorded success runs (default: all failures + all successes,
   * or a caller-chosen subset of failure/success run IDs).
   */
  selectFailuresAlongsideSuccess(options: {
    readonly failureRunIds?: readonly string[];
    readonly successRunIds?: readonly string[];
    readonly ordering?: HaloAttemptOrderingMode;
  } = {}): HaloAttemptSelectionPlan {
    const failedPool = this.listFailedAttempts();
    if (failedPool.length === 0) {
      throw new HaloFailedAttemptError(
        "NO_FAILED_ATTEMPTS_AVAILABLE",
        "기록된 실패 시도가 없어 실패 장면을 함께 넣을 수 없습니다.",
        "실패 실행이 1건 이상 기록되어 있어야 합니다.",
      );
    }

    const chosenFailures = options.failureRunIds
      ? (this.assertKnownRunIds(options.failureRunIds),
        options.failureRunIds.filter((id) => this.attemptById.get(id)?.outcome === "failure"))
      : failedPool.map((a) => a.runId);

    if (chosenFailures.length === 0) {
      throw new HaloFailedAttemptError(
        "NO_FAILED_ATTEMPTS_AVAILABLE",
        "선택된 실패 시도가 1건 이상이어야 합니다.",
        "failureRunIds에 실패 실행이 포함되지 않았습니다.",
      );
    }

    const successPool = this.listSuccessAttempts();
    const chosenSuccesses = options.successRunIds
      ? (this.assertKnownRunIds(options.successRunIds),
        options.successRunIds.filter((id) => this.attemptById.get(id)?.outcome === "success"))
      : successPool.map((a) => a.runId);

    if (options.ordering) {
      this.ordering = options.ordering;
    }

    const combined = Array.from(new Set([...chosenFailures, ...chosenSuccesses]));
    this.selectedRunIds = Object.freeze(this.dedupeAndOrder(combined));
    this.mode =
      this.selectedRunIds.length === this.attempts.length
        ? "include_all"
        : "failures_and_success";
    this.markDeclared("실패 시도와 성공 시도를 함께 선택");
    return this.buildPlan();
  }

  /**
   * Select ONLY failed attempt runs for the `"attempt"` segment (instead of success runs).
   */
  selectFailuresOnly(options: {
    readonly failureRunIds?: readonly string[];
    readonly ordering?: HaloAttemptOrderingMode;
  } = {}): HaloAttemptSelectionPlan {
    const failedPool = this.listFailedAttempts();
    if (failedPool.length === 0) {
      throw new HaloFailedAttemptError(
        "NO_FAILED_ATTEMPTS_AVAILABLE",
        "기록된 실패 시도가 없어 실패 전용 구성을 만들 수 없습니다.",
        "실패 실행이 1건 이상 기록되어 있어야 합니다.",
      );
    }

    const chosenFailures = options.failureRunIds
      ? (this.assertKnownRunIds(options.failureRunIds),
        options.failureRunIds.filter((id) => this.attemptById.get(id)?.outcome === "failure"))
      : failedPool.map((a) => a.runId);

    if (chosenFailures.length === 0) {
      throw new HaloFailedAttemptError(
        "NO_FAILED_ATTEMPTS_AVAILABLE",
        "선택된 실패 시도가 1건 이상이어야 합니다.",
        "failureRunIds에 실패 실행이 포함되지 않았습니다.",
      );
    }

    if (options.ordering) {
      this.ordering = options.ordering;
    }

    this.selectedRunIds = Object.freeze(this.dedupeAndOrder(chosenFailures));
    this.mode = "failures_only";
    this.markDeclared("실패한 시도만으로 시도 구간 구성");
    return this.buildPlan();
  }

  /**
   * Select ONLY successful attempt runs (excluding recorded failures).
   * When failed attempts exist, this triggers mandatory SC-08 E2/E3 end-card attempt counts
   * (`"기록된 시도 성공 n / 전체 m · 영상에는 k건만 있음"`).
   */
  selectSuccessOnly(options: {
    readonly successRunIds?: readonly string[];
  } = {}): HaloAttemptSelectionPlan {
    const successPool = this.listSuccessAttempts();
    if (successPool.length === 0) {
      throw new HaloFailedAttemptError(
        "NO_SUCCESS_ATTEMPTS_AVAILABLE",
        "기록된 성공 시도가 없어 성공 전용 구성을 만들 수 없습니다.",
        "성공 실행이 1건 이상 기록되어 있어야 합니다.",
      );
    }

    const chosenSuccesses = options.successRunIds
      ? (this.assertKnownRunIds(options.successRunIds),
        options.successRunIds.filter((id) => this.attemptById.get(id)?.outcome === "success"))
      : successPool.map((a) => a.runId);

    if (chosenSuccesses.length === 0) {
      throw new HaloFailedAttemptError(
        "NO_SUCCESS_ATTEMPTS_AVAILABLE",
        "선택된 성공 시도가 1건 이상이어야 합니다.",
        "successRunIds에 성공 실행이 포함되지 않았습니다.",
      );
    }

    this.selectedRunIds = Object.freeze(this.dedupeAndOrder(chosenSuccesses));
    this.mode = "success_only";
    this.markDeclared("성공 시도만 선택 (제외된 실패는 엔드카드에 시도 횟수로 남음)");
    return this.buildPlan();
  }

  /** Select all recorded attempts (failures and successes). */
  selectAll(): HaloAttemptSelectionPlan {
    this.selectedRunIds = Object.freeze(
      this.dedupeAndOrder(this.attempts.map((a) => a.runId)),
    );
    this.mode = "include_all";
    this.provenance = makeDefaultHaloProvenance("segment:attempt:selection");
    return this.buildPlan();
  }

  /**
   * Re-hash all recorded trajectories and compare against baseline hashes (V4 / H-04 invariant).
   * Optionally throws `HaloFailedAttemptError("TRAJECTORY_HASH_MISMATCH")` when `throwOnMismatch` is true.
   */
  verifyTrajectories(options: { readonly throwOnMismatch?: boolean } = {}): HaloTrajectoryAudit {
    const reports: HaloAttemptIntegrity[] = [];
    const mismatchedRunIds: string[] = [];

    for (const attempt of this.attempts) {
      const before = this.baselineHashes[attempt.runId] ?? attempt.baselineTrajectoryHash;
      const report: TrajectoryIntegrityReport = auditTrajectoryIntegrity(before, attempt.frames, {
        expectedEvidence: attempt.expectedEvidence,
        currentPlatform: this.currentPlatform,
      });
      reports.push(
        Object.freeze({
          runId: attempt.runId,
          beforeHash: report.beforeHash,
          afterHash: report.afterHash,
          report,
        }),
      );
      if (!report.valid) {
        mismatchedRunIds.push(attempt.runId);
      }
    }

    const valid = mismatchedRunIds.length === 0;
    const checkedAtHash = hashJson(
      reports.map((r) => ({
        runId: r.runId,
        beforeHash: r.beforeHash,
        afterHash: r.afterHash,
      })),
    );

    const audit: HaloTrajectoryAudit = Object.freeze({
      valid,
      checkedAtHash,
      attempts: Object.freeze(reports),
      notice: valid
        ? HALO_FAILED_ATTEMPT_COPY.trajectoryHashMatch
        : HALO_FAILED_ATTEMPT_COPY.hashMismatchTitle,
      detail: valid ? null : HALO_FAILED_ATTEMPT_COPY.hashMismatchDetail,
      mismatchedRunIds: Object.freeze(mismatchedRunIds),
    });

    if (!valid && options.throwOnMismatch) {
      throw new HaloFailedAttemptError(
        "TRAJECTORY_HASH_MISMATCH",
        HALO_FAILED_ATTEMPT_COPY.hashMismatchTitle,
        `${HALO_FAILED_ATTEMPT_COPY.hashMismatchDetail} (runIds: ${mismatchedRunIds.join(", ")})`,
        mismatchedRunIds,
      );
    }

    return audit;
  }

  /**
   * Build the complete immutable `HaloAttemptSelectionPlan` containing selected runs, per-scene
   * J-06 & V1 captions, SC-08 S3 panel list items, E1~E3 end-card attempt summary, V4 trajectory
   * audit, and H-06 compliance audit.
   */
  buildPlan(options: { readonly throwOnHashMismatch?: boolean } = {}): HaloAttemptSelectionPlan {
    const trajectoryAudit = this.verifyTrajectories({
      throwOnMismatch: options.throwOnHashMismatch ?? false,
    });
    const auditByRunId = new Map<string, HaloAttemptIntegrity>();
    for (const item of trajectoryAudit.attempts) {
      auditByRunId.set(item.runId, item);
    }

    const selectedAttempts: HaloManagedAttempt[] = [];
    for (const runId of this.selectedRunIds) {
      const found = this.attemptById.get(runId);
      if (found) selectedAttempts.push(found);
    }

    const recordedAsContract = this.attempts.map((a) => a.asRecordedAttempt);
    const endCardSummary = buildEndCardAttemptSummary(
      recordedAsContract,
      this.selectedRunIds,
      this.verdict,
    );

    // Compute per-attempt scene captions & time slots across the `"attempt"` segment
    const sceneCaptions: HaloAttemptSceneCaption[] = [];
    const slotCount = selectedAttempts.length;
    const perSlotDur = slotCount > 0 ? this.attemptSegmentDurationS / slotCount : 0;

    for (let idx = 0; idx < selectedAttempts.length; idx += 1) {
      const attempt = selectedAttempts[idx]!;
      const slotStartS = Math.round(idx * perSlotDur * 1e6) / 1e6;
      const slotEndS =
        idx === selectedAttempts.length - 1
          ? Math.round(this.attemptSegmentDurationS * 1e6) / 1e6
          : Math.round((idx + 1) * perSlotDur * 1e6) / 1e6;
      const slotDurationS = Math.round((slotEndS - slotStartS) * 1e6) / 1e6;
      const { primaryText, lines } = buildAttemptSceneCaptions({
        attempt,
        verdict: this.verdict,
      });
      const currentHash =
        auditByRunId.get(attempt.runId)?.afterHash ?? attempt.baselineTrajectoryHash;

      sceneCaptions.push(
        Object.freeze({
          runId: attempt.runId,
          label: attempt.label,
          outcome: attempt.outcome,
          slotIndex: idx,
          slotStartS,
          slotEndS,
          slotDurationS,
          primaryText,
          lines,
          failureSummary: attempt.failureSummary,
          trajectoryHash: currentHash,
        }),
      );
    }

    // Build SC-08 S3 attempt panel list items
    const selectedOrderByRunId = new Map<string, number>();
    for (let idx = 0; idx < this.selectedRunIds.length; idx += 1) {
      selectedOrderByRunId.set(this.selectedRunIds[idx]!, idx + 1);
    }

    const listItems: HaloAttemptListItem[] = this.attempts.map((attempt) => {
      const order = selectedOrderByRunId.get(attempt.runId) ?? null;
      const integrity = auditByRunId.get(attempt.runId);
      const trajectoryValid = integrity ? integrity.report.valid : true;
      const trajectoryHash = integrity ? integrity.afterHash : attempt.baselineTrajectoryHash;

      if (attempt.outcome === "failure" && attempt.failureSummary) {
        return Object.freeze({
          runId: attempt.runId,
          label: attempt.label,
          outcome: "failure" as const,
          selected: order !== null,
          selectedOrder: order,
          glyphText: attempt.failureSummary.glyphText,
          statusSummaryText: formatFailedAttemptCaptionText(attempt.failureSummary),
          causeLabelKo: attempt.failureSummary.labelKo,
          failureTimeText: attempt.failureSummary.formattedTimeS,
          timeBadge: "sim" as const,
          trajectoryHash,
          trajectoryValid,
        });
      }

      return Object.freeze({
        runId: attempt.runId,
        label: attempt.label,
        outcome: "success" as const,
        selected: order !== null,
        selectedOrder: order,
        glyphText: "●" as const,
        statusSummaryText: `성공 조건 충족 · ${HALO_FAILED_ATTEMPT_COPY.sampleOfMany}`,
        causeLabelKo: null,
        failureTimeText: null,
        timeBadge: null,
        trajectoryHash,
        trajectoryValid,
      });
    });

    // Aggregate statistics & SC-08 S3 badge
    const totalRecorded = this.attempts.length;
    const recordedSuccessCount = this.attempts.filter((a) => a.outcome === "success").length;
    const recordedFailureCount = totalRecorded - recordedSuccessCount;
    const selectedCount = selectedAttempts.length;
    const selectedSuccessCount = selectedAttempts.filter((a) => a.outcome === "success").length;
    const selectedFailureCount = selectedCount - selectedSuccessCount;
    const omittedFailureCount = Math.max(0, recordedFailureCount - selectedFailureCount);
    const hasRecordedFailures = recordedFailureCount > 0;
    const hasIncludedFailures = selectedFailureCount > 0;
    const hasOmittedFailures = omittedFailureCount > 0;

    let honestyNote: string;
    if (!hasRecordedFailures) {
      honestyNote = HALO_FAILED_ATTEMPT_COPY.noRecordedFailuresNotice;
    } else if (hasOmittedFailures) {
      honestyNote = HALO_FAILED_ATTEMPT_COPY.omittedFailuresNotice;
    } else if (selectedSuccessCount === 0 && hasIncludedFailures) {
      honestyNote = HALO_FAILED_ATTEMPT_COPY.failuresOnlyNotice;
    } else {
      honestyNote = HALO_FAILED_ATTEMPT_COPY.allFailuresIncludedNotice;
    }

    const stats: HaloAttemptSelectionStats = Object.freeze({
      totalRecorded,
      recordedSuccessCount,
      recordedFailureCount,
      selectedCount,
      selectedSuccessCount,
      selectedFailureCount,
      omittedFailureCount,
      hasRecordedFailures,
      hasIncludedFailures,
      hasOmittedFailures,
      segmentCardCountBadge: `기록된 시도 ${totalRecorded} · 영상 ${selectedCount}`,
      honestyNote,
      unit: "건" as const,
      badge: "sim" as const,
    });

    const planCore = {
      schemaVersion: HALO_FAILED_ATTEMPT_SCHEMA_VERSION,
      mode: this.mode,
      ordering: this.ordering,
      provenance: this.provenance,
      verdict: this.verdict,
      attemptSegmentDurationS: this.attemptSegmentDurationS,
      recordedAttempts: Object.freeze([...this.attempts]),
      selectedRunIds: this.selectedRunIds,
      selectedAttempts: Object.freeze(selectedAttempts),
      listItems: Object.freeze(listItems),
      sceneCaptions: Object.freeze(sceneCaptions),
      endCardSummary,
      stats,
      trajectoryAudit,
    };

    const audit = auditFailedAttemptPlan(planCore);
    const planHash = hashJson({
      schemaVersion: planCore.schemaVersion,
      mode: planCore.mode,
      ordering: planCore.ordering,
      selectedRunIds: planCore.selectedRunIds,
      verdictKind: planCore.verdict.kind,
      sceneCaptions: planCore.sceneCaptions.map((s) => ({
        runId: s.runId,
        primaryText: s.primaryText,
        lines: s.lines.map((l) => l.text),
      })),
      endCardLine: planCore.endCardSummary?.lineText ?? null,
      trajectoryCheckedAtHash: planCore.trajectoryAudit.checkedAtHash,
    });

    return Object.freeze({
      ...planCore,
      audit,
      planHash,
    });
  }

  /**
   * Apply the current failed-attempt selection onto an H-02a `HaloEditor` instance.
   *
   * - Synchronizes `selectedAttemptRunIds` on `editor` via `toggleAttemptSelection` without mutating
   *   any recorded `Frame[]` arrays.
   * - Verifies V4 trajectory hashes on both the selector and the editor before and after applying.
   */
  applyToEditor(editor: HaloEditor): {
    readonly plan: HaloAttemptSelectionPlan;
    readonly trajectoryAudit: HaloTrajectoryAudit;
  } {
    // V4 check before sync
    const preAudit = this.verifyTrajectories({ throwOnMismatch: true });
    const editorPreAudit = editor.verifyTrajectories();
    if (!editorPreAudit.valid) {
      throw new HaloFailedAttemptError(
        "TRAJECTORY_HASH_MISMATCH",
        HALO_FAILED_ATTEMPT_COPY.hashMismatchTitle,
        `HaloEditor의 사전 궤적 해시가 일치하지 않습니다: ${editorPreAudit.mismatchedRunIds.join(", ")}`,
        editorPreAudit.mismatchedRunIds,
      );
    }

    const editorState = editor.getState();
    const editorRunIds = new Set(editorState.attempts.map((a) => a.runId));
    const missingInEditor = this.selectedRunIds.filter((id) => !editorRunIds.has(id));
    if (missingInEditor.length > 0) {
      throw new HaloFailedAttemptError(
        "UNKNOWN_ATTEMPT_RUN_ID",
        `HaloEditor에 없는 기록된 실행 ID가 선택되었습니다: ${missingInEditor.join(", ")}`,
        "applyToEditor는 동일한 기록 실행 목록을 가진 HaloEditor에만 적용할 수 있습니다.",
        missingInEditor,
      );
    }

    const desiredSet = new Set(this.selectedRunIds);
    const currentSet = new Set(editorState.selectedAttemptRunIds);

    // Toggle additions first so selection never transiently hits 0 when non-empty
    for (const runId of this.selectedRunIds) {
      if (!currentSet.has(runId)) {
        editor.toggleAttemptSelection(runId);
      }
    }
    for (const runId of editorState.selectedAttemptRunIds) {
      if (!desiredSet.has(runId)) {
        editor.toggleAttemptSelection(runId);
      }
    }

    // V4 check after sync
    const editorPostAudit = editor.verifyTrajectories();
    const plan = this.buildPlan({ throwOnHashMismatch: true });
    if (
      !editorPostAudit.valid ||
      preAudit.checkedAtHash !== plan.trajectoryAudit.checkedAtHash
    ) {
      throw new HaloFailedAttemptError(
        "TRAJECTORY_HASH_MISMATCH",
        HALO_FAILED_ATTEMPT_COPY.hashMismatchTitle,
        HALO_FAILED_ATTEMPT_COPY.hashMismatchDetail,
        [...editorPostAudit.mismatchedRunIds, ...plan.trajectoryAudit.mismatchedRunIds],
      );
    }

    return {
      plan,
      trajectoryAudit: editorPostAudit,
    };
  }

  /**
   * Generate a full 4-segment H-02b `HaloCaptionTrack` reflecting the current failed/success
   * attempt selection, J-06 failure cause captions, `"표본 중 하나"` labels, `"판정 없음: 1회 실행"`
   * preservation, E1/E2/E3 end-card attempt counts, and V4 trajectory audit.
   */
  generateCaptionTrack(
    options: HaloFailedAttemptCaptionTrackOptions = {},
  ): HaloCaptionTrack {
    const plan = this.buildPlan({ throwOnHashMismatch: true });
    const generator = new HaloCaptionGenerator({
      textBounds: options.textBounds,
      currentPlatform: options.currentPlatform ?? this.currentPlatform,
    });

    // Preserve active selector ordering by presenting attempts ordered for caption generation
    // while keeping every recorded attempt in the array so E1/E2/E3 counts remain exact.
    const selectedSet = new Set(plan.selectedRunIds);
    const orderedAttempts: HaloRecordedAttempt[] = [
      ...plan.selectedAttempts.map((a) => a.asRecordedAttempt),
      ...this.attempts
        .filter((a) => !selectedSet.has(a.runId))
        .map((a) => a.asRecordedAttempt),
    ];

    const baselineMap: Record<string, Sha256Digest> = {};
    for (const attempt of this.attempts) {
      baselineMap[attempt.runId] = this.baselineHashes[attempt.runId] ?? attempt.baselineTrajectoryHash;
    }

    const segmentDurationsS = {
      ...options.segmentDurationsS,
      attempt: options.segmentDurationsS?.attempt ?? this.attemptSegmentDurationS,
    };

    const track = generator.generate({
      projectName: options.projectName,
      planet: options.planet,
      questionText: options.questionText,
      questionBadge: options.questionBadge,
      segmentDurationsS,
      verdict: this.verdict,
      attempts: orderedAttempts,
      selectedAttemptRunIds: plan.selectedRunIds,
      baselineTrajectoryHashes: baselineMap,
      hasWaterBodies: options.hasWaterBodies,
      textBounds: options.textBounds,
      currentPlatform: options.currentPlatform ?? this.currentPlatform,
    });

    if (!track.trajectoryAudit.valid) {
      throw new HaloFailedAttemptError(
        "TRAJECTORY_HASH_MISMATCH",
        HALO_FAILED_ATTEMPT_COPY.hashMismatchTitle,
        HALO_FAILED_ATTEMPT_COPY.hashMismatchDetail,
        track.trajectoryAudit.mismatchedRunIds,
      );
    }

    return track;
  }

  /** Return all timed cues belonging to the `"attempt"` segment from a generated caption track. */
  getAttemptCuesFromTrack(track: HaloCaptionTrack): readonly HaloTimedCaptionCue[] {
    return Object.freeze(track.cues.filter((c) => c.segmentId === "attempt"));
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private registerAttemptInternal(
    input: HaloFailedAttemptInput,
    fallbackIndex: number,
  ): HaloManagedAttempt {
    if (this.attemptById.has(input.runId)) {
      throw new HaloFailedAttemptError(
        "DUPLICATE_ATTEMPT_RUN_ID",
        `중복된 실행 ID입니다: ${input.runId}`,
        "각 기록된 시도는 고유한 runId를 가져야 합니다.",
        [input.runId],
      );
    }

    const failureSummary = extractAttemptFailureSummary(input, {
      strictJ06Validation: this.strictJ06Validation,
    });
    const asRecordedAttempt = buildRecordedAttemptFromJ06Report(input, {
      strictJ06Validation: this.strictJ06Validation,
    });
    const baselineTrajectoryHash = computeTrajectoryHash(input.frames);

    const managed: HaloManagedAttempt = Object.freeze({
      runId: input.runId,
      label: input.label,
      outcome: asRecordedAttempt.outcome,
      recordedIndex: input.recordedIndex ?? fallbackIndex,
      frames: input.frames,
      expectedEvidence: input.expectedEvidence ?? null,
      baselineTrajectoryHash,
      failureSummary,
      failureReport: input.failureReport ?? null,
      seed: input.seed ?? null,
      asRecordedAttempt,
    });

    this.attempts.push(managed);
    this.attemptById.set(managed.runId, managed);
    this.baselineHashes[managed.runId] = baselineTrajectoryHash;
    return managed;
  }

  private assertKnownRunIds(runIds: readonly string[]): void {
    const unknown = runIds.filter((id) => !this.attemptById.has(id));
    if (unknown.length > 0) {
      throw new HaloFailedAttemptError(
        "UNKNOWN_ATTEMPT_RUN_ID",
        `알 수 없는 기록된 시도 ID입니다: ${unknown.join(", ")}`,
        "기록된 실행 목록에 존재하는 runId만 선택할 수 있습니다.",
        unknown,
      );
    }
  }

  private computeIdsForMode(mode: HaloAttemptSelectionMode): readonly string[] {
    switch (mode) {
      case "include_all":
        return this.attempts.map((a) => a.runId);
      case "failures_only":
        return this.attempts.filter((a) => a.outcome === "failure").map((a) => a.runId);
      case "success_only":
        return this.attempts.filter((a) => a.outcome === "success").map((a) => a.runId);
      case "failures_and_success": {
        const failures = this.attempts.filter((a) => a.outcome === "failure").map((a) => a.runId);
        const successes = this.attempts.filter((a) => a.outcome === "success").map((a) => a.runId);
        return [...failures, ...successes];
      }
      case "custom":
        return this.attempts.map((a) => a.runId);
    }
  }

  private dedupeAndOrder(runIds: readonly string[]): string[] {
    const unique = Array.from(new Set(runIds)).filter((id) => this.attemptById.has(id));
    const list = unique.map((id) => this.attemptById.get(id)!);

    if (this.ordering === "failures_first") {
      list.sort((a, b) => {
        if (a.outcome !== b.outcome) {
          return a.outcome === "failure" ? -1 : 1;
        }
        return a.recordedIndex - b.recordedIndex;
      });
    } else if (this.ordering === "chronological_failure_time") {
      list.sort((a, b) => {
        if (a.outcome !== b.outcome) {
          return a.outcome === "failure" ? -1 : 1;
        }
        if (a.outcome === "failure" && b.outcome === "failure") {
          const ta = a.failureSummary?.timeS ?? Number.POSITIVE_INFINITY;
          const tb = b.failureSummary?.timeS ?? Number.POSITIVE_INFINITY;
          if (ta !== tb) return ta - tb;
        }
        return a.recordedIndex - b.recordedIndex;
      });
    } else {
      list.sort((a, b) => a.recordedIndex - b.recordedIndex);
    }

    return list.map((a) => a.runId);
  }

  private inferMode(selectedIds: readonly string[]): HaloAttemptSelectionMode {
    if (this.attempts.length === 0) return "include_all";
    if (selectedIds.length === this.attempts.length) return "include_all";
    const selected = selectedIds
      .map((id) => this.attemptById.get(id))
      .filter((a): a is HaloManagedAttempt => a !== undefined);
    const hasFailure = selected.some((a) => a.outcome === "failure");
    const hasSuccess = selected.some((a) => a.outcome === "success");
    if (hasFailure && !hasSuccess) return "failures_only";
    if (!hasFailure && hasSuccess) return "success_only";
    if (hasFailure && hasSuccess) return "failures_and_success";
    return "custom";
  }

  private markDeclared(ref: string): void {
    this.provenance = makeDeclaredHaloProvenance({
      ref: `사용자 선언 Halo 시도 선택: ${ref}`,
      locator: "segment:attempt:selection",
      declaredBy: this.declaredBy,
      declaredAt: this.declaredAt,
    });
  }
}

export {
  auditHaloCaptionTrack,
  buildEndCardAttemptSummary,
  HALO_CAPTION_HONESTY_LABELS,
  HALO_FAILURE_CAUSE_KINDS,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  PLANET_LABELS,
  type HaloCaptionAuditReport,
  type HaloCaptionLine,
  type HaloCaptionTrack,
  type HaloEndCardAttemptSummary,
  type HaloFailureCauseKind,
  type HaloRecordedAttempt,
  type HaloTimedCaptionCue,
  type HaloTrajectoryAudit,
  type HaloVerdictContext,
};
