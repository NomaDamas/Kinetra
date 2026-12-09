import type { Assumption, Badge, Frame, PlatformTag, TrajectoryEvidence } from "@kinetra/schemas";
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
  buildSegmentCaptions,
  computeSegmentTimings,
  DEFAULT_SEGMENT_DURATIONS_S,
  FORBIDDEN_HALO_HONESTY_PHRASES,
  formatPercent,
  formatProbabilityWithCi,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  type HaloCaptionLine,
  type HaloEndCardAttemptSummary,
  type HaloFailureCauseKind,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloSegmentTiming,
  type HaloTrajectoryAudit,
  type HaloVerdictCode,
  type HaloVerdictContext,
} from "./editor/contract.ts";
import {
  CORE_MODEL_EXCLUSIONS,
  FLUID_MODEL_EXCLUSIONS,
  FORBIDDEN_NON_INFEASIBLE_PHRASES,
  FORBIDDEN_PREVIEW_VERDICT_TERMS,
  FORBIDDEN_VERDICT_CARD_PHRASES,
  GRAVITY_GRADIENT_EXCLUSION,
  MIN_VERDICT_SAMPLES,
  VERDICT_CARD_COPY,
  VERDICT_STATUS_DESCRIPTORS,
  type OutOfModelExclusionItem,
  type VerdictAssumptionSummaryRow,
  type VerdictCardViewModel,
} from "../verdict/card.ts";

/**
 * H-02b Automatic Verdict & Assumption Caption Insertion (`apps/studio/src/halo/captions.ts`, Issue #193).
 *
 * Generates deterministic, non-disableable V1/V4-compliant captions for all four fixed Halo segments
 * (`question` → `attempt` → `verdict_reveal` → `end_card`), bridges J-04a `VerdictCardViewModel` and
 * `@kinetra/schemas` `Assumption[]` into ranked key assumptions, formats SRT/WebVTT subtitle tracks,
 * enforces text length / line bounds, audits forbidden V1 phrasing, and verifies read-only V4
 * trajectory integrity (SHA-256) before and after caption generation.
 *
 * Core invariants:
 * - **V1 (정직한 판정)**:
 *   - `p_success`, 95% Wilson CI, sample count `n`, key assumptions, and L3 `"실물 검증 없음"` are
 *     always inserted automatically and CANNOT be disabled (`locked: true`, `disableable: false`).
 *   - When no verdict exists (`kind === "none"`), `"판정 없음: 1회 실행"` is embedded in every
 *     verdict-bearing position (`question`, `attempt`, `verdict_reveal`, `end_card`) with ZERO
 *     fabricated probability numbers, `0%`, or blank placeholders.
 *   - When a verdict is invalidated (`kind === "invalid"`), `"무효: 다시 판정해야 합니다"` is shown
 *     and stale probabilities are never promoted into captions.
 *   - Every successful attempt scene carries `"표본 중 하나"` (regardless of whether a verdict exists).
 *   - Failed attempt scenes carry J-06 failure cause + simulation timestamp (`s`, `sim`).
 *   - Non-`FEASIBLE_FOUND` verdicts (`INFEASIBLE_NECESSARY_CONDITION`, `NOT_FOUND_IN_BUDGET`,
 *     `OUT_OF_MODEL`) explicitly state `"확률 미산출 · <이유>"` and `"민감도 미산출 · <이유>"`.
 * - **V4 (보여줄 수 있는 결과)**:
 *   - Strictly read-only over recorded `Frame[]` trajectories. Every generation pass records a
 *     baseline SHA-256 trajectory hash before caption generation and audits it again afterward via
 *     `auditTrajectoryIntegrity`.
 * - **V5 (깨끗한 출처)**:
 *   - Every numeric caption carries its SI unit and V5 provenance badge (`sim`, `cite`, `default`,
 *     `declared`, `estimate`, plus modifiers such as `카탈로그 밖`).
 *   - Zero hardcoded planet gravity or liquid density literals anywhere in this module.
 */

export const HALO_CAPTION_SCHEMA_VERSION = 1 as const;

/** Default caption text bounds (H-02b readability & broadcast/subtitle safety limits). */
export interface HaloCaptionTextBounds {
  /** Maximum characters per individual caption line (inclusive). */
  readonly maxLineChars: number;
  /** Maximum characters across a single subtitle cue payload (inclusive). */
  readonly maxCueChars: number;
  /** Maximum lines stacked inside a single subtitle cue (inclusive). */
  readonly maxLinesPerCue: number;
  /** Minimum display duration [s] for any generated cue (inclusive). */
  readonly minCueDurationS: number;
  /** Maximum number of key assumptions inserted into `verdict_reveal` (SC-08 4절: 2~3 lines). */
  readonly maxKeyAssumptions: number;
  /** Minimum number of key assumptions requested when available (SC-08 4절). */
  readonly minKeyAssumptions: number;
}

export const DEFAULT_HALO_CAPTION_TEXT_BOUNDS: Readonly<HaloCaptionTextBounds> = Object.freeze({
  maxLineChars: 84,
  maxCueChars: 420,
  maxLinesPerCue: 8,
  minCueDurationS: 0.5,
  maxKeyAssumptions: 3,
  minKeyAssumptions: 2,
});

/** Hard upper/lower guardrails for caller-supplied text bounds. */
export const HALO_CAPTION_BOUNDS_LIMITS = Object.freeze({
  minLineCharsFloor: 24,
  maxLineCharsCeiling: 160,
  minCueCharsFloor: 64,
  maxCueCharsCeiling: 960,
  minLinesPerCueFloor: 2,
  maxLinesPerCueCeiling: 12,
  minCueDurationFloorS: 0.1,
  maxKeyAssumptionsFloor: 1,
  maxKeyAssumptionsCeiling: 6,
} as const);

/** Canonical H-02b V1/V4 honesty labels (re-exported & extended from H-02a & J-04a). */
export const HALO_CAPTION_HONESTY_LABELS = Object.freeze({
  noVerdict: HALO_HONESTY_COPY.noVerdict,
  l1Phrase: HALO_HONESTY_COPY.l1Phrase,
  l1NarrowPhrase: HALO_HONESTY_COPY.l1NarrowPhrase,
  sampleOfMany: HALO_HONESTY_COPY.sampleOfMany,
  l3Empty: HALO_HONESTY_COPY.l3Empty,
  l3Line: `L3 ${HALO_HONESTY_COPY.l3Empty}`,
  invalidVerdict: HALO_HONESTY_COPY.invalidVerdict,
  outOfModel: HALO_HONESTY_COPY.outOfModel,
  infeasibleSummary: HALO_HONESTY_COPY.infeasibleSummary,
  notFoundSummary: HALO_HONESTY_COPY.notFoundSummary,
  feasibleSummary: HALO_HONESTY_COPY.feasibleSummary,
  probabilityNotComputed: HALO_HONESTY_COPY.probabilityNotComputed,
  sensitivityNotComputed: HALO_HONESTY_COPY.sensitivityNotComputed,
  captionLockedReason: HALO_HONESTY_COPY.captionLockedReason,
  attemptCountLockedReason: HALO_HONESTY_COPY.attemptCountLockedReason,
  trajectoryHashMatch: FRAME_CAPTURE_V4_NOTICE,
  hashMismatchTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  hashMismatchDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  unseenHeading: VERDICT_CARD_COPY.unseenHeading,
  wilsonCiNotice: VERDICT_CARD_COPY.wilsonCiHonestyNotice,
  platformNotice: VERDICT_CARD_COPY.platformHonestyNotice,
  cannotDisableNotice: "판정·가정 자막은 자동으로 삽입되며 끌 수 없습니다",
  sampleHonestyNotice: "성공 장면은 여러 표본 중 하나입니다",
} as const);

/** Complete set of forbidden V1 overclaiming phrases across Halo captions. */
export const HALO_CAPTION_FORBIDDEN_PHRASES: readonly string[] = Object.freeze(
  Array.from(
    new Set([
      ...FORBIDDEN_HALO_HONESTY_PHRASES,
      ...FORBIDDEN_VERDICT_CARD_PHRASES,
    ]),
  ),
);

/** V5 badge Korean display labels used when rendering caption assumption provenance. */
export const HALO_CAPTION_BADGE_LABELS: Readonly<Record<Badge, string>> = Object.freeze({
  sim: "시뮬",
  cite: "인용",
  default: "기본값",
  declared: "사용자 선언",
  estimate: "추정",
});

/** Priority order for selecting key assumptions when more than `maxKeyAssumptions` exist (SC-08 4절, H-02b). */
const ASSUMPTION_BADGE_PRIORITY: Readonly<Record<Badge, number>> = Object.freeze({
  declared: 50,
  estimate: 40,
  default: 30,
  cite: 20,
  sim: 10,
});

/** Confidence risk priority (lower confidence assumptions are more critical to disclose in captions). */
const ASSUMPTION_CONFIDENCE_PRIORITY: Readonly<Record<"low" | "med" | "high", number>> =
  Object.freeze({
    low: 25,
    med: 12,
    high: 0,
  });

/** Candidate assumption input with optional sensitivity rank or confidence metadata for H-02b key selection. */
export interface HaloAssumptionCandidate extends HaloKeyAssumption {
  /** Optional sensitivity rank (1 = top verdict-flipping assumption). */
  readonly sensitivityRank?: number;
  /** Optional confidence level from schema `Assumption.confidence`. */
  readonly confidence?: "low" | "med" | "high";
  /** True when the user modified this assumption from its default/catalog value. */
  readonly changed?: boolean;
  /** True when value exceeds catalog ratings (e.g., `카탈로그 밖`). */
  readonly outOfCatalog?: boolean;
}

/** One generated caption entry with explicit non-disableable metadata and text-bound status. */
export interface HaloGeneratedCaptionLine extends HaloCaptionLine {
  /** Mandatory honesty captions can never be disabled by user toggles (V1). */
  readonly disableable: boolean;
  /** True when the original line exceeded `maxLineChars` and was deterministically bounded. */
  readonly truncated: boolean;
  /** Original character length prior to bounding. */
  readonly originalLength: number;
  /** Provenance label formatted in Korean when `badge` is present (e.g. `카탈로그 밖 · 사용자 선언`). */
  readonly badgeLabel?: string;
}

/** Timed subtitle cue spanning `[startS, endS]` for a segment or sub-slot (e.g., per recorded attempt). */
export interface HaloTimedCaptionCue {
  readonly cueId: string;
  readonly index: number;
  readonly segmentId: HaloSegmentId;
  readonly segmentLabel: string;
  readonly startS: number;
  readonly endS: number;
  readonly durationS: number;
  readonly attemptRunId: string | null;
  readonly attemptOutcome: "success" | "failure" | null;
  readonly lines: readonly HaloGeneratedCaptionLine[];
  /** Bounded multi-line caption text ready for overlay or subtitle burn-in. */
  readonly text: string;
  /** True if any line inside this cue is mandatory and non-disableable (V1). */
  readonly locked: boolean;
  /** Explicit lock reason when `locked === true`. */
  readonly lockReason: string | null;
  /** True if cue text was clamped to fit `maxLineChars` / `maxCueChars` / `maxLinesPerCue`. */
  readonly truncated: boolean;
}

/** Per-segment caption group matching the fixed 4-segment Halo structure. */
export interface HaloSegmentCaptionGroup {
  readonly segmentId: HaloSegmentId;
  readonly segmentLabel: string;
  readonly startS: number;
  readonly endS: number;
  readonly durationS: number;
  readonly lines: readonly HaloGeneratedCaptionLine[];
  readonly cues: readonly HaloTimedCaptionCue[];
  readonly mandatoryCount: number;
  readonly editableCount: number;
}

/** V1 honesty & text-bound compliance report over a generated caption track. */
export interface HaloCaptionAuditReport {
  readonly valid: boolean;
  readonly hasVerdict: boolean;
  readonly verdictKind: HaloVerdictContext["kind"];
  readonly verdictCode: HaloVerdictCode | null;
  readonly forbiddenPhraseMatches: readonly string[];
  readonly violations: readonly string[];
  readonly mandatoryLinesLocked: boolean;
  readonly boundsSatisfied: boolean;
  readonly v4TrajectoryValid: boolean;
  readonly hasSampleOfManyOnSuccess: boolean;
  readonly hasNoVerdictNoticeWhenAbsent: boolean;
  readonly hasProbabilityAndCiWhenFeasible: boolean;
  readonly hasKeyAssumptionsWhenVerdictPresent: boolean;
  readonly hasL3Notice: boolean;
}

/** Full deterministic caption track generated by `HaloCaptionGenerator`. */
export interface HaloCaptionTrack {
  readonly schemaVersion: typeof HALO_CAPTION_SCHEMA_VERSION;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly planetLabel: string;
  readonly totalDurationS: number;
  readonly verdict: HaloVerdictContext;
  readonly evidenceLevel: "L1" | "L2" | "none";
  readonly selectedKeyAssumptions: readonly HaloKeyAssumption[];
  readonly unseenExclusions: readonly OutOfModelExclusionItem[];
  readonly segments: readonly HaloSegmentCaptionGroup[];
  readonly cues: readonly HaloTimedCaptionCue[];
  readonly endCardSummary: HaloEndCardAttemptSummary | null;
  readonly textBounds: HaloCaptionTextBounds;
  readonly trajectoryAudit: HaloTrajectoryAudit;
  readonly audit: HaloCaptionAuditReport;
  readonly contentHash: Sha256Digest;
}

/** Input options for `HaloCaptionGenerator.generate(...)`. */
export interface HaloCaptionGenerationInput {
  readonly projectName?: string;
  readonly planet?: PlanetId;
  readonly questionText?: string;
  readonly questionBadge?: "default" | "declared";
  readonly segmentDurationsS?: Partial<Record<HaloSegmentId, number>>;
  readonly segmentTimings?: readonly HaloSegmentTiming[];
  readonly verdict?: HaloVerdictContext;
  readonly attempts?: readonly HaloRecordedAttempt[];
  readonly selectedAttemptRunIds?: readonly string[];
  /** Additional assumption candidates (e.g., from J-04a `VerdictCardViewModel` or schema `Assumption[]`). */
  readonly assumptionCandidates?: readonly HaloAssumptionCandidate[];
  /** Optional sensitivity rank keys (ordered 1st, 2nd, ...) used to prioritize key assumptions. */
  readonly sensitivityRankedKeys?: readonly string[];
  /** Include FL-04b water/fluid exclusions in `unseenExclusions` when water bodies exist. */
  readonly hasWaterBodies?: boolean;
  /** Optional explicit text-bounds overrides (clamped to `HALO_CAPTION_BOUNDS_LIMITS`). */
  readonly textBounds?: Partial<HaloCaptionTextBounds>;
  /** Optional platform tag for H2 trajectory evidence comparison during V4 integrity auditing. */
  readonly currentPlatform?: PlatformTag | null;
  /** Optional baseline trajectory hashes captured prior to editing (H-04 / V4). */
  readonly baselineTrajectoryHashes?: Readonly<Record<string, Sha256Digest>>;
}

/** Options to construct a `HaloCaptionGenerator`. */
export interface HaloCaptionGeneratorOptions {
  readonly textBounds?: Partial<HaloCaptionTextBounds>;
  readonly currentPlatform?: PlatformTag | null;
}

/** Error thrown if a caller attempts to disable or strip mandatory V1 captions. */
export class MandatoryCaptionError extends Error {
  readonly captionId: string;
  readonly lockReason: string;

  constructor(captionId: string, lockReason: string = HALO_CAPTION_HONESTY_LABELS.captionLockedReason) {
    super(`필수 판정·가정 자막(${captionId})은 끌 수 없습니다: ${lockReason}`);
    this.name = "MandatoryCaptionError";
    this.captionId = captionId;
    this.lockReason = lockReason;
  }
}

/** Clamp and validate caption text bounds against `HALO_CAPTION_BOUNDS_LIMITS`. */
export function resolveCaptionTextBounds(
  overrides?: Partial<HaloCaptionTextBounds>,
): HaloCaptionTextBounds {
  const base = DEFAULT_HALO_CAPTION_TEXT_BOUNDS;
  const clampInt = (val: number | undefined, fallback: number, min: number, max: number): number => {
    if (val === undefined || !Number.isFinite(val)) return fallback;
    return Math.max(min, Math.min(max, Math.floor(val)));
  };
  const maxLineChars = clampInt(
    overrides?.maxLineChars,
    base.maxLineChars,
    HALO_CAPTION_BOUNDS_LIMITS.minLineCharsFloor,
    HALO_CAPTION_BOUNDS_LIMITS.maxLineCharsCeiling,
  );
  const maxCueChars = Math.max(
    maxLineChars,
    clampInt(
      overrides?.maxCueChars,
      base.maxCueChars,
      HALO_CAPTION_BOUNDS_LIMITS.minCueCharsFloor,
      HALO_CAPTION_BOUNDS_LIMITS.maxCueCharsCeiling,
    ),
  );
  const maxLinesPerCue = clampInt(
    overrides?.maxLinesPerCue,
    base.maxLinesPerCue,
    HALO_CAPTION_BOUNDS_LIMITS.minLinesPerCueFloor,
    HALO_CAPTION_BOUNDS_LIMITS.maxLinesPerCueCeiling,
  );
  const minCueDurationS =
    overrides?.minCueDurationS !== undefined && Number.isFinite(overrides.minCueDurationS)
      ? Math.max(HALO_CAPTION_BOUNDS_LIMITS.minCueDurationFloorS, overrides.minCueDurationS)
      : base.minCueDurationS;
  const maxKeyAssumptions = clampInt(
    overrides?.maxKeyAssumptions,
    base.maxKeyAssumptions,
    HALO_CAPTION_BOUNDS_LIMITS.maxKeyAssumptionsFloor,
    HALO_CAPTION_BOUNDS_LIMITS.maxKeyAssumptionsCeiling,
  );
  const minKeyAssumptions = Math.min(
    maxKeyAssumptions,
    clampInt(
      overrides?.minKeyAssumptions,
      base.minKeyAssumptions,
      1,
      maxKeyAssumptions,
    ),
  );

  return Object.freeze({
    maxLineChars,
    maxCueChars,
    maxLinesPerCue,
    minCueDurationS,
    maxKeyAssumptions,
    minKeyAssumptions,
  });
}

/** Format a V5 provenance badge (+ optional modifier) in Korean (`카탈로그 밖 · 사용자 선언`). */
export function formatCaptionBadgeLabel(badge?: Badge, modifier?: string): string | undefined {
  if (!badge) return undefined;
  const base = HALO_CAPTION_BADGE_LABELS[badge];
  const trimmedModifier = modifier?.trim();
  return trimmedModifier ? `${trimmedModifier} · ${base}` : base;
}

/**
 * Deterministically clamp a single caption line to `maxLineChars` without splitting surrogate pairs
 * or leaving trailing whitespace. Preserves full text when already within bounds.
 */
export function clampCaptionLineText(
  rawText: string,
  maxLineChars: number,
): { readonly text: string; readonly truncated: boolean; readonly originalLength: number } {
  const normalized = rawText.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  const originalLength = chars.length;
  if (originalLength <= maxLineChars) {
    return { text: normalized, truncated: false, originalLength };
  }
  const budget = Math.max(1, maxLineChars - 1);
  const sliced = chars.slice(0, budget).join("").trimEnd();
  return {
    text: `${sliced}…`,
    truncated: true,
    originalLength,
  };
}

/**
 * Convert `@kinetra/schemas` `Assumption[]` into `HaloAssumptionCandidate[]` for key-assumption selection.
 */
export function assumptionsFromSchema(
  assumptions: readonly Assumption[],
): readonly HaloAssumptionCandidate[] {
  return Object.freeze(
    assumptions.map((a) => {
      const valueText = Number.isFinite(a.value.value)
        ? String(Number(a.value.value.toPrecision(6)))
        : String(a.value.value);
      const unit = a.value.unit === "1" ? undefined : a.value.unit;
      return Object.freeze({
        id: a.key,
        label: a.label,
        valueText,
        unit,
        badge: a.value.badge,
        confidence: a.confidence,
      });
    }),
  );
}

/**
 * Convert J-04a `VerdictAssumptionSummaryRow[]` into `HaloAssumptionCandidate[]`.
 */
export function assumptionsFromVerdictCardRows(
  rows: readonly VerdictAssumptionSummaryRow[],
): readonly HaloAssumptionCandidate[] {
  return Object.freeze(
    rows.map((row) =>
      Object.freeze({
        id: row.key,
        label: row.label,
        valueText: row.valueText,
        unit: row.unit === "1" || row.unit === "" ? undefined : row.unit,
        badge: row.badge,
        modifier: row.badgeModifier,
        confidence: row.confidence,
        changed: row.changed,
        outOfCatalog: Boolean(row.badgeModifier?.includes("카탈로그 밖")),
      }),
    ),
  );
}

/**
 * Select the top key assumptions for Halo verdict captions (SC-08 4절 / H-02b selection rule).
 *
 * Deterministic ranking rules (highest priority first):
 * 1. Explicit sensitivity rank (`sensitivityRank` or position in `sensitivityRankedKeys`) —
 *    assumptions that most strongly flip the verdict strictly precede unranked entries.
 * 2. Out-of-catalog or user-changed assumptions (`outOfCatalog`, `changed`).
 * 3. V5 provenance risk weight (`declared` > `estimate` > `default` > `cite` > `sim`).
 * 4. Lower confidence (`low` > `med` > `high`).
 * 5. Stable original input order tie-breaker.
 */
export function selectKeyAssumptions(
  candidates: readonly HaloAssumptionCandidate[],
  options: {
    readonly maxCount?: number;
    readonly sensitivityRankedKeys?: readonly string[];
  } = {},
): readonly HaloKeyAssumption[] {
  const maxCount = Math.max(
    HALO_CAPTION_BOUNDS_LIMITS.maxKeyAssumptionsFloor,
    Math.min(
      HALO_CAPTION_BOUNDS_LIMITS.maxKeyAssumptionsCeiling,
      options.maxCount ?? DEFAULT_HALO_CAPTION_TEXT_BOUNDS.maxKeyAssumptions,
    ),
  );
  if (candidates.length === 0) return Object.freeze([]);

  const rankByKey = new Map<string, number>();
  if (options.sensitivityRankedKeys) {
    options.sensitivityRankedKeys.forEach((key, idx) => {
      if (!rankByKey.has(key)) rankByKey.set(key, idx + 1);
    });
  }

  // Deduplicate by id while preserving first entry
  const deduped: HaloAssumptionCandidate[] = [];
  const seen = new Set<string>();
  for (const item of candidates) {
    if (!item.id || seen.has(item.id)) continue;
    seen.add(item.id);
    deduped.push(item);
  }

  const scored = deduped.map((item, originalIndex) => {
    const rawSensRank = item.sensitivityRank ?? rankByKey.get(item.id);
    const sensRank =
      rawSensRank !== undefined && Number.isFinite(rawSensRank) && rawSensRank > 0
        ? rawSensRank
        : Number.POSITIVE_INFINITY;
    const outOfCatalogScore =
      item.outOfCatalog || item.modifier?.includes("카탈로그 밖") ? 60 : 0;
    const changedScore = item.changed ? 35 : 0;
    const badgeScore = ASSUMPTION_BADGE_PRIORITY[item.badge] ?? 0;
    const confScore = item.confidence ? (ASSUMPTION_CONFIDENCE_PRIORITY[item.confidence] ?? 0) : 0;
    const secondaryScore = outOfCatalogScore + changedScore + badgeScore + confScore;
    return { item, originalIndex, sensRank, secondaryScore };
  });

  scored.sort((a, b) => {
    if (a.sensRank !== b.sensRank) return a.sensRank - b.sensRank;
    if (b.secondaryScore !== a.secondaryScore) return b.secondaryScore - a.secondaryScore;
    return a.originalIndex - b.originalIndex;
  });

  return Object.freeze(
    scored.slice(0, maxCount).map(({ item }) =>
      Object.freeze({
        id: item.id,
        label: item.label,
        valueText: item.valueText,
        unit: item.unit,
        badge: item.badge,
        modifier: item.modifier,
      }),
    ),
  );
}

/**
 * Convert a J-04a `VerdictCardViewModel` into a `HaloVerdictContext` (H-02b ↔ J-04a bridge).
 *
 * Enforces V1 honesty across every card phase:
 * - `l0_precheck`, `l1_preview`, `running`, `error`, `empty` -> `{ kind: "none" }` (never a verdict).
 * - `invalid` -> `{ kind: "invalid", ... }`.
 * - `verdict` -> exact asymmetric `HaloVerdictContext` (`FEASIBLE_FOUND` requires `nSamples >= 2`).
 */
export function verdictContextFromCardViewModel(
  vm: VerdictCardViewModel,
  options: { readonly maxKeyAssumptions?: number } = {},
): HaloVerdictContext {
  if (vm.phase === "invalid") {
    return Object.freeze({
      kind: "invalid" as const,
      previousCode: vm.invalidation?.previousStatus,
      reason: vm.invalidation?.detailKo,
    });
  }

  const status = vm.statusDescriptor?.status;
  if (vm.phase !== "verdict" || !status) {
    return Object.freeze({ kind: "none" as const });
  }

  const sensitivityRankedKeys = vm.sensitivityItems.map((item) => item.key);
  const keyAssumptions = selectKeyAssumptions(
    assumptionsFromVerdictCardRows(vm.assumptions),
    {
      maxCount: options.maxKeyAssumptions ?? DEFAULT_HALO_CAPTION_TEXT_BOUNDS.maxKeyAssumptions,
      sensitivityRankedKeys,
    },
  );
  const computedAt = vm.offline?.lastComputedAtText;
  const stale = vm.isStale;

  if (status === "FEASIBLE_FOUND") {
    const ci = vm.wilsonCi;
    if (!ci || ci.nSamples < MIN_VERDICT_SAMPLES) {
      throw new RangeError(
        `V1 violation: FEASIBLE_FOUND verdict requires Wilson CI and nSamples >= ${MIN_VERDICT_SAMPLES}.`,
      );
    }
    const topItem = vm.sensitivityItems[0];
    const topSens = topItem
      ? `${topItem.label} ${topItem.perturbationText}`.trim()
      : (vm.sensitivityHeadlineText ?? undefined);
    return Object.freeze({
      kind: "valid" as const,
      code: "FEASIBLE_FOUND" as const,
      pSuccess: ci.pSuccess,
      ciLow: ci.ciLow,
      ciHigh: ci.ciHigh,
      sampleCount: ci.nSamples,
      keyAssumptions,
      sensitivityTop: topSens,
      computedAt,
      stale,
    });
  }

  const desc = VERDICT_STATUS_DESCRIPTORS[status];
  const probabilityReason =
    desc.probabilityNotComputedReason ??
    vm.probabilityNotComputedText ??
    "확률을 산출하지 않았습니다";
  const sensitivityReason =
    desc.sensitivityNotComputedReason ??
    vm.sensitivityNotComputedText ??
    "민감도를 산출하지 않았습니다";

  if (status === "INFEASIBLE_NECESSARY_CONDITION") {
    const v = vm.necessaryCondition;
    const violatedCondition = v ? v.summaryKo : "필수 물리 필요조건 미충족";
    const marginText = v
      ? `${v.marginValue} ${v.marginUnit} (필요 ${v.requiredValue} ${v.requiredUnit} / 가능 ${v.availableValue} ${v.availableUnit})`
      : "여유 부족";
    return Object.freeze({
      kind: "valid" as const,
      code: "INFEASIBLE_NECESSARY_CONDITION" as const,
      violatedCondition,
      marginText,
      probabilityReason,
      sensitivityReason,
      keyAssumptions,
      computedAt,
      stale,
    });
  }

  if (status === "NOT_FOUND_IN_BUDGET") {
    const b = vm.searchBudget;
    const budgetSummary = b
      ? `후보 ${b.evaluatedCandidates} / ${b.maxCandidates} ${b.unit ?? "건"}`
      : "탐색 예산 소진";
    return Object.freeze({
      kind: "valid" as const,
      code: "NOT_FOUND_IN_BUDGET" as const,
      budgetSummary,
      probabilityReason,
      sensitivityReason,
      keyAssumptions,
      computedAt,
      stale,
    });
  }

  const oom = vm.outOfModel;
  const phenomenon = oom ? `${oom.titleKo}: ${oom.detailKo}` : "모델 범위 밖 현상";
  return Object.freeze({
    kind: "valid" as const,
    code: "OUT_OF_MODEL" as const,
    phenomenon,
    probabilityReason,
    sensitivityReason,
    keyAssumptions,
    computedAt,
    stale,
  });
}

/** Validate a `HaloVerdictContext` against V1 invariants (e.g., `FEASIBLE_FOUND` sample count & CI bounds). */
export function validateVerdictForCaptions(verdict: HaloVerdictContext): void {
  if (verdict.kind !== "valid") return;
  if (verdict.code === "FEASIBLE_FOUND") {
    if (!Number.isInteger(verdict.sampleCount) || verdict.sampleCount < MIN_VERDICT_SAMPLES) {
      throw new RangeError(
        `V1 violation: FEASIBLE_FOUND verdict caption requires sampleCount >= ${MIN_VERDICT_SAMPLES} (got ${verdict.sampleCount}); 1회 실행은 판정이 아닙니다.`,
      );
    }
    if (
      !Number.isFinite(verdict.pSuccess) ||
      !Number.isFinite(verdict.ciLow) ||
      !Number.isFinite(verdict.ciHigh) ||
      verdict.pSuccess < 0 ||
      verdict.pSuccess > 1 ||
      verdict.ciLow < 0 ||
      verdict.ciHigh > 1 ||
      verdict.ciLow > verdict.ciHigh
    ) {
      throw new RangeError(
        `Invalid FEASIBLE_FOUND probability/CI values: p=${verdict.pSuccess}, ci=[${verdict.ciLow}, ${verdict.ciHigh}]`,
      );
    }
  }
}

/** Format a single `HaloCaptionLine` into a bounded `HaloGeneratedCaptionLine` with V5 provenance text. */
function decorateCaptionLine(
  line: HaloCaptionLine,
  bounds: HaloCaptionTextBounds,
): HaloGeneratedCaptionLine {
  const badgeLabel = formatCaptionBadgeLabel(line.badge, line.badgeModifier);
  const needsBadgeInText =
    badgeLabel !== undefined &&
    (line.role === "assumption" || line.role === "verdict_probability" || line.role === "failure_cause") &&
    !line.text.includes(badgeLabel);
  const stalePrefix =
    line.stale && !line.text.includes(HALO_HONESTY_COPY.stalePrefix)
      ? `${HALO_HONESTY_COPY.stalePrefix} · `
      : "";
  const enriched = `${stalePrefix}${line.text}${needsBadgeInText ? ` [${badgeLabel}]` : ""}`;
  const bounded = clampCaptionLineText(enriched, bounds.maxLineChars);
  const disableable = !line.locked && line.editable;

  return Object.freeze({
    ...line,
    text: bounded.text,
    disableable,
    truncated: bounded.truncated,
    originalLength: bounded.originalLength,
    badgeLabel,
  });
}

/** Enforce `maxLinesPerCue` and `maxCueChars` while NEVER dropping mandatory V1 lines (`locked: true`). */
function assembleBoundedCuePayload(
  lines: readonly HaloGeneratedCaptionLine[],
  bounds: HaloCaptionTextBounds,
): { readonly lines: readonly HaloGeneratedCaptionLine[]; readonly text: string; readonly truncated: boolean } {
  let truncated = lines.some((l) => l.truncated);
  let selected: HaloGeneratedCaptionLine[] = [...lines];

  // Respect maxLinesPerCue while preserving all locked V1 lines first.
  if (selected.length > bounds.maxLinesPerCue) {
    const lockedLines = selected.filter((l) => l.locked);
    const editableLines = selected.filter((l) => !l.locked);
    const keepLocked = lockedLines.slice(0, bounds.maxLinesPerCue);
    const remainingSlots = Math.max(0, bounds.maxLinesPerCue - keepLocked.length);
    selected = [...editableLines.slice(0, remainingSlots), ...keepLocked];
    truncated = true;
  }

  let joined = selected.map((l) => l.text).join("\n");
  if (Array.from(joined).length > bounds.maxCueChars && selected.length > 0) {
    truncated = true;
    const perLineBudget = Math.max(
      12,
      Math.floor((bounds.maxCueChars - (selected.length - 1)) / selected.length),
    );
    selected = selected.map((line) => {
      const clamped = clampCaptionLineText(line.text, perLineBudget);
      return Object.freeze({
        ...line,
        text: clamped.text,
        truncated: line.truncated || clamped.truncated,
      });
    });
    joined = selected.map((l) => l.text).join("\n");
    if (Array.from(joined).length > bounds.maxCueChars) {
      const hard = clampCaptionLineText(joined, bounds.maxCueChars);
      joined = hard.text;
    }
  }

  return {
    lines: Object.freeze(selected),
    text: joined,
    truncated,
  };
}

/** Format seconds [s] into SRT timestamp `HH:MM:SS,mmm`. */
export function formatSrtTimestamp(seconds: number): string {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
  const [secStr, fracStr = "000"] = safe.toFixed(3).split(".");
  const totalSec = Number.parseInt(secStr ?? "0", 10);
  const sec = totalSec % 60;
  const totalMin = Math.floor(totalSec / 60);
  const min = totalMin % 60;
  const hrs = Math.floor(totalMin / 60);
  return `${String(hrs).padStart(2, "0")}:${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")},${fracStr.padEnd(3, "0")}`;
}

/** Format seconds [s] into WebVTT timestamp `HH:MM:SS.mmm`. */
export function formatVttTimestamp(seconds: number): string {
  return formatSrtTimestamp(seconds).replace(",", ".");
}

/** Serialize a `HaloCaptionTrack` to standard SubRip (`.srt`) format. */
export function serializeCaptionsToSrt(track: HaloCaptionTrack): string {
  return track.cues
    .map(
      (cue) =>
        `${cue.index}\n${formatSrtTimestamp(cue.startS)} --> ${formatSrtTimestamp(cue.endS)}\n${cue.text}`,
    )
    .join("\n\n");
}

/** Serialize a `HaloCaptionTrack` to standard WebVTT (`.vtt`) format. */
export function serializeCaptionsToVtt(track: HaloCaptionTrack): string {
  const body = track.cues
    .map(
      (cue) =>
        `${cue.cueId}\n${formatVttTimestamp(cue.startS)} --> ${formatVttTimestamp(cue.endS)}\n${cue.text}`,
    )
    .join("\n\n");
  return body ? `WEBVTT\n\n${body}\n` : "WEBVTT\n";
}

/**
 * Audit a generated `HaloCaptionTrack` against V1 honesty rules, forbidden phrases, text bounds,
 * and V4 trajectory integrity.
 */
export function auditHaloCaptionTrack(
  track: Omit<HaloCaptionTrack, "audit" | "contentHash">,
): HaloCaptionAuditReport {
  const violations: string[] = [];
  const forbiddenMatches = new Set<string>();

  const allLines = track.segments.flatMap((s) => s.lines);
  const allText = track.cues.map((c) => c.text).join("\n");

  for (const phrase of HALO_CAPTION_FORBIDDEN_PHRASES) {
    if (allText.includes(phrase)) {
      forbiddenMatches.add(phrase);
    }
  }

  // Non-infeasible verdicts (NOT_FOUND_IN_BUDGET / OUT_OF_MODEL) must never use "불가능" etc.
  if (
    track.verdict.kind === "valid" &&
    (track.verdict.code === "NOT_FOUND_IN_BUDGET" || track.verdict.code === "OUT_OF_MODEL")
  ) {
    for (const phrase of FORBIDDEN_NON_INFEASIBLE_PHRASES) {
      if (allText.includes(phrase)) {
        forbiddenMatches.add(phrase);
      }
    }
  }

  // Absent verdict must never contain verdict terms or fabricated percentages
  if (track.verdict.kind === "none") {
    for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      if (allText.includes(term)) {
        forbiddenMatches.add(term);
      }
    }
    const verdictRevealGroup = track.segments.find((s) => s.segmentId === "verdict_reveal");
    if (verdictRevealGroup && verdictRevealGroup.lines.some((l) => l.text.includes("%"))) {
      violations.push("판정 없음 상태에서 판정 공개 자막에 백분율(%)이 포함되었습니다.");
    }
  }

  if (forbiddenMatches.size > 0) {
    violations.push(`금지 문구가 감지되었습니다: ${Array.from(forbiddenMatches).join(", ")}`);
  }

  // Every non-question mandatory line must be locked & non-disableable
  const nonQuestionLines = allLines.filter((l) => l.role !== "question");
  const mandatoryLinesLocked = nonQuestionLines.every(
    (l) => l.locked && !l.disableable && !l.editable && Boolean(l.lockReason),
  );
  if (!mandatoryLinesLocked) {
    violations.push("필수 판정·가정 자막 중 잠금 해제되거나 끌 수 있는 줄이 있습니다.");
  }

  // Check text bounds across every cue and line
  let boundsSatisfied = true;
  for (const cue of track.cues) {
    if (cue.lines.length > track.textBounds.maxLinesPerCue) {
      boundsSatisfied = false;
      violations.push(`자막 큐(${cue.cueId})의 줄 수가 상한(${track.textBounds.maxLinesPerCue})을 초과했습니다.`);
    }
    if (Array.from(cue.text).length > track.textBounds.maxCueChars) {
      boundsSatisfied = false;
      violations.push(`자막 큐(${cue.cueId})의 글자 수가 상한(${track.textBounds.maxCueChars})을 초과했습니다.`);
    }
    for (const line of cue.lines) {
      if (Array.from(line.text).length > track.textBounds.maxLineChars) {
        boundsSatisfied = false;
        violations.push(`자막 줄(${line.id})의 길이가 상한(${track.textBounds.maxLineChars})을 초과했습니다.`);
      }
    }
  }

  // Check L3 always-visible notice
  const hasL3Notice =
    track.segments.some(
      (s) =>
        s.segmentId === "verdict_reveal" &&
        s.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.l3Empty)),
    ) &&
    track.segments.some(
      (s) =>
        s.segmentId === "end_card" &&
        s.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.l3Empty)),
    );
  if (!hasL3Notice) {
    violations.push('L3 "실물 검증 없음" 자막이 판정 공개 또는 엔드카드에서 누락되었습니다.');
  }

  // Check "판정 없음: 1회 실행" when verdict is absent
  let hasNoVerdictNoticeWhenAbsent = true;
  if (track.verdict.kind === "none") {
    const revealHas = track.segments
      .find((s) => s.segmentId === "verdict_reveal")
      ?.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.noVerdict));
    const endHas = track.segments
      .find((s) => s.segmentId === "end_card")
      ?.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.noVerdict));
    hasNoVerdictNoticeWhenAbsent = Boolean(revealHas && endHas);
    if (!hasNoVerdictNoticeWhenAbsent) {
      violations.push('판정 없음 상태에서 "판정 없음: 1회 실행" 자막이 누락되었습니다.');
    }
  }

  // Check "표본 중 하나" on every successful attempt cue
  const successCues = track.cues.filter(
    (c) => c.segmentId === "attempt" && c.attemptOutcome === "success",
  );
  const hasSampleOfManyOnSuccess = successCues.every((c) =>
    c.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.sampleOfMany)),
  );
  if (!hasSampleOfManyOnSuccess) {
    violations.push('성공 장면 자막에 "표본 중 하나" 표시가 누락되었습니다.');
  }

  // Check p_success + CI when FEASIBLE_FOUND
  let hasProbabilityAndCiWhenFeasible = true;
  if (track.verdict.kind === "valid" && track.verdict.code === "FEASIBLE_FOUND") {
    const feasibleVerdict = track.verdict;
    const revealLines =
      track.segments.find((s) => s.segmentId === "verdict_reveal")?.lines ?? [];
    const expectedProb = formatPercent(feasibleVerdict.pSuccess);
    hasProbabilityAndCiWhenFeasible = revealLines.some(
      (l) =>
        l.role === "verdict_probability" &&
        l.text.includes("p_success") &&
        l.text.includes(expectedProb) &&
        l.text.includes("[") &&
        l.text.includes(`n = ${feasibleVerdict.sampleCount}`),
    );
    if (!hasProbabilityAndCiWhenFeasible) {
      violations.push("FEASIBLE_FOUND 판정 공개 자막에 p_success, 95% CI, 표본 수가 누락되었습니다.");
    }
  }

  // Check key assumptions when valid verdict has assumptions
  let hasKeyAssumptionsWhenVerdictPresent = true;
  if (track.verdict.kind === "valid" && track.selectedKeyAssumptions.length > 0) {
    const revealLines =
      track.segments.find((s) => s.segmentId === "verdict_reveal")?.lines ?? [];
    hasKeyAssumptionsWhenVerdictPresent = revealLines.some((l) => l.role === "assumption");
    if (!hasKeyAssumptionsWhenVerdictPresent) {
      violations.push("판정 공개 자막에 핵심 가정 줄이 누락되었습니다.");
    }
  }

  const v4TrajectoryValid = track.trajectoryAudit.valid;
  if (!v4TrajectoryValid) {
    violations.push(
      `V4 궤적 무결성 검사 실패: ${track.trajectoryAudit.mismatchedRunIds.join(", ")}`,
    );
  }

  return Object.freeze({
    valid: violations.length === 0,
    hasVerdict: track.verdict.kind === "valid",
    verdictKind: track.verdict.kind,
    verdictCode: track.verdict.kind === "valid" ? track.verdict.code : null,
    forbiddenPhraseMatches: Object.freeze(Array.from(forbiddenMatches)),
    violations: Object.freeze(violations),
    mandatoryLinesLocked,
    boundsSatisfied,
    v4TrajectoryValid,
    hasSampleOfManyOnSuccess,
    hasNoVerdictNoticeWhenAbsent,
    hasProbabilityAndCiWhenFeasible,
    hasKeyAssumptionsWhenVerdictPresent,
    hasL3Notice,
  });
}

/** Compute default or overridden 4-segment timings when caller does not supply precomputed timings. */
function resolveSegmentTimingSlots(
  input: HaloCaptionGenerationInput,
): readonly { readonly id: HaloSegmentId; readonly label: string; readonly startS: number; readonly endS: number; readonly durationS: number }[] {
  if (input.segmentTimings && input.segmentTimings.length === HALO_SEGMENT_IDS.length) {
    return Object.freeze(
      input.segmentTimings.map((t) =>
        Object.freeze({
          id: t.id,
          label: t.label,
          startS: t.startS,
          endS: t.endS,
          durationS: t.durationS,
        }),
      ),
    );
  }

  let cursor = 0;
  const slots: {
    readonly id: HaloSegmentId;
    readonly label: string;
    readonly startS: number;
    readonly endS: number;
    readonly durationS: number;
  }[] = [];
  for (const id of HALO_SEGMENT_IDS) {
    const rawDur = input.segmentDurationsS?.[id] ?? DEFAULT_SEGMENT_DURATIONS_S[id];
    const durationS = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : DEFAULT_SEGMENT_DURATIONS_S[id];
    const startS = Math.round(cursor * 1e6) / 1e6;
    const endS = Math.round((cursor + durationS) * 1e6) / 1e6;
    slots.push(
      Object.freeze({
        id,
        label: HALO_SEGMENT_LABELS[id],
        startS,
        endS,
        durationS,
      }),
    );
    cursor += durationS;
  }
  return Object.freeze(slots);
}

/**
 * H-02b Halo Caption Generator (`HaloCaptionGenerator`, Issue #193).
 *
 * Automatically generates V1/V4-compliant verdict, assumption, sample-honesty, failure-cause,
 * and end-card captions for a Halo composition without mutating recorded trajectories.
 */
export class HaloCaptionGenerator {
  private readonly defaultBounds: HaloCaptionTextBounds;
  private readonly defaultPlatform: PlatformTag | null;

  constructor(options: HaloCaptionGeneratorOptions = {}) {
    this.defaultBounds = resolveCaptionTextBounds(options.textBounds);
    this.defaultPlatform = options.currentPlatform ?? null;
  }

  /** Return the active default caption text bounds. */
  getTextBounds(): HaloCaptionTextBounds {
    return this.defaultBounds;
  }

  /**
   * Generate a complete, audited `HaloCaptionTrack` from explicit inputs.
   *
   * Strictly read-only over recorded `Frame[]` trajectories: computes baseline SHA-256 hashes
   * before building captions and re-audits them via `auditTrajectoryIntegrity` afterward (V4).
   */
  generate(input: HaloCaptionGenerationInput = {}): HaloCaptionTrack {
    const bounds = input.textBounds
      ? resolveCaptionTextBounds({ ...this.defaultBounds, ...input.textBounds })
      : this.defaultBounds;
    const projectName = input.projectName?.trim() || "점프대 시험 1";
    const planet: PlanetId = input.planet ?? "earth";
    const planetLabel = PLANET_LABELS[planet];
    const questionText =
      input.questionText?.trim() || `${projectName} (${planetLabel}): 이 설계는 목표 조건을 충족할까?`;
    const questionBadge = input.questionBadge ?? "default";
    const attempts = input.attempts ?? [];
    const currentPlatform = input.currentPlatform ?? this.defaultPlatform;

    // V4: Capture baseline trajectory hashes BEFORE caption generation
    const baselineHashes: Record<string, Sha256Digest> = {};
    for (const attempt of attempts) {
      baselineHashes[attempt.runId] =
        input.baselineTrajectoryHashes?.[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
    }

    // Resolve and validate verdict + key assumptions
    const rawVerdict: HaloVerdictContext = input.verdict ?? { kind: "none" };
    validateVerdictForCaptions(rawVerdict);

    const selectedKeyAssumptions = this.resolveKeyAssumptions(
      rawVerdict,
      input.assumptionCandidates,
      input.sensitivityRankedKeys,
      bounds.maxKeyAssumptions,
    );

    const verdict = this.withSelectedAssumptions(rawVerdict, selectedKeyAssumptions);

    const validRunIds = new Set(attempts.map((a) => a.runId));
    const selectedAttemptRunIds = input.selectedAttemptRunIds
      ? input.selectedAttemptRunIds.filter((id) => validRunIds.has(id))
      : attempts.map((a) => a.runId);
    const selectedAttempts = attempts.filter((a) => selectedAttemptRunIds.includes(a.runId));

    const slots = resolveSegmentTimingSlots(input);
    const totalDurationS =
      Math.round(slots.reduce((acc, s) => acc + s.durationS, 0) * 1e6) / 1e6;

    const unseenExclusions: readonly OutOfModelExclusionItem[] = Object.freeze([
      ...CORE_MODEL_EXCLUSIONS,
      GRAVITY_GRADIENT_EXCLUSION,
      ...(input.hasWaterBodies ? FLUID_MODEL_EXCLUSIONS : []),
    ]);

    const segmentGroups: HaloSegmentCaptionGroup[] = [];
    const allCues: HaloTimedCaptionCue[] = [];
    let cueCounter = 0;

    for (const slot of slots) {
      if (slot.id === "attempt" && selectedAttempts.length > 1) {
        const groupLines: HaloGeneratedCaptionLine[] = [];
        const groupCues: HaloTimedCaptionCue[] = [];
        const perAttemptDur = slot.durationS / selectedAttempts.length;

        for (let idx = 0; idx < selectedAttempts.length; idx += 1) {
          const attempt = selectedAttempts[idx]!;
          const rawLines = buildSegmentCaptions({
            segmentId: "attempt",
            projectName,
            planetLabel,
            questionText,
            questionBadge,
            verdict,
            attempts,
            selectedAttemptRunIds,
            activeAttempt: attempt,
          });
          const decorated = rawLines.map((l) => decorateCaptionLine(l, bounds));
          const payload = assembleBoundedCuePayload(decorated, bounds);

          const startS = Math.round((slot.startS + idx * perAttemptDur) * 1e6) / 1e6;
          const endS =
            idx === selectedAttempts.length - 1
              ? slot.endS
              : Math.round((slot.startS + (idx + 1) * perAttemptDur) * 1e6) / 1e6;
          const durationS = Math.max(
            bounds.minCueDurationS,
            Math.round((endS - startS) * 1e6) / 1e6,
          );

          cueCounter += 1;
          const lockedLine = payload.lines.find((l) => l.locked);
          const cue: HaloTimedCaptionCue = Object.freeze({
            cueId: `cue-attempt-${attempt.runId}`,
            index: cueCounter,
            segmentId: "attempt",
            segmentLabel: slot.label,
            startS,
            endS,
            durationS,
            attemptRunId: attempt.runId,
            attemptOutcome: attempt.outcome,
            lines: payload.lines,
            text: payload.text,
            locked: Boolean(lockedLine),
            lockReason: lockedLine?.lockReason ?? null,
            truncated: payload.truncated,
          });

          groupLines.push(...payload.lines);
          groupCues.push(cue);
          allCues.push(cue);
        }

        segmentGroups.push(
          Object.freeze({
            segmentId: slot.id,
            segmentLabel: slot.label,
            startS: slot.startS,
            endS: slot.endS,
            durationS: slot.durationS,
            lines: Object.freeze(groupLines),
            cues: Object.freeze(groupCues),
            mandatoryCount: groupLines.filter((l) => l.locked).length,
            editableCount: groupLines.filter((l) => l.editable).length,
          }),
        );
        continue;
      }

      const activeAttempt =
        slot.id === "attempt" ? (selectedAttempts[0] ?? attempts[0] ?? null) : null;
      const rawLines = buildSegmentCaptions({
        segmentId: slot.id,
        projectName,
        planetLabel,
        questionText,
        questionBadge,
        verdict,
        attempts,
        selectedAttemptRunIds,
        activeAttempt,
      });
      const decorated = rawLines.map((l) => decorateCaptionLine(l, bounds));
      const payload = assembleBoundedCuePayload(decorated, bounds);

      cueCounter += 1;
      const lockedLine = payload.lines.find((l) => l.locked);
      const cue: HaloTimedCaptionCue = Object.freeze({
        cueId: `cue-${slot.id}`,
        index: cueCounter,
        segmentId: slot.id,
        segmentLabel: slot.label,
        startS: slot.startS,
        endS: slot.endS,
        durationS: slot.durationS,
        attemptRunId: activeAttempt?.runId ?? null,
        attemptOutcome: activeAttempt?.outcome ?? null,
        lines: payload.lines,
        text: payload.text,
        locked: Boolean(lockedLine),
        lockReason: lockedLine?.lockReason ?? null,
        truncated: payload.truncated,
      });

      allCues.push(cue);
      segmentGroups.push(
        Object.freeze({
          segmentId: slot.id,
          segmentLabel: slot.label,
          startS: slot.startS,
          endS: slot.endS,
          durationS: slot.durationS,
          lines: payload.lines,
          cues: Object.freeze([cue]),
          mandatoryCount: payload.lines.filter((l) => l.locked).length,
          editableCount: payload.lines.filter((l) => l.editable).length,
        }),
      );
    }

    const endCardSummary = buildEndCardAttemptSummary(attempts, selectedAttemptRunIds, verdict);

    // V4: Audit read-only trajectory integrity AFTER caption generation
    const trajectoryAudit = this.auditTrajectories(attempts, baselineHashes, currentPlatform);

    const evidenceLevel: "L1" | "L2" | "none" =
      verdict.kind === "none"
        ? "L1"
        : verdict.kind === "invalid" || verdict.code === "OUT_OF_MODEL"
          ? "none"
          : "L2";

    const trackCore = {
      schemaVersion: HALO_CAPTION_SCHEMA_VERSION,
      projectName,
      planet,
      planetLabel,
      totalDurationS,
      verdict,
      evidenceLevel,
      selectedKeyAssumptions,
      unseenExclusions,
      segments: Object.freeze(segmentGroups),
      cues: Object.freeze(allCues),
      endCardSummary,
      textBounds: bounds,
      trajectoryAudit,
    };

    const audit = auditHaloCaptionTrack(trackCore);
    const contentHash = hashJson({
      schemaVersion: trackCore.schemaVersion,
      projectName: trackCore.projectName,
      planet: trackCore.planet,
      verdict: trackCore.verdict,
      cues: trackCore.cues.map((c) => ({
        cueId: c.cueId,
        startS: c.startS,
        endS: c.endS,
        text: c.text,
        locked: c.locked,
      })),
      trajectoryCheckedAtHash: trackCore.trajectoryAudit.checkedAtHash,
    });

    return Object.freeze({
      ...trackCore,
      audit,
      contentHash,
    });
  }

  /**
   * Generate a `HaloCaptionTrack` directly from an H-02a `HaloEditor` instance without
   * mutating editor state or recorded trajectories.
   */
  generateFromEditor(
    editor: HaloEditor,
    overrides: Partial<
      Pick<
        HaloCaptionGenerationInput,
        | "assumptionCandidates"
        | "sensitivityRankedKeys"
        | "hasWaterBodies"
        | "textBounds"
        | "currentPlatform"
      >
    > = {},
  ): HaloCaptionTrack {
    const state = editor.getState();
    const timings = computeSegmentTimings(state.segments, editor.cameraPresets);
    return this.generate({
      projectName: state.projectName,
      planet: state.planet,
      questionText: state.questionText,
      questionBadge: state.questionProvenance.badge,
      segmentTimings: timings,
      verdict: editor.getEffectiveVerdict(),
      attempts: state.attempts,
      selectedAttemptRunIds: state.selectedAttemptRunIds,
      baselineTrajectoryHashes: state.baselineTrajectoryHashes,
      assumptionCandidates: overrides.assumptionCandidates,
      sensitivityRankedKeys: overrides.sensitivityRankedKeys,
      hasWaterBodies: overrides.hasWaterBodies,
      textBounds: overrides.textBounds,
      currentPlatform: overrides.currentPlatform,
    });
  }

  /**
   * Look up the active timed caption cue at composite video timestamp `timeS` [s].
   */
  getCueAtTime(track: HaloCaptionTrack, timeS: number): HaloTimedCaptionCue | null {
    if (track.cues.length === 0) return null;
    const safeT = Number.isFinite(timeS) && timeS >= 0 ? timeS : 0;
    for (let i = 0; i < track.cues.length; i += 1) {
      const cue = track.cues[i]!;
      const isLast = i === track.cues.length - 1;
      if (safeT < cue.endS || isLast) {
        return cue;
      }
    }
    return track.cues[0] ?? null;
  }

  /**
   * Guard enforcing V1 DoD: mandatory verdict/assumption/no-verdict/sample/L3/attempt-count
   * captions can NEVER be toggled off. Throws `MandatoryCaptionError` if attempted.
   */
  assertCanDisableCaption(track: HaloCaptionTrack, captionId: string): void {
    const allLines = track.segments.flatMap((s) => s.lines);
    const target = allLines.find((l) => l.id === captionId);
    if (!target) {
      throw new Error(`Unknown Halo caption id: ${captionId}`);
    }
    if (target.locked || !target.disableable) {
      throw new MandatoryCaptionError(
        captionId,
        target.lockReason ?? HALO_CAPTION_HONESTY_LABELS.captionLockedReason,
      );
    }
  }

  /** Serialize a generated track to SubRip (`.srt`). */
  toSrt(track: HaloCaptionTrack): string {
    return serializeCaptionsToSrt(track);
  }

  /** Serialize a generated track to WebVTT (`.vtt`). */
  toVtt(track: HaloCaptionTrack): string {
    return serializeCaptionsToVtt(track);
  }

  private resolveKeyAssumptions(
    verdict: HaloVerdictContext,
    extraCandidates: readonly HaloAssumptionCandidate[] | undefined,
    sensitivityRankedKeys: readonly string[] | undefined,
    maxKeyAssumptions: number,
  ): readonly HaloKeyAssumption[] {
    if (verdict.kind !== "valid") {
      return Object.freeze([]);
    }
    const merged: HaloAssumptionCandidate[] = [
      ...verdict.keyAssumptions,
      ...(extraCandidates ?? []),
    ];
    return selectKeyAssumptions(merged, {
      maxCount: maxKeyAssumptions,
      sensitivityRankedKeys,
    });
  }

  private withSelectedAssumptions(
    verdict: HaloVerdictContext,
    keyAssumptions: readonly HaloKeyAssumption[],
  ): HaloVerdictContext {
    if (verdict.kind !== "valid") return verdict;
    return Object.freeze({
      ...verdict,
      keyAssumptions,
    });
  }

  private auditTrajectories(
    attempts: readonly HaloRecordedAttempt[],
    baselineHashes: Readonly<Record<string, Sha256Digest>>,
    currentPlatform: PlatformTag | null,
  ): HaloTrajectoryAudit {
    const reports: {
      readonly runId: string;
      readonly beforeHash: Sha256Digest;
      readonly afterHash: Sha256Digest;
      readonly report: TrajectoryIntegrityReport;
    }[] = [];
    const mismatchedRunIds: string[] = [];

    for (const attempt of attempts) {
      const before = baselineHashes[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
      const report = auditTrajectoryIntegrity(before, attempt.frames, {
        expectedEvidence: attempt.expectedEvidence ?? null,
        currentPlatform,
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

    return Object.freeze({
      valid,
      checkedAtHash,
      attempts: Object.freeze(reports),
      notice: valid
        ? HALO_CAPTION_HONESTY_LABELS.trajectoryHashMatch
        : HALO_CAPTION_HONESTY_LABELS.hashMismatchTitle,
      detail: valid ? null : HALO_CAPTION_HONESTY_LABELS.hashMismatchDetail,
      mismatchedRunIds: Object.freeze(mismatchedRunIds),
    });
  }
}

export {
  formatPercent,
  formatProbabilityWithCi,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  type HaloCaptionLine,
  type HaloEndCardAttemptSummary,
  type HaloFailureCauseKind,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloVerdictCode,
  type HaloVerdictContext,
};
