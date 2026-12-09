/**
 * J-04c Verdict Sensitivity Display (`SensitivityDisplay`, issue #173, SC-04 S1 / S3).
 *
 * Authority:
 * - Issue #173 `[J-04c] 민감도 표시` (G1, V1, V5; precedes: #169 J-03, #171 J-04a)
 * - `docs/plan/studio-plan.md` 4.5절 (물리 판정 표시: 민감도 순위와 판정을 뒤집는 범위)
 * - `design/briefs/design-system.md` 4절 (값 배지 5종), 5절 (증거 색 = 증거 강도), 9절 (금지 문구)
 * - `design/briefs/sc-04.md` & `design/briefs/sc-04-revision-2.md` (SC-04 S1 / S3)
 * - `design/exports/sc-04/source/S3.dc.html`
 * - `packages/judge/src/kinetra_judge/sensitivity.py` (J-03 `SensitivityReport`, `SensitivityRow`,
 *   `SensitivityScenario`, `one_at_a_time_q05_q95`, strict 0.5 baseline crossing)
 * - `packages/judge/src/kinetra_judge/mc.py` (J-01a `Verdict`, Wilson 95% CI, `PlatformTag` H1/H2/H5)
 *
 * Honesty & design invariants (V1, V5, SC-04):
 * 1. Mirrors J-03 `SensitivityReport` strictly:
 *    - Ranks ONLY baseline `sampled` (model-consumed random) assumptions by descending
 *      `|effect| = |high.p_success - low.p_success|` with `effect === null` placed last and
 *      ascending `assumption_key` tie-breaking.
 *    - `not_applied` (unbound or unconsumed random rows) and `fixed` (zero-spread rows) are NEVER
 *      ranked or fabricated as zero measured sensitivity; they are disclosed separately with explicit
 *      V1 explanations.
 * 2. Strict flip-range & direction honesty:
 *    - `flips_verdict === true` ONLY when `baseline.p_success` and at least one quantile pin (`q05`
 *      or `q95`) lie strictly on opposite sides of `0.5` (`(baseline - 0.5) * (counterfactual - 0.5) < 0`).
 *    - Never claims `"판정을 뒤집는다"` unless `flipsVerdict === true` (D0-02c / SC-04 4절).
 *    - Never claims `"1위"` / `"순위"` / `"가장 크게"` when fewer than 2 assumptions were compared
 *      (SC-04 revision-2 #439).
 *    - Direction indicators (`positive` / `negative` / `neutral` / `undetermined`) use text +
 *      directional glyph (`↑` / `↓` / `→` / `?`), NEVER green/red pass-fail colour coding or
 *      probability heatmaps (`design-system.md` 5.2절). Every bar uses the uniform L2 evidence tone.
 * 3. Confidence intervals & V5 provenance:
 *    - Every scenario (`q05`, `q95`) and baseline displays `p_success`, 95% Wilson CI bracket,
 *      sample count `n`, and a focusable V5 `ValueBadge` (`sim`, or `stale` when engine offline).
 *    - Each assumption row also preserves and renders the original assumption's V5 `ValueBadge`
 *      (`sim` / `cite` / `default` / `declared` / `estimate`) and distribution badge/source, so
 *      clicking any badge inspects its provenance (V1: never disabled).
 *    - Derived quantile pin values (`q = 5%`, `q = 95%`) disclose `value_source`
 *      (`original_assumption_distribution_quantile`) and carry the `estimate` (`추정`) provenance
 *      explanation matching `kinetra_judge.sensitivity._pinned_table`.
 * 4. Non-`FEASIBLE_FOUND` verdicts never show sensitivity numbers or blank/0%/– placeholders:
 *    they explicitly render `"민감도 미산출 · <이유>"`.
 * 5. Accessible tooltips (`role="tooltip"`, `aria-describedby`, hover + focus + click toggle + `Esc`
 *    close) explain per-assumption sensitivity impact, quantile range, flip boundary, direction,
 *    and J-03 local one-at-a-time method caveats.
 * 6. Zero `primary` buttons inside `SensitivityDisplay` (SC-04 0절 rule 3).
 * 7. Zero hardcoded gravity or liquid-density literals anywhere in this module.
 */

import type { Assumption, Badge, PlatformTag, Source, Unit } from "@kinetra/schemas";
import { ValueBadge, VALUE_BADGE_LABELS, type ValueBadgeProps } from "@kinetra/ui";
import { createElement, useId, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import { ChevronDownIcon, ChevronRightIcon } from "../icons.tsx";
import {
  buildWilsonConfidenceInterval,
  computeWilsonCi,
  FORBIDDEN_VERDICT_CARD_PHRASES,
  formatCiBracket,
  formatProbabilityPercent,
  selectCiAxisMaxPercent,
  summarizePlatformTag,
  VERDICT_STATUS_DESCRIPTORS,
  type BadgeInspectionTarget,
  type PlatformTagSummary,
  type VerdictSensitivityItem,
  type VerdictStatus,
} from "./card.ts";

// ---------------------------------------------------------------------------
// 1. Canonical constants & honesty copy (J-03 / SC-04 / design-system.md)
// ---------------------------------------------------------------------------

/** Mirrors `kinetra_judge.sensitivity.SENSITIVITY_METHOD`. */
export const SENSITIVITY_METHOD = "one_at_a_time_q05_q95" as const;

/** Mirrors `kinetra_judge.sensitivity.SENSITIVITY_METHOD_LABEL`. */
export const SENSITIVITY_METHOD_LABEL_KO =
  "민감도는 가정 하나씩을 분포의 5%·95% 분위수로 고정하고 나머지 가정은 기준 판정과 같은 시드·표본 인덱스로 유지해 실제 시뮬 몬테카를로 판정을 다시 계산했다";

/** Mirrors `kinetra_judge.sensitivity.SENSITIVITY_FLIP_LABEL`. */
export const SENSITIVITY_FLIP_LABEL_KO =
  "판정 뒤집기는 기준 p_success와 고정 표본의 p_success가 0.5의 엄격히 반대편에 있는 경우만 뜻한다. 한쪽이 0.5이거나 판단된 표본이 없으면 뒤집기로 세지 않는다";

/** Mirrors `kinetra_judge.sensitivity.SENSITIVITY_LIMIT_LABEL`. */
export const SENSITIVITY_LIMIT_LABEL_KO =
  "두 분위수에서의 일변량 국소 비교다. 가정 사이 상호작용과 전역 민감도는 측정하지 않으며, 몬테카를로 표본 오차와 모델 근사 오차가 남는다. 이 순위 하나만으로 인과나 최종 실현 가능성을 단정하지 않는다";

/** Canonical 0.5 flip threshold matching `kinetra_judge.sensitivity._crosses_half`. */
export const SENSITIVITY_FLIP_THRESHOLD = 0.5;

/** Quantiles evaluated by J-03 (`q05` and `q95`). */
export const SENSITIVITY_QUANTILE_LOW = 0.05;
export const SENSITIVITY_QUANTILE_HIGH = 0.95;

/** Numerical zero threshold for classifying direction as neutral (`|effect| < 1e-12`). */
export const SENSITIVITY_NEUTRAL_EPSILON = 1e-12;

export const SENSITIVITY_DIRECTIONS = [
  "positive",
  "negative",
  "neutral",
  "undetermined",
] as const;
export type SensitivityDirection = (typeof SENSITIVITY_DIRECTIONS)[number];

export interface SensitivityDirectionDescriptor {
  readonly direction: SensitivityDirection;
  readonly glyph: string;
  readonly shortLabelKo: string;
  readonly descriptionKo: string;
}

/**
 * Text + shape direction indicators (WCAG 1.4.1 / design-system 5.2절: never green/red colour).
 */
export const SENSITIVITY_DIRECTION_DESCRIPTORS: Readonly<
  Record<SensitivityDirection, SensitivityDirectionDescriptor>
> = Object.freeze({
  positive: {
    direction: "positive",
    glyph: "↑",
    shortLabelKo: "값 증가 → 확률 상승",
    descriptionKo:
      "가정 값을 5% 분위수에서 95% 분위수로 높이면 이 모델의 p_success가 높아졌습니다.",
  },
  negative: {
    direction: "negative",
    glyph: "↓",
    shortLabelKo: "값 증가 → 확률 하락",
    descriptionKo:
      "가정 값을 5% 분위수에서 95% 분위수로 높이면 이 모델의 p_success가 낮아졌습니다.",
  },
  neutral: {
    direction: "neutral",
    glyph: "→",
    shortLabelKo: "변화 없음 (Δ 0.0%p)",
    descriptionKo:
      "5%와 95% 분위수 사이에서 관측된 p_success 차이가 0.0%p였습니다. 두 분위수 사이 구간이나 다른 가정과의 상호작용까지 없다는 뜻은 아닙니다.",
  },
  undetermined: {
    direction: "undetermined",
    glyph: "?",
    shortLabelKo: "방향 미결정",
    descriptionKo:
      "한쪽 이상 분위수에서 판단된 표본이 없어 변화 방향과 크기를 계산하지 못했습니다.",
  },
});

export const SENSITIVITY_DISPLAY_COPY = {
  sectionHeading: "민감도",
  rankListAriaLabel: "민감도 순위",
  subtitleCaption: "가정 하나를 5%·95% 분위수로 고정해 다시 계산한 p_success · 95% CI · 표본 수",
  baselineLabel: "기준 판정",
  flipThresholdLabel: "판정 경계 50.0%",
  flipsBadgeText: "판정 뒤집음",
  noFlipBadgeText: "판정 유지",
  flipUndeterminedBadgeText: "뒤집기 미결정",
  rankSummaryActionLabel: "순위",
  singleSummaryActionLabel: "상세",
  tooltipButtonLabel: "민감도 설명",
  tooltipCloseHint: "Esc 키로 닫기",
  notAppliedHeading: "미적용 가정 (민감도 미측정)",
  notAppliedExplanation:
    "모델이 소비하지 않은 분포 가정입니다. 반사실 시뮬레이션을 돌리지 않았으므로 민감도를 0으로 간주하지 않습니다.",
  fixedHeading: "고정값 가정 (변동 범위 없음)",
  fixedExplanation: "분포 퍼짐이 없는 고정값이라 분위수 민감도를 측정할 범위가 없습니다.",
  methodHeading: "계산 방법과 한계",
  emptyRowsNotice:
    "기준 판정에서 모델이 소비한 분포 가정이 없어 측정된 민감도 순위가 없습니다.",
  notComputedPrefix: "민감도 미산출",
  exampleTag: "예시",
  staleNotice: "엔진 연결이 끊겨 마지막으로 계산된 민감도 결과입니다.",
  derivedPinSourceNote:
    "5%·95% 분위수 고정값은 원래 가정의 분포에서 도출한 값(추정)이며, 각 확률은 실제 시뮬 몬테카를로 결과(시뮬)입니다.",
} as const;

/** Forbidden phrases audited in rendered `SensitivityDisplay` output (V1 / design-system 9절). */
export const FORBIDDEN_SENSITIVITY_PHRASES = [
  ...FORBIDDEN_VERDICT_CARD_PHRASES,
  "인과 증명",
  "성공 보장",
  "실패 확정",
] as const;

// ---------------------------------------------------------------------------
// 2. Data contracts mirroring `packages/judge/src/kinetra_judge/sensitivity.py`
// ---------------------------------------------------------------------------

/** Mirrors `kinetra_judge.sensitivity.SensitivityScenario`. */
export interface SensitivityScenarioPayload {
  readonly quantile: number;
  readonly value: number;
  readonly value_source: "original_assumption_distribution_quantile";
  readonly assumptions_hash: string;
  readonly seed: number;
  readonly platform: PlatformTag;
  readonly n_samples: number;
  readonly n_met: number;
  readonly n_failed: number;
  readonly n_undetermined: number;
  readonly p_success: number | null;
  readonly ci_low: number | null;
  readonly ci_high: number | null;
  readonly crosses_baseline: boolean | null;
}

/** Mirrors `kinetra_judge.sensitivity.SensitivityRow`. */
export interface SensitivityRowPayload {
  readonly rank: number;
  readonly assumption_key: string;
  readonly label: string;
  readonly unit: string;
  readonly low: SensitivityScenarioPayload;
  readonly high: SensitivityScenarioPayload;
  readonly effect: number | null;
  readonly flips_verdict: boolean | null;
}

/** Mirrors `kinetra_judge.mc.Verdict` fields consumed by `SensitivityReport`. */
export interface SensitivityBaselineVerdictPayload {
  readonly badge: "sim";
  readonly planet?: string;
  readonly definition_hash?: string;
  readonly goal_hash?: string;
  readonly assumptions_hash: string;
  readonly duration_s?: number;
  readonly timestep_s?: number;
  readonly seed: number;
  readonly n_samples: number;
  readonly n_met: number;
  readonly n_failed: number;
  readonly n_undetermined: number;
  readonly p_success: number | null;
  readonly ci_low: number | null;
  readonly ci_high: number | null;
  readonly ci_method: "wilson_95";
  readonly platform: PlatformTag;
  readonly sampled: readonly string[];
  readonly not_applied: readonly string[];
  readonly model_labels?: readonly string[];
  readonly labels?: readonly string[];
}

/** Mirrors `kinetra_judge.sensitivity.SensitivityReport`. */
export interface SensitivityReportPayload {
  readonly badge: "sim";
  readonly method: typeof SENSITIVITY_METHOD;
  readonly baseline: SensitivityBaselineVerdictPayload;
  readonly assumptions: readonly Assumption[];
  readonly rows: readonly SensitivityRowPayload[];
  readonly not_applied: readonly string[];
  readonly fixed: readonly string[];
  readonly dominant_flip_assumption: string | null;
  readonly labels: readonly string[];
}

/** Flip-range description for a sensitivity row. */
export interface SensitivityFlipRange {
  readonly flipsVerdict: boolean | null;
  readonly threshold: number;
  readonly lowCrosses: boolean | null;
  readonly highCrosses: boolean | null;
  readonly flippedSide: "low" | "high" | "both" | "none" | "undetermined";
  /**
   * Approximate value in assumption units where linear interpolation between `q05` and `q95`
   * crosses `p = 0.5`. Always labeled as an estimate (`추정`) — never claimed as exact.
   */
  readonly estimatedCrossingValue: number | null;
  readonly flipRangeTextKo: string;
  readonly flipBadgeTextKo: string;
  readonly crossingDirectionTextKo: string | null;
}

/** Normalized display geometry for one pinned counterfactual (`q05` or `q95`). */
export interface SensitivityScenarioViewModel {
  readonly side: "low" | "high";
  readonly quantile: number;
  readonly quantileLabel: string;
  readonly value: number;
  readonly unit: string;
  readonly formattedValueText: string;
  readonly valueSource: "original_assumption_distribution_quantile";
  readonly valueBadge: "estimate";
  readonly verdictBadge: "sim";
  readonly nSamples: number;
  readonly nMet: number;
  readonly nFailed: number;
  readonly nUndetermined: number;
  readonly pSuccess: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly percentText: string;
  readonly ciBracketText: string;
  readonly sampleSummaryText: string;
  readonly crossesBaseline: boolean | null;
  readonly ciLeftPercent: number | null;
  readonly ciWidthPercent: number | null;
  readonly pointPercent: number | null;
  readonly barAriaLabel: string;
}

/** Normalized per-assumption row view model rendered by `SensitivityDisplay`. */
export interface SensitivityRowViewModel {
  readonly rank: number;
  readonly assumptionKey: string;
  readonly label: string;
  readonly unit: string;
  readonly assumptionBadge: Badge;
  readonly assumptionSource?: Source;
  readonly distributionBadge?: Badge;
  readonly distributionSource?: Source;
  readonly nominalValue: number | null;
  readonly nominalFormattedText: string | null;
  readonly rangeTextKo: string;
  readonly low: SensitivityScenarioViewModel;
  readonly high: SensitivityScenarioViewModel;
  /** Signed `high.pSuccess - low.pSuccess` in `[-1, 1]`, or `null` when undetermined. */
  readonly effect: number | null;
  /** `|effect|` in `[0, 1]`, or `null` when undetermined. */
  readonly absEffect: number | null;
  /** Signed percentage-point delta text (e.g. `"+42.0%p"`, `"-14.4%p"`, `"0.0%p"`, `"미결정"`). */
  readonly effectTextKo: string;
  /** Width (`0`–`100`) of the impact magnitude bar scaled to the shared axis / max effect. */
  readonly magnitudeBarPercent: number;
  /** Span (`left`, `width`) across the shared probability axis covering `[min(low, high), max(low, high)]`. */
  readonly impactSpanLeftPercent: number | null;
  readonly impactSpanWidthPercent: number | null;
  readonly direction: SensitivityDirection;
  readonly directionDescriptor: SensitivityDirectionDescriptor;
  readonly flipRange: SensitivityFlipRange;
  readonly isDominantFlip: boolean;
  readonly tooltipTitleKo: string;
  readonly tooltipBodyKo: string;
  readonly tooltipCaveatKo: string;
  readonly barAriaLabel: string;
  /** Converted J-04a `VerdictSensitivityItem` for interoperability with `VerdictCard`. */
  readonly cardItem: VerdictSensitivityItem | null;
}

/** Unranked assumption disclosure entry (`not_applied` or `fixed`). */
export interface UnrankedSensitivityAssumption {
  readonly key: string;
  readonly label: string;
  readonly category: "not_applied" | "fixed";
  readonly badge: Badge;
  readonly source?: Source;
  readonly valueText: string;
  readonly reasonKo: string;
}

/** Baseline probability summary anchored above the per-assumption sensitivity bars. */
export interface SensitivityBaselineViewModel {
  readonly badge: "sim";
  readonly pSuccess: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly nSamples: number;
  readonly nMet: number;
  readonly nFailed: number;
  readonly nUndetermined: number;
  readonly percentText: string;
  readonly ciBracketText: string;
  readonly sampleSummaryText: string;
  readonly seed: number;
  readonly platformSummary: PlatformTagSummary;
  readonly pointPercent: number | null;
  readonly ciLeftPercent: number | null;
  readonly ciWidthPercent: number | null;
  readonly barAriaLabel: string;
}

/** Complete normalized view model produced by `buildSensitivityDisplayViewModel`. */
export interface SensitivityDisplayViewModel {
  readonly status: VerdictStatus;
  readonly isComputed: boolean;
  readonly notComputedReasonText: string | null;
  readonly isStale: boolean;
  readonly method: typeof SENSITIVITY_METHOD;
  readonly badge: "sim";
  readonly axisMinPercent: number;
  readonly axisMaxPercent: number;
  readonly flipThresholdAxisPercent: number | null;
  readonly baseline: SensitivityBaselineViewModel | null;
  readonly rows: readonly SensitivityRowViewModel[];
  readonly notApplied: readonly UnrankedSensitivityAssumption[];
  readonly fixed: readonly UnrankedSensitivityAssumption[];
  readonly dominantFlipAssumption: string | null;
  readonly dominantFlipRow: SensitivityRowViewModel | null;
  readonly comparedCount: number;
  readonly canClaimRank: boolean;
  readonly anyFlipsVerdict: boolean;
  readonly headerLabelKo: string;
  readonly headlineTextKo: string;
  readonly summarySentenceKo: string;
  readonly methodLabels: readonly string[];
  readonly platformSummary: PlatformTagSummary | null;
}

export interface BuildSensitivityDisplayOptions {
  /** Verdict status (`FEASIBLE_FOUND` displays sensitivity; the other 3 show `"민감도 미산출 · 이유"`). */
  readonly status?: VerdictStatus;
  /** Engine offline / stale indicator (V5 `시뮬 · 오래됨`). */
  readonly isStale?: boolean;
  /** Optional explicit probability axis max (`25`, `50`, or `100`); computed automatically when omitted. */
  readonly axisMaxPercent?: number;
}

export interface SensitivityDisplayProps {
  /** J-03 `SensitivityReport` payload; may be `null`/`undefined` for non-`FEASIBLE_FOUND` verdicts or empty state. */
  readonly report?: SensitivityReportPayload | null;
  /** Verdict status; defaults to `"FEASIBLE_FOUND"`. */
  readonly status?: VerdictStatus;
  /** Engine offline stale state (renders `시뮬 · 오래됨` badge). */
  readonly isStale?: boolean;
  /** Initial expanded state for the rank list (SC-04 S1 = `false`, S3 = `true`). Defaults to `true`. */
  readonly defaultExpanded?: boolean;
  /** Controlled expanded state (optional). */
  readonly expanded?: boolean;
  /** Called when the summary/rank header toggles open/closed. */
  readonly onExpandedChange?: (expanded: boolean) => void;
  /** Optional controlled active tooltip assumption key. */
  readonly activeTooltipKey?: string | null;
  /** Called when a tooltip opens or closes. */
  readonly onTooltipChange?: (assumptionKey: string | null) => void;
  /** Called when any V5 `ValueBadge` is clicked (V1: evidence inspection is never blocked). */
  readonly onInspectBadge?: (target: BadgeInspectionTarget) => void;
  /** Optional callback when user selects a sensitivity row to jump to its assumption in the table. */
  readonly onSelectAssumption?: (assumptionKey: string) => void;
  /** Optional explicit axis upper bound (`25`, `50`, or `100`). */
  readonly axisMaxPercent?: number;
}

// ---------------------------------------------------------------------------
// 3. Pure helpers: formatting, ordering, flip-range calculation, validation
// ---------------------------------------------------------------------------

/** Format a numeric assumption value compactly without spurious trailing zeros. */
export function formatAssumptionNumber(value: number): string {
  if (!Number.isFinite(value)) return "—";
  if (Object.is(value, -0) || value === 0) return "0";
  const abs = Math.abs(value);
  if (abs >= 1000 || abs < 0.001) {
    return Number(value.toPrecision(4)).toString();
  }
  return Number(value.toFixed(4)).toString();
}

/** Format a quantity with its SI unit (omitting dimensionless `"1"`). */
export function formatSensitivityQuantity(value: number, unit: string): string {
  const numText = formatAssumptionNumber(value);
  const trimmedUnit = unit.trim();
  if (!trimmedUnit || trimmedUnit === "1") {
    return numText;
  }
  return `${numText} ${trimmedUnit}`;
}

/** Format a signed probability effect in percentage points (`"+42.0%p"`, `"-14.4%p"`, `"0.0%p"`). */
export function formatSignedEffectPp(effect: number | null): string {
  if (effect === null || !Number.isFinite(effect)) {
    return "미결정";
  }
  const pp = effect * 100;
  if (Math.abs(effect) < SENSITIVITY_NEUTRAL_EPSILON) {
    return "0.0%p";
  }
  const sign = pp > 0 ? "+" : "-";
  return `${sign}${Math.abs(pp).toFixed(1)}%p`;
}

/** Mirrors `kinetra_judge.sensitivity._crosses_half`. */
export function crossesHalfThreshold(
  baselineP: number | null,
  counterfactualP: number | null,
): boolean | null {
  if (baselineP === null || counterfactualP === null) {
    return null;
  }
  return (baselineP - SENSITIVITY_FLIP_THRESHOLD) * (counterfactualP - SENSITIVITY_FLIP_THRESHOLD) < 0;
}

/** Classify the direction of change from `q05` to `q95`. */
export function classifySensitivityDirection(effect: number | null): SensitivityDirection {
  if (effect === null || !Number.isFinite(effect)) {
    return "undetermined";
  }
  if (Math.abs(effect) < SENSITIVITY_NEUTRAL_EPSILON) {
    return "neutral";
  }
  return effect > 0 ? "positive" : "negative";
}

/** Comparator matching `kinetra_judge.sensitivity._row_order`. */
export function compareSensitivityRows(a: SensitivityRowPayload, b: SensitivityRowPayload): number {
  const aUndet = a.effect === null ? 1 : 0;
  const bUndet = b.effect === null ? 1 : 0;
  if (aUndet !== bUndet) return aUndet - bUndet;
  const absDiff = Math.abs(b.effect ?? 0) - Math.abs(a.effect ?? 0);
  if (Math.abs(absDiff) > 0) return absDiff;
  return a.assumption_key.localeCompare(b.assumption_key);
}

/**
 * Compute linear-interpolation estimate of where `p_success` crosses `0.5` between `low` and `high`.
 * Only returned when `low.p_success` and `high.p_success` lie strictly on opposite sides of `0.5`.
 */
export function estimateCrossingValue(
  lowValue: number,
  lowP: number | null,
  highValue: number,
  highP: number | null,
): number | null {
  if (lowP === null || highP === null) return null;
  if ((lowP - SENSITIVITY_FLIP_THRESHOLD) * (highP - SENSITIVITY_FLIP_THRESHOLD) >= 0) {
    return null;
  }
  const dp = highP - lowP;
  if (!Number.isFinite(dp) || Math.abs(dp) < SENSITIVITY_NEUTRAL_EPSILON) {
    return null;
  }
  const t = (SENSITIVITY_FLIP_THRESHOLD - lowP) / dp;
  const interpolated = lowValue + t * (highValue - lowValue);
  return Number.isFinite(interpolated) ? interpolated : null;
}

/** Build the honest flip-range description for one sensitivity row. */
export function buildSensitivityFlipRange(
  row: SensitivityRowPayload,
  baselineP: number | null,
): SensitivityFlipRange {
  const lowCrosses =
    row.low.crosses_baseline ?? crossesHalfThreshold(baselineP, row.low.p_success);
  const highCrosses =
    row.high.crosses_baseline ?? crossesHalfThreshold(baselineP, row.high.p_success);

  const flipsVerdict: boolean | null =
    lowCrosses === true || highCrosses === true
      ? true
      : lowCrosses === null || highCrosses === null
        ? null
        : false;

  const lowQty = formatSensitivityQuantity(row.low.value, row.unit);
  const highQty = formatSensitivityQuantity(row.high.value, row.unit);
  const estimatedCrossing = estimateCrossingValue(
    row.low.value,
    row.low.p_success,
    row.high.value,
    row.high.p_success,
  );
  const crossingQty =
    estimatedCrossing !== null ? formatSensitivityQuantity(estimatedCrossing, row.unit) : null;

  let flippedSide: SensitivityFlipRange["flippedSide"];
  if (lowCrosses === true && highCrosses === true) {
    flippedSide = "both";
  } else if (lowCrosses === true) {
    flippedSide = "low";
  } else if (highCrosses === true) {
    flippedSide = "high";
  } else if (flipsVerdict === null) {
    flippedSide = "undetermined";
  } else {
    flippedSide = "none";
  }

  let flipRangeTextKo: string;
  let flipBadgeTextKo: string;
  let crossingDirectionTextKo: string | null = null;

  if (flipsVerdict === true) {
    flipBadgeTextKo = SENSITIVITY_DISPLAY_COPY.flipsBadgeText;
    const baseAbove = baselineP !== null && baselineP > SENSITIVITY_FLIP_THRESHOLD;
    const crossingDesc = baseAbove ? "50.0% 아래로 내려감" : "50.0% 위로 올라감";
    if (flippedSide === "low") {
      crossingDirectionTextKo = `하위 5% 분위수(${lowQty})에서 ${crossingDesc}`;
      flipRangeTextKo = crossingQty
        ? `뒤집는 범위: ${lowQty} 부근 (선형 추정 경계 약 ${crossingQty} 이하)`
        : `뒤집는 범위: 하위 5% 분위수 ${lowQty} 쪽에서 50.0% 경계 교차`;
    } else if (flippedSide === "high") {
      crossingDirectionTextKo = `상위 95% 분위수(${highQty})에서 ${crossingDesc}`;
      flipRangeTextKo = crossingQty
        ? `뒤집는 범위: ${highQty} 부근 (선형 추정 경계 약 ${crossingQty} 이상)`
        : `뒤집는 범위: 상위 95% 분위수 ${highQty} 쪽에서 50.0% 경계 교차`;
    } else {
      crossingDirectionTextKo = `5% (${lowQty})와 95% (${highQty}) 양쪽 모두에서 ${crossingDesc}`;
      flipRangeTextKo = `뒤집는 범위: 5% (${lowQty}) 및 95% (${highQty}) 양쪽 분위수에서 50.0% 경계 교차`;
    }
  } else if (flipsVerdict === null) {
    flipBadgeTextKo = SENSITIVITY_DISPLAY_COPY.flipUndeterminedBadgeText;
    flipRangeTextKo = `5% (${lowQty}) ~ 95% (${highQty}) 구간에서 판단 불가 표본으로 50.0% 교차 미결정`;
  } else {
    flipBadgeTextKo = SENSITIVITY_DISPLAY_COPY.noFlipBadgeText;
    flipRangeTextKo = `5% (${lowQty}) ~ 95% (${highQty}) 구간에서 50.0% 경계를 넘지 않음`;
  }

  return {
    flipsVerdict,
    threshold: SENSITIVITY_FLIP_THRESHOLD,
    lowCrosses,
    highCrosses,
    flippedSide,
    estimatedCrossingValue: estimatedCrossing,
    flipRangeTextKo,
    flipBadgeTextKo,
    crossingDirectionTextKo,
  };
}

/** Validate a `SensitivityReportPayload` against J-03 invariants before displaying. */
export function validateSensitivityReport(report: SensitivityReportPayload): readonly string[] {
  const errors: string[] = [];

  if (report.badge !== "sim") {
    errors.push(`SensitivityReport.badge must be "sim" (got ${String(report.badge)})`);
  }
  if (report.method !== SENSITIVITY_METHOD) {
    errors.push(`SensitivityReport.method must be "${SENSITIVITY_METHOD}"`);
  }

  const assumptionKeys = new Set<string>();
  for (const a of report.assumptions) {
    if (assumptionKeys.has(a.key)) {
      errors.push(`Duplicate assumption key in sensitivity report: "${a.key}"`);
    }
    assumptionKeys.add(a.key);
  }

  const seenRowKeys = new Set<string>();
  const sampledSet = new Set(report.baseline.sampled);
  for (let i = 0; i < report.rows.length; i++) {
    const row = report.rows[i]!;
    if (seenRowKeys.has(row.assumption_key)) {
      errors.push(`Duplicate sensitivity row key: "${row.assumption_key}"`);
    }
    seenRowKeys.add(row.assumption_key);
    if (!assumptionKeys.has(row.assumption_key)) {
      errors.push(`Sensitivity row "${row.assumption_key}" is missing its original assumption`);
    }
    if (!sampledSet.has(row.assumption_key)) {
      errors.push(`Sensitivity row "${row.assumption_key}" was not sampled in baseline verdict`);
    }
    if (
      Math.abs(row.low.quantile - SENSITIVITY_QUANTILE_LOW) > 1e-9 ||
      Math.abs(row.high.quantile - SENSITIVITY_QUANTILE_HIGH) > 1e-9
    ) {
      errors.push(
        `Sensitivity row "${row.assumption_key}" quantiles must be (0.05, 0.95)`,
      );
    }
    for (const [label, sc] of [
      ["low", row.low],
      ["high", row.high],
    ] as const) {
      if (sc.n_met + sc.n_failed + sc.n_undetermined !== sc.n_samples) {
        errors.push(
          `Scenario ${row.assumption_key}.${label} counts do not sum to n_samples`,
        );
      }
      if (sc.n_samples !== report.baseline.n_samples) {
        errors.push(
          `Scenario ${row.assumption_key}.${label} n_samples (${sc.n_samples}) differs from baseline (${report.baseline.n_samples})`,
        );
      }
      if (sc.seed !== report.baseline.seed) {
        errors.push(
          `Scenario ${row.assumption_key}.${label} seed (${sc.seed}) differs from baseline (${report.baseline.seed})`,
        );
      }
    }
  }

  for (const key of report.not_applied) {
    if (seenRowKeys.has(key)) {
      errors.push(`not_applied assumption "${key}" must not also appear in ranked rows`);
    }
  }

  return errors;
}

/**
 * Audit rendered text of `SensitivityDisplay` against V1 / design-system 9절 / SC-04 rules.
 * Returns violation strings (empty array = clean).
 */
export function auditSensitivityDisplayText(
  text: string,
  context: {
    readonly status: VerdictStatus;
    readonly comparedCount?: number;
    readonly anyFlipsVerdict?: boolean;
  },
): readonly string[] {
  const violations: string[] = [];

  for (const phrase of FORBIDDEN_SENSITIVITY_PHRASES) {
    if (text.includes(phrase)) {
      violations.push(`Forbidden phrase present: "${phrase}"`);
    }
  }

  if (context.status !== "FEASIBLE_FOUND") {
    if (!text.includes(SENSITIVITY_DISPLAY_COPY.notComputedPrefix)) {
      violations.push(
        `${context.status} must show explicit "${SENSITIVITY_DISPLAY_COPY.notComputedPrefix}"`,
      );
    }
    return violations;
  }

  if (context.comparedCount !== undefined && context.comparedCount < 2) {
    if (text.includes("민감도 1위") || text.includes("가장 크게 바꾼 가정")) {
      violations.push(
        `SC-04 revision-2 violation: must not claim "민감도 1위" or "가장 크게 바꾼 가정" when comparedCount=${context.comparedCount}`,
      );
    }
  }

  if (context.anyFlipsVerdict === false) {
    if (text.includes("판정을 뒤집는 가정") || text.includes("판정 뒤집음")) {
      violations.push(
        'V1 violation: must not claim "판정을 뒤집는 가정" or "판정 뒤집음" when no row crosses 0.5',
      );
    }
  }

  return violations;
}

// ---------------------------------------------------------------------------
// 4. View-model builder
// ---------------------------------------------------------------------------

function clampAxisPercent(valuePct: number, axisMaxPercent: number): number {
  if (axisMaxPercent <= 0) return 0;
  return Number(Math.min(100, Math.max(0, (valuePct / axisMaxPercent) * 100)).toFixed(2));
}

function resolveScenarioStats(scenario: SensitivityScenarioPayload): {
  readonly pSuccess: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
} {
  const determined = scenario.n_met + scenario.n_failed;
  if (determined < 1) {
    return { pSuccess: null, ciLow: null, ciHigh: null };
  }
  const computed = computeWilsonCi(scenario.n_met, determined);
  return {
    pSuccess: scenario.p_success ?? computed.p,
    ciLow: scenario.ci_low ?? computed.low,
    ciHigh: scenario.ci_high ?? computed.high,
  };
}

function buildScenarioViewModel(
  side: "low" | "high",
  row: SensitivityRowPayload,
  scenario: SensitivityScenarioPayload,
  baselineP: number | null,
  axisMaxPercent: number,
): SensitivityScenarioViewModel {
  const stats = resolveScenarioStats(scenario);
  const quantilePct = Math.round(scenario.quantile * 100);
  const quantileLabel = `q${String(quantilePct).padStart(2, "0")} (${quantilePct}%)`;
  const formattedValueText = formatSensitivityQuantity(scenario.value, row.unit);
  const crossesBaseline =
    scenario.crosses_baseline ?? crossesHalfThreshold(baselineP, stats.pSuccess);

  if (stats.pSuccess === null || stats.ciLow === null || stats.ciHigh === null) {
    return {
      side,
      quantile: scenario.quantile,
      quantileLabel,
      value: scenario.value,
      unit: row.unit,
      formattedValueText,
      valueSource: scenario.value_source,
      valueBadge: "estimate",
      verdictBadge: "sim",
      nSamples: scenario.n_samples,
      nMet: scenario.n_met,
      nFailed: scenario.n_failed,
      nUndetermined: scenario.n_undetermined,
      pSuccess: null,
      ciLow: null,
      ciHigh: null,
      percentText: "미결정",
      ciBracketText: "[미결정]",
      sampleSummaryText: `n = ${scenario.n_samples} 표본 (판단 불가 ${scenario.n_undetermined})`,
      crossesBaseline,
      ciLeftPercent: null,
      ciWidthPercent: null,
      pointPercent: null,
      barAriaLabel: `${row.label} ${quantileLabel} (${formattedValueText}): 판단된 표본 없음`,
    };
  }

  const pPct = stats.pSuccess * 100;
  const loPct = stats.ciLow * 100;
  const hiPct = stats.ciHigh * 100;
  const ciLeftPercent = clampAxisPercent(loPct, axisMaxPercent);
  const ciRightPercent = clampAxisPercent(hiPct, axisMaxPercent);
  const ciWidthPercent = Number(Math.max(0, ciRightPercent - ciLeftPercent).toFixed(2));
  const pointPercent = clampAxisPercent(pPct, axisMaxPercent);
  const sampleSummaryText =
    scenario.n_undetermined > 0
      ? `95% CI · n = ${scenario.n_samples} 표본 (판단 불가 ${scenario.n_undetermined})`
      : `95% CI · n = ${scenario.n_samples} 표본`;

  return {
    side,
    quantile: scenario.quantile,
    quantileLabel,
    value: scenario.value,
    unit: row.unit,
    formattedValueText,
    valueSource: scenario.value_source,
    valueBadge: "estimate",
    verdictBadge: "sim",
    nSamples: scenario.n_samples,
    nMet: scenario.n_met,
    nFailed: scenario.n_failed,
    nUndetermined: scenario.n_undetermined,
    pSuccess: stats.pSuccess,
    ciLow: stats.ciLow,
    ciHigh: stats.ciHigh,
    percentText: formatProbabilityPercent(stats.pSuccess),
    ciBracketText: formatCiBracket(stats.ciLow, stats.ciHigh),
    sampleSummaryText,
    crossesBaseline,
    ciLeftPercent,
    ciWidthPercent,
    pointPercent,
    barAriaLabel: `${row.label} ${quantileLabel} (${formattedValueText}): ${loPct.toFixed(1)}%에서 ${hiPct.toFixed(1)}%, 점 추정 ${pPct.toFixed(1)}%. 눈금 0%에서 ${axisMaxPercent}%`,
  };
}

function pickSharedAxisMaxPercent(
  report: SensitivityReportPayload,
  explicitMax?: number,
): number {
  if (explicitMax !== undefined && Number.isFinite(explicitMax) && explicitMax > 0) {
    return explicitMax;
  }
  let maxCiHighPct = 0;
  const baseStats = resolveScenarioStats({
    quantile: 0.5,
    value: 0,
    value_source: "original_assumption_distribution_quantile",
    assumptions_hash: report.baseline.assumptions_hash,
    seed: report.baseline.seed,
    platform: report.baseline.platform,
    n_samples: report.baseline.n_samples,
    n_met: report.baseline.n_met,
    n_failed: report.baseline.n_failed,
    n_undetermined: report.baseline.n_undetermined,
    p_success: report.baseline.p_success,
    ci_low: report.baseline.ci_low,
    ci_high: report.baseline.ci_high,
    crosses_baseline: null,
  });
  if (baseStats.ciHigh !== null) {
    maxCiHighPct = Math.max(maxCiHighPct, baseStats.ciHigh * 100);
  }
  let anyFlip = false;
  for (const row of report.rows) {
    if (row.flips_verdict === true) anyFlip = true;
    const lowStats = resolveScenarioStats(row.low);
    const highStats = resolveScenarioStats(row.high);
    if (lowStats.ciHigh !== null) maxCiHighPct = Math.max(maxCiHighPct, lowStats.ciHigh * 100);
    if (highStats.ciHigh !== null) maxCiHighPct = Math.max(maxCiHighPct, highStats.ciHigh * 100);
  }
  // If any row crosses 0.5, ensure the 50% threshold line is inside the axis range.
  if (anyFlip) {
    maxCiHighPct = Math.max(maxCiHighPct, 51);
  }
  return selectCiAxisMaxPercent(maxCiHighPct);
}

function buildBaselineViewModel(
  baseline: SensitivityBaselineVerdictPayload,
  axisMaxPercent: number,
): SensitivityBaselineViewModel {
  const platformSummary = summarizePlatformTag(baseline.platform);
  const determined = baseline.n_met + baseline.n_failed;
  if (determined < 1) {
    return {
      badge: "sim",
      pSuccess: null,
      ciLow: null,
      ciHigh: null,
      nSamples: baseline.n_samples,
      nMet: baseline.n_met,
      nFailed: baseline.n_failed,
      nUndetermined: baseline.n_undetermined,
      percentText: "미결정",
      ciBracketText: "[미결정]",
      sampleSummaryText: `n = ${baseline.n_samples} 표본 (판단 불가 ${baseline.n_undetermined})`,
      seed: baseline.seed,
      platformSummary,
      pointPercent: null,
      ciLeftPercent: null,
      ciWidthPercent: null,
      barAriaLabel: `기준 판정: 판단된 표본 없음 (n = ${baseline.n_samples})`,
    };
  }

  const ci =
    baseline.n_samples >= 2
      ? buildWilsonConfidenceInterval({
          nSamples: baseline.n_samples,
          nMet: baseline.n_met,
          nFailed: baseline.n_failed,
          nUndetermined: baseline.n_undetermined,
          pSuccess: baseline.p_success,
          ciLow: baseline.ci_low,
          ciHigh: baseline.ci_high,
        })
      : null;

  const computed = computeWilsonCi(baseline.n_met, determined);
  const pSuccess = ci?.pSuccess ?? baseline.p_success ?? computed.p;
  const ciLow = ci?.ciLow ?? baseline.ci_low ?? computed.low;
  const ciHigh = ci?.ciHigh ?? baseline.ci_high ?? computed.high;
  const ciLeftPercent = clampAxisPercent(ciLow * 100, axisMaxPercent);
  const ciRightPercent = clampAxisPercent(ciHigh * 100, axisMaxPercent);
  const ciWidthPercent = Number(Math.max(0, ciRightPercent - ciLeftPercent).toFixed(2));
  const pointPercent = clampAxisPercent(pSuccess * 100, axisMaxPercent);

  return {
    badge: "sim",
    pSuccess,
    ciLow,
    ciHigh,
    nSamples: baseline.n_samples,
    nMet: baseline.n_met,
    nFailed: baseline.n_failed,
    nUndetermined: baseline.n_undetermined,
    percentText: formatProbabilityPercent(pSuccess),
    ciBracketText: formatCiBracket(ciLow, ciHigh),
    sampleSummaryText:
      baseline.n_undetermined > 0
        ? `95% CI · n = ${baseline.n_samples} 표본 (판단 불가 ${baseline.n_undetermined})`
        : `95% CI · n = ${baseline.n_samples} 표본`,
    seed: baseline.seed,
    platformSummary,
    pointPercent,
    ciLeftPercent,
    ciWidthPercent,
    barAriaLabel: `기준 판정 신뢰구간: ${(ciLow * 100).toFixed(1)}%에서 ${(ciHigh * 100).toFixed(1)}%, 점 추정 ${(pSuccess * 100).toFixed(1)}%. 눈금 0%에서 ${axisMaxPercent}%`,
  };
}

function buildRowTooltip(params: {
  readonly row: SensitivityRowPayload;
  readonly lowVm: SensitivityScenarioViewModel;
  readonly highVm: SensitivityScenarioViewModel;
  readonly baselineVm: SensitivityBaselineViewModel;
  readonly effectTextKo: string;
  readonly directionDesc: SensitivityDirectionDescriptor;
  readonly flipRange: SensitivityFlipRange;
  readonly assumptionBadge: Badge;
  readonly canClaimRank: boolean;
  readonly rank: number;
}): {
  readonly titleKo: string;
  readonly bodyKo: string;
  readonly caveatKo: string;
} {
  const rankPrefix = params.canClaimRank ? `${params.rank}위 · ` : "";
  const titleKo = `${rankPrefix}${params.row.label} 민감도 영향 (${params.effectTextKo})`;

  const lines: string[] = [
    `값 배지: ${VALUE_BADGE_LABELS[params.assumptionBadge]} · 기준 p_success ${params.baselineVm.percentText} ${params.baselineVm.ciBracketText}.`,
    `5% 분위수(${params.lowVm.formattedValueText}) → ${params.lowVm.percentText} ${params.lowVm.ciBracketText}, 95% 분위수(${params.highVm.formattedValueText}) → ${params.highVm.percentText} ${params.highVm.ciBracketText} (Δ ${params.effectTextKo}).`,
    params.directionDesc.descriptionKo,
    params.flipRange.flipRangeTextKo + ".",
  ];

  return {
    titleKo,
    bodyKo: lines.join(" "),
    caveatKo: `${SENSITIVITY_DISPLAY_COPY.derivedPinSourceNote} ${SENSITIVITY_LIMIT_LABEL_KO}`,
  };
}

/**
 * Convert a J-03 `SensitivityReportPayload` into J-04a `VerdictSensitivityItem[]` so `VerdictCard`
 * and `SensitivityDisplay` stay on one contract without duplicating computation.
 */
export function toVerdictSensitivityItems(
  report: SensitivityReportPayload,
): readonly VerdictSensitivityItem[] {
  const sorted = [...report.rows].sort(compareSensitivityRows);
  const items: VerdictSensitivityItem[] = [];
  for (const row of sorted) {
    const lowStats = resolveScenarioStats(row.low);
    const highStats = resolveScenarioStats(row.high);
    const baseP = report.baseline.p_success;
    // Choose the scenario with larger distance from baseline (or high if equal/undetermined).
    const lowDist =
      lowStats.pSuccess !== null && baseP !== null ? Math.abs(lowStats.pSuccess - baseP) : -1;
    const highDist =
      highStats.pSuccess !== null && baseP !== null ? Math.abs(highStats.pSuccess - baseP) : -1;
    const useLow = lowDist > highDist && lowStats.pSuccess !== null;
    const chosenScenario = useLow ? row.low : row.high;
    const chosenStats = useLow ? lowStats : highStats;
    if (
      chosenStats.pSuccess === null ||
      chosenStats.ciLow === null ||
      chosenStats.ciHigh === null
    ) {
      continue;
    }
    const lowQty = formatSensitivityQuantity(row.low.value, row.unit);
    const highQty = formatSensitivityQuantity(row.high.value, row.unit);
    items.push({
      key: row.assumption_key,
      label: row.label,
      perturbationText: `5% ${lowQty} ↔ 95% ${highQty}`,
      pSuccess: chosenStats.pSuccess,
      ciLow: chosenStats.ciLow,
      ciHigh: chosenStats.ciHigh,
      nSamples: chosenScenario.n_samples,
      flipsVerdict: row.flips_verdict === true,
      badge: "sim",
    });
  }
  return items;
}

/**
 * Build the complete normalized `SensitivityDisplayViewModel` from a J-03 `SensitivityReportPayload`
 * (or non-`FEASIBLE_FOUND` verdict status).
 */
export function buildSensitivityDisplayViewModel(
  report: SensitivityReportPayload | null | undefined,
  options: BuildSensitivityDisplayOptions = {},
): SensitivityDisplayViewModel {
  const status: VerdictStatus = options.status ?? "FEASIBLE_FOUND";
  const isStale = options.isStale ?? false;

  if (status !== "FEASIBLE_FOUND") {
    const descriptor = VERDICT_STATUS_DESCRIPTORS[status];
    const reason = descriptor.sensitivityNotComputedReason ?? "민감도를 산출하지 않았습니다";
    return {
      status,
      isComputed: false,
      notComputedReasonText: `${SENSITIVITY_DISPLAY_COPY.notComputedPrefix} · ${reason}`,
      isStale,
      method: SENSITIVITY_METHOD,
      badge: "sim",
      axisMinPercent: 0,
      axisMaxPercent: 100,
      flipThresholdAxisPercent: null,
      baseline: null,
      rows: [],
      notApplied: [],
      fixed: [],
      dominantFlipAssumption: null,
      dominantFlipRow: null,
      comparedCount: 0,
      canClaimRank: false,
      anyFlipsVerdict: false,
      headerLabelKo: `${SENSITIVITY_DISPLAY_COPY.sectionHeading} · 미산출`,
      headlineTextKo: `${SENSITIVITY_DISPLAY_COPY.notComputedPrefix} · ${reason}`,
      summarySentenceKo: `${SENSITIVITY_DISPLAY_COPY.notComputedPrefix} · ${reason}`,
      methodLabels: [],
      platformSummary: null,
    };
  }

  if (!report) {
    return {
      status,
      isComputed: true,
      notComputedReasonText: null,
      isStale,
      method: SENSITIVITY_METHOD,
      badge: "sim",
      axisMinPercent: 0,
      axisMaxPercent: 100,
      flipThresholdAxisPercent: 50,
      baseline: null,
      rows: [],
      notApplied: [],
      fixed: [],
      dominantFlipAssumption: null,
      dominantFlipRow: null,
      comparedCount: 0,
      canClaimRank: false,
      anyFlipsVerdict: false,
      headerLabelKo: "민감도 · 비교한 가정 없음",
      headlineTextKo: "민감도 분석 결과 없음",
      summarySentenceKo: SENSITIVITY_DISPLAY_COPY.emptyRowsNotice,
      methodLabels: [
        SENSITIVITY_METHOD_LABEL_KO,
        SENSITIVITY_FLIP_LABEL_KO,
        SENSITIVITY_LIMIT_LABEL_KO,
      ],
      platformSummary: null,
    };
  }

  const axisMaxPercent = pickSharedAxisMaxPercent(report, options.axisMaxPercent);
  const flipThresholdAxisPercent =
    axisMaxPercent >= 50 ? clampAxisPercent(50, axisMaxPercent) : null;
  const baselineVm = buildBaselineViewModel(report.baseline, axisMaxPercent);

  const assumptionByKey = new Map<string, Assumption>();
  for (const a of report.assumptions) {
    assumptionByKey.set(a.key, a);
  }

  // Enforce canonical J-03 ranking order regardless of incoming row order.
  const sortedRows = [...report.rows].sort(compareSensitivityRows);
  const comparedCount = sortedRows.length;
  const canClaimRank = comparedCount >= 2;

  const maxAbsEffect = sortedRows.reduce((acc, row) => {
    const eff =
      row.effect ??
      (row.high.p_success !== null && row.low.p_success !== null
        ? row.high.p_success - row.low.p_success
        : null);
    return eff !== null ? Math.max(acc, Math.abs(eff)) : acc;
  }, 0);

  const rowVms: SensitivityRowViewModel[] = sortedRows.map((row, idx) => {
    const rank = idx + 1;
    const assumption = assumptionByKey.get(row.assumption_key);
    const assumptionBadge: Badge = assumption?.value.badge ?? "default";
    const assumptionSource = assumption?.value.source;
    const dist = assumption?.distribution;
    const distributionBadge: Badge | undefined =
      dist && dist.kind !== "fixed" ? dist.badge : undefined;
    const distributionSource: Source | undefined =
      dist && dist.kind !== "fixed" ? dist.source : undefined;

    const lowVm = buildScenarioViewModel(
      "low",
      row,
      row.low,
      baselineVm.pSuccess,
      axisMaxPercent,
    );
    const highVm = buildScenarioViewModel(
      "high",
      row,
      row.high,
      baselineVm.pSuccess,
      axisMaxPercent,
    );

    const effect =
      row.effect !== undefined
        ? row.effect
        : lowVm.pSuccess !== null && highVm.pSuccess !== null
          ? highVm.pSuccess - lowVm.pSuccess
          : null;
    const absEffect = effect !== null ? Math.abs(effect) : null;
    const effectTextKo = formatSignedEffectPp(effect);
    const direction = classifySensitivityDirection(effect);
    const directionDescriptor = SENSITIVITY_DIRECTION_DESCRIPTORS[direction];
    const flipRange = buildSensitivityFlipRange(row, baselineVm.pSuccess);

    const magnitudeBarPercent =
      absEffect === null
        ? 0
        : maxAbsEffect > SENSITIVITY_NEUTRAL_EPSILON
          ? Number(Math.min(100, Math.max(0, (absEffect / maxAbsEffect) * 100)).toFixed(2))
          : 0;

    let impactSpanLeftPercent: number | null = null;
    let impactSpanWidthPercent: number | null = null;
    if (lowVm.pointPercent !== null && highVm.pointPercent !== null) {
      impactSpanLeftPercent = Math.min(lowVm.pointPercent, highVm.pointPercent);
      impactSpanWidthPercent = Number(
        Math.abs(highVm.pointPercent - lowVm.pointPercent).toFixed(2),
      );
    }

    const lowQty = lowVm.formattedValueText;
    const highQty = highVm.formattedValueText;
    const rangeTextKo = `5% ${lowQty} → 95% ${highQty}`;

    const nominalValue = assumption ? assumption.value.value : null;
    const nominalFormattedText =
      nominalValue !== null ? formatSensitivityQuantity(nominalValue, row.unit) : null;

    const tooltip = buildRowTooltip({
      row,
      lowVm,
      highVm,
      baselineVm,
      effectTextKo,
      directionDesc: directionDescriptor,
      flipRange,
      assumptionBadge,
      canClaimRank,
      rank,
    });

    const isDominantFlip =
      report.dominant_flip_assumption !== null &&
      report.dominant_flip_assumption === row.assumption_key &&
      flipRange.flipsVerdict === true;

    const cardItem: VerdictSensitivityItem | null =
      highVm.pSuccess !== null && highVm.ciLow !== null && highVm.ciHigh !== null
        ? {
            key: row.assumption_key,
            label: row.label,
            perturbationText: rangeTextKo,
            pSuccess: highVm.pSuccess,
            ciLow: highVm.ciLow,
            ciHigh: highVm.ciHigh,
            nSamples: highVm.nSamples,
            flipsVerdict: flipRange.flipsVerdict === true,
            badge: "sim",
          }
        : null;

    const barAriaLabel =
      effect !== null
        ? `${canClaimRank ? `${rank}위 ` : ""}${row.label}: ${rangeTextKo}, 확률 변화 ${effectTextKo}, ${directionDescriptor.shortLabelKo}, ${flipRange.flipBadgeTextKo}`
        : `${row.label}: ${rangeTextKo}, 확률 변화 미결정`;

    return {
      rank,
      assumptionKey: row.assumption_key,
      label: row.label,
      unit: row.unit,
      assumptionBadge,
      assumptionSource,
      distributionBadge,
      distributionSource,
      nominalValue,
      nominalFormattedText,
      rangeTextKo,
      low: lowVm,
      high: highVm,
      effect,
      absEffect,
      effectTextKo,
      magnitudeBarPercent,
      impactSpanLeftPercent,
      impactSpanWidthPercent,
      direction,
      directionDescriptor,
      flipRange,
      isDominantFlip,
      tooltipTitleKo: tooltip.titleKo,
      tooltipBodyKo: tooltip.bodyKo,
      tooltipCaveatKo: tooltip.caveatKo,
      barAriaLabel,
      cardItem,
    };
  });

  const dominantFlipRow = rowVms.find((r) => r.flipRange.flipsVerdict === true) ?? null;
  const dominantFlipAssumption = dominantFlipRow?.assumptionKey ?? null;
  const anyFlipsVerdict = dominantFlipRow !== null;

  // SC-04 revision-2 + D0-02c honesty rule:
  // - Only claim "1위 / 가장 크게" when >= 2 assumptions were compared.
  // - Only claim "판정을 뒤집는 가정" when a row strictly crosses 0.5.
  let headerLabelKo: string;
  if (canClaimRank) {
    headerLabelKo = anyFlipsVerdict
      ? "민감도 1위 · 판정을 뒤집는 가정"
      : "민감도 1위 · 확률을 가장 크게 바꾼 가정";
  } else if (comparedCount === 1) {
    headerLabelKo = anyFlipsVerdict
      ? "민감도 · 판정을 뒤집는 가정 (비교한 가정 1개)"
      : "민감도 · 이 가정을 바꾸면 확률이 달라집니다 (비교한 가정 1개)";
  } else {
    headerLabelKo = "민감도 · 비교한 가정 없음";
  }

  const headlineRow = dominantFlipRow ?? rowVms[0] ?? null;
  const headlineTextKo = headlineRow ? headlineRow.label : "민감도 분석 결과 없음";

  let summarySentenceKo: string;
  if (comparedCount === 0) {
    summarySentenceKo = SENSITIVITY_DISPLAY_COPY.emptyRowsNotice;
  } else if (canClaimRank) {
    const top = rowVms[0]!;
    summarySentenceKo = anyFlipsVerdict && dominantFlipRow
      ? `비교한 가정 ${comparedCount}개 중 ${dominantFlipRow.label}이(가) 50.0% 판정 경계를 교차했습니다 (${dominantFlipRow.flipRange.flipRangeTextKo}).`
      : `비교한 가정 ${comparedCount}개 중 ${top.label}의 확률 변화(${top.effectTextKo})가 가장 큽니다. 측정된 5%·95% 구간에서 50.0% 판정 경계를 넘은 가정은 없습니다.`;
  } else {
    const only = rowVms[0]!;
    summarySentenceKo = anyFlipsVerdict
      ? `비교한 가정 1개(${only.label})가 50.0% 판정 경계를 교차했습니다 (${only.flipRange.flipRangeTextKo}).`
      : `비교한 가정 1개(${only.label})에서 확률 변화는 ${only.effectTextKo}이며, 50.0% 판정 경계를 넘지 않았습니다.`;
  }

  const notApplied: UnrankedSensitivityAssumption[] = report.not_applied.map((key) => {
    const a = assumptionByKey.get(key);
    return {
      key,
      label: a?.label ?? key,
      category: "not_applied",
      badge: a?.value.badge ?? "default",
      source: a?.value.source,
      valueText: a ? formatSensitivityQuantity(a.value.value, a.value.unit as Unit) : "—",
      reasonKo: `미적용: 가정 '${key}'는 모델이 소비하지 않아 민감도를 측정하지 않았다`,
    };
  });

  const fixed: UnrankedSensitivityAssumption[] = report.fixed.map((key) => {
    const a = assumptionByKey.get(key);
    return {
      key,
      label: a?.label ?? key,
      category: "fixed",
      badge: a?.value.badge ?? "default",
      source: a?.value.source,
      valueText: a ? formatSensitivityQuantity(a.value.value, a.value.unit as Unit) : "—",
      reasonKo: "고정값: 분포 퍼짐이 없어 분위수 민감도를 측정하지 않았다",
    };
  });

  const methodLabels =
    report.labels.length > 0
      ? report.labels
      : [SENSITIVITY_METHOD_LABEL_KO, SENSITIVITY_FLIP_LABEL_KO, SENSITIVITY_LIMIT_LABEL_KO];

  return {
    status,
    isComputed: true,
    notComputedReasonText: null,
    isStale,
    method: report.method,
    badge: report.badge,
    axisMinPercent: 0,
    axisMaxPercent,
    flipThresholdAxisPercent,
    baseline: baselineVm,
    rows: rowVms,
    notApplied,
    fixed,
    dominantFlipAssumption,
    dominantFlipRow,
    comparedCount,
    canClaimRank,
    anyFlipsVerdict,
    headerLabelKo,
    headlineTextKo,
    summarySentenceKo,
    methodLabels,
    platformSummary: baselineVm.platformSummary,
  };
}

// ---------------------------------------------------------------------------
// 5. React Component (`SensitivityDisplay`)
// ---------------------------------------------------------------------------

/**
 * Verdict sensitivity display (`J-04c`, SC-04 S1 summary row + S3 expanded rank list).
 *
 * Features:
 * - Collapsible summary bar following SC-04 S1 / rev2 rules (shows rank 1 only when >= 2 rows).
 * - Per-assumption sensitivity impact bars + q05/q95 95% Wilson CI bars on a shared probability axis,
 *   using uniform L2 evidence tone (`--kin-color-evidence-l2`) — zero green/red pass-fail coding.
 * - Flip-range disclosure and 50.0% boundary indicator only when strictly crossed.
 * - Direction indicators (`↑` / `↓` / `→` / `?` + Korean text) without colour-only encoding.
 * - V5 `ValueBadge` on every probability (`sim` / `stale`), quantile pin (`estimate`), and source
 *   assumption (`sim` / `cite` / `default` / `declared` / `estimate`), all focusable and inspectable.
 * - Accessible tooltips (hover, focus, button toggle, `Esc` dismiss) explaining impact & caveats.
 * - Separate disclosure of `not_applied` and `fixed` rows plus J-03 method/limit labels.
 * - Non-`FEASIBLE_FOUND` verdicts explicitly show `"민감도 미산출 · <이유>"`.
 */
function renderV5Badge(params: {
  readonly kind: Badge;
  readonly stale?: boolean;
  readonly controlName: string;
  readonly ariaLabel: string;
  readonly onClick: () => void;
}): ReactElement {
  const extra: Record<string, unknown> = { "data-ctl": params.controlName };
  const badgeProps: ValueBadgeProps =
    params.kind === "sim"
      ? {
          ...extra,
          kind: "sim",
          stale: params.stale ?? false,
          "aria-label": params.ariaLabel,
          onClick: params.onClick,
        }
      : {
          ...extra,
          kind: params.kind,
          "aria-label": params.ariaLabel,
          onClick: params.onClick,
        };
  return createElement(ValueBadge, badgeProps);
}

export function SensitivityDisplay(props: SensitivityDisplayProps): ReactElement {
  const vm = buildSensitivityDisplayViewModel(props.report, {
    status: props.status,
    isStale: props.isStale,
    axisMaxPercent: props.axisMaxPercent,
  });

  const instanceId = useId();
  const listRegionId = `${instanceId}-sensitivity-region`;
  const [uncontrolledExpanded, setUncontrolledExpanded] = useState<boolean>(
    props.defaultExpanded ?? true,
  );
  const [uncontrolledTooltipKey, setUncontrolledTooltipKey] = useState<string | null>(null);
  const [methodOpen, setMethodOpen] = useState<boolean>(false);

  const isExpanded = props.expanded ?? uncontrolledExpanded;
  const activeTooltipKey =
    props.activeTooltipKey !== undefined ? props.activeTooltipKey : uncontrolledTooltipKey;

  const setExpanded = (next: boolean): void => {
    if (props.expanded === undefined) {
      setUncontrolledExpanded(next);
    }
    props.onExpandedChange?.(next);
  };

  const setTooltipKey = (next: string | null): void => {
    if (props.activeTooltipKey === undefined) {
      setUncontrolledTooltipKey(next);
    }
    props.onTooltipChange?.(next);
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLElement>): void => {
    if (event.key === "Escape" && activeTooltipKey !== null) {
      event.stopPropagation();
      setTooltipKey(null);
    }
  };

  // Non-FEASIBLE_FOUND: explicit "민감도 미산출 · 이유" (V1 / SC-04 S4-S6)
  if (!vm.isComputed) {
    return createElement(
      "section",
      {
        "aria-label": SENSITIVITY_DISPLAY_COPY.sectionHeading,
        "data-sensitivity-display": "1",
        "data-verdict-status": vm.status,
        "data-sensitivity-computed": "0",
        className: "kin-sens-display kin-sens-display--not-computed",
      },
      createElement(
        "div",
        { className: "kin-verdict-non-feasible-block" },
        createElement(
          "div",
          { className: "kin-verdict-card__caption" },
          SENSITIVITY_DISPLAY_COPY.sectionHeading,
        ),
        createElement(
          "div",
          {
            className: "kin-verdict-card__not-computed",
            "data-sens-not-computed": "1",
          },
          createElement(
            "span",
            { className: "kin-verdict-card__strong" },
            SENSITIVITY_DISPLAY_COPY.notComputedPrefix,
          ),
          vm.notComputedReasonText
            ? vm.notComputedReasonText.slice(SENSITIVITY_DISPLAY_COPY.notComputedPrefix.length)
            : "",
        ),
      ),
    );
  }

  const renderScenarioBar = (
    row: SensitivityRowViewModel,
    sc: SensitivityScenarioViewModel,
  ): ReactElement => {
    const inspectPinBadge = (): void => {
      props.onInspectBadge?.({
        kind: "value",
        controlName: `분위수 값 배지: ${row.label} ${sc.quantileLabel}`,
        badge: sc.valueBadge,
        label: `${row.label} ${sc.quantileLabel}: ${sc.formattedValueText}`,
        source: {
          ref: `J-03 one-at-a-time pin: q=${sc.quantile} derived from original assumption '${row.assumptionKey}' distribution`,
          locator: "kinetra_judge.sensitivity._quantile",
        },
      });
    };

    const inspectSimBadge = (): void => {
      props.onInspectBadge?.({
        kind: "value",
        controlName: `확률 값 배지: ${row.label} ${sc.quantileLabel}`,
        badge: sc.verdictBadge,
        label: `${row.label} ${sc.quantileLabel} (${sc.formattedValueText}): ${sc.percentText} ${sc.ciBracketText}`,
        stale: vm.isStale,
      });
    };

    return createElement(
      "div",
      {
        key: `${row.assumptionKey}-${sc.side}`,
        className: "kin-sens-scenario",
        "data-sens-scenario": sc.side,
        "data-crosses-baseline":
          sc.crossesBaseline === true ? "1" : sc.crossesBaseline === false ? "0" : "undetermined",
      },
      createElement(
        "div",
        { className: "kin-sens-scenario__meta" },
        createElement(
          "span",
          { className: "kin-verdict-card__mono kin-sens-scenario__quantile" },
          sc.quantileLabel,
        ),
        createElement(
          "span",
          { className: "kin-verdict-card__mono kin-sens-scenario__pin" },
          sc.formattedValueText,
        ),
        renderV5Badge({
          kind: sc.valueBadge,
          controlName: `분위수 배지: ${row.label} ${sc.side}`,
          ariaLabel: `${row.label} ${sc.quantileLabel} 고정값 배지 ${VALUE_BADGE_LABELS[sc.valueBadge]}. 누르면 근거를 엽니다`,
          onClick: inspectPinBadge,
        }),
        sc.crossesBaseline === true
          ? createElement(
              "span",
              {
                className: "kin-sens-scenario__cross-tag",
                "data-sens-cross-tag": "1",
              },
              "50% 교차",
            )
          : null,
      ),
      createElement(
        "div",
        { className: "kin-verdict-sens-item__vals" },
        createElement(
          "span",
          { className: "kin-verdict-card__mono" },
          `${sc.percentText} ${sc.ciBracketText}`,
        ),
        renderV5Badge({
          kind: sc.verdictBadge,
          stale: vm.isStale,
          controlName: `시뮬 배지: ${row.label} ${sc.side}`,
          ariaLabel: vm.isStale
            ? `값 배지 시뮬 오래됨. 누르면 근거를 엽니다`
            : `값 배지 시뮬. 누르면 근거를 엽니다`,
          onClick: inspectSimBadge,
        }),
      ),
      sc.ciLeftPercent !== null && sc.ciWidthPercent !== null && sc.pointPercent !== null
        ? createElement(
            "div",
            {
              role: "img",
              "aria-label": sc.barAriaLabel,
              className: "kin-verdict-ci-bar kin-verdict-ci-bar--sm",
              "data-sens-ci-bar": sc.side,
            },
            createElement("div", { className: "kin-verdict-ci-bar__track" }),
            vm.flipThresholdAxisPercent !== null
              ? createElement("div", {
                  className: "kin-sens-ci-bar__threshold",
                  "data-threshold-marker": "1",
                  style: { left: `${vm.flipThresholdAxisPercent}%` },
                  "aria-hidden": true,
                })
              : null,
            vm.baseline?.pointPercent !== null && vm.baseline?.pointPercent !== undefined
              ? createElement("div", {
                  className: "kin-sens-ci-bar__baseline",
                  "data-baseline-marker": "1",
                  style: { left: `${vm.baseline.pointPercent}%` },
                  "aria-hidden": true,
                })
              : null,
            createElement("div", {
              className: "kin-verdict-ci-bar__range",
              style: {
                left: `${sc.ciLeftPercent}%`,
                width: `${sc.ciWidthPercent}%`,
              },
            }),
            createElement("div", {
              className: "kin-verdict-ci-bar__point",
              style: { left: `${sc.pointPercent}%` },
            }),
          )
        : createElement(
            "div",
            { className: "kin-verdict-card__muted", "data-sens-ci-undetermined": "1" },
            "판단된 표본이 없어 신뢰구간 막대를 그릴 수 없습니다.",
          ),
      createElement(
        "div",
        { className: "kin-verdict-ci-scale kin-verdict-card__mono" },
        createElement("span", null, `${vm.axisMinPercent}%`),
        createElement("span", null, sc.sampleSummaryText),
        createElement("span", null, `${vm.axisMaxPercent}%`),
      ),
    );
  };

  const renderRow = (row: SensitivityRowViewModel): ReactElement => {
    const tooltipId = `${instanceId}-tooltip-${row.assumptionKey}`;
    const isTooltipOpen = activeTooltipKey === row.assumptionKey;

    const inspectAssumptionBadge = (): void => {
      props.onInspectBadge?.({
        kind: "value",
        controlName: `가정 배지: ${row.label}`,
        badge: row.assumptionBadge,
        label: row.nominalFormattedText
          ? `${row.label}: ${row.nominalFormattedText}`
          : row.label,
        source: row.assumptionSource,
      });
    };

    const toggleTooltip = (): void => {
      setTooltipKey(isTooltipOpen ? null : row.assumptionKey);
    };

    return createElement(
      "li",
      {
        key: row.assumptionKey,
        className: `kin-verdict-sens-item kin-sens-row${row.isDominantFlip ? " kin-sens-row--dominant-flip" : ""}`,
        "data-sens-row": row.assumptionKey,
        "data-sens-rank": String(row.rank),
        "data-sens-direction": row.direction,
        "data-sens-flips":
          row.flipRange.flipsVerdict === true
            ? "1"
            : row.flipRange.flipsVerdict === false
              ? "0"
              : "undetermined",
        onMouseLeave: () => {
          if (props.activeTooltipKey === undefined && isTooltipOpen) {
            setTooltipKey(null);
          }
        },
      },
      // Top header: rank + label + V5 assumption badge + effect + tooltip trigger
      createElement(
        "div",
        { className: "kin-verdict-sens-item__head" },
        vm.canClaimRank
          ? createElement(
              "span",
              {
                className: "kin-verdict-card__mono kin-sens-row__rank",
                "data-sens-rank-num": String(row.rank),
              },
              String(row.rank),
            )
          : null,
        props.onSelectAssumption
          ? createElement(
              "button",
              {
                type: "button",
                className: "kin-verdict-sens-item__label kin-sens-row__label-btn",
                "data-ctl": `가정 이동: ${row.label}`,
                onClick: () => props.onSelectAssumption?.(row.assumptionKey),
              },
              row.label,
            )
          : createElement(
              "span",
              { className: "kin-verdict-sens-item__label" },
              row.label,
            ),
        renderV5Badge({
          kind: row.assumptionBadge,
          controlName: `가정 값 배지: ${row.label}`,
          ariaLabel: `${row.label} 가정 배지 ${VALUE_BADGE_LABELS[row.assumptionBadge]}. 누르면 근거를 엽니다`,
          onClick: inspectAssumptionBadge,
        }),
        createElement(
          "button",
          {
            type: "button",
            className: "kin-sens-tooltip-trigger",
            "data-ctl": `민감도 설명: ${row.label}`,
            "aria-label": `${row.label} ${SENSITIVITY_DISPLAY_COPY.tooltipButtonLabel}`,
            "aria-expanded": isTooltipOpen,
            "aria-describedby": isTooltipOpen ? tooltipId : undefined,
            onClick: toggleTooltip,
            onMouseEnter: () => {
              if (props.activeTooltipKey === undefined) {
                setTooltipKey(row.assumptionKey);
              }
            },
            onFocus: () => {
              if (props.activeTooltipKey === undefined) {
                setTooltipKey(row.assumptionKey);
              }
            },
          },
          "?",
        ),
      ),
      // Sub-header: quantile range, signed delta, direction indicator, flip tag
      createElement(
        "div",
        { className: "kin-sens-row__summary" },
        createElement(
          "span",
          { className: "kin-verdict-card__caption kin-sens-row__range" },
          row.rangeTextKo,
        ),
        createElement(
          "span",
          {
            className: "kin-verdict-card__mono kin-sens-row__delta",
            "data-sens-effect": row.effectTextKo,
          },
          `Δ ${row.effectTextKo}`,
        ),
        createElement(
          "span",
          {
            className: "kin-sens-direction",
            "data-sens-direction-indicator": row.direction,
            "aria-label": row.directionDescriptor.shortLabelKo,
          },
          createElement(
            "span",
            { className: "kin-sens-direction__glyph", "aria-hidden": true },
            row.directionDescriptor.glyph,
          ),
          " ",
          row.directionDescriptor.shortLabelKo,
        ),
        createElement(
          "span",
          {
            className: `kin-sens-flip-tag${row.flipRange.flipsVerdict === true ? " kin-sens-flip-tag--flips" : ""}`,
            "data-sens-flip-badge": "1",
          },
          row.flipRange.flipBadgeTextKo,
        ),
      ),
      // Impact magnitude bar (uniform L2 evidence tone, never pass/fail red/green)
      createElement(
        "div",
        {
          role: "img",
          "aria-label": row.barAriaLabel,
          className: "kin-sens-impact-bar",
          "data-sens-impact-bar": row.assumptionKey,
          "data-magnitude-pct": String(row.magnitudeBarPercent),
        },
        createElement("div", { className: "kin-sens-impact-bar__track" }),
        createElement("div", {
          className: "kin-sens-impact-bar__fill",
          style: { width: `${row.magnitudeBarPercent}%` },
        }),
      ),
      // Flip range explanation line
      createElement(
        "div",
        {
          className: "kin-verdict-card__caption kin-sens-row__flip-range",
          "data-sens-flip-range": row.assumptionKey,
        },
        row.flipRange.flipRangeTextKo,
      ),
      // Accessible tooltip explaining sensitivity impact and J-03 caveats
      isTooltipOpen
        ? createElement(
            "div",
            {
              id: tooltipId,
              role: "tooltip",
              className: "kin-sens-tooltip",
              "data-sens-tooltip": row.assumptionKey,
            },
            createElement("div", { className: "kin-sens-tooltip__title" }, row.tooltipTitleKo),
            createElement("div", { className: "kin-sens-tooltip__body" }, row.tooltipBodyKo),
            createElement("div", { className: "kin-sens-tooltip__caveat" }, row.tooltipCaveatKo),
          )
        : null,
      // Paired q05 & q95 95% Wilson CI bars
      createElement(
        "div",
        { className: "kin-sens-scenarios" },
        renderScenarioBar(row, row.low),
        renderScenarioBar(row, row.high),
      ),
    );
  };

  const renderUnrankedList = (
    title: string,
    explanation: string,
    items: readonly UnrankedSensitivityAssumption[],
    dataAttr: string,
  ): ReactElement | null => {
    if (items.length === 0) return null;
    return createElement(
      "div",
      { className: "kin-sens-unranked", [dataAttr]: "1" },
      createElement(
        "div",
        { className: "kin-verdict-card__caption" },
        `${title} · ${items.length}개`,
      ),
      createElement("div", { className: "kin-verdict-card__muted" }, explanation),
      createElement(
        "ul",
        { className: "kin-sens-unranked__list" },
        ...items.map((item) =>
          createElement(
            "li",
            {
              key: item.key,
              className: "kin-sens-unranked__item",
              "data-unranked-key": item.key,
            },
            createElement("span", { className: "kin-sens-unranked__label" }, item.label),
            createElement("span", { className: "kin-verdict-card__mono" }, item.valueText),
            renderV5Badge({
              kind: item.badge,
              controlName: `미측정 가정 배지: ${item.label}`,
              ariaLabel: `${item.label} 값 배지 ${VALUE_BADGE_LABELS[item.badge]}. 누르면 근거를 엽니다`,
              onClick: () =>
                props.onInspectBadge?.({
                  kind: "value",
                  controlName: `미측정 가정 배지: ${item.label}`,
                  badge: item.badge,
                  label: `${item.label}: ${item.valueText}`,
                  source: item.source,
                }),
            }),
          ),
        ),
      ),
    );
  };

  return createElement(
    "section",
    {
      "aria-label": SENSITIVITY_DISPLAY_COPY.sectionHeading,
      "data-sensitivity-display": "1",
      "data-verdict-status": vm.status,
      "data-sensitivity-computed": "1",
      "data-compared-count": String(vm.comparedCount),
      "data-any-flips": vm.anyFlipsVerdict ? "1" : "0",
      className: "kin-sens-display",
      onKeyDown: handleKeyDown,
    },
    // SC-04 S1 summary row / accordion trigger
    createElement(
      "button",
      {
        type: "button",
        className: "kin-verdict-sens-btn",
        "data-ctl": vm.canClaimRank ? "민감도 1위" : "민감도 줄",
        "aria-expanded": isExpanded,
        "aria-controls": listRegionId,
        onClick: () => setExpanded(!isExpanded),
      },
      createElement(
        "span",
        { className: "kin-verdict-sens-btn__text" },
        createElement("span", { className: "kin-verdict-card__caption" }, vm.headerLabelKo),
        createElement("span", { className: "kin-verdict-sens-btn__name" }, vm.headlineTextKo),
      ),
      createElement(
        "span",
        { className: "kin-verdict-card__caption" },
        vm.canClaimRank
          ? SENSITIVITY_DISPLAY_COPY.rankSummaryActionLabel
          : SENSITIVITY_DISPLAY_COPY.singleSummaryActionLabel,
      ),
      isExpanded ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
    ),
    // SC-04 S3 expanded detail region
    isExpanded
      ? createElement(
          "div",
          {
            id: listRegionId,
            role: "region",
            "aria-label": SENSITIVITY_DISPLAY_COPY.rankListAriaLabel,
            className: "kin-verdict-section-body kin-sens-body",
            "data-sens-expanded": "1",
          },
          vm.isStale
            ? createElement(
                "div",
                { className: "kin-verdict-card__caption", "data-sens-stale": "1" },
                SENSITIVITY_DISPLAY_COPY.staleNotice,
              )
            : null,
          createElement(
            "div",
            { className: "kin-verdict-card__caption" },
            SENSITIVITY_DISPLAY_COPY.subtitleCaption,
          ),
          // Baseline anchor row
          vm.baseline
            ? createElement(
                "div",
                {
                  className: "kin-sens-baseline",
                  "data-sens-baseline": "1",
                },
                createElement(
                  "div",
                  { className: "kin-sens-baseline__top" },
                  createElement(
                    "span",
                    { className: "kin-verdict-card__caption" },
                    SENSITIVITY_DISPLAY_COPY.baselineLabel,
                  ),
                  createElement(
                    "span",
                    { className: "kin-verdict-card__mono" },
                    `${vm.baseline.percentText} ${vm.baseline.ciBracketText}`,
                  ),
                  renderV5Badge({
                    kind: vm.baseline.badge,
                    stale: vm.isStale,
                    controlName: "기준 판정 시뮬 배지",
                    ariaLabel: vm.isStale
                      ? "기준 판정 값 배지 시뮬 오래됨. 누르면 근거를 엽니다"
                      : "기준 판정 값 배지 시뮬. 누르면 근거를 엽니다",
                    onClick: () =>
                      props.onInspectBadge?.({
                        kind: "value",
                        controlName: "기준 판정 시뮬 배지",
                        badge: "sim",
                        label: `기준 판정: ${vm.baseline!.percentText} ${vm.baseline!.ciBracketText} (seed=${vm.baseline!.seed})`,
                        stale: vm.isStale,
                      }),
                  }),
                ),
                createElement(
                  "div",
                  { className: "kin-verdict-card__caption kin-verdict-card__mono" },
                  `${vm.baseline.sampleSummaryText} · seed ${vm.baseline.seed} · ${vm.baseline.platformSummary.shortTag}`,
                ),
              )
            : null,
          // Ranked per-assumption list
          vm.rows.length > 0
            ? createElement(
                "ol",
                {
                  className: "kin-verdict-sens-list",
                  "data-sens-rank-list": "1",
                },
                ...vm.rows.map((row) => renderRow(row)),
              )
            : createElement(
                "div",
                { className: "kin-verdict-card__muted", "data-sens-empty": "1" },
                SENSITIVITY_DISPLAY_COPY.emptyRowsNotice,
              ),
          // Honest summary sentence ("보인 것만 말함")
          createElement(
            "div",
            {
              className: "kin-verdict-card__body kin-sens-summary",
              "data-sens-summary": "1",
            },
            vm.summarySentenceKo,
          ),
          // Separate disclosure of unconsumed (`not_applied`) and fixed assumptions
          renderUnrankedList(
            SENSITIVITY_DISPLAY_COPY.notAppliedHeading,
            SENSITIVITY_DISPLAY_COPY.notAppliedExplanation,
            vm.notApplied,
            "data-sens-not-applied",
          ),
          renderUnrankedList(
            SENSITIVITY_DISPLAY_COPY.fixedHeading,
            SENSITIVITY_DISPLAY_COPY.fixedExplanation,
            vm.fixed,
            "data-sens-fixed",
          ),
          // Collapsible method & limitations disclosure (V1)
          createElement(
            "div",
            { className: "kin-sens-method" },
            createElement(
              "button",
              {
                type: "button",
                className: "kin-verdict-acc-head",
                "data-ctl": "민감도 계산 방법",
                "aria-expanded": methodOpen,
                onClick: () => setMethodOpen((prev) => !prev),
              },
              methodOpen ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
              createElement(
                "span",
                { className: "kin-verdict-acc-head__title" },
                SENSITIVITY_DISPLAY_COPY.methodHeading,
              ),
            ),
            methodOpen
              ? createElement(
                  "ul",
                  {
                    className: "kin-verdict-model-labels",
                    "data-sens-method-labels": "1",
                  },
                  ...vm.methodLabels.map((lbl, idx) =>
                    createElement(
                      "li",
                      { key: `${idx}-${lbl}`, className: "kin-verdict-model-labels__item" },
                      lbl,
                    ),
                  ),
                )
              : null,
          ),
        )
      : null,
  );
}
