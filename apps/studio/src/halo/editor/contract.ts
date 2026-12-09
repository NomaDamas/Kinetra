import type {
  Badge,
  Frame,
  MissingDefinition,
  PlatformTag,
  Source,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import type { L2Verdict } from "@kinetra/ui";
import {
  BUILTIN_PRESET_IDS,
  CAMERA_COORDINATE_FRAME,
  CAMERA_PRESET_KIND_LABELS,
  CAMERA_PRESET_KINDS,
  CAMERA_V4_HONESTY_NOTICE,
  CameraPresets,
  computeTrajectoryHash,
  type CameraEvaluationContext,
  type CameraKeyframe,
  type CameraPreset,
  type CameraPresetKind,
  type CameraProvenance,
  type EvaluatedCameraView,
} from "../../camera/presets.ts";
import {
  auditTrajectoryIntegrity,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_V4_NOTICE,
  type TrajectoryIntegrityReport,
} from "../../camera/frame-capture.ts";
import { hashJson, type Sha256Digest } from "../../skins/hash.ts";
import type { PlanetId } from "../../state.ts";

/**
 * H-02a Halo Editor Composition Contract & State Machine (Issue #192, SC-08).
 *
 * Implements the fixed four-segment Halo video composition flow:
 *   1. `question` (`질문`)
 *   2. `attempt` (`시도`)
 *   3. `verdict_reveal` (`판정 공개`)
 *   4. `end_card` (`엔드카드`)
 *
 * Core invariants:
 * - Fixed 4-segment structure (add/delete/reorder explicitly prohibited; free-form editing is out of scope).
 * - V4 (보여줄 수 있는 결과): Editing changes only segment duration, camera preset/keyframes,
 *   and editable question copy. Recorded `Frame[]` trajectories are strictly read-only and
 *   verified via SHA-256 `computeTrajectoryHash` / `auditTrajectoryIntegrity`.
 * - V1 (정직한 판정): Verdict captions are mandatory and cannot be disabled (`locked: true` with
 *   explicit reason). Absent verdicts show `"판정 없음: 1회 실행"` with zero fabricated probability
 *   numbers; invalidated verdicts show `"무효: 다시 판정해야 합니다"` and block verdict-backed export;
 *   successful attempt scenes carry `"표본 중 하나"`; L3 always renders `"실물 검증 없음"`.
 * - V5 (깨끗한 출처): Every numeric field carries explicit SI units and a V5 provenance badge
 *   (`default` vs `declared` vs `sim` vs `cite` vs `estimate`).
 */

export {
  BUILTIN_PRESET_IDS,
  CAMERA_COORDINATE_FRAME,
  CAMERA_PRESET_KIND_LABELS,
  CAMERA_PRESET_KINDS,
  CAMERA_V4_HONESTY_NOTICE,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_V4_NOTICE,
};

export const HALO_EDITOR_SCHEMA_VERSION = 1 as const;

/** Fixed canonical order of the four Halo composition segments (SC-08 2.1절). */
export const HALO_SEGMENT_IDS = [
  "question",
  "attempt",
  "verdict_reveal",
  "end_card",
] as const;

export type HaloSegmentId = (typeof HALO_SEGMENT_IDS)[number];

/** Canonical Korean labels for the four fixed segments (SC-08 5.1절). */
export const HALO_SEGMENT_LABELS: Readonly<Record<HaloSegmentId, string>> = Object.freeze({
  question: "질문",
  attempt: "시도",
  verdict_reveal: "판정 공개",
  end_card: "엔드카드",
});

/** Default durations [s] per segment (SC-08 2.1절 예시 기본값, V5 `default`). */
export const DEFAULT_SEGMENT_DURATIONS_S: Readonly<Record<HaloSegmentId, number>> = Object.freeze({
  question: 5.0,
  attempt: 12.0,
  verdict_reveal: 6.0,
  end_card: 4.0,
});

/** Default camera preset IDs per segment (mapped to H-01a built-in presets). */
export const DEFAULT_SEGMENT_CAMERA_PRESETS: Readonly<Record<HaloSegmentId, string>> = Object.freeze({
  question: BUILTIN_PRESET_IDS.orbit,
  attempt: BUILTIN_PRESET_IDS.follow,
  verdict_reveal: BUILTIN_PRESET_IDS.fixed,
  end_card: BUILTIN_PRESET_IDS.fixed,
});

/** Valid inclusive duration bounds [s] for each segment (SC-08 S2 validation). */
export const SEGMENT_DURATION_BOUNDS_S: Readonly<
  Record<HaloSegmentId, Readonly<{ minS: number; maxS: number }>>
> = Object.freeze({
  question: Object.freeze({ minS: 1.0, maxS: 30.0 }),
  attempt: Object.freeze({ minS: 1.0, maxS: 120.0 }),
  verdict_reveal: Object.freeze({ minS: 2.0, maxS: 30.0 }),
  end_card: Object.freeze({ minS: 2.0, maxS: 20.0 }),
});

/** Canonical V1/V4 honesty copy constants (SC-08 4절, 7절, design-system.md 5·9절). */
export const HALO_HONESTY_COPY = Object.freeze({
  noVerdict: "판정 없음: 1회 실행",
  l1Phrase: "1회 실행. 판정이 아닙니다",
  l1NarrowPhrase: "1회 실행 · 판정 아님",
  sampleOfMany: "표본 중 하나",
  l3Empty: "실물 검증 없음",
  invalidVerdict: "무효: 다시 판정해야 합니다",
  outOfModel: "모델 밖: 판정할 수 없습니다",
  infeasibleSummary: "이 모델에서는 필요조건을 만족하지 못합니다",
  notFoundSummary: "예산 안에서 찾지 못했습니다(약한 증거)",
  feasibleSummary: "이 모델에서 성공 조건을 충족한 궤적이 발견되었습니다",
  probabilityNotComputed: "확률 미산출",
  sensitivityNotComputed: "민감도 미산출",
  captionLockedReason: "판정의 한계를 영상에서 뺄 수 없습니다",
  attemptCountLockedReason: "빠진 시도를 영상에서 숨길 수 없습니다",
  trajectoryHashMatch: FRAME_CAPTURE_V4_NOTICE,
  cameraNoTrajectoryChange: CAMERA_V4_HONESTY_NOTICE,
  recordedTrajectoryReadonly: "기록된 궤적 그대로입니다",
  scenePrototypeLabel: "장면은 코드 프로토타입 · 기록된 궤적 재생",
  emptyHeading: "Halo로 만들 실행이 없습니다",
  emptyDetail: "실행 모드에서 한 번 이상 시뮬레이션을 기록한 뒤 Halo 구성을 시작하세요.",
  emptyAction: "실행 모드로",
  engineOfflineChip: "엔진 연결 끊김",
  engineOfflineExportReason: "엔진 연결이 끊겨 내보낼 수 없습니다",
  stalePrefix: "오래됨 · 마지막 계산 시각",
  hashMismatchTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  hashMismatchDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  attemptCountShownBadge: "시도 횟수 표시됨",
} as const);

/** Prohibited V1 marketing / overclaiming phrases (design-system.md 9절). */
export const FORBIDDEN_HALO_HONESTY_PHRASES: readonly string[] = Object.freeze([
  "현실과 동일",
  "실제와 똑같이",
  "검증됨",
  "보장",
  "성공 확인",
  "에이전트가 가능하다고 판정했습니다",
]);

/** J-06 failure cause kinds with canonical Korean labels (SC-08 4절). */
export const HALO_FAILURE_CAUSE_KINDS = [
  "overturn",
  "slip",
  "torque_shortage",
  "propellant_depleted",
  "break",
  "unclassified",
] as const;

export type HaloFailureCauseKind = (typeof HALO_FAILURE_CAUSE_KINDS)[number];

export const HALO_FAILURE_CAUSE_LABELS: Readonly<Record<HaloFailureCauseKind, string>> = Object.freeze({
  overturn: "전복",
  slip: "슬립",
  torque_shortage: "토크 부족",
  propellant_depleted: "추진제 고갈",
  break: "파단 (단순화 모델)",
  unclassified: "분류되지 않음",
});

/** Four verdict kinds matching SC-04 / SC-08 S6 / design-system.md 5.1절. */
export type HaloVerdictCode = L2Verdict | "OUT_OF_MODEL";

/** Key assumption row shown in the verdict reveal caption (SC-08 S5, H-02b contract). */
export interface HaloKeyAssumption {
  readonly id: string;
  readonly label: string;
  readonly valueText: string;
  readonly unit?: string;
  readonly badge: Badge;
  readonly modifier?: string;
}

/**
 * Verdict context fed into the Halo editor (read-only from J-01c / J-04a).
 *
 * - `kind === "none"`: single-run preview only (L1, "판정 없음: 1회 실행").
 * - `kind === "invalid"`: design or planet changed after the last verdict ("무효: 다시 판정해야 합니다").
 * - `kind === "valid"`: Monte Carlo L2 verdict (or OUT_OF_MODEL) with full honesty fields.
 */
export type HaloVerdictContext =
  | {
      readonly kind: "none";
    }
  | {
      readonly kind: "invalid";
      readonly previousCode?: HaloVerdictCode;
      readonly reason?: string;
    }
  | {
      readonly kind: "valid";
      readonly code: "FEASIBLE_FOUND";
      readonly pSuccess: number;
      readonly ciLow: number;
      readonly ciHigh: number;
      readonly sampleCount: number;
      readonly keyAssumptions: readonly HaloKeyAssumption[];
      readonly sensitivityTop?: string;
      readonly computedAt?: string;
      readonly stale?: boolean;
    }
  | {
      readonly kind: "valid";
      readonly code: "INFEASIBLE_NECESSARY_CONDITION";
      readonly violatedCondition: string;
      readonly marginText: string;
      readonly probabilityReason: string;
      readonly sensitivityReason: string;
      readonly keyAssumptions: readonly HaloKeyAssumption[];
      readonly computedAt?: string;
      readonly stale?: boolean;
    }
  | {
      readonly kind: "valid";
      readonly code: "NOT_FOUND_IN_BUDGET";
      readonly budgetSummary: string;
      readonly probabilityReason: string;
      readonly sensitivityReason: string;
      readonly keyAssumptions: readonly HaloKeyAssumption[];
      readonly computedAt?: string;
      readonly stale?: boolean;
    }
  | {
      readonly kind: "valid";
      readonly code: "OUT_OF_MODEL";
      readonly phenomenon: string;
      readonly probabilityReason: string;
      readonly sensitivityReason: string;
      readonly keyAssumptions: readonly HaloKeyAssumption[];
      readonly computedAt?: string;
      readonly stale?: boolean;
    };

/** One recorded simulation attempt available for the `attempt` (`시도`) segment (SC-08 S3, H-06). */
export interface HaloRecordedAttempt {
  readonly runId: string;
  readonly label: string;
  readonly outcome: "success" | "failure";
  readonly failureCause?: HaloFailureCauseKind;
  /** Failure timestamp [s] (`시뮬`), required when `outcome === "failure"`. */
  readonly failureTimeS?: number;
  /** Recorded trajectory frames for this attempt (read-only, V4). */
  readonly frames: readonly Frame[];
  /** Optional authoritative trajectory evidence from `RunEnded` for H2 integrity checks. */
  readonly expectedEvidence?: TrajectoryEvidence | null;
}

/** Export-blocking lock reason (SC-08 S12: C-07 missing definitions, H-03a unverified assets, invalid verdict, offline, hash mismatch). */
export interface HaloExportLockReason {
  readonly code:
    | "MISSING_DEFINITIONS"
    | "UNVERIFIED_ASSETS"
    | "INVALID_VERDICT"
    | "ENGINE_OFFLINE"
    | "EMPTY_TRAJECTORY"
    | "TRAJECTORY_HASH_MISMATCH"
    | "VALIDATION_ERROR";
  readonly title: string;
  readonly detail: string;
  readonly actionLabel: string;
  readonly missingDefinitions?: readonly MissingDefinition[];
  readonly unverifiedAssetIds?: readonly string[];
}

/** Provenance record for a Halo editor configuration value (V5). */
export interface HaloValueProvenance {
  readonly badge: "default" | "declared";
  readonly source: Source;
  readonly previousValue?: number | string;
}

/** One segment configuration inside the fixed 4-segment Halo composition. */
export interface HaloSegmentConfig {
  readonly id: HaloSegmentId;
  readonly label: string;
  readonly durationS: number;
  readonly durationProvenance: HaloValueProvenance;
  readonly cameraPresetId: string;
  readonly cameraProvenance: HaloValueProvenance;
}

/** One caption line rendered in the preview and listed in the `자막` accordion (SC-08 S5). */
export interface HaloCaptionLine {
  readonly id: string;
  readonly segmentId: HaloSegmentId;
  readonly role:
    | "question"
    | "sample_label"
    | "failure_cause"
    | "verdict_code"
    | "verdict_probability"
    | "verdict_detail"
    | "assumption"
    | "l3_notice"
    | "no_verdict"
    | "invalid_verdict"
    | "attempt_count"
    | "project_meta";
  readonly text: string;
  readonly editable: boolean;
  readonly locked: boolean;
  readonly lockReason?: string;
  readonly badge?: Badge;
  readonly badgeModifier?: string;
  readonly unit?: string;
  readonly stale?: boolean;
}

/** End-card attempt count summary (SC-08 7절 E1~E3). */
export interface HaloEndCardAttemptSummary {
  readonly variant: "E1" | "E2" | "E3";
  readonly totalRecorded: number;
  readonly successCount: number;
  readonly failureCount: number;
  readonly includedInVideo: number;
  readonly includedFailures: number;
  readonly hasOmittedFailures: boolean;
  readonly lineText: string;
  readonly unit: "건";
  readonly badge: "sim";
  readonly locked: true;
  readonly lockReason: typeof HALO_HONESTY_COPY.attemptCountLockedReason;
}

/** Computed timeline interval [startS, endS] for a segment in the composite Halo video. */
export interface HaloSegmentTiming {
  readonly id: HaloSegmentId;
  readonly label: string;
  readonly startS: number;
  readonly endS: number;
  readonly durationS: number;
  readonly widthPercent: number;
  readonly cameraPresetId: string;
  readonly cameraPresetName: string;
  readonly cameraPresetKind: CameraPresetKind;
}

/** Validation issue on the Halo composition (e.g., invalid duration, unknown preset). */
export interface HaloValidationIssue {
  readonly segmentId: HaloSegmentId;
  readonly field: "durationS" | "cameraPresetId" | "questionText" | "attempts";
  readonly code:
    | "DURATION_NON_FINITE"
    | "DURATION_OUT_OF_RANGE"
    | "UNKNOWN_CAMERA_PRESET"
    | "NO_ATTEMPTS_SELECTED";
  readonly message: string;
}

/** Accordion section keys inside the right-hand segment panel (SC-08 0절 4항: max 1 open at a time). */
export type HaloAccordionSection = "none" | "captions" | "attempts" | "more";

/** Per-attempt V4 trajectory integrity status tracked inside the Halo editor. */
export interface HaloAttemptIntegrity {
  readonly runId: string;
  readonly beforeHash: Sha256Digest;
  readonly afterHash: Sha256Digest;
  readonly report: TrajectoryIntegrityReport;
}

/** Aggregate V4 trajectory integrity summary across all recorded attempts. */
export interface HaloTrajectoryAudit {
  readonly valid: boolean;
  readonly checkedAtHash: Sha256Digest;
  readonly attempts: readonly HaloAttemptIntegrity[];
  readonly notice: string;
  readonly detail: string | null;
  readonly mismatchedRunIds: readonly string[];
}

/** Serializable composition snapshot (D7: presentation state stored independently of core Project). */
export interface HaloCompositionSnapshot {
  readonly schemaVersion: typeof HALO_EDITOR_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly questionText: string;
  readonly questionProvenance: HaloValueProvenance;
  readonly segments: Readonly<Record<HaloSegmentId, HaloSegmentConfig>>;
  readonly selectedAttemptRunIds: readonly string[];
  readonly trajectoryHashes: Readonly<Record<string, Sha256Digest>>;
}

/** Complete immutable state snapshot of a `HaloEditor` instance. */
export interface HaloEditorState {
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly selectedSegmentId: HaloSegmentId;
  readonly openAccordion: HaloAccordionSection;
  readonly questionText: string;
  readonly questionProvenance: HaloValueProvenance;
  readonly segments: Readonly<Record<HaloSegmentId, HaloSegmentConfig>>;
  readonly attempts: readonly HaloRecordedAttempt[];
  readonly selectedAttemptRunIds: readonly string[];
  readonly verdict: HaloVerdictContext;
  readonly engineOnline: boolean;
  readonly missingDefinitions: readonly MissingDefinition[];
  readonly unverifiedAssetIds: readonly string[];
  readonly allowExportWithoutVerdict: boolean;
  readonly playing: boolean;
  readonly playheadS: number;
  readonly validationIssues: readonly HaloValidationIssue[];
  readonly baselineTrajectoryHashes: Readonly<Record<string, Sha256Digest>>;
  readonly trajectoryAudit: HaloTrajectoryAudit;
}

/** Options to construct a `HaloEditor`. */
export interface HaloEditorOptions {
  readonly projectName?: string;
  readonly planet?: PlanetId;
  readonly questionText?: string;
  readonly segments?: Partial<
    Record<
      HaloSegmentId,
      Partial<{
        readonly durationS: number;
        readonly cameraPresetId: string;
        readonly durationProvenance: HaloValueProvenance;
        readonly cameraProvenance: HaloValueProvenance;
      }>
    >
  >;
  readonly attempts?: readonly HaloRecordedAttempt[];
  readonly selectedAttemptRunIds?: readonly string[];
  readonly verdict?: HaloVerdictContext;
  readonly cameraPresets?: CameraPresets;
  readonly engineOnline?: boolean;
  readonly missingDefinitions?: readonly MissingDefinition[];
  readonly unverifiedAssetIds?: readonly string[];
  readonly currentPlatform?: PlatformTag | null;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
}

/** Evaluated preview frame at a composite video timestamp `playheadS`. */
export interface HaloPreviewEvaluation {
  readonly playheadS: number;
  readonly totalDurationS: number;
  readonly segmentId: HaloSegmentId;
  readonly segmentLocalTimeS: number;
  readonly segmentDurationS: number;
  readonly activeAttempt: HaloRecordedAttempt | null;
  readonly sampledFrame: Frame | null;
  readonly camera: EvaluatedCameraView | null;
  readonly captions: readonly HaloCaptionLine[];
  readonly endCardSummary: HaloEndCardAttemptSummary | null;
  readonly trajectoryAudit: HaloTrajectoryAudit;
}

const DEFAULT_HALO_PROVENANCE_REF =
  "Kinetra Studio H-02a Halo editor defaults (SC-08 fixed 4-segment structure)";

export function makeDefaultHaloProvenance(locator: string): HaloValueProvenance {
  return Object.freeze({
    badge: "default" as const,
    source: Object.freeze({
      ref: DEFAULT_HALO_PROVENANCE_REF,
      locator,
      url: null,
      license: null,
      declared_by: null,
      declared_at: null,
    }),
  });
}

export function makeDeclaredHaloProvenance(options: {
  readonly ref: string;
  readonly locator: string;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  readonly previousValue?: number | string;
}): HaloValueProvenance {
  return Object.freeze({
    badge: "declared" as const,
    source: Object.freeze({
      ref: options.ref,
      locator: options.locator,
      url: null,
      license: null,
      declared_by: options.declaredBy ?? "studio-user",
      declared_at: options.declaredAt ?? null,
    }),
    previousValue: options.previousValue,
  });
}

export function formatDurationSeconds(seconds: number): string {
  if (!Number.isFinite(seconds)) return "0.0";
  return seconds.toFixed(1);
}

export function formatPercent(probability: number): string {
  return `${(probability * 100).toFixed(1)}%`;
}

export function formatProbabilityWithCi(
  pSuccess: number,
  ciLow: number,
  ciHigh: number,
  sampleCount: number,
): string {
  return `p_success ${formatPercent(pSuccess)} [${(ciLow * 100).toFixed(1)}, ${(ciHigh * 100).toFixed(1)}] n = ${sampleCount}`;
}

/** Validate a single segment duration against `SEGMENT_DURATION_BOUNDS_S`. */
export function validateSegmentDuration(
  segmentId: HaloSegmentId,
  durationS: number,
): HaloValidationIssue | null {
  if (typeof durationS !== "number" || !Number.isFinite(durationS)) {
    return Object.freeze({
      segmentId,
      field: "durationS",
      code: "DURATION_NON_FINITE",
      message: `${HALO_SEGMENT_LABELS[segmentId]} 길이는 유한한 숫자(s)여야 합니다.`,
    });
  }
  const bounds = SEGMENT_DURATION_BOUNDS_S[segmentId];
  if (durationS < bounds.minS || durationS > bounds.maxS) {
    return Object.freeze({
      segmentId,
      field: "durationS",
      code: "DURATION_OUT_OF_RANGE",
      message: `${HALO_SEGMENT_LABELS[segmentId]} 길이는 ${bounds.minS.toFixed(1)} s ~ ${bounds.maxS.toFixed(1)} s 사이여야 합니다 (입력: ${durationS} s).`,
    });
  }
  return null;
}

/** Compute proportional segment timings for the fixed 4-segment timeline. */
export function computeSegmentTimings(
  segments: Readonly<Record<HaloSegmentId, HaloSegmentConfig>>,
  cameraPresets: CameraPresets,
): readonly HaloSegmentTiming[] {
  let total = 0;
  for (const id of HALO_SEGMENT_IDS) {
    const dur = segments[id].durationS;
    total += Number.isFinite(dur) && dur > 0 ? dur : 0;
  }

  let cursor = 0;
  const result: HaloSegmentTiming[] = [];
  for (const id of HALO_SEGMENT_IDS) {
    const seg = segments[id];
    const safeDur = Number.isFinite(seg.durationS) && seg.durationS > 0 ? seg.durationS : 0;
    const preset = cameraPresets.getPreset(seg.cameraPresetId);
    const startS = Math.round(cursor * 1e6) / 1e6;
    const endS = Math.round((cursor + safeDur) * 1e6) / 1e6;
    const widthPercent = total > 0 ? (safeDur / total) * 100 : 25;
    result.push(
      Object.freeze({
        id,
        label: seg.label,
        startS,
        endS,
        durationS: safeDur,
        widthPercent,
        cameraPresetId: seg.cameraPresetId,
        cameraPresetName: preset?.name ?? seg.cameraPresetId,
        cameraPresetKind: preset?.kind ?? "fixed",
      }),
    );
    cursor += safeDur;
  }
  return Object.freeze(result);
}

/** Resolve which segment and local offset correspond to a composite video playhead [s]. */
export function locateSegmentAtPlayhead(
  timings: readonly HaloSegmentTiming[],
  playheadS: number,
): { readonly timing: HaloSegmentTiming; readonly localTimeS: number } {
  const safePlayhead = Number.isFinite(playheadS) && playheadS >= 0 ? playheadS : 0;
  for (let i = 0; i < timings.length; i += 1) {
    const timing = timings[i]!;
    const isLast = i === timings.length - 1;
    if (safePlayhead < timing.endS || isLast) {
      const clampedLocal = Math.max(0, Math.min(timing.durationS, safePlayhead - timing.startS));
      return { timing, localTimeS: clampedLocal };
    }
  }
  const first = timings[0]!;
  return { timing: first, localTimeS: 0 };
}

/**
 * Build the SC-08 7절 end-card attempt count summary (E1 / E2 / E3).
 *
 * - E1: failed attempts exist and all recorded attempts (including failures) are included.
 * - E2: failed attempts exist and at least one is omitted (mandatory locked notice).
 * - E3: no verdict (`verdict.kind !== "valid"`) with recorded attempts.
 */
export function buildEndCardAttemptSummary(
  attempts: readonly HaloRecordedAttempt[],
  selectedAttemptRunIds: readonly string[],
  verdict: HaloVerdictContext,
): HaloEndCardAttemptSummary | null {
  if (attempts.length === 0) return null;
  const selectedSet = new Set(selectedAttemptRunIds);
  const totalRecorded = attempts.length;
  const successCount = attempts.filter((a) => a.outcome === "success").length;
  const failureCount = totalRecorded - successCount;
  const includedAttempts = attempts.filter((a) => selectedSet.has(a.runId));
  const includedInVideo = includedAttempts.length;
  const includedFailures = includedAttempts.filter((a) => a.outcome === "failure").length;
  const hasOmittedFailures = failureCount > 0 && includedFailures < failureCount;

  const variant: "E1" | "E2" | "E3" =
    verdict.kind !== "valid"
      ? "E3"
      : hasOmittedFailures
        ? "E2"
        : "E1";

  const inclusionSuffix =
    includedInVideo === totalRecorded
      ? `영상에 ${includedInVideo}건 모두 있음`
      : `영상에는 ${includedInVideo}건만 있음`;

  const lineText = `기록된 시도 성공 ${successCount} / 전체 ${totalRecorded} · ${inclusionSuffix}`;

  return Object.freeze({
    variant,
    totalRecorded,
    successCount,
    failureCount,
    includedInVideo,
    includedFailures,
    hasOmittedFailures,
    lineText,
    unit: "건",
    badge: "sim",
    locked: true,
    lockReason: HALO_HONESTY_COPY.attemptCountLockedReason,
  });
}

/**
 * Build the deterministic V1-compliant caption list for a given segment.
 *
 * Guarantees (SC-08 4절, design-system.md 5·9절):
 * - Verdict captions (`verdict_reveal`, `end_card`) are ALWAYS `locked: true` with an explicit reason.
 * - Absent verdict produces `"판정 없음: 1회 실행"` with NO probability numbers or empty placeholders.
 * - Invalidated verdict produces `"무효: 다시 판정해야 합니다"` and NEVER displays stale probability numbers prominently.
 * - `FEASIBLE_FOUND` displays `p_success` + 95% CI + `n = ...` + key assumptions + `"실물 검증 없음"`.
 * - `INFEASIBLE_NECESSARY_CONDITION`, `NOT_FOUND_IN_BUDGET`, and `OUT_OF_MODEL` display
 *   `"확률 미산출 · <이유>"` and `"민감도 미산출 · <이유>"` alongside their domain-specific evidence.
 * - Successful attempt scenes display `"표본 중 하나"` (and `"판정 없음: 1회 실행"` when no valid verdict exists).
 * - Failed attempt scenes display J-06 cause label + simulation timestamp (`s`, `sim`).
 */
export function buildSegmentCaptions(options: {
  readonly segmentId: HaloSegmentId;
  readonly projectName: string;
  readonly planetLabel: string;
  readonly questionText: string;
  readonly questionBadge: "default" | "declared";
  readonly verdict: HaloVerdictContext;
  readonly attempts: readonly HaloRecordedAttempt[];
  readonly selectedAttemptRunIds: readonly string[];
  readonly activeAttempt?: HaloRecordedAttempt | null;
}): readonly HaloCaptionLine[] {
  const {
    segmentId,
    projectName,
    planetLabel,
    questionText,
    questionBadge,
    verdict,
    attempts,
    selectedAttemptRunIds,
    activeAttempt,
  } = options;

  const lines: HaloCaptionLine[] = [];

  if (segmentId === "question") {
    lines.push(
      Object.freeze({
        id: "caption-question-main",
        segmentId,
        role: "question",
        text: questionText.trim() || `${projectName} (${planetLabel}): 이 설계는 목표 조건을 충족할까?`,
        editable: true,
        locked: false,
        badge: questionBadge,
      }),
    );
    if (verdict.kind === "none") {
      lines.push(
        Object.freeze({
          id: "caption-question-no-verdict",
          segmentId,
          role: "no_verdict",
          text: HALO_HONESTY_COPY.noVerdict,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
    } else if (verdict.kind === "invalid") {
      lines.push(
        Object.freeze({
          id: "caption-question-invalid-verdict",
          segmentId,
          role: "invalid_verdict",
          text: HALO_HONESTY_COPY.invalidVerdict,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
    }
    return Object.freeze(lines);
  }

  if (segmentId === "attempt") {
    const selectedSet = new Set(selectedAttemptRunIds);
    const chosen =
      activeAttempt ??
      attempts.find((a) => selectedSet.has(a.runId)) ??
      attempts[0] ??
      null;

    if (chosen) {
      if (chosen.outcome === "failure") {
        const causeKind: HaloFailureCauseKind = chosen.failureCause ?? "unclassified";
        const causeLabel = HALO_FAILURE_CAUSE_LABELS[causeKind];
        const markerGlyph = causeKind === "break" ? "✕" : "▲";
        const timeText =
          chosen.failureTimeS !== undefined && Number.isFinite(chosen.failureTimeS)
            ? ` · ${chosen.failureTimeS.toFixed(1)} s`
            : "";
        lines.push(
          Object.freeze({
            id: `caption-attempt-failure-${chosen.runId}`,
            segmentId,
            role: "failure_cause",
            text: `${markerGlyph} ${causeLabel}${timeText}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
            badge: "sim",
            unit: "s",
          }),
        );
      } else {
        lines.push(
          Object.freeze({
            id: `caption-attempt-sample-${chosen.runId}`,
            segmentId,
            role: "sample_label",
            text: HALO_HONESTY_COPY.sampleOfMany,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
      }
    }

    if (verdict.kind === "none") {
      lines.push(
        Object.freeze({
          id: "caption-attempt-no-verdict",
          segmentId,
          role: "no_verdict",
          text: HALO_HONESTY_COPY.noVerdict,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
    } else if (verdict.kind === "invalid") {
      lines.push(
        Object.freeze({
          id: "caption-attempt-invalid-verdict",
          segmentId,
          role: "invalid_verdict",
          text: HALO_HONESTY_COPY.invalidVerdict,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
    }
    return Object.freeze(lines);
  }

  if (segmentId === "verdict_reveal") {
    if (verdict.kind === "none") {
      lines.push(
        Object.freeze({
          id: "caption-verdict-none",
          segmentId,
          role: "no_verdict",
          text: HALO_HONESTY_COPY.noVerdict,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
      lines.push(
        Object.freeze({
          id: "caption-verdict-l3",
          segmentId,
          role: "l3_notice",
          text: `L3 ${HALO_HONESTY_COPY.l3Empty}`,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
      return Object.freeze(lines);
    }

    if (verdict.kind === "invalid") {
      lines.push(
        Object.freeze({
          id: "caption-verdict-invalid",
          segmentId,
          role: "invalid_verdict",
          text: HALO_HONESTY_COPY.invalidVerdict,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
      lines.push(
        Object.freeze({
          id: "caption-verdict-l3",
          segmentId,
          role: "l3_notice",
          text: `L3 ${HALO_HONESTY_COPY.l3Empty}`,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
        }),
      );
      return Object.freeze(lines);
    }

    const isStale = Boolean(verdict.stale);
    switch (verdict.code) {
      case "FEASIBLE_FOUND":
        lines.push(
          Object.freeze({
            id: "caption-verdict-code",
            segmentId,
            role: "verdict_code",
            text: `FEASIBLE_FOUND · ${HALO_HONESTY_COPY.feasibleSummary}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-prob",
            segmentId,
            role: "verdict_probability",
            text: formatProbabilityWithCi(
              verdict.pSuccess,
              verdict.ciLow,
              verdict.ciHigh,
              verdict.sampleCount,
            ),
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
            badge: "sim",
            unit: "%",
            stale: isStale,
          }),
        );
        if (verdict.sensitivityTop) {
          lines.push(
            Object.freeze({
              id: "caption-verdict-sensitivity",
              segmentId,
              role: "verdict_detail",
              text: `민감도 1위: ${verdict.sensitivityTop}`,
              editable: false,
              locked: true,
              lockReason: HALO_HONESTY_COPY.captionLockedReason,
              badge: "sim",
              stale: isStale,
            }),
          );
        }
        break;

      case "INFEASIBLE_NECESSARY_CONDITION":
        lines.push(
          Object.freeze({
            id: "caption-verdict-code",
            segmentId,
            role: "verdict_code",
            text: `INFEASIBLE_NECESSARY_CONDITION · ${HALO_HONESTY_COPY.infeasibleSummary}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-detail",
            segmentId,
            role: "verdict_detail",
            text: `어긴 필요조건: ${verdict.violatedCondition} (여유: ${verdict.marginText})`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
            badge: "sim",
            stale: isStale,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-prob-na",
            segmentId,
            role: "verdict_probability",
            text: `${HALO_HONESTY_COPY.probabilityNotComputed} · ${verdict.probabilityReason}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-sens-na",
            segmentId,
            role: "verdict_detail",
            text: `${HALO_HONESTY_COPY.sensitivityNotComputed} · ${verdict.sensitivityReason}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        break;

      case "NOT_FOUND_IN_BUDGET":
        lines.push(
          Object.freeze({
            id: "caption-verdict-code",
            segmentId,
            role: "verdict_code",
            text: `NOT_FOUND_IN_BUDGET · ${HALO_HONESTY_COPY.notFoundSummary}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-detail",
            segmentId,
            role: "verdict_detail",
            text: `탐색 예산: ${verdict.budgetSummary}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
            badge: "sim",
            stale: isStale,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-prob-na",
            segmentId,
            role: "verdict_probability",
            text: `${HALO_HONESTY_COPY.probabilityNotComputed} · ${verdict.probabilityReason}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-sens-na",
            segmentId,
            role: "verdict_detail",
            text: `${HALO_HONESTY_COPY.sensitivityNotComputed} · ${verdict.sensitivityReason}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        break;

      case "OUT_OF_MODEL":
        lines.push(
          Object.freeze({
            id: "caption-verdict-code",
            segmentId,
            role: "verdict_code",
            text: `OUT_OF_MODEL · ${HALO_HONESTY_COPY.outOfModel}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-detail",
            segmentId,
            role: "verdict_detail",
            text: `모델 밖 현상: ${verdict.phenomenon}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-prob-na",
            segmentId,
            role: "verdict_probability",
            text: `${HALO_HONESTY_COPY.probabilityNotComputed} · ${verdict.probabilityReason}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        lines.push(
          Object.freeze({
            id: "caption-verdict-sens-na",
            segmentId,
            role: "verdict_detail",
            text: `${HALO_HONESTY_COPY.sensitivityNotComputed} · ${verdict.sensitivityReason}`,
            editable: false,
            locked: true,
            lockReason: HALO_HONESTY_COPY.captionLockedReason,
          }),
        );
        break;
    }

    for (const assumption of verdict.keyAssumptions) {
      const unitSuffix = assumption.unit ? ` ${assumption.unit}` : "";
      lines.push(
        Object.freeze({
          id: `caption-assumption-${assumption.id}`,
          segmentId,
          role: "assumption",
          text: `${assumption.label}: ${assumption.valueText}${unitSuffix}`,
          editable: false,
          locked: true,
          lockReason: HALO_HONESTY_COPY.captionLockedReason,
          badge: assumption.badge,
          badgeModifier: assumption.modifier,
          unit: assumption.unit,
        }),
      );
    }

    lines.push(
      Object.freeze({
        id: "caption-verdict-l3",
        segmentId,
        role: "l3_notice",
        text: `L3 ${HALO_HONESTY_COPY.l3Empty}`,
        editable: false,
        locked: true,
        lockReason: HALO_HONESTY_COPY.captionLockedReason,
      }),
    );

    return Object.freeze(lines);
  }

  // `end_card` (SC-08 7절: 증거 단계 -> 판정 코드 한 줄 (확률 반복 금지) -> 시도 횟수 줄 -> L3 -> 프로젝트·행성 라벨)
  if (verdict.kind === "none") {
    lines.push(
      Object.freeze({
        id: "caption-endcard-no-verdict",
        segmentId,
        role: "no_verdict",
        text: HALO_HONESTY_COPY.noVerdict,
        editable: false,
        locked: true,
        lockReason: HALO_HONESTY_COPY.captionLockedReason,
      }),
    );
  } else if (verdict.kind === "invalid") {
    lines.push(
      Object.freeze({
        id: "caption-endcard-invalid-verdict",
        segmentId,
        role: "invalid_verdict",
        text: HALO_HONESTY_COPY.invalidVerdict,
        editable: false,
        locked: true,
        lockReason: HALO_HONESTY_COPY.captionLockedReason,
      }),
    );
  } else {
    const summaryByCode: Record<HaloVerdictCode, string> = {
      FEASIBLE_FOUND: `FEASIBLE_FOUND · ${HALO_HONESTY_COPY.feasibleSummary}`,
      INFEASIBLE_NECESSARY_CONDITION: `INFEASIBLE_NECESSARY_CONDITION · ${HALO_HONESTY_COPY.infeasibleSummary}`,
      NOT_FOUND_IN_BUDGET: `NOT_FOUND_IN_BUDGET · ${HALO_HONESTY_COPY.notFoundSummary}`,
      OUT_OF_MODEL: `OUT_OF_MODEL · ${HALO_HONESTY_COPY.outOfModel}`,
    };
    lines.push(
      Object.freeze({
        id: "caption-endcard-verdict",
        segmentId,
        role: "verdict_code",
        text: summaryByCode[verdict.code],
        editable: false,
        locked: true,
        lockReason: HALO_HONESTY_COPY.captionLockedReason,
      }),
    );
  }

  const attemptSummary = buildEndCardAttemptSummary(attempts, selectedAttemptRunIds, verdict);
  if (attemptSummary) {
    lines.push(
      Object.freeze({
        id: "caption-endcard-attempts",
        segmentId,
        role: "attempt_count",
        text: attemptSummary.lineText,
        editable: false,
        locked: true,
        lockReason: attemptSummary.lockReason,
        badge: attemptSummary.badge,
        unit: attemptSummary.unit,
      }),
    );
  }

  lines.push(
    Object.freeze({
      id: "caption-endcard-l3",
      segmentId,
      role: "l3_notice",
      text: `L3 ${HALO_HONESTY_COPY.l3Empty}`,
      editable: false,
      locked: true,
      lockReason: HALO_HONESTY_COPY.captionLockedReason,
    }),
  );

  lines.push(
    Object.freeze({
      id: "caption-endcard-meta",
      segmentId,
      role: "project_meta",
      text: `${projectName} · ${planetLabel}`,
      editable: false,
      locked: true,
      lockReason: HALO_HONESTY_COPY.captionLockedReason,
    }),
  );

  return Object.freeze(lines);
}

/**
 * Compute all blocking lock reasons that prevent Halo export (SC-08 S11, S12, S14, S17).
 *
 * Returns an empty array when export is permitted.
 */
export function evaluateHaloExportLocks(state: HaloEditorState): readonly HaloExportLockReason[] {
  const locks: HaloExportLockReason[] = [];

  if (state.attempts.length === 0) {
    locks.push(
      Object.freeze({
        code: "EMPTY_TRAJECTORY",
        title: HALO_HONESTY_COPY.emptyHeading,
        detail: HALO_HONESTY_COPY.emptyDetail,
        actionLabel: HALO_HONESTY_COPY.emptyAction,
      }),
    );
  }

  if (!state.trajectoryAudit.valid) {
    locks.push(
      Object.freeze({
        code: "TRAJECTORY_HASH_MISMATCH",
        title: HALO_HONESTY_COPY.hashMismatchTitle,
        detail: HALO_HONESTY_COPY.hashMismatchDetail,
        actionLabel: "궤적 다시 불러오기",
      }),
    );
  }

  if (state.missingDefinitions.length > 0) {
    locks.push(
      Object.freeze({
        code: "MISSING_DEFINITIONS",
        title: `정의 없음 ${state.missingDefinitions.length}개`,
        detail: "빠진 정의를 다시 연결하거나 지운 뒤에 내보낼 수 있습니다.",
        actionLabel: "다시 연결",
        missingDefinitions: state.missingDefinitions,
      }),
    );
  }

  if (state.unverifiedAssetIds.length > 0) {
    locks.push(
      Object.freeze({
        code: "UNVERIFIED_ASSETS",
        title: `출처를 모르는 가져온 에셋 ${state.unverifiedAssetIds.length}개`,
        detail: "출처와 라이선스가 기록되지 않은 에셋은 Halo 게시·내보내기가 막힙니다.",
        actionLabel: "출처 기록하기",
        unverifiedAssetIds: state.unverifiedAssetIds,
      }),
    );
  }

  if (state.verdict.kind === "invalid" && !state.allowExportWithoutVerdict) {
    locks.push(
      Object.freeze({
        code: "INVALID_VERDICT",
        title: HALO_HONESTY_COPY.invalidVerdict,
        detail: "판정이 무효입니다. 다시 판정하거나 '판정 없음'으로 내보내기를 선택하세요.",
        actionLabel: "판정으로 가기",
      }),
    );
  }

  if (!state.engineOnline) {
    locks.push(
      Object.freeze({
        code: "ENGINE_OFFLINE",
        title: HALO_HONESTY_COPY.engineOfflineChip,
        detail: HALO_HONESTY_COPY.engineOfflineExportReason,
        actionLabel: "다시 연결",
      }),
    );
  }

  if (state.validationIssues.length > 0) {
    locks.push(
      Object.freeze({
        code: "VALIDATION_ERROR",
        title: `구성 검증 오류 ${state.validationIssues.length}건`,
        detail: state.validationIssues[0]!.message,
        actionLabel: "구간 설정 확인",
      }),
    );
  }

  return Object.freeze(locks);
}

/**
 * Stateful Halo composition controller (`H-02a`, Issue #192).
 *
 * Manages the fixed 4-segment structure (`question` → `attempt` → `verdict_reveal` → `end_card`),
 * integrates with H-01a `CameraPresets` for per-segment camera assignment & viewpoint keyframes,
 * enforces V4 read-only trajectory integrity via SHA-256 hashing, and emits deterministic
 * V1-compliant captions and end-card summaries.
 */
export class HaloEditor {
  readonly cameraPresets: CameraPresets;
  private readonly currentPlatform: PlatformTag | null;
  private readonly declaredBy: string;
  private readonly declaredAt: string | null;
  private state: HaloEditorState;

  constructor(options: HaloEditorOptions = {}) {
    this.cameraPresets = options.cameraPresets ?? new CameraPresets();
    this.currentPlatform = options.currentPlatform ?? null;
    this.declaredBy = options.declaredBy ?? "studio-user";
    this.declaredAt = options.declaredAt ?? null;

    const projectName = options.projectName?.trim() || "점프대 시험 1";
    const planet: PlanetId = options.planet ?? "earth";
    const attempts = Object.freeze([...(options.attempts ?? [])]);

    const baselineHashes: Record<string, Sha256Digest> = {};
    for (const attempt of attempts) {
      baselineHashes[attempt.runId] = computeTrajectoryHash(attempt.frames);
    }

    const validRunIds = new Set(attempts.map((a) => a.runId));
    const selectedAttemptRunIds = options.selectedAttemptRunIds
      ? options.selectedAttemptRunIds.filter((id) => validRunIds.has(id))
      : attempts.map((a) => a.runId);

    const segments = this.buildInitialSegments(options.segments);
    const hasCustomQuestion =
      typeof options.questionText === "string" && options.questionText.trim().length > 0;
    const questionText = hasCustomQuestion
      ? options.questionText!.trim()
      : `${projectName}: 이 설계는 목표 조건을 충족할까?`;
    const questionProvenance = hasCustomQuestion
      ? makeDeclaredHaloProvenance({
          ref: "사용자 선언 Halo 질문 문구",
          locator: "segment:question:copy",
          declaredBy: this.declaredBy,
          declaredAt: this.declaredAt,
        })
      : makeDefaultHaloProvenance("segment:question:copy");

    const verdict: HaloVerdictContext = options.verdict ?? { kind: "none" };
    const missingDefinitions = Object.freeze([...(options.missingDefinitions ?? [])]);
    const unverifiedAssetIds = Object.freeze([...(options.unverifiedAssetIds ?? [])]);

    const initialBase: HaloEditorState = {
      projectName,
      planet,
      selectedSegmentId: "question",
      openAccordion: "none",
      questionText,
      questionProvenance,
      segments,
      attempts,
      selectedAttemptRunIds: Object.freeze(selectedAttemptRunIds),
      verdict,
      engineOnline: options.engineOnline ?? true,
      missingDefinitions,
      unverifiedAssetIds,
      allowExportWithoutVerdict: false,
      playing: false,
      playheadS: 0,
      validationIssues: Object.freeze([]),
      baselineTrajectoryHashes: Object.freeze(baselineHashes),
      trajectoryAudit: this.computeTrajectoryAudit(attempts, baselineHashes),
    };

    this.state = Object.freeze({
      ...initialBase,
      validationIssues: this.computeValidationIssues(initialBase),
    });
  }

  /** Return the current immutable editor state snapshot. */
  getState(): HaloEditorState {
    return this.state;
  }

  /** Return the fixed ordered 4 segments with proportional timeline widths and resolved camera info. */
  getSegmentTimings(): readonly HaloSegmentTiming[] {
    return computeSegmentTimings(this.state.segments, this.cameraPresets);
  }

  /** Total duration [s] of all four segments combined. */
  getTotalDurationS(): number {
    let sum = 0;
    for (const id of HALO_SEGMENT_IDS) {
      const d = this.state.segments[id].durationS;
      if (Number.isFinite(d) && d > 0) sum += d;
    }
    return Math.round(sum * 1e6) / 1e6;
  }

  /** Select one of the four fixed segments (`question` | `attempt` | `verdict_reveal` | `end_card`). */
  selectSegment(segmentId: HaloSegmentId): HaloEditorState {
    if (!HALO_SEGMENT_IDS.includes(segmentId)) {
      throw new Error(`Unknown Halo segment id: ${String(segmentId)}`);
    }
    const nextAccordion =
      segmentId !== "attempt" && this.state.openAccordion === "attempts"
        ? "none"
        : this.state.openAccordion;
    const timings = this.getSegmentTimings();
    const targetTiming = timings.find((t) => t.id === segmentId);
    this.state = Object.freeze({
      ...this.state,
      selectedSegmentId: segmentId,
      openAccordion: nextAccordion,
      playheadS: targetTiming ? targetTiming.startS : this.state.playheadS,
    });
    return this.state;
  }

  /** Move segment selection by delta (-1 / +1) for keyboard arrow navigation (SC-08 S18). */
  stepSegment(delta: -1 | 1): HaloEditorState {
    const idx = HALO_SEGMENT_IDS.indexOf(this.state.selectedSegmentId);
    const nextIdx = (idx + delta + HALO_SEGMENT_IDS.length) % HALO_SEGMENT_IDS.length;
    return this.selectSegment(HALO_SEGMENT_IDS[nextIdx]!);
  }

  /**
   * Toggle an accordion section in the right-hand panel.
   * Enforces SC-08 0절 4항: at most one accordion is open at a time.
   */
  toggleAccordion(section: Exclude<HaloAccordionSection, "none">): HaloEditorState {
    if (section === "attempts" && this.state.selectedSegmentId !== "attempt") {
      throw new Error("The 'attempts' accordion is only available when the 'attempt' segment is selected.");
    }
    const next: HaloAccordionSection = this.state.openAccordion === section ? "none" : section;
    this.state = Object.freeze({
      ...this.state,
      openAccordion: next,
    });
    return this.state;
  }

  /** Close any open accordion section (e.g., on Esc key). */
  closeAccordion(): HaloEditorState {
    if (this.state.openAccordion === "none") return this.state;
    this.state = Object.freeze({
      ...this.state,
      openAccordion: "none",
    });
    return this.state;
  }

  /**
   * Update a segment's duration [s].
   *
   * - Validates against `SEGMENT_DURATION_BOUNDS_S` (SC-08 S2).
   * - Transitions V5 provenance badge from `default` to `declared` with `previousValue`.
   * - Never mutates recorded trajectories; re-verifies V4 trajectory hashes.
   */
  setSegmentDuration(segmentId: HaloSegmentId, durationS: number): {
    readonly state: HaloEditorState;
    readonly error: HaloValidationIssue | null;
  } {
    const current = this.state.segments[segmentId];
    const issue = validateSegmentDuration(segmentId, durationS);

    if (issue) {
      const otherIssues = this.state.validationIssues.filter(
        (i) => !(i.segmentId === segmentId && i.field === "durationS"),
      );
      this.state = Object.freeze({
        ...this.state,
        validationIssues: Object.freeze([...otherIssues, issue]),
      });
      return { state: this.state, error: issue };
    }

    const rounded = Math.round(durationS * 10) / 10;
    const isDefaultValue = Math.abs(rounded - DEFAULT_SEGMENT_DURATIONS_S[segmentId]) < 1e-9;
    const nextProvenance = isDefaultValue
      ? makeDefaultHaloProvenance(`segment:${segmentId}:duration`)
      : makeDeclaredHaloProvenance({
          ref: `사용자 선언 ${HALO_SEGMENT_LABELS[segmentId]} 구간 길이 (${rounded.toFixed(1)} s)`,
          locator: `segment:${segmentId}:duration`,
          declaredBy: this.declaredBy,
          declaredAt: this.declaredAt,
          previousValue: current.durationS,
        });

    const nextSegments = Object.freeze({
      ...this.state.segments,
      [segmentId]: Object.freeze({
        ...current,
        durationS: rounded,
        durationProvenance: nextProvenance,
      }),
    });

    const nextBase: HaloEditorState = {
      ...this.state,
      segments: nextSegments,
      trajectoryAudit: this.verifyTrajectories(),
    };
    const totalDur = computeSegmentTimings(nextSegments, this.cameraPresets).reduce(
      (acc, t) => acc + t.durationS,
      0,
    );
    const clampedPlayhead = Math.min(this.state.playheadS, totalDur);
    this.state = Object.freeze({
      ...nextBase,
      playheadS: clampedPlayhead,
      validationIssues: this.computeValidationIssues(nextBase),
    });
    return { state: this.state, error: null };
  }

  /**
   * Assign a camera preset (built-in H-01a preset or custom preset) to a segment.
   *
   * - Validates that `presetId` exists in `this.cameraPresets`.
   * - Updates V5 provenance (`default` vs `declared`).
   * - Never mutates recorded trajectories; re-verifies V4 trajectory hashes.
   */
  setSegmentCameraPreset(segmentId: HaloSegmentId, presetId: string): HaloEditorState {
    const preset = this.cameraPresets.getPreset(presetId);
    if (!preset) {
      throw new Error(`Unknown camera preset id: ${presetId}`);
    }
    const current = this.state.segments[segmentId];
    const isDefault = presetId === DEFAULT_SEGMENT_CAMERA_PRESETS[segmentId];
    const nextProvenance = isDefault
      ? makeDefaultHaloProvenance(`segment:${segmentId}:camera`)
      : makeDeclaredHaloProvenance({
          ref: `사용자 선언 ${HALO_SEGMENT_LABELS[segmentId]} 구간 카메라 (${preset.name})`,
          locator: `segment:${segmentId}:camera`,
          declaredBy: this.declaredBy,
          declaredAt: this.declaredAt,
          previousValue: current.cameraPresetId,
        });

    const nextSegments = Object.freeze({
      ...this.state.segments,
      [segmentId]: Object.freeze({
        ...current,
        cameraPresetId: presetId,
        cameraProvenance: nextProvenance,
      }),
    });

    const nextBase: HaloEditorState = {
      ...this.state,
      segments: nextSegments,
      trajectoryAudit: this.verifyTrajectories(),
    };
    this.state = Object.freeze({
      ...nextBase,
      validationIssues: this.computeValidationIssues(nextBase),
    });
    return this.state;
  }

  /** Edit the question segment caption text (only the question caption is editable; verdict captions are locked). */
  setQuestionText(text: string): HaloEditorState {
    const trimmed = text.trim();
    const nextProvenance = makeDeclaredHaloProvenance({
      ref: "사용자 선언 Halo 질문 문구",
      locator: "segment:question:copy",
      declaredBy: this.declaredBy,
      declaredAt: this.declaredAt,
      previousValue: this.state.questionText,
    });
    this.state = Object.freeze({
      ...this.state,
      questionText: trimmed,
      questionProvenance: nextProvenance,
    });
    return this.state;
  }

  /** Toggle inclusion of a recorded attempt run in the `attempt` (`시도`) segment (SC-08 S3, H-06). */
  toggleAttemptSelection(runId: string): HaloEditorState {
    const exists = this.state.attempts.some((a) => a.runId === runId);
    if (!exists) {
      throw new Error(`Unknown recorded attempt runId: ${runId}`);
    }
    const set = new Set(this.state.selectedAttemptRunIds);
    if (set.has(runId)) {
      set.delete(runId);
    } else {
      set.add(runId);
    }
    const ordered = this.state.attempts
      .map((a) => a.runId)
      .filter((id) => set.has(id));

    const nextBase: HaloEditorState = {
      ...this.state,
      selectedAttemptRunIds: Object.freeze(ordered),
      trajectoryAudit: this.verifyTrajectories(),
    };
    this.state = Object.freeze({
      ...nextBase,
      validationIssues: this.computeValidationIssues(nextBase),
    });
    return this.state;
  }

  /** Add a viewpoint transition keyframe via H-01a `CameraPresets` (SC-08 S9). */
  addCameraKeyframe(input: {
    readonly simTimeS: number;
    readonly presetId: string;
    readonly transitionDurationS?: number;
  }): CameraKeyframe {
    return this.cameraPresets.addKeyframe({
      simTimeS: input.simTimeS,
      presetId: input.presetId,
      transitionDurationS: input.transitionDurationS,
      declaredBy: this.declaredBy,
      declaredAt: this.declaredAt,
    });
  }

  /** Remove a viewpoint transition keyframe by id (SC-08 S9). */
  removeCameraKeyframe(keyframeId: string): boolean {
    return this.cameraPresets.removeKeyframe(keyframeId);
  }

  /** List all viewpoint transition keyframes in ascending simulation time order. */
  listCameraKeyframes(): readonly CameraKeyframe[] {
    return this.cameraPresets.listKeyframes();
  }

  /** List all available camera presets (built-in H-01a + user saved). */
  listCameraPresets(): readonly CameraPreset[] {
    return this.cameraPresets.listPresets();
  }

  /** Toggle preview playback (WCAG 2.2.2: never auto-plays; explicit play/pause). */
  setPlaying(playing: boolean): HaloEditorState {
    this.state = Object.freeze({
      ...this.state,
      playing,
    });
    return this.state;
  }

  /** Scrub preview playhead [s] clamped to `[0, totalDurationS]`. */
  setPlayhead(playheadS: number): HaloEditorState {
    const total = this.getTotalDurationS();
    const clamped = Number.isFinite(playheadS) ? Math.max(0, Math.min(total, playheadS)) : 0;
    const timings = this.getSegmentTimings();
    const located = locateSegmentAtPlayhead(timings, clamped);
    this.state = Object.freeze({
      ...this.state,
      playheadS: clamped,
      selectedSegmentId: located.timing.id,
    });
    return this.state;
  }

  /**
   * Explicitly opt into exporting without a verdict when the prior verdict is invalid (SC-08 S11).
   * When enabled, the effective verdict context becomes `{ kind: "none" }` so the exported video
   * carries `"판정 없음: 1회 실행"` rather than stale invalidated numbers.
   */
  setAllowExportWithoutVerdict(allow: boolean): HaloEditorState {
    this.state = Object.freeze({
      ...this.state,
      allowExportWithoutVerdict: allow,
    });
    return this.state;
  }

  /** Update engine online status (SC-08 S17). Editing of recorded compositions remains allowed offline. */
  setEngineOnline(online: boolean): HaloEditorState {
    this.state = Object.freeze({
      ...this.state,
      engineOnline: online,
    });
    return this.state;
  }

  /** Effective verdict context respecting `allowExportWithoutVerdict` fallback (SC-08 S11). */
  getEffectiveVerdict(): HaloVerdictContext {
    if (this.state.verdict.kind === "invalid" && this.state.allowExportWithoutVerdict) {
      return { kind: "none" };
    }
    return this.state.verdict;
  }

  /**
   * Re-hash all recorded trajectories and compare against baseline hashes (V4 / H-04 invariant).
   * Returns a fresh `HaloTrajectoryAudit` and updates internal state.
   */
  verifyTrajectories(): HaloTrajectoryAudit {
    const audit = this.computeTrajectoryAudit(
      this.state.attempts,
      this.state.baselineTrajectoryHashes,
    );
    this.state = Object.freeze({
      ...this.state,
      trajectoryAudit: audit,
    });
    return audit;
  }

  /** Compute all active export lock reasons (empty array means ready to export). */
  getExportLocks(): readonly HaloExportLockReason[] {
    const audit = this.verifyTrajectories();
    const latestState: HaloEditorState = Object.freeze({
      ...this.state,
      trajectoryAudit: audit,
    });
    this.state = latestState;
    return evaluateHaloExportLocks(latestState);
  }

  /** Return V1-compliant captions for `segmentId` (or currently selected segment). */
  getCaptionsForSegment(
    segmentId: HaloSegmentId = this.state.selectedSegmentId,
    planetLabel?: string,
    activeAttempt?: HaloRecordedAttempt | null,
  ): readonly HaloCaptionLine[] {
    const resolvedPlanetLabel =
      planetLabel ??
      (this.state.planet === "earth"
        ? "지구"
        : this.state.planet === "mars"
          ? "화성"
          : "달");
    return buildSegmentCaptions({
      segmentId,
      projectName: this.state.projectName,
      planetLabel: resolvedPlanetLabel,
      questionText: this.state.questionText,
      questionBadge: this.state.questionProvenance.badge,
      verdict: this.getEffectiveVerdict(),
      attempts: this.state.attempts,
      selectedAttemptRunIds: this.state.selectedAttemptRunIds,
      activeAttempt,
    });
  }

  /** Return the SC-08 7절 end-card attempt count summary (`E1` / `E2` / `E3`), or `null` when no attempts exist. */
  getEndCardAttemptSummary(): HaloEndCardAttemptSummary | null {
    return buildEndCardAttemptSummary(
      this.state.attempts,
      this.state.selectedAttemptRunIds,
      this.getEffectiveVerdict(),
    );
  }

  /**
   * Deterministically evaluate preview state at `playheadS`:
   * resolves active segment, selected attempt, sampled recorded frame (read-only),
   * H-01a camera view, V1 captions, end-card summary, and V4 trajectory audit.
   */
  evaluatePreviewAt(playheadS: number = this.state.playheadS): HaloPreviewEvaluation {
    const audit = this.verifyTrajectories();
    const timings = this.getSegmentTimings();
    const totalDurationS = this.getTotalDurationS();
    const clampedPlayhead = Number.isFinite(playheadS)
      ? Math.max(0, Math.min(totalDurationS, playheadS))
      : 0;
    const { timing, localTimeS } = locateSegmentAtPlayhead(timings, clampedPlayhead);

    const selectedAttempts = this.state.attempts.filter((a) =>
      this.state.selectedAttemptRunIds.includes(a.runId),
    );
    const activeAttempt = this.resolveActiveAttemptForSegment(
      timing.id,
      localTimeS,
      timing.durationS,
      selectedAttempts,
    );
    const sampledFrame = activeAttempt
      ? sampleAttemptFrameReadOnly(activeAttempt.frames, localTimeS, timing.durationS)
      : null;

    let camera: EvaluatedCameraView | null = null;
    if (sampledFrame) {
      const segConfig = this.state.segments[timing.id];
      const evalCtx: CameraEvaluationContext = {
        simTimeS: sampledFrame.sim_time_s,
        frame: sampledFrame,
        viewportAspect: 16 / 9,
      };
      if (timing.id === "attempt" && this.cameraPresets.listKeyframes().length > 0) {
        camera = this.cameraPresets.evaluateAtTime(evalCtx);
      } else {
        this.cameraPresets.selectPreset(segConfig.cameraPresetId);
        camera = this.cameraPresets.evaluateActive(evalCtx);
      }
    }

    const captions = this.getCaptionsForSegment(timing.id, undefined, activeAttempt);
    const endCardSummary = timing.id === "end_card" ? this.getEndCardAttemptSummary() : null;

    return Object.freeze({
      playheadS: clampedPlayhead,
      totalDurationS,
      segmentId: timing.id,
      segmentLocalTimeS: localTimeS,
      segmentDurationS: timing.durationS,
      activeAttempt,
      sampledFrame,
      camera,
      captions,
      endCardSummary,
      trajectoryAudit: audit,
    });
  }

  /** Export a deterministic, serializable composition snapshot (D7: separate from Project JSON). */
  toSnapshot(): HaloCompositionSnapshot {
    const audit = this.verifyTrajectories();
    const hashes: Record<string, Sha256Digest> = {};
    for (const item of audit.attempts) {
      hashes[item.runId] = item.afterHash;
    }
    return Object.freeze({
      schemaVersion: HALO_EDITOR_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      projectName: this.state.projectName,
      planet: this.state.planet,
      questionText: this.state.questionText,
      questionProvenance: this.state.questionProvenance,
      segments: this.state.segments,
      selectedAttemptRunIds: this.state.selectedAttemptRunIds,
      trajectoryHashes: Object.freeze(hashes),
    });
  }

  /** Compute a deterministic SHA-256 digest of the current composition snapshot. */
  computeCompositionHash(): Sha256Digest {
    return hashJson(this.toSnapshot());
  }

  private buildInitialSegments(
    overrides?: HaloEditorOptions["segments"],
  ): Readonly<Record<HaloSegmentId, HaloSegmentConfig>> {
    const map = {} as Record<HaloSegmentId, HaloSegmentConfig>;
    for (const id of HALO_SEGMENT_IDS) {
      const ov = overrides?.[id];
      const defaultDur = DEFAULT_SEGMENT_DURATIONS_S[id];
      const durationS = ov?.durationS ?? defaultDur;
      const defaultCam = DEFAULT_SEGMENT_CAMERA_PRESETS[id];
      const cameraPresetId = ov?.cameraPresetId ?? defaultCam;

      const durationProvenance =
        ov?.durationProvenance ??
        (Math.abs(durationS - defaultDur) < 1e-9
          ? makeDefaultHaloProvenance(`segment:${id}:duration`)
          : makeDeclaredHaloProvenance({
              ref: `사용자 선언 ${HALO_SEGMENT_LABELS[id]} 구간 길이 (${durationS.toFixed(1)} s)`,
              locator: `segment:${id}:duration`,
              declaredBy: this.declaredBy,
              declaredAt: this.declaredAt,
            }));

      const cameraProvenance =
        ov?.cameraProvenance ??
        (cameraPresetId === defaultCam
          ? makeDefaultHaloProvenance(`segment:${id}:camera`)
          : makeDeclaredHaloProvenance({
              ref: `사용자 선언 ${HALO_SEGMENT_LABELS[id]} 구간 카메라 (${cameraPresetId})`,
              locator: `segment:${id}:camera`,
              declaredBy: this.declaredBy,
              declaredAt: this.declaredAt,
            }));

      map[id] = Object.freeze({
        id,
        label: HALO_SEGMENT_LABELS[id],
        durationS,
        durationProvenance,
        cameraPresetId,
        cameraProvenance,
      });
    }
    return Object.freeze(map);
  }

  private computeValidationIssues(state: HaloEditorState): readonly HaloValidationIssue[] {
    const issues: HaloValidationIssue[] = [];
    for (const id of HALO_SEGMENT_IDS) {
      const seg = state.segments[id];
      const durIssue = validateSegmentDuration(id, seg.durationS);
      if (durIssue) issues.push(durIssue);
      if (!this.cameraPresets.getPreset(seg.cameraPresetId)) {
        issues.push(
          Object.freeze({
            segmentId: id,
            field: "cameraPresetId",
            code: "UNKNOWN_CAMERA_PRESET",
            message: `${seg.label} 구간의 카메라 프리셋(${seg.cameraPresetId})을 찾을 수 없습니다.`,
          }),
        );
      }
    }
    if (state.attempts.length > 0 && state.selectedAttemptRunIds.length === 0) {
      issues.push(
        Object.freeze({
          segmentId: "attempt",
          field: "attempts",
          code: "NO_ATTEMPTS_SELECTED",
          message: "시도 구간에 포함할 기록된 실행을 하나 이상 선택해야 합니다.",
        }),
      );
    }
    return Object.freeze(issues);
  }

  private computeTrajectoryAudit(
    attempts: readonly HaloRecordedAttempt[],
    baselineHashes: Readonly<Record<string, Sha256Digest>>,
  ): HaloTrajectoryAudit {
    const attemptReports: HaloAttemptIntegrity[] = [];
    const mismatchedRunIds: string[] = [];

    for (const attempt of attempts) {
      const baseline = baselineHashes[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
      const report = auditTrajectoryIntegrity(baseline, attempt.frames, {
        expectedEvidence: attempt.expectedEvidence ?? null,
        currentPlatform: this.currentPlatform,
      });
      attemptReports.push(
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
      attemptReports.map((a) => ({
        runId: a.runId,
        beforeHash: a.beforeHash,
        afterHash: a.afterHash,
      })),
    );

    return Object.freeze({
      valid,
      checkedAtHash,
      attempts: Object.freeze(attemptReports),
      notice: valid ? HALO_HONESTY_COPY.trajectoryHashMatch : HALO_HONESTY_COPY.hashMismatchTitle,
      detail: valid ? null : HALO_HONESTY_COPY.hashMismatchDetail,
      mismatchedRunIds: Object.freeze(mismatchedRunIds),
    });
  }

  private resolveActiveAttemptForSegment(
    segmentId: HaloSegmentId,
    localTimeS: number,
    segmentDurationS: number,
    selectedAttempts: readonly HaloRecordedAttempt[],
  ): HaloRecordedAttempt | null {
    if (selectedAttempts.length === 0) {
      return this.state.attempts[0] ?? null;
    }
    if (segmentId === "attempt" && selectedAttempts.length > 1 && segmentDurationS > 0) {
      const slotDur = segmentDurationS / selectedAttempts.length;
      const idx = Math.min(
        selectedAttempts.length - 1,
        Math.max(0, Math.floor(localTimeS / slotDur)),
      );
      return selectedAttempts[idx]!;
    }
    return selectedAttempts[selectedAttempts.length - 1]!;
  }
}

/**
 * Pure read-only lookup of the recorded frame corresponding to a segment local timestamp.
 * Never mutates `frames` or extrapolates past recorded bounds (V4).
 */
function sampleAttemptFrameReadOnly(
  frames: readonly Frame[],
  localTimeS: number,
  segmentDurationS: number,
): Frame | null {
  if (frames.length === 0) return null;
  if (frames.length === 1 || segmentDurationS <= 0) return frames[0]!;
  const ratio = Math.max(0, Math.min(1, localTimeS / segmentDurationS));
  const index = Math.min(frames.length - 1, Math.floor(ratio * (frames.length - 1)));
  return frames[index]!;
}
