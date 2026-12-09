/**
 * J-04d Failure Report & Timeline Linking (`FailureReportTimeline`, issue #174, SC-06 S7/S9/S10/S11/S12 & SC-04 S12).
 *
 * Authority:
 * - Issue #174 `[J-04d] 실패 리포트와 타임라인 연결` (G1, V1, V5; precedes: #139 X-04c, #227 D1-02, #171 J-04a, #458 J-06)
 * - `docs/plan/studio-plan.md` 4.5절 (물리 판정 표시), 4.6절 (실패·파단), 16절 (PC-02)
 * - `docs/architecture/failure-cause.md` & `packages/judge/src/kinetra_judge/failure_cause.py`
 *   (J-06 `FailureCauseReport`, `FailureCause`, `SimValue`, 5 kinds + `unclassified`)
 * - `design/briefs/sc-06.md` & `design/exports/sc-06/source/{S6,S7,S8,S9,S10,S11,S12,S15}.dc.html`
 * - `design/briefs/sc-04.md` & `design/exports/sc-04/source/S12.dc.html`
 * - `design/briefs/design-system.md` 4절 (값 배지 5종), 5절 (증거 색 = 증거 강도), 6절 (타임라인 표식), 9절 (금지 문구)
 *
 * Honesty & design invariants (V1, V4, V5, PC-02, SC-06, SC-04):
 * 1. Strict pass-through of J-06 `FailureCauseReport` (PC-02):
 *    - Cause kind (`overturn`, `slip`, `torque_shortage`, `propellant_depleted`, `break`), timestamp (`tick`,
 *      `time_s`), `measured`, `threshold`, `margin_ratio`, `criterion`, and `unclassified` are rendered
 *      verbatim from J-06. The UI NEVER recomputes causes from raw frames, NEVER invents a cause when
 *      `unclassified === true`, and NEVER drops or alters J-06's margin ratios or units.
 *    - Non-failed runs (`goal_status: "met" | "undetermined" | null`) always display 0 causes with
 *      explicit V1 honesty text ("이번 실행에서는 성공 조건을 충족했습니다. 표본 하나이며 판정이 아닙니다. 실패 원인 0건"
 *      or "성공 조건이 없어 원인을 분류하지 않았습니다." or undetermined notice).
 * 2. Three distinct marker types on the timeline (SC-06 4.1절, same evidence colour, triple-encoded by shape + label + lane):
 *    - Upper lane (`up`, intended actions): `◇` (`separation`, `"분리"` — intended separation, NEVER a failure cause).
 *    - Lower lane (`dn`, run-induced events): `▲` (`overturn` / `slip` / `torque_shortage` / `propellant_depleted` /
 *      `unclassified`) and `✕` (`break` — always tagged `"단순화 모델"`, plus `"시간 간격 민감: 파단 결과가 약한 증거"`
 *      when timestep-sensitive per X-10).
 *    - Break events that J-06 did NOT classify as a failure cause (e.g. after failure tick or in a met/no-goal run)
 *      are marked `"사건으로만 기록"` and kept out of the failure-cause list (only in the collapsed event log).
 *    - Intended separations (`SeparationEvent`, `reason === "intended_separation"`) are NEVER placed in the failure
 *      cause list; they appear only on the upper lane (`◇`) and in the separate collapsed non-cause log
 *      (`"의도한 분리 · N건 기록 · 실패 원인이 아닙니다"`).
 * 3. Bidirectional timeline ↔ report navigation:
 *    - Clicking a failure marker (`▲` or cause-classified `✕`) seeks the timeline to the matching recorded frame
 *      (exact tick or nearest buffered frame, read-only over `Frame[]` — V4) and opens/expands that cause item
 *      in the report card (1 step).
 *    - Clicking a cause item's timestamp link (`2.4 s`) or jump button seeks the timeline to that failure frame
 *      and selects/focuses the corresponding timeline marker (`[`, `]` and `ArrowLeft`/`ArrowRight` step across
 *      markers; `Esc` closes active popover first, then closes the report card).
 *    - Only one cause accordion item is expanded at a time (SC-06 0절 rule 4).
 * 4. Evidence colour = strength ONLY (SC-06 0절 rule 6, design-system 5.2절):
 *    - In Run mode (`mode === "run"`), markers and card use L1 tone (`"1회 실행. 판정이 아닙니다"`).
 *    - In Judge rollout inspection (`mode === "verdict_sample"`), markers and card use L2 tone
 *      (`"L2 · 판정 표본 중 하나"`, `"표본 중 하나이며 대표 결과가 아닙니다"`).
 *    - Invalidated runs (`invalidated === true`) use `evidence.none` tone with `"무효: 이전 설계의 실행입니다. 다시 실행해야 이 설계의 결과가 됩니다"`.
 *    - Zero green/red pass-fail colour coding, zero `color.status.*` on physical failures, zero `primary` buttons
 *      inside the report card or timeline marker track.
 * 5. V5 badge provenance on every displayed numeric value:
 *    - Every timestamp (`time_s`), `measured`, `threshold`, and `margin_ratio` renders its SI unit and a
 *      focusable, never-disabled `ValueBadge` (`sim`, or `stale` when offline; optional threshold badge override
 *      when supplied from provenance metadata). Clicking any badge invokes `onInspectBadge` with full provenance.
 * 6. Zero hardcoded planet gravity or liquid density literals anywhere in this module.
 */

import type {
  Badge,
  BreakEvent,
  Frame,
  SeparationEvent,
  Source,
  Unit,
} from "@kinetra/schemas";
import { ValueBadge, VALUE_BADGE_LABELS, type ValueBadgeProps } from "@kinetra/ui";
import { createElement, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import { ChevronDownIcon, ChevronRightIcon, StrengthBarsSvg } from "../icons.tsx";
import {
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  TIMELINE_COPY,
  type TimelineFrameEntry,
  type TimelineState,
} from "../timeline/contract.ts";
import {
  findNearestFrameIndexByTick,
  findNearestFrameIndexByTime,
  formatSimTimeAria,
  formatSimTimeS,
  type TimelineController,
} from "../timeline/engine.ts";
import {
  FORBIDDEN_PREVIEW_VERDICT_TERMS,
  FORBIDDEN_VERDICT_CARD_PHRASES,
  type BadgeInspectionTarget,
} from "./card.ts";

// ---------------------------------------------------------------------------
// 1. Canonical constants & J-06 mirror strings (PC-02 / SC-06 / SC-04 S12)
// ---------------------------------------------------------------------------

/** Canonical five J-06 failure cause kinds (`kinetra_judge/failure_cause.py`). */
export const FAILURE_CAUSE_KINDS = [
  "overturn",
  "slip",
  "torque_shortage",
  "propellant_depleted",
  "break",
] as const;

export type FailureCauseKind = (typeof FAILURE_CAUSE_KINDS)[number];

/** Display kinds including J-06's explicit `unclassified` sentinel. */
export const FAILURE_DISPLAY_KINDS = [...FAILURE_CAUSE_KINDS, "unclassified"] as const;
export type FailureDisplayKind = (typeof FAILURE_DISPLAY_KINDS)[number];

/** Goal evaluation status from J-02a (`kinetra_judge/goal.py::Status`). */
export type FailureReportGoalStatus = "met" | "failed" | "undetermined" | null;

/** Evidence context in which the failure report is shown (SC-06 S9 vs SC-04 S12). */
export type FailureReportMode = "run" | "verdict_sample";

/** Timeline marker visual glyph shapes (SC-06 4.1절). */
export type FailureMarkerShape = "triangle" | "cross" | "diamond";

/** Timeline marker lane: `up` = intended action (`◇`), `dn` = run-induced event (`▲`/`✕`). */
export type FailureMarkerLane = "up" | "dn";

/** Mirrors `kinetra_judge.failure_cause.CAUSE_RULE`. */
export const J06_CAUSE_RULE_KO =
  "원인은 성공 조건이 실패로 확정된 시점 또는 그 이전에 임계를 넘은 관측 사건이며, 인과를 증명한 것이 아니다";

/** Mirrors `kinetra_judge.failure_cause.NOT_VERDICT`. */
export const J06_NOT_VERDICT_KO =
  "1회 실행 기록의 실패 원인 분류이며 판정이 아닙니다";

/** Mirrors `kinetra_judge.failure_cause.OBSERVATION_DISTINCTION`. */
export const J06_OBSERVATION_DISTINCTION_KO =
  "관측된 사건과 실패 원인은 다르다. 성공한 실행과 성공 조건이 없는 실행은 원인을 분류하지 않는다";

/** Mirrors `kinetra_judge.failure_cause.CRITERIA`. */
export const J06_CRITERIA_KO: Readonly<Record<FailureCauseKind, string>> = Object.freeze({
  overturn: "지면에 닿아 있는 동안 무게중심 투영의 지지 다각형 부호 거리 < 0 m",
  slip: "접촉 쌍의 접선력 합 > 0이고 접선력 합 ≥ 마찰 한계(쿨롱 솔버의 미끄럼 포화)",
  torque_shortage: "모터 명령의 영속도 요구 토크 > 현재 속도와 공급 상태에서 가능한 토크",
  propellant_depleted: "추력 요구 중 탱크 잔량 0 kg이고 요구 추진제 공급 충족률 < 1",
  break: "reason=over_threshold인 결합 해제 이벤트(결합 하중 > 결합 임계)",
});

/** Per-kind Korean label, shape, lane, and measured/threshold field labels (SC-06 4.1절, S7, S9, S10, S11). */
export interface FailureCauseKindDescriptor {
  readonly kind: FailureDisplayKind;
  readonly labelKo: string;
  readonly shape: "triangle" | "cross";
  readonly glyphText: "▲" | "✕";
  readonly lane: "dn";
  readonly measuredLabelKo: string;
  readonly thresholdLabelKo: string;
  readonly isSimplifiedModel: boolean;
  readonly marginHintKo: string;
}

export const FAILURE_CAUSE_DESCRIPTORS: Readonly<
  Record<FailureDisplayKind, FailureCauseKindDescriptor>
> = Object.freeze({
  overturn: {
    kind: "overturn",
    labelKo: "전복",
    shape: "triangle",
    glyphText: "▲",
    lane: "dn",
    measuredLabelKo: "부호 지지 여유",
    thresholdLabelKo: "지지 다각형 경계",
    isSimplifiedModel: false,
    marginHintKo: "임계 대비 여유가 음수이면 무게중심 투영이 지지 다각형 밖으로 벗어난 비율입니다.",
  },
  slip: {
    kind: "slip",
    labelKo: "슬립",
    shape: "triangle",
    glyphText: "▲",
    lane: "dn",
    measuredLabelKo: "접선력 합",
    thresholdLabelKo: "마찰 한계 합",
    isSimplifiedModel: false,
    marginHintKo: "임계 대비 여유가 음수이면 접선력이 마찰 한계를 넘은 비율입니다.",
  },
  torque_shortage: {
    kind: "torque_shortage",
    labelKo: "토크 부족",
    shape: "triangle",
    glyphText: "▲",
    lane: "dn",
    measuredLabelKo: "요구 토크",
    thresholdLabelKo: "가능 토크",
    isSimplifiedModel: false,
    marginHintKo: "임계 대비 여유가 음수이면 요구 토크가 가능 토크를 넘은 비율입니다.",
  },
  propellant_depleted: {
    kind: "propellant_depleted",
    labelKo: "추진제 고갈",
    shape: "triangle",
    glyphText: "▲",
    lane: "dn",
    measuredLabelKo: "요구 평균 추력",
    thresholdLabelKo: "공급 가능 평균 추력",
    isSimplifiedModel: false,
    marginHintKo: "임계 대비 여유가 음수이면 탱크 잔량 0 상태에서 추력 요구를 채우지 못한 비율입니다.",
  },
  break: {
    kind: "break",
    labelKo: "파단",
    shape: "cross",
    glyphText: "✕",
    lane: "dn",
    measuredLabelKo: "결합 하중",
    thresholdLabelKo: "결합 임계",
    isSimplifiedModel: true,
    marginHintKo: "임계 대비 여유가 음수이면 결합 하중이 결합 임계를 넘은 비율입니다.",
  },
  unclassified: {
    kind: "unclassified",
    labelKo: "분류되지 않음",
    shape: "triangle",
    glyphText: "▲",
    lane: "dn",
    measuredLabelKo: "측정값",
    thresholdLabelKo: "임계값",
    isSimplifiedModel: false,
    marginHintKo: "성공 조건이 처음 실패로 확정된 시점이며 분류된 임계 초과 사건이 없습니다.",
  },
});

/** Canonical SC-06 & SC-04 S12 honesty and UI copy. */
export const FAILURE_REPORT_COPY = Object.freeze({
  heading: "실패 리포트",
  closeLabel: "닫기",
  backToVerdictLabel: "판정 카드로",
  l1HonestyLabel: L1_HONESTY_LABEL,
  l1HonestyLabelNarrow: L1_HONESTY_LABEL_NARROW,
  l2SampleBadgeLabel: "L2 · 판정 표본 중 하나",
  l2SampleSubtext: "판정 표본 중 하나의 롤아웃입니다. 대표 결과가 아닙니다.",
  l3HonestyLabel: L3_HONESTY_LABEL,
  invalidatedBanner: TIMELINE_COPY.invalidatedBanner,
  staleNotice: "오래됨 · 엔진 연결 끊김으로 최신 시뮬 결과를 다시 계산할 수 없습니다",
  /** Fixed SC-06 4.2절 / S9 / S10 honesty sentences. */
  notCausationFixed:
    "성공 조건이 실패하기 전에 임계를 넘은 사건입니다. 원인을 증명한 것은 아닙니다.",
  singleRunFooterFixed: "1회 실행의 기록이고 판정이 아닙니다",
  agentCitationNote: "에이전트 설명은 이 카드의 수치만 인용합니다",
  /** Unclassified (SC-06 S11). */
  unclassifiedLabel: "분류되지 않음",
  unclassifiedMarginNone: "분류된 임계가 없습니다",
  unclassifiedFixed: "성공 조건이 실패하기 전에 임계를 넘은 사건이 없었습니다.",
  unclassifiedTimeNote: "시점은 성공 조건이 처음 실패로 확정된 때입니다.",
  unclassifiedSummary: "이번 실행에서는 성공 조건이 실패했습니다. 원인으로 분류된 사건 0건",
  /** Zero-cause states (SC-06 S12). */
  metGoalFixed:
    "이번 실행에서는 성공 조건을 충족했습니다. 표본 하나이며 판정이 아닙니다. 실패 원인 0건",
  noGoalFixed: "성공 조건이 없어 원인을 분류하지 않았습니다.",
  noGoalSubtext: "성공 조건은 성공 조건 편집(J-02b)에서 정합니다.",
  undeterminedFixed:
    "이번 실행에서는 성공 조건을 확정하지 못해 원인을 분류하지 않았습니다. 표본 하나이며 판정이 아닙니다. 실패 원인 0건",
  beforeRunNotice: "실행 기록이 없습니다. 1회 실행을 먼저 누르세요.",
  /** Break & Separation honesty labels (SC-06 S6 / S8 / S10). */
  simplifiedModelBadge: "단순화 모델",
  simplifiedModelNote: "결합부 임계값 모델입니다. 정밀 해석이 아닙니다.",
  debrisSimulatedNote: "풀려 나간 조각은 끝까지 시뮬됩니다",
  timestepSensitiveBreakNotice: "시간 간격 민감: 파단 결과가 약한 증거",
  recordedAsEventOnlyLabel: "사건으로만 기록",
  classifiedAsCauseLabel: "실패 원인으로 분류됨",
  separationLabel: "분리",
  separationNotCauseNote: "의도한 분리 · 실패 원인이 아닙니다",
  /** Navigation & provenance labels. */
  prevFailureLabel: "이전 실패",
  nextFailureLabel: "다음 실패",
  jumpToTimelineLabel: "타임라인으로 이동",
  markerTrackAriaLabel:
    "표식 줄. 위 줄은 의도한 일, 아래 줄은 실행이 일으킨 일. 왼쪽·오른쪽 화살표 또는 [ ] 키로 이동",
  j06SourceTag: "J-06 분류 결과",
  /** Field row labels (SC-06 S9 / SC-04 S12). */
  rowCause: "원인",
  rowSubject: "대상",
  rowFailedCondition: "실패한 조건",
  rowTime: "시점",
  rowMeasured: "측정값",
  rowThreshold: "임계값",
  rowMargin: "임계 대비 여유",
  rowCriterion: "판정 기준",
} as const);

/** Normalized clustering threshold along the timeline axis (2.5% of run span) for `+n` overlap badges. */
export const DEFAULT_MARKER_CLUSTER_THRESHOLD = 0.025;

/** Unit display formatting map matching SI notation across Studio (`N*m` -> `N·m`, `N*s` -> `N·s`, etc.). */
const UNIT_DISPLAY_MAP: Readonly<Record<string, string>> = Object.freeze({
  "1": "",
  "N*m": "N·m",
  "N*s": "N·s",
  "N*s/m": "N·s/m",
  "N*m/rad": "N·m/rad",
  "Pa*s": "Pa·s",
  "kg*m^2": "kg·m²",
  "m^2": "m²",
  "m^3": "m³",
  "m/s^2": "m/s²",
  "kg/m^3": "kg/m³",
  "W/m^2": "W/m²",
});

// ---------------------------------------------------------------------------
// 2. Data contracts (exact wire mirror of J-06 `FailureCauseReport` + Studio linkage)
// ---------------------------------------------------------------------------

/** Exact wire mirror of `kinetra_judge.failure_cause.SimValue`. */
export interface FailureSimValuePayload {
  readonly value: number;
  readonly unit: Unit;
  readonly badge: "sim";
}

/** Exact wire mirror of `kinetra_judge.failure_cause.FailureCause`. */
export interface FailureCausePayload {
  readonly kind: FailureCauseKind;
  readonly tick: number;
  readonly time_s: number;
  readonly subject: string;
  readonly related?: string | null;
  readonly measured: FailureSimValuePayload;
  readonly threshold: FailureSimValuePayload;
  readonly margin_ratio: number;
  readonly criterion: string;
  readonly details?: Readonly<Record<string, number>>;
}

/** Exact wire mirror of `kinetra_judge.failure_cause.FailureCauseReport`. */
export interface FailureCauseReportPayload {
  readonly run_id: string;
  readonly badge: "sim";
  readonly is_verdict: false;
  readonly goal_status: FailureReportGoalStatus;
  readonly failure_tick?: number | null;
  readonly failure_time_s?: number | null;
  readonly causes: readonly FailureCausePayload[];
  readonly unclassified: boolean;
  readonly rule?: string;
  readonly labels?: readonly string[];
}

/** Optional per-cause provenance metadata (e.g. threshold source or X-10 timestep sensitivity for breaks). */
export interface FailureCauseSupplementalMeta {
  /** Override badge for the threshold value if threshold came from `default`/`cite`/`declared` spec. */
  readonly thresholdBadge?: Badge;
  readonly thresholdSource?: Source;
  /** Human-readable display name for `subject` (e.g. joint or actuator display label). */
  readonly subjectDisplayName?: string;
  /** Human-readable display name for `related` (e.g. tank or contact target). */
  readonly relatedDisplayName?: string;
  /** True when X-10 flagged this break as timestep-sensitive (`약한 증거`, SC-06 S6b). */
  readonly timestepSensitiveBreak?: boolean;
}

/** Optional run provenance metadata attached to V5 `sim` badge inspections (seed, dt, hashes). */
export interface FailureRunProvenanceMeta {
  readonly seed?: number | null;
  readonly timestepS?: number | null;
  readonly planet?: string | null;
  readonly definitionHash?: string | null;
  /** Name of the failed goal condition from J-02b (shown in S11 unclassified view when available). */
  readonly failedConditionLabel?: string | null;
  /** For `mode === "verdict_sample"`, total Monte Carlo sample count `n` and rollout index. */
  readonly sampleIndex?: number | null;
  readonly sampleTotalCount?: number | null;
}

/** Resolved link between a report item / timeline marker and a buffered replay frame. */
export interface TimelineFrameLink {
  /** Target tick from J-06 or frame event. */
  readonly targetTick: number;
  /** Target simulated time [s] from J-06 or frame event. */
  readonly targetTimeS: number;
  /** Index inside `frames`, or `-1` when no frames are buffered. */
  readonly frameIndex: number;
  /** Matched frame's actual tick, or `null` when no frames are buffered. */
  readonly resolvedTick: number | null;
  /** Matched frame's actual `sim_time_s`, or `null` when no frames are buffered. */
  readonly resolvedTimeS: number | null;
  /** True when `resolvedTick === targetTick` exactly (not merely nearest). */
  readonly exactTickMatch: boolean;
  /** Normalized horizontal position along the timeline rail in `[0, 1]`. */
  readonly normalizedPosition: number;
}

/** One formatted numeric field with unit + V5 provenance badge. */
export interface FailureProvenanceField {
  readonly value: number;
  readonly unit: Unit;
  readonly displayUnit: string;
  readonly formattedValue: string;
  readonly formattedWithUnit: string;
  readonly badge: Badge;
  readonly badgeLabelKo: string;
  readonly source: Source;
  readonly stale: boolean;
}

/** Normalized failure item rendered in the report accordion & linked to a timeline marker. */
export interface FailureReportItem {
  readonly id: string;
  readonly index: number;
  readonly kind: FailureDisplayKind;
  readonly isUnclassified: boolean;
  readonly labelKo: string;
  readonly shape: "triangle" | "cross";
  readonly glyphText: "▲" | "✕";
  readonly lane: "dn";
  readonly tick: number;
  readonly timeS: number;
  readonly formattedTimeS: string;
  readonly ariaTimeKo: string;
  readonly subject: string | null;
  readonly subjectLabel: string | null;
  readonly related: string | null;
  readonly relatedLabel: string | null;
  /** Exact J-06 `measured` value + V5 badge, or `null` for `unclassified`. */
  readonly measured: FailureProvenanceField | null;
  /** Exact J-06 `threshold` value + V5 badge, or `null` for `unclassified`. */
  readonly threshold: FailureProvenanceField | null;
  /** Exact J-06 `margin_ratio` (dimensionless ratio, negative = outside threshold), or `null` for `unclassified`. */
  readonly marginRatio: number | null;
  /** Formatted percentage margin string (`"-16.7%"`), or `null` for `unclassified`. */
  readonly marginPercentText: string | null;
  /** Direct signed difference `threshold - measured` in J-06's native unit (display helper; never alters `marginRatio`). */
  readonly marginDeltaText: string | null;
  /** Formatted one-line summary of margin for popover/caption. */
  readonly marginSummaryText: string;
  readonly marginBadge: Badge | null;
  readonly marginSource: Source | null;
  readonly timeBadge: "sim";
  readonly timeSource: Source;
  /** Exact J-06 criterion sentence, or `null` for `unclassified`. */
  readonly criterion: string | null;
  /** Exact J-06 `details` bag (e.g. `reference_length_m` or `remaining_kg`). */
  readonly details: Readonly<Record<string, number>>;
  readonly isSimplifiedModel: boolean;
  readonly timestepSensitiveBreak: boolean;
  readonly frameLink: TimelineFrameLink;
  /** One-line summary for timeline marker popover (SC-06 4.1절: no duplication of full card). */
  readonly popoverSummaryKo: string;
  readonly ariaLabelKo: string;
}

/** Non-cause recorded event (intended separation `◇` or non-cause break `✕`, SC-06 S8/S10/S12). */
export interface NonCauseTimelineEvent {
  readonly id: string;
  readonly eventKind: "separation" | "non_cause_break";
  readonly labelKo: "분리" | "파단";
  readonly shape: "diamond" | "cross";
  readonly glyphText: "◇" | "✕";
  readonly lane: "up" | "dn";
  readonly tick: number;
  readonly timeS: number;
  readonly formattedTimeS: string;
  readonly subject: string;
  readonly joint: string;
  readonly summaryKo: string;
  readonly honestyNoteKo: string;
  readonly isSimplifiedModel: boolean;
  readonly impulseNs: number | null;
  readonly impulseBadge: Badge | null;
  readonly loadN: number | null;
  readonly thresholdN: number | null;
  readonly frameLink: TimelineFrameLink;
  readonly ariaLabelKo: string;
}

/** Unified timeline marker rendered on the two-lane SC-06 marker track. */
export interface FailureTimelineMarker {
  readonly id: string;
  /** Linked report item ID if this marker is a J-06 failure cause or `unclassified`; `null` for non-cause events. */
  readonly causeItemId: string | null;
  /** Linked non-cause event ID if `causeItemId === null`. */
  readonly nonCauseEventId: string | null;
  readonly isFailureCause: boolean;
  readonly isUnclassified: boolean;
  readonly kind: FailureDisplayKind | "separation" | "non_cause_break";
  readonly labelKo: string;
  readonly shape: FailureMarkerShape;
  readonly glyphText: "▲" | "✕" | "◇";
  readonly lane: FailureMarkerLane;
  readonly tick: number;
  readonly timeS: number;
  readonly formattedTimeS: string;
  readonly normalizedPosition: number;
  readonly isSimplifiedModel: boolean;
  readonly isWeakEvidence: boolean;
  readonly frameLink: TimelineFrameLink;
  readonly popoverSummaryKo: string;
  readonly ariaLabelKo: string;
}

/** Cluster of closely spaced markers on the same lane (SC-06 4.1절 `+n` collapse). */
export interface FailureMarkerCluster {
  readonly id: string;
  readonly lane: FailureMarkerLane;
  readonly normalizedPosition: number;
  readonly primary: FailureTimelineMarker;
  readonly markers: readonly FailureTimelineMarker[];
  readonly overflowCount: number;
}

/** Result returned when jumping to a failure marker or cause item. */
export interface FailureNavigationResult {
  readonly markerId: string;
  readonly causeItemId: string | null;
  readonly kind: FailureTimelineMarker["kind"];
  readonly labelKo: string;
  readonly targetTick: number;
  readonly targetTimeS: number;
  readonly frameLink: TimelineFrameLink;
  readonly timelineState: TimelineState | null;
  readonly announcementKo: string;
}

/** Validation issue returned by `validateFailureCauseReport`. */
export interface FailureReportValidationIssue {
  readonly code:
    | "non_finite_number"
    | "negative_tick"
    | "non_sim_badge"
    | "is_verdict_must_be_false"
    | "causes_on_non_failed_goal"
    | "unclassified_mismatch"
    | "unclassified_on_non_failed_goal"
    | "cause_after_failure_tick"
    | "invalid_cause_kind";
  readonly path: string;
  readonly message: string;
}

/** Input bundle for `buildFailureReportViewModel`. */
export interface FailureReportTimelineInput {
  readonly report: FailureCauseReportPayload | null;
  /** Recorded replay frames (either raw `Frame[]` or `TimelineState.frames`). */
  readonly frames?: readonly (Frame | TimelineFrameEntry)[];
  /** Optional `TimelineState` supplying frames, duration, current cursor, and invalidation state. */
  readonly timelineState?: TimelineState | null;
  /** Total timeline span [s] if known (e.g. planned duration); derived from frames/causes if omitted. */
  readonly durationS?: number | null;
  /** Display context: `"run"` (L1 single run, SC-06 S9) or `"verdict_sample"` (L2 rollout, SC-04 S12). */
  readonly mode?: FailureReportMode;
  /** Mark report & markers void when design or planet changed (SC-06 S15). */
  readonly invalidated?: boolean;
  /** Mark `sim` badges stale when engine link is lost (SC-06 S16b). */
  readonly isStale?: boolean;
  /** Optional supplemental metadata keyed by `${kind}:${tick}:${subject}` or `${subject}`. */
  readonly supplementalByCauseKey?: Readonly<Record<string, FailureCauseSupplementalMeta>>;
  /** Optional run provenance metadata for V5 badge inspection popovers. */
  readonly provenance?: FailureRunProvenanceMeta;
  /** Normalized clustering threshold along timeline axis (`0` disables clustering). */
  readonly clusterThreshold?: number;
}

/** Complete normalized view model produced by `buildFailureReportViewModel`. */
export interface FailureReportTimelineViewModel {
  readonly hasRun: boolean;
  readonly runId: string | null;
  readonly mode: FailureReportMode;
  readonly evidenceLevel: "L1" | "L2" | "none";
  readonly evidenceTone: "l1" | "l2" | "none";
  readonly evidenceStrengthBars: 0 | 2 | 3;
  readonly evidencePhraseKo: string;
  readonly invalidated: boolean;
  readonly isStale: boolean;
  /** Always `false`: J-06 failure classification is never a verdict (V1). */
  readonly isVerdict: false;
  readonly goalStatus: FailureReportGoalStatus;
  readonly failureTick: number | null;
  readonly failureTimeS: number | null;
  readonly unclassified: boolean;
  /** Summary header button label (`"실패 리포트 · 원인 N건"` / `"실패 리포트 · 없음"`). */
  readonly triggerLabelKo: string;
  /** Card summary sentence matching SC-06 S9/S10/S11/S12. */
  readonly summaryTextKo: string;
  readonly failedConditionLabel: string | null;
  readonly sampleContextNoteKo: string | null;
  readonly durationS: number;
  readonly minSimTimeS: number;
  readonly maxSimTimeS: number;
  /** Ordered failure items (J-06 causes, or single `unclassified` sentinel when `unclassified === true`). */
  readonly items: readonly FailureReportItem[];
  /** Number of J-06 classified causes (`0` for `unclassified`, `met`, `undetermined`, `null`). */
  readonly classifiedCauseCount: number;
  /** Intended separations (`◇`) recorded in `frames` — NEVER in `items`. */
  readonly separationEvents: readonly NonCauseTimelineEvent[];
  /** Non-cause break events (`✕`) recorded in `frames` (e.g. post-failure or met run) — NEVER in `items`. */
  readonly nonCauseBreakEvents: readonly NonCauseTimelineEvent[];
  /** Combined non-cause recorded events shown in the collapsed `"사건 목록"` / `"의도한 분리"` row. */
  readonly nonCauseEvents: readonly NonCauseTimelineEvent[];
  /** All timeline markers sorted by `(tick, lane, kind)`. */
  readonly markers: readonly FailureTimelineMarker[];
  /** Markers partitioned by lane (`up` = ◇ separations, `dn` = ▲/✕ failures & non-cause breaks). */
  readonly upperLaneMarkers: readonly FailureTimelineMarker[];
  readonly lowerLaneMarkers: readonly FailureTimelineMarker[];
  /** Overlap clusters for compact timeline rendering (`+n`). */
  readonly upperClusters: readonly FailureMarkerCluster[];
  readonly lowerClusters: readonly FailureMarkerCluster[];
  /** J-06 rule and honesty labels verbatim. */
  readonly ruleKo: string;
  readonly honestyLabels: readonly string[];
  readonly l3HonestyLabel: typeof L3_HONESTY_LABEL;
  readonly validationIssues: readonly FailureReportValidationIssue[];
}

// ---------------------------------------------------------------------------
// 3. Pure helpers: validation, formatting, frame linking, marker extraction
// ---------------------------------------------------------------------------

/** Format a schema `Unit` into readable SI display text (`"N*m"` -> `"N·m"`). */
export function formatDisplayUnit(unit: Unit | string): string {
  return UNIT_DISPLAY_MAP[unit] ?? unit;
}

/** Format a finite numeric quantity cleanly without trailing noise (`-0` normalized to `0`). */
export function formatFailureNumber(value: number, maxDecimals = 3): string {
  if (!Number.isFinite(value)) return "NaN";
  const cleaned = Object.is(value, -0) || Math.abs(value) < 1e-12 ? 0 : value;
  const abs = Math.abs(cleaned);
  if (abs === 0) return "0";
  if (abs >= 100) return cleaned.toFixed(1).replace(/\.0$/, "");
  if (abs >= 10) return cleaned.toFixed(Math.min(2, maxDecimals)).replace(/\.?0+$/, "");
  return cleaned.toFixed(maxDecimals).replace(/\.?0+$/, "");
}

/** Format a J-06 `margin_ratio` (e.g. `-0.16667` -> `"-16.7%"`, `0` -> `"0.0%"`). */
export function formatMarginRatioPercent(marginRatio: number): string {
  if (!Number.isFinite(marginRatio)) return "NaN";
  const pct = marginRatio * 100;
  const cleaned = Object.is(pct, -0) || Math.abs(pct) < 1e-9 ? 0 : pct;
  const sign = cleaned > 0 ? "+" : "";
  return `${sign}${cleaned.toFixed(1)}%`;
}

/** Build a stable lookup key for supplemental per-cause metadata. */
export function buildFailureCauseKey(
  cause: Pick<FailureCausePayload, "kind" | "tick" | "subject">,
): string {
  return `${cause.kind}:${cause.tick}:${cause.subject}`;
}

/** Validate a J-06 `FailureCauseReportPayload` against J-06 invariants (PC-02). */
export function validateFailureCauseReport(
  report: FailureCauseReportPayload,
): readonly FailureReportValidationIssue[] {
  const issues: FailureReportValidationIssue[] = [];
  const validKinds = new Set<string>(FAILURE_CAUSE_KINDS);

  if (report.badge !== "sim") {
    issues.push({
      code: "non_sim_badge",
      path: "badge",
      message: `J-06 report badge must be "sim" (got ${String(report.badge)})`,
    });
  }
  if (report.is_verdict !== false) {
    issues.push({
      code: "is_verdict_must_be_false",
      path: "is_verdict",
      message: "J-06 report is_verdict must be false (1회 실행은 판정이 아닙니다)",
    });
  }

  if (report.goal_status !== "failed") {
    if (report.causes.length > 0) {
      issues.push({
        code: "causes_on_non_failed_goal",
        path: "causes",
        message: `Non-failed goal (${String(report.goal_status)}) must have 0 causes`,
      });
    }
    if (report.unclassified) {
      issues.push({
        code: "unclassified_on_non_failed_goal",
        path: "unclassified",
        message: `Non-failed goal (${String(report.goal_status)}) cannot be unclassified`,
      });
    }
  } else {
    const expectedUnclassified = report.causes.length === 0;
    if (report.unclassified !== expectedUnclassified) {
      issues.push({
        code: "unclassified_mismatch",
        path: "unclassified",
        message: `Failed goal with ${report.causes.length} causes must have unclassified=${String(expectedUnclassified)}`,
      });
    }
  }

  if (report.failure_tick !== undefined && report.failure_tick !== null) {
    if (!Number.isInteger(report.failure_tick) || report.failure_tick < 0) {
      issues.push({
        code: "negative_tick",
        path: "failure_tick",
        message: `failure_tick must be a non-negative integer (got ${String(report.failure_tick)})`,
      });
    }
  }
  if (
    report.failure_time_s !== undefined &&
    report.failure_time_s !== null &&
    !Number.isFinite(report.failure_time_s)
  ) {
    issues.push({
      code: "non_finite_number",
      path: "failure_time_s",
      message: "failure_time_s must be finite",
    });
  }

  for (let i = 0; i < report.causes.length; i += 1) {
    const c = report.causes[i]!;
    const prefix = `causes[${i}]`;
    if (!validKinds.has(c.kind)) {
      issues.push({
        code: "invalid_cause_kind",
        path: `${prefix}.kind`,
        message: `Unknown J-06 failure cause kind: ${String(c.kind)}`,
      });
    }
    if (!Number.isInteger(c.tick) || c.tick < 0) {
      issues.push({
        code: "negative_tick",
        path: `${prefix}.tick`,
        message: `Cause tick must be a non-negative integer (got ${String(c.tick)})`,
      });
    }
    if (
      report.failure_tick !== undefined &&
      report.failure_tick !== null &&
      Number.isInteger(c.tick) &&
      c.tick > report.failure_tick
    ) {
      issues.push({
        code: "cause_after_failure_tick",
        path: `${prefix}.tick`,
        message: `Cause tick ${c.tick} exceeds failure_tick ${report.failure_tick}`,
      });
    }
    if (
      !Number.isFinite(c.time_s) ||
      !Number.isFinite(c.measured.value) ||
      !Number.isFinite(c.threshold.value) ||
      !Number.isFinite(c.margin_ratio)
    ) {
      issues.push({
        code: "non_finite_number",
        path: prefix,
        message: "Cause numeric fields (time_s, measured, threshold, margin_ratio) must be finite",
      });
    }
    if (c.measured.badge !== "sim" || c.threshold.badge !== "sim") {
      issues.push({
        code: "non_sim_badge",
        path: prefix,
        message: "J-06 SimValue badge must be \"sim\"",
      });
    }
  }

  return issues;
}

interface NormalizedFrameSlot {
  readonly index: number;
  readonly tick: number;
  readonly simTimeS: number;
  readonly frame: Frame;
}

function normalizeFrameSlots(
  frames?: readonly (Frame | TimelineFrameEntry)[],
  timelineState?: TimelineState | null,
): readonly NormalizedFrameSlot[] {
  const source = frames ?? timelineState?.frames ?? [];
  const slots: NormalizedFrameSlot[] = [];
  for (let i = 0; i < source.length; i += 1) {
    const raw = source[i]!;
    if ("frame" in raw && raw.frame && typeof raw.simTimeS === "number") {
      slots.push({
        index: i,
        tick: raw.tick,
        simTimeS: raw.simTimeS,
        frame: raw.frame,
      });
    } else {
      const f = raw as Frame;
      slots.push({
        index: i,
        tick: f.tick,
        simTimeS: f.sim_time_s,
        frame: f,
      });
    }
  }
  return slots;
}

function toTimelineFrameEntries(slots: readonly NormalizedFrameSlot[]): readonly TimelineFrameEntry[] {
  return slots.map((s) => ({
    index: s.index,
    tick: s.tick,
    simTimeS: s.simTimeS,
    receivedWallMs: null,
    frame: s.frame,
    posesByBody: {},
  }));
}

function computeNormalizedPosition(timeS: number, minTimeS: number, maxTimeS: number): number {
  const span = maxTimeS - minTimeS;
  if (!Number.isFinite(timeS) || !Number.isFinite(span) || span <= 0) {
    return 0;
  }
  return Math.max(0, Math.min(1, (timeS - minTimeS) / span));
}

/**
 * Resolve a J-06 failure tick / timestamp to the exact or nearest buffered replay frame.
 * Pure & read-only over `frames` (V4: never mutates frames).
 */
export function resolveTimelineFrameLink(params: {
  readonly targetTick: number;
  readonly targetTimeS: number;
  readonly frames: readonly TimelineFrameEntry[];
  readonly minSimTimeS: number;
  readonly maxSimTimeS: number;
}): TimelineFrameLink {
  const { targetTick, targetTimeS, frames, minSimTimeS, maxSimTimeS } = params;
  const normalizedPosition = computeNormalizedPosition(targetTimeS, minSimTimeS, maxSimTimeS);

  if (frames.length === 0) {
    return {
      targetTick,
      targetTimeS,
      frameIndex: -1,
      resolvedTick: null,
      resolvedTimeS: null,
      exactTickMatch: false,
      normalizedPosition,
    };
  }

  let idx = findNearestFrameIndexByTick(frames, targetTick);
  if (idx < 0) {
    idx = findNearestFrameIndexByTime(frames, targetTimeS);
  }
  const entry = idx >= 0 && idx < frames.length ? frames[idx]! : null;

  return {
    targetTick,
    targetTimeS,
    frameIndex: entry ? entry.index : -1,
    resolvedTick: entry ? entry.tick : null,
    resolvedTimeS: entry ? entry.simTimeS : null,
    exactTickMatch: entry !== null && entry.tick === targetTick,
    normalizedPosition,
  };
}

function makeSimSource(
  runId: string,
  detail: string,
  provenance?: FailureRunProvenanceMeta,
): Source {
  const parts: string[] = [`run:${runId}`, detail];
  if (provenance?.planet) parts.push(`planet=${provenance.planet}`);
  if (provenance?.seed !== undefined && provenance?.seed !== null) {
    parts.push(`seed=${provenance.seed}`);
  }
  if (provenance?.timestepS !== undefined && provenance?.timestepS !== null) {
    parts.push(`dt=${provenance.timestepS}s`);
  }
  return {
    ref: parts.join(" · "),
    locator: "J-06 failure_cause (sim)",
  };
}

function buildProvenanceField(params: {
  readonly value: number;
  readonly unit: Unit;
  readonly badge: Badge;
  readonly source: Source;
  readonly stale: boolean;
}): FailureProvenanceField {
  const displayUnit = formatDisplayUnit(params.unit);
  const formattedValue = formatFailureNumber(params.value);
  const formattedWithUnit = displayUnit ? `${formattedValue} ${displayUnit}` : formattedValue;
  return {
    value: params.value,
    unit: params.unit,
    displayUnit,
    formattedValue,
    formattedWithUnit,
    badge: params.badge,
    badgeLabelKo: VALUE_BADGE_LABELS[params.badge],
    source: params.source,
    stale: params.badge === "sim" ? params.stale : false,
  };
}

/**
 * Extract intended separations (`◇`) and non-cause break events (`✕`, e.g. breaks occurring after
 * `failure_tick` or during a met/no-goal run) from recorded `Frame[]` without ever misclassifying
 * them as J-06 failure causes.
 */
function extractNonCauseEvents(params: {
  readonly slots: readonly NormalizedFrameSlot[];
  readonly entries: readonly TimelineFrameEntry[];
  readonly classifiedBreakKeys: ReadonlySet<string>;
  readonly minSimTimeS: number;
  readonly maxSimTimeS: number;
  readonly goalStatus: FailureReportGoalStatus;
}): {
  readonly separationEvents: readonly NonCauseTimelineEvent[];
  readonly nonCauseBreakEvents: readonly NonCauseTimelineEvent[];
} {
  const { slots, entries, classifiedBreakKeys, minSimTimeS, maxSimTimeS, goalStatus } = params;
  const separations: NonCauseTimelineEvent[] = [];
  const nonCauseBreaks: NonCauseTimelineEvent[] = [];

  for (const slot of slots) {
    const events = slot.frame.events;
    if (!events || events.length === 0) continue;

    for (let ei = 0; ei < events.length; ei += 1) {
      const ev = events[ei]!;
      if (ev.kind === "separation" && ev.reason === "intended_separation") {
        const sep = ev as SeparationEvent;
        const link = resolveTimelineFrameLink({
          targetTick: sep.tick,
          targetTimeS: slot.simTimeS,
          frames: entries,
          minSimTimeS,
          maxSimTimeS,
        });
        const impulseVal = sep.impulse.value;
        const formattedTimeS = formatSimTimeS(slot.simTimeS);
        const id = `sep:${sep.tick}:${sep.separator}:${sep.joint}:${ei}`;
        separations.push({
          id,
          eventKind: "separation",
          labelKo: "분리",
          shape: "diamond",
          glyphText: "◇",
          lane: "up",
          tick: sep.tick,
          timeS: slot.simTimeS,
          formattedTimeS,
          subject: sep.separator,
          joint: sep.joint,
          summaryKo: `분리 · ${sep.separator} · ${formattedTimeS} · ${formatFailureNumber(impulseVal)} N·s · ${FAILURE_REPORT_COPY.separationNotCauseNote}`,
          honestyNoteKo: FAILURE_REPORT_COPY.separationNotCauseNote,
          isSimplifiedModel: true,
          impulseNs: impulseVal,
          impulseBadge: null,
          loadN: null,
          thresholdN: null,
          frameLink: link,
          ariaLabelKo: `의도한 분리 표식 ${sep.separator}, ${formatSimTimeAria(slot.simTimeS)}, 실패 원인이 아닙니다`,
        });
      } else if (ev.kind === "break" && ev.reason === "over_threshold") {
        const brk = ev as BreakEvent;
        const causeKey = `break:${brk.tick}:${brk.joint}`;
        if (classifiedBreakKeys.has(causeKey)) {
          // Already represented as a J-06 classified failure cause marker.
          continue;
        }
        const link = resolveTimelineFrameLink({
          targetTick: brk.tick,
          targetTimeS: slot.simTimeS,
          frames: entries,
          minSimTimeS,
          maxSimTimeS,
        });
        const formattedTimeS = formatSimTimeS(slot.simTimeS);
        const loadText = `${formatFailureNumber(brk.load.value)} N`;
        const thresholdText = `${formatFailureNumber(brk.threshold.value)} N`;
        const id = `ev-break:${brk.tick}:${brk.joint}:${ei}`;
        const honestyNoteKo =
          goalStatus === null
            ? "성공 조건이 없어 원인으로 분류하지 않고 사건으로만 기록했습니다"
            : FAILURE_REPORT_COPY.recordedAsEventOnlyLabel;
        nonCauseBreaks.push({
          id,
          eventKind: "non_cause_break",
          labelKo: "파단",
          shape: "cross",
          glyphText: "✕",
          lane: "dn",
          tick: brk.tick,
          timeS: slot.simTimeS,
          formattedTimeS,
          subject: brk.joint,
          joint: brk.joint,
          summaryKo: `파단 · ${brk.joint} · ${loadText} / ${thresholdText} · ${formattedTimeS} · ${FAILURE_REPORT_COPY.simplifiedModelBadge} · ${FAILURE_REPORT_COPY.recordedAsEventOnlyLabel}`,
          honestyNoteKo,
          isSimplifiedModel: true,
          impulseNs: null,
          impulseBadge: null,
          loadN: brk.load.value,
          thresholdN: brk.threshold.value,
          frameLink: link,
          ariaLabelKo: `파단 사건 표식 ${brk.joint}, ${formatSimTimeAria(slot.simTimeS)}, ${FAILURE_REPORT_COPY.simplifiedModelBadge}, ${FAILURE_REPORT_COPY.recordedAsEventOnlyLabel}`,
        });
      }
    }
  }

  return {
    separationEvents: separations,
    nonCauseBreakEvents: nonCauseBreaks,
  };
}

/** Cluster markers on one lane when their normalized positions fall within `threshold` (SC-06 `+n`). */
export function clusterTimelineMarkers(
  markers: readonly FailureTimelineMarker[],
  threshold: number = DEFAULT_MARKER_CLUSTER_THRESHOLD,
): readonly FailureMarkerCluster[] {
  if (markers.length === 0) return [];
  const sorted = [...markers].sort(
    (a, b) => a.normalizedPosition - b.normalizedPosition || a.tick - b.tick,
  );
  if (!Number.isFinite(threshold) || threshold <= 0) {
    return sorted.map((m) => ({
      id: `cluster:${m.id}`,
      lane: m.lane,
      normalizedPosition: m.normalizedPosition,
      primary: m,
      markers: [m],
      overflowCount: 0,
    }));
  }

  const clusters: FailureMarkerCluster[] = [];
  let group: FailureTimelineMarker[] = [sorted[0]!];
  let anchorPos = sorted[0]!.normalizedPosition;

  const flush = (): void => {
    const primary = group[0]!;
    clusters.push({
      id: `cluster:${primary.id}`,
      lane: primary.lane,
      normalizedPosition: primary.normalizedPosition,
      primary,
      markers: group,
      overflowCount: Math.max(0, group.length - 1),
    });
  };

  for (let i = 1; i < sorted.length; i += 1) {
    const cur = sorted[i]!;
    if (cur.normalizedPosition - anchorPos <= threshold) {
      group.push(cur);
    } else {
      flush();
      group = [cur];
      anchorPos = cur.normalizedPosition;
    }
  }
  flush();
  return clusters;
}

// ---------------------------------------------------------------------------
// 4. Primary View-Model Builder
// ---------------------------------------------------------------------------

/**
 * Build the complete immutable `FailureReportTimelineViewModel` directly from a J-06
 * `FailureCauseReportPayload` and optional recorded replay frames / `TimelineState`.
 *
 * Strictly preserves J-06 classification outputs without recomputing or inventing causes (PC-02).
 */
export function buildFailureReportViewModel(
  input: FailureReportTimelineInput,
): FailureReportTimelineViewModel {
  const mode: FailureReportMode = input.mode ?? "run";
  const invalidated = Boolean(input.invalidated ?? input.timelineState?.invalidated ?? false);
  const isStale = Boolean(input.isStale ?? false);
  const clusterThreshold = input.clusterThreshold ?? DEFAULT_MARKER_CLUSTER_THRESHOLD;

  const slots = normalizeFrameSlots(input.frames, input.timelineState);
  const entries = toTimelineFrameEntries(slots);

  const report = input.report;
  const validationIssues = report ? validateFailureCauseReport(report) : [];

  // Derive timeline time bounds purely from frames, planned duration, and report timestamps.
  let minSimTimeS = slots.length > 0 ? slots[0]!.simTimeS : 0;
  let maxSimTimeS = slots.length > 0 ? slots[slots.length - 1]!.simTimeS : 0;
  if (input.timelineState?.computedDurationS !== undefined) {
    maxSimTimeS = Math.max(maxSimTimeS, input.timelineState.computedDurationS);
  }
  if (
    input.timelineState?.run.plannedDurationS !== undefined &&
    input.timelineState.run.plannedDurationS !== null
  ) {
    maxSimTimeS = Math.max(maxSimTimeS, input.timelineState.run.plannedDurationS);
  }
  if (input.durationS !== undefined && input.durationS !== null && Number.isFinite(input.durationS)) {
    maxSimTimeS = Math.max(maxSimTimeS, input.durationS);
  }
  if (report) {
    if (
      report.failure_time_s !== undefined &&
      report.failure_time_s !== null &&
      Number.isFinite(report.failure_time_s)
    ) {
      maxSimTimeS = Math.max(maxSimTimeS, report.failure_time_s);
      minSimTimeS = Math.min(minSimTimeS, report.failure_time_s);
    }
    for (const c of report.causes) {
      if (Number.isFinite(c.time_s)) {
        maxSimTimeS = Math.max(maxSimTimeS, c.time_s);
        minSimTimeS = Math.min(minSimTimeS, c.time_s);
      }
    }
  }
  minSimTimeS = Math.max(0, minSimTimeS);
  const durationS = Math.max(0, maxSimTimeS - minSimTimeS);

  // Evidence tone & phrase (SC-06 0절 rule 6: evidence colour = strength only; never pass/fail).
  const evidenceLevel: "L1" | "L2" | "none" = invalidated
    ? "none"
    : mode === "verdict_sample"
      ? "L2"
      : "L1";
  const evidenceTone: "l1" | "l2" | "none" = invalidated
    ? "none"
    : mode === "verdict_sample"
      ? "l2"
      : "l1";
  const evidenceStrengthBars: 0 | 2 | 3 = invalidated ? 0 : mode === "verdict_sample" ? 3 : 2;
  const evidencePhraseKo = invalidated
    ? FAILURE_REPORT_COPY.invalidatedBanner
    : mode === "verdict_sample"
      ? FAILURE_REPORT_COPY.l2SampleBadgeLabel
      : `L1 · ${FAILURE_REPORT_COPY.l1HonestyLabel}`;

  const sampleContextNoteKo =
    mode === "verdict_sample"
      ? input.provenance?.sampleTotalCount && input.provenance.sampleTotalCount > 0
        ? `n = ${input.provenance.sampleTotalCount} 표본 중 하나의 롤아웃입니다. 대표 결과가 아닙니다.`
        : FAILURE_REPORT_COPY.l2SampleSubtext
      : null;

  const failedConditionLabel = input.provenance?.failedConditionLabel ?? null;

  if (!report) {
    return {
      hasRun: false,
      runId: input.timelineState?.run.runId ?? null,
      mode,
      evidenceLevel,
      evidenceTone,
      evidenceStrengthBars,
      evidencePhraseKo,
      invalidated,
      isStale,
      isVerdict: false,
      goalStatus: null,
      failureTick: null,
      failureTimeS: null,
      unclassified: false,
      triggerLabelKo: "실패 리포트 · 없음",
      summaryTextKo: FAILURE_REPORT_COPY.beforeRunNotice,
      failedConditionLabel,
      sampleContextNoteKo,
      durationS,
      minSimTimeS,
      maxSimTimeS,
      items: [],
      classifiedCauseCount: 0,
      separationEvents: [],
      nonCauseBreakEvents: [],
      nonCauseEvents: [],
      markers: [],
      upperLaneMarkers: [],
      lowerLaneMarkers: [],
      upperClusters: [],
      lowerClusters: [],
      ruleKo: J06_CAUSE_RULE_KO,
      honestyLabels: [J06_NOT_VERDICT_KO, J06_OBSERVATION_DISTINCTION_KO],
      l3HonestyLabel: L3_HONESTY_LABEL,
      validationIssues,
    };
  }

  // Strictly preserve J-06 order (already sorted by `(tick, kind, subject, related)` in J-06;
  // do NOT filter or recompute causes).
  const items: FailureReportItem[] = [];
  const classifiedBreakKeys = new Set<string>();

  for (let i = 0; i < report.causes.length; i += 1) {
    const cause = report.causes[i]!;
    const descriptor = FAILURE_CAUSE_DESCRIPTORS[cause.kind];
    const lookupKey = buildFailureCauseKey(cause);
    const supplemental =
      input.supplementalByCauseKey?.[lookupKey] ??
      input.supplementalByCauseKey?.[cause.subject];

    if (cause.kind === "break") {
      classifiedBreakKeys.add(lookupKey);
    }

    const frameLink = resolveTimelineFrameLink({
      targetTick: cause.tick,
      targetTimeS: cause.time_s,
      frames: entries,
      minSimTimeS,
      maxSimTimeS,
    });

    const formattedTimeS = formatSimTimeS(cause.time_s);
    const ariaTimeKo = formatSimTimeAria(cause.time_s);
    const timeSource = makeSimSource(
      report.run_id,
      `tick=${cause.tick}, t=${formattedTimeS}`,
      input.provenance,
    );
    const measuredSource = makeSimSource(
      report.run_id,
      `${descriptor.measuredLabelKo} (${cause.subject}, tick=${cause.tick})`,
      input.provenance,
    );
    const thresholdBadge: Badge = supplemental?.thresholdBadge ?? cause.threshold.badge;
    const thresholdSource: Source =
      supplemental?.thresholdSource ??
      makeSimSource(
        report.run_id,
        `${descriptor.thresholdLabelKo} (${cause.subject}, tick=${cause.tick})`,
        input.provenance,
      );
    const marginSource = makeSimSource(
      report.run_id,
      `margin_ratio=${cause.margin_ratio.toFixed(6)} (${cause.kind}, tick=${cause.tick})`,
      input.provenance,
    );

    const measuredField = buildProvenanceField({
      value: cause.measured.value,
      unit: cause.measured.unit,
      badge: cause.measured.badge,
      source: measuredSource,
      stale: isStale,
    });
    const thresholdField = buildProvenanceField({
      value: cause.threshold.value,
      unit: cause.threshold.unit,
      badge: thresholdBadge,
      source: thresholdSource,
      stale: isStale,
    });

    const marginPercentText = formatMarginRatioPercent(cause.margin_ratio);
    const unitDisplay = formatDisplayUnit(cause.measured.unit);
    const rawDelta =
      cause.kind === "overturn"
        ? cause.measured.value
        : cause.threshold.value - cause.measured.value;
    const deltaFormatted = formatFailureNumber(rawDelta);
    const marginDeltaText = unitDisplay ? `${deltaFormatted} ${unitDisplay}` : deltaFormatted;
    const marginSummaryText = `${marginPercentText} (${marginDeltaText})`;

    const subjectLabel = supplemental?.subjectDisplayName ?? cause.subject;
    const relatedLabel =
      cause.related === undefined || cause.related === null
        ? null
        : (supplemental?.relatedDisplayName ??
          (cause.related === "ground" ? "지면" : cause.related));
    const timestepSensitiveBreak =
      cause.kind === "break" && Boolean(supplemental?.timestepSensitiveBreak);

    const id = `cause:${i}:${cause.kind}:${cause.tick}:${cause.subject}`;
    const popoverParts: string[] = [descriptor.labelKo];
    if (cause.kind === "break") {
      popoverParts.push(subjectLabel);
      popoverParts.push(`${measuredField.formattedWithUnit} / ${thresholdField.formattedWithUnit}`);
      popoverParts.push(formattedTimeS);
      popoverParts.push(FAILURE_REPORT_COPY.simplifiedModelBadge);
      popoverParts.push(FAILURE_REPORT_COPY.classifiedAsCauseLabel);
    } else {
      popoverParts.push(formattedTimeS);
      popoverParts.push(`여유 ${marginPercentText}`);
    }

    items.push({
      id,
      index: i,
      kind: cause.kind,
      isUnclassified: false,
      labelKo: descriptor.labelKo,
      shape: descriptor.shape,
      glyphText: descriptor.glyphText,
      lane: "dn",
      tick: cause.tick,
      timeS: cause.time_s,
      formattedTimeS,
      ariaTimeKo,
      subject: cause.subject,
      subjectLabel,
      related: cause.related ?? null,
      relatedLabel,
      measured: measuredField,
      threshold: thresholdField,
      marginRatio: cause.margin_ratio,
      marginPercentText,
      marginDeltaText,
      marginSummaryText,
      marginBadge: "sim",
      marginSource,
      timeBadge: "sim",
      timeSource,
      criterion: cause.criterion,
      details: cause.details ? { ...cause.details } : {},
      isSimplifiedModel: descriptor.isSimplifiedModel,
      timestepSensitiveBreak,
      frameLink,
      popoverSummaryKo: popoverParts.join(" · "),
      ariaLabelKo: `${descriptor.labelKo} 표식, ${ariaTimeKo}, 임계 대비 여유 ${marginPercentText}${descriptor.isSimplifiedModel ? `, ${FAILURE_REPORT_COPY.simplifiedModelBadge}` : ""}`,
    });
  }

  // If J-06 marked the failed run `unclassified`, expose the explicit "분류되지 않음" item at `failure_tick`.
  if (report.goal_status === "failed" && report.unclassified) {
    const failTick = report.failure_tick ?? 0;
    const failTimeS = report.failure_time_s ?? 0;
    const descriptor = FAILURE_CAUSE_DESCRIPTORS.unclassified;
    const frameLink = resolveTimelineFrameLink({
      targetTick: failTick,
      targetTimeS: failTimeS,
      frames: entries,
      minSimTimeS,
      maxSimTimeS,
    });
    const formattedTimeS = formatSimTimeS(failTimeS);
    const ariaTimeKo = formatSimTimeAria(failTimeS);
    const timeSource = makeSimSource(
      report.run_id,
      `failure_tick=${failTick}, t=${formattedTimeS} (unclassified)`,
      input.provenance,
    );

    items.push({
      id: `cause:unclassified:${failTick}`,
      index: 0,
      kind: "unclassified",
      isUnclassified: true,
      labelKo: descriptor.labelKo,
      shape: "triangle",
      glyphText: "▲",
      lane: "dn",
      tick: failTick,
      timeS: failTimeS,
      formattedTimeS,
      ariaTimeKo,
      subject: null,
      subjectLabel: null,
      related: null,
      relatedLabel: null,
      measured: null,
      threshold: null,
      marginRatio: null,
      marginPercentText: null,
      marginDeltaText: null,
      marginSummaryText: FAILURE_REPORT_COPY.unclassifiedMarginNone,
      marginBadge: null,
      marginSource: null,
      timeBadge: "sim",
      timeSource,
      criterion: null,
      details: {},
      isSimplifiedModel: false,
      timestepSensitiveBreak: false,
      frameLink,
      popoverSummaryKo: `${descriptor.labelKo} · ${formattedTimeS} · ${FAILURE_REPORT_COPY.unclassifiedMarginNone}`,
      ariaLabelKo: `${descriptor.labelKo} 표식, ${ariaTimeKo}, ${FAILURE_REPORT_COPY.unclassifiedMarginNone}`,
    });
  }

  // Extract non-cause events (`◇` separations & non-cause `✕` breaks) from recorded frames.
  const { separationEvents, nonCauseBreakEvents } = extractNonCauseEvents({
    slots,
    entries,
    classifiedBreakKeys,
    minSimTimeS,
    maxSimTimeS,
    goalStatus: report.goal_status,
  });

  const nonCauseEvents: readonly NonCauseTimelineEvent[] = [
    ...separationEvents,
    ...nonCauseBreakEvents,
  ].sort((a, b) => a.tick - b.tick || a.eventKind.localeCompare(b.eventKind));

  // Build unified two-lane timeline markers.
  const causeMarkers: FailureTimelineMarker[] = items.map((item) => ({
    id: `marker:${item.id}`,
    causeItemId: item.id,
    nonCauseEventId: null,
    isFailureCause: !item.isUnclassified,
    isUnclassified: item.isUnclassified,
    kind: item.kind,
    labelKo: item.labelKo,
    shape: item.shape,
    glyphText: item.glyphText,
    lane: "dn",
    tick: item.tick,
    timeS: item.timeS,
    formattedTimeS: item.formattedTimeS,
    normalizedPosition: item.frameLink.normalizedPosition,
    isSimplifiedModel: item.isSimplifiedModel,
    isWeakEvidence: item.timestepSensitiveBreak,
    frameLink: item.frameLink,
    popoverSummaryKo: item.popoverSummaryKo,
    ariaLabelKo: item.ariaLabelKo,
  }));

  const nonCauseMarkers: FailureTimelineMarker[] = nonCauseEvents.map((ev) => ({
    id: `marker:${ev.id}`,
    causeItemId: null,
    nonCauseEventId: ev.id,
    isFailureCause: false,
    isUnclassified: false,
    kind: ev.eventKind,
    labelKo: ev.labelKo,
    shape: ev.shape,
    glyphText: ev.glyphText,
    lane: ev.lane,
    tick: ev.tick,
    timeS: ev.timeS,
    formattedTimeS: ev.formattedTimeS,
    normalizedPosition: ev.frameLink.normalizedPosition,
    isSimplifiedModel: ev.isSimplifiedModel,
    isWeakEvidence: false,
    frameLink: ev.frameLink,
    popoverSummaryKo: ev.summaryKo,
    ariaLabelKo: ev.ariaLabelKo,
  }));

  const markers = [...causeMarkers, ...nonCauseMarkers].sort(
    (a, b) => a.tick - b.tick || a.lane.localeCompare(b.lane) || a.kind.localeCompare(b.kind),
  );
  const upperLaneMarkers = markers.filter((m) => m.lane === "up");
  const lowerLaneMarkers = markers.filter((m) => m.lane === "dn");
  const upperClusters = clusterTimelineMarkers(upperLaneMarkers, clusterThreshold);
  const lowerClusters = clusterTimelineMarkers(lowerLaneMarkers, clusterThreshold);

  const classifiedCauseCount = report.causes.length;
  const triggerLabelKo = `실패 리포트 · 원인 ${classifiedCauseCount}건`;

  let summaryTextKo: string;
  if (report.goal_status === "failed") {
    summaryTextKo = report.unclassified
      ? FAILURE_REPORT_COPY.unclassifiedSummary
      : `이번 실행에서는 성공 조건이 실패했습니다. 원인 ${classifiedCauseCount}건 · 시점 순`;
  } else if (report.goal_status === "met") {
    summaryTextKo = FAILURE_REPORT_COPY.metGoalFixed;
  } else if (report.goal_status === "undetermined") {
    summaryTextKo = FAILURE_REPORT_COPY.undeterminedFixed;
  } else {
    summaryTextKo = FAILURE_REPORT_COPY.noGoalFixed;
  }

  return {
    hasRun: true,
    runId: report.run_id,
    mode,
    evidenceLevel,
    evidenceTone,
    evidenceStrengthBars,
    evidencePhraseKo,
    invalidated,
    isStale,
    isVerdict: false,
    goalStatus: report.goal_status,
    failureTick: report.failure_tick ?? null,
    failureTimeS: report.failure_time_s ?? null,
    unclassified: report.unclassified,
    triggerLabelKo,
    summaryTextKo,
    failedConditionLabel,
    sampleContextNoteKo,
    durationS,
    minSimTimeS,
    maxSimTimeS,
    items,
    classifiedCauseCount,
    separationEvents,
    nonCauseBreakEvents,
    nonCauseEvents,
    markers,
    upperLaneMarkers,
    lowerLaneMarkers,
    upperClusters,
    lowerClusters,
    ruleKo: report.rule ?? J06_CAUSE_RULE_KO,
    honestyLabels:
      report.labels && report.labels.length > 0
        ? [...report.labels]
        : [J06_NOT_VERDICT_KO, J06_OBSERVATION_DISTINCTION_KO],
    l3HonestyLabel: L3_HONESTY_LABEL,
    validationIssues,
  };
}

// ---------------------------------------------------------------------------
// 5. Imperative Timeline Jump Helpers (Controller / Callback Integration)
// ---------------------------------------------------------------------------

/**
 * Jump a `TimelineController` (or pure frame link resolver) to a specific failure marker or report item.
 * Pauses playback at the failure frame without mutating any recorded frame or Project document (V4).
 */
export function jumpTimelineToFailureMarker(params: {
  readonly marker: FailureTimelineMarker;
  readonly controller?: TimelineController | null;
  readonly onScrubToTick?: (tick: number, simTimeS: number, frameIndex: number) => void;
}): FailureNavigationResult {
  const { marker, controller, onScrubToTick } = params;
  const targetTick = marker.frameLink.resolvedTick ?? marker.tick;
  const targetTimeS = marker.frameLink.resolvedTimeS ?? marker.timeS;

  let nextState: TimelineState | null = null;
  if (controller) {
    if (marker.frameLink.frameIndex >= 0) {
      nextState = controller.scrubToIndex(marker.frameLink.frameIndex);
    } else {
      nextState = controller.scrubToTick(targetTick);
    }
  }
  onScrubToTick?.(targetTick, targetTimeS, marker.frameLink.frameIndex);

  return {
    markerId: marker.id,
    causeItemId: marker.causeItemId,
    kind: marker.kind,
    labelKo: marker.labelKo,
    targetTick,
    targetTimeS,
    frameLink: marker.frameLink,
    timelineState: nextState,
    announcementKo: `${marker.labelKo} 시점 ${formatSimTimeAria(targetTimeS)}로 이동했습니다`,
  };
}

/**
 * Find the next or previous failure marker relative to a currently selected marker ID or current tick.
 * Supports `[` / `]` keyboard stepping across failure events (SC-06 3절 / S17).
 */
export function selectAdjacentFailureMarker(params: {
  readonly markers: readonly FailureTimelineMarker[];
  readonly direction: "next" | "prev";
  readonly selectedMarkerId?: string | null;
  readonly currentTick?: number | null;
  readonly failureCausesOnly?: boolean;
}): FailureTimelineMarker | null {
  const pool = params.failureCausesOnly
    ? params.markers.filter((m) => m.causeItemId !== null)
    : params.markers;
  if (pool.length === 0) return null;

  if (params.selectedMarkerId) {
    const idx = pool.findIndex((m) => m.id === params.selectedMarkerId);
    if (idx >= 0) {
      const nextIdx =
        params.direction === "next"
          ? (idx + 1) % pool.length
          : (idx - 1 + pool.length) % pool.length;
      return pool[nextIdx]!;
    }
  }

  const tick = params.currentTick;
  if (tick !== undefined && tick !== null && Number.isFinite(tick)) {
    if (params.direction === "next") {
      return pool.find((m) => m.tick > tick) ?? pool[0]!;
    }
    for (let i = pool.length - 1; i >= 0; i -= 1) {
      if (pool[i]!.tick < tick) return pool[i]!;
    }
    return pool[pool.length - 1]!;
  }

  return params.direction === "next" ? pool[0]! : pool[pool.length - 1]!;
}

/**
 * Audit rendered text of a `FailureReportTimeline` against V1 forbidden phrases
 * (`design-system.md` 9절 & `SC-06` 4.2절). Returns any forbidden phrase hits (empty = pass).
 */
export function auditFailureReportText(
  text: string,
  mode: FailureReportMode = "run",
): readonly string[] {
  const hits: string[] = [];
  for (const phrase of FORBIDDEN_VERDICT_CARD_PHRASES) {
    if (text.includes(phrase)) {
      hits.push(phrase);
    }
  }
  if (mode === "run") {
    for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      if (text.includes(term)) {
        hits.push(term);
      }
    }
  }
  return hits;
}

// ---------------------------------------------------------------------------
// 6. SVG Glyphs (SC-06 4.1절: ▲ failure, ✕ break, ◇ intended separation)
// ---------------------------------------------------------------------------

function MarkerShapeGlyph({ shape }: { readonly shape: FailureMarkerShape }): ReactElement {
  switch (shape) {
    case "triangle":
      return createElement(
        "svg",
        {
          width: 14,
          height: 14,
          viewBox: "0 0 14 14",
          "aria-hidden": true,
          "data-marker-glyph": "triangle",
        },
        createElement("path", { d: "M7 1.5l6 11H1z", fill: "currentColor" }),
      );
    case "cross":
      return createElement(
        "svg",
        {
          width: 14,
          height: 14,
          viewBox: "0 0 14 14",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 2,
          strokeLinecap: "round",
          "aria-hidden": true,
          "data-marker-glyph": "cross",
        },
        createElement("path", { d: "M2.5 2.5l9 9M11.5 2.5l-9 9" }),
      );
    case "diamond":
      return createElement(
        "svg",
        {
          width: 14,
          height: 14,
          viewBox: "0 0 14 14",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.5,
          strokeLinejoin: "round",
          "aria-hidden": true,
          "data-marker-glyph": "diamond",
        },
        createElement("path", { d: "M7 1.5L12.5 7 7 12.5 1.5 7z" }),
      );
  }
}

function renderValueBadge(params: {
  readonly kind: Badge;
  readonly stale?: boolean;
  readonly controlName: string;
  readonly ariaLabel: string;
  readonly onClick?: () => void;
}): ReactElement {
  const props: ValueBadgeProps & { readonly "data-ctl": string } =
    params.kind === "sim"
      ? {
          kind: "sim",
          stale: Boolean(params.stale),
          "aria-label": params.ariaLabel,
          "data-ctl": params.controlName,
          onClick: params.onClick,
        }
      : {
          kind: params.kind,
          "aria-label": params.ariaLabel,
          "data-ctl": params.controlName,
          onClick: params.onClick,
        };
  return createElement(ValueBadge, props);
}

// ---------------------------------------------------------------------------
// 7. React Component: `FailureReportTimeline` (SC-06 S7/S8/S9/S10/S11/S12 & SC-04 S12)
// ---------------------------------------------------------------------------

export interface FailureReportTimelineProps {
  /** J-06 `FailureCauseReport` payload (`null` before first run). */
  readonly report: FailureCauseReportPayload | null;
  /** Recorded replay frames (`Frame[]` or `TimelineState.frames`). */
  readonly frames?: readonly (Frame | TimelineFrameEntry)[];
  /** Optional `TimelineState` for current playhead, invalidation, and frame buffer. */
  readonly timelineState?: TimelineState | null;
  /** Optional `TimelineController` automatically scrubbed on marker/timestamp jump. */
  readonly timelineController?: TimelineController | null;
  /** Explicit timeline span [s] if overriding frame span. */
  readonly durationS?: number | null;
  /** Current timeline playhead time [s] (overrides `timelineState.currentSimTimeS` when provided). */
  readonly currentSimTimeS?: number | null;
  /** Current timeline playhead tick (overrides `timelineState.currentTick` when provided). */
  readonly currentTick?: number | null;
  /** Display mode (`"run"` = L1 SC-06; `"verdict_sample"` = L2 SC-04 S12). */
  readonly mode?: FailureReportMode;
  /** Narrow layout variant (uses `1회 실행 · 판정 아님`). */
  readonly narrow?: boolean;
  /** Design/planet changed after this run (SC-06 S15). */
  readonly invalidated?: boolean;
  /** Engine link lost (`sim` badges render as `stale`, SC-06 S16b). */
  readonly isStale?: boolean;
  /** Supplemental per-cause metadata (display names, threshold badge/source, X-10 sensitivity). */
  readonly supplementalByCauseKey?: Readonly<Record<string, FailureCauseSupplementalMeta>>;
  /** Run provenance metadata (seed, timestep, planet, failed condition label). */
  readonly provenance?: FailureRunProvenanceMeta;
  /** Controlled report card open state; defaults to uncontrolled (`defaultOpen ?? true`). */
  readonly open?: boolean;
  readonly defaultOpen?: boolean;
  readonly onOpenChange?: (open: boolean) => void;
  /** Controlled selected marker ID; defaults to uncontrolled. */
  readonly selectedMarkerId?: string | null;
  readonly defaultSelectedMarkerId?: string | null;
  /** Controlled expanded accordion cause item ID; defaults to uncontrolled (first cause when opened). */
  readonly expandedItemId?: string | null;
  readonly defaultExpandedItemId?: string | null;
  /** Fired whenever a user jumps to a failure time via marker click, timestamp link, or keyboard. */
  readonly onJumpToFailure?: (result: FailureNavigationResult) => void;
  /** Fired to scrub an external timeline consumer when `timelineController` is not passed. */
  readonly onScrubToTick?: (tick: number, simTimeS: number, frameIndex: number) => void;
  /** Fired when a user clicks any V5 `ValueBadge` to inspect provenance (never disabled). */
  readonly onInspectBadge?: (target: BadgeInspectionTarget) => void;
  /** Fired when closing the report (Run mode: `"닫기"` -> inspector; Judge mode: `"판정 카드로"` -> verdict card). */
  readonly onClose?: () => void;
  /** Optional clustering threshold along normalized timeline axis (default `0.025`). */
  readonly clusterThreshold?: number;
}

/**
 * J-04d Failure Report & Timeline Linking component (`FailureReportTimeline`).
 *
 * Renders:
 * 1. Two-lane SC-06 timeline marker track (`up`: `◇` intended separations; `dn`: `▲` failure causes /
 *    `unclassified` & `✕` breaks) with playhead indicator, prev/next failure stepping, hover/focus
 *    summary popover, and `+n` cluster expansion.
 * 2. Linked failure report card (SC-06 S9/S10/S11/S12 & SC-04 S12) with single-open accordion,
 *    exact J-06 cause/time/measured/threshold/margin rows, clickable timestamp jump links, V5
 *    `ValueBadge` provenance on every numeric value, collapsed non-cause event list, and mandatory
 *    V1/L1/L3 honesty copy.
 * 3. Zero `primary` buttons; zero green/red pass-fail colours; strict keyboard accessibility (`Esc`,
 *    `[`, `]`, `ArrowLeft`/`ArrowRight`).
 */
export function FailureReportTimeline(props: FailureReportTimelineProps): ReactElement {
  const vm = useMemo(
    () =>
      buildFailureReportViewModel({
        report: props.report,
        frames: props.frames,
        timelineState: props.timelineState,
        durationS: props.durationS,
        mode: props.mode,
        invalidated: props.invalidated,
        isStale: props.isStale,
        supplementalByCauseKey: props.supplementalByCauseKey,
        provenance: props.provenance,
        clusterThreshold: props.clusterThreshold,
      }),
    [
      props.report,
      props.frames,
      props.timelineState,
      props.durationS,
      props.mode,
      props.invalidated,
      props.isStale,
      props.supplementalByCauseKey,
      props.provenance,
      props.clusterThreshold,
    ],
  );

  const idPrefix = useId();
  const markerButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());
  const triggerButtonRef = useRef<HTMLButtonElement | null>(null);

  const [uncontrolledOpen, setUncontrolledOpen] = useState<boolean>(props.defaultOpen ?? true);
  const isOpen = props.open !== undefined ? props.open : uncontrolledOpen;
  const setOpen = (next: boolean): void => {
    if (props.open === undefined) setUncontrolledOpen(next);
    props.onOpenChange?.(next);
  };

  const [uncontrolledSelectedMarkerId, setUncontrolledSelectedMarkerId] = useState<string | null>(
    props.defaultSelectedMarkerId ?? null,
  );
  const selectedMarkerId =
    props.selectedMarkerId !== undefined
      ? props.selectedMarkerId
      : uncontrolledSelectedMarkerId;
  const setSelectedMarkerId = (next: string | null): void => {
    if (props.selectedMarkerId === undefined) setUncontrolledSelectedMarkerId(next);
  };

  const [uncontrolledExpandedItemId, setUncontrolledExpandedItemId] = useState<string | null>(
    props.defaultExpandedItemId ?? (vm.items[0]?.id ?? null),
  );
  const expandedItemId =
    props.expandedItemId !== undefined ? props.expandedItemId : uncontrolledExpandedItemId;
  const setExpandedItemId = (next: string | null): void => {
    if (props.expandedItemId === undefined) setUncontrolledExpandedItemId(next);
  };

  const [hoveredMarkerId, setHoveredMarkerId] = useState<string | null>(null);
  const [nonCauseListOpen, setNonCauseListOpen] = useState<boolean>(false);
  const [announcement, setAnnouncement] = useState<string>("");

  const activeSimTimeS =
    props.currentSimTimeS ?? props.timelineState?.currentSimTimeS ?? vm.minSimTimeS;
  const activeTick = props.currentTick ?? props.timelineState?.currentTick ?? null;
  const playheadPct =
    vm.durationS > 0
      ? Math.max(0, Math.min(100, ((activeSimTimeS - vm.minSimTimeS) / vm.durationS) * 100))
      : 0;

  const focusMarkerButton = (markerId: string): void => {
    const btn = markerButtonRefs.current.get(markerId);
    if (btn && typeof btn.focus === "function") {
      btn.focus();
    }
  };

  const handleSelectMarker = (
    marker: FailureTimelineMarker,
    options: { readonly openReportIfCause?: boolean; readonly focusMarker?: boolean } = {},
  ): void => {
    setSelectedMarkerId(marker.id);
    if (marker.causeItemId !== null) {
      setExpandedItemId(marker.causeItemId);
      if (options.openReportIfCause !== false) {
        setOpen(true);
      }
    }
    const navResult = jumpTimelineToFailureMarker({
      marker,
      controller: props.timelineController,
      onScrubToTick: props.onScrubToTick,
    });
    setAnnouncement(navResult.announcementKo);
    props.onJumpToFailure?.(navResult);
    if (options.focusMarker) {
      focusMarkerButton(marker.id);
    }
  };

  const handleJumpFromItem = (item: FailureReportItem): void => {
    const marker = vm.markers.find((m) => m.causeItemId === item.id);
    if (!marker) return;
    handleSelectMarker(marker, { openReportIfCause: true, focusMarker: true });
  };

  const handleJumpFromNonCauseEvent = (ev: NonCauseTimelineEvent): void => {
    const marker = vm.markers.find((m) => m.nonCauseEventId === ev.id);
    if (!marker) return;
    handleSelectMarker(marker, { openReportIfCause: false, focusMarker: true });
  };

  const handleStepMarker = (direction: "prev" | "next", failureCausesOnly = false): void => {
    const target = selectAdjacentFailureMarker({
      markers: vm.markers,
      direction,
      selectedMarkerId,
      currentTick: activeTick,
      failureCausesOnly,
    });
    if (!target) return;
    handleSelectMarker(target, { openReportIfCause: target.causeItemId !== null, focusMarker: true });
  };

  const handleClose = (): void => {
    setHoveredMarkerId(null);
    setOpen(false);
    props.onClose?.();
    if (triggerButtonRef.current && typeof triggerButtonRef.current.focus === "function") {
      triggerButtonRef.current.focus();
    }
  };

  const handleContainerKeyDown = (e: KeyboardEvent<HTMLElement>): void => {
    if (e.key === "Escape") {
      if (hoveredMarkerId !== null) {
        e.preventDefault();
        setHoveredMarkerId(null);
        return;
      }
      if (isOpen) {
        e.preventDefault();
        handleClose();
      }
      return;
    }
    if (e.key === "[" || e.key === "]") {
      e.preventDefault();
      handleStepMarker(e.key === "[" ? "prev" : "next", false);
    }
  };

  const handleTrackKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      handleStepMarker("prev", false);
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      handleStepMarker("next", false);
    }
  };

  const evidenceDisplayText =
    vm.mode === "run" && !vm.invalidated && props.narrow
      ? `L1 · ${FAILURE_REPORT_COPY.l1HonestyLabelNarrow}`
      : vm.evidencePhraseKo;

  const activePopoverMarker = hoveredMarkerId
    ? (vm.markers.find((m) => m.id === hoveredMarkerId) ?? null)
    : null;

  const renderMarkerNode = (cluster: FailureMarkerCluster): ReactElement => {
    const marker = cluster.primary;
    const isSelected = cluster.markers.some((m) => m.id === selectedMarkerId);
    const leftPct = `${(cluster.normalizedPosition * 100).toFixed(2)}%`;
    const controlledPanelId = marker.causeItemId ? `${idPrefix}-${marker.causeItemId}` : undefined;

    return createElement(
      "div",
      {
        key: cluster.id,
        className: `kin-fr-marker kin-fr-marker--${marker.lane} kin-fr-marker--${vm.evidenceTone}`,
        style: { left: leftPct },
        "data-failure-marker": "1",
        "data-marker-id": marker.id,
        "data-marker-kind": marker.kind,
        "data-marker-lane": marker.lane,
        "data-marker-shape": marker.shape,
        "data-marker-tick": String(marker.tick),
        "data-marker-is-cause": marker.isFailureCause ? "1" : "0",
        "data-marker-weak": marker.isWeakEvidence ? "1" : "0",
      },
      createElement(
        "button",
        {
          ref: (el: HTMLButtonElement | null) => {
            if (el) markerButtonRefs.current.set(marker.id, el);
            else markerButtonRefs.current.delete(marker.id);
          },
          type: "button",
          className: [
            "kin-fr-marker__btn",
            isSelected ? "kin-fr-marker__btn--selected" : "",
            marker.isWeakEvidence ? "kin-fr-marker__btn--weak" : "",
            vm.invalidated ? "kin-fr-marker__btn--invalid" : "",
          ]
            .filter(Boolean)
            .join(" "),
          "aria-pressed": isSelected,
          "aria-controls": controlledPanelId,
          "aria-label": marker.ariaLabelKo,
          "data-ctl": `표식: ${marker.labelKo}`,
          onClick: () => handleSelectMarker(marker, { openReportIfCause: marker.causeItemId !== null }),
          onMouseEnter: () => setHoveredMarkerId(marker.id),
          onMouseLeave: () => setHoveredMarkerId((prev) => (prev === marker.id ? null : prev)),
          onFocus: () => setHoveredMarkerId(marker.id),
          onBlur: () => setHoveredMarkerId((prev) => (prev === marker.id ? null : prev)),
        },
        createElement(MarkerShapeGlyph, { shape: marker.shape }),
      ),
      createElement(
        "span",
        { className: "kin-fr-marker__label", "data-marker-label": "1" },
        marker.labelKo,
        cluster.overflowCount > 0
          ? createElement(
              "span",
              {
                className: "kin-fr-marker__cluster-count",
                "data-marker-overflow": String(cluster.overflowCount),
              },
              `+${cluster.overflowCount}`,
            )
          : null,
      ),
    );
  };

  const renderCauseItem = (item: FailureReportItem): ReactElement => {
    const isExpanded = expandedItemId === item.id;
    const panelId = `${idPrefix}-${item.id}`;
    const descriptor = FAILURE_CAUSE_DESCRIPTORS[item.kind];

    return createElement(
      "div",
      {
        key: item.id,
        className: "kin-fr-item",
        "data-failure-item": "1",
        "data-failure-kind": item.kind,
        "data-failure-tick": String(item.tick),
        "data-failure-unclassified": item.isUnclassified ? "1" : "0",
      },
      createElement(
        "button",
        {
          type: "button",
          className: "kin-fr-item__head",
          "aria-expanded": isExpanded,
          "aria-controls": panelId,
          "data-ctl": `항목 머리: ${item.labelKo}`,
          onClick: () => setExpandedItemId(isExpanded ? null : item.id),
        },
        isExpanded ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
        createElement(
          "span",
          { className: `kin-fr-item__glyph kin-fr-tone--${vm.evidenceTone}` },
          createElement(MarkerShapeGlyph, { shape: item.shape }),
        ),
        createElement("span", { className: "kin-fr-item__title" }, item.labelKo),
        createElement("span", { className: "kin-fr-item__time kin-verdict-card__mono" }, item.formattedTimeS),
      ),
      isExpanded
        ? createElement(
            "div",
            {
              id: panelId,
              role: "region",
              "aria-label": `${item.labelKo} 상세`,
              className: "kin-fr-item__body",
              "data-failure-detail": "1",
            },
            // Simplified model tag & timestep sensitivity for breaks (SC-06 S6 / S10)
            item.isSimplifiedModel
              ? createElement(
                  "div",
                  { className: "kin-fr-item__tags", "data-simplified-model": "1" },
                  createElement(
                    "span",
                    { className: "kin-fr-tag" },
                    FAILURE_REPORT_COPY.simplifiedModelBadge,
                  ),
                  createElement(
                    "span",
                    { className: "kin-verdict-card__caption" },
                    FAILURE_REPORT_COPY.simplifiedModelNote,
                  ),
                )
              : null,
            item.timestepSensitiveBreak
              ? createElement(
                  "div",
                  {
                    className: "kin-fr-item__weak-note",
                    "data-timestep-sensitive": "1",
                  },
                  FAILURE_REPORT_COPY.timestepSensitiveBreakNotice,
                )
              : null,
            // Structured rows matching SC-06 S9/S10/S11 & SC-04 S12
            createElement(
              "dl",
              { className: "kin-fr-rows" },
              // Cause row
              createElement("dt", null, FAILURE_REPORT_COPY.rowCause),
              createElement(
                "dd",
                null,
                createElement("span", null, item.labelKo),
                item.subjectLabel
                  ? createElement("span", { className: "kin-verdict-card__caption" }, ` · ${item.subjectLabel}`)
                  : null,
                item.relatedLabel
                  ? createElement("span", { className: "kin-verdict-card__caption" }, ` (${item.relatedLabel})`)
                  : null,
                createElement(
                  "span",
                  { className: "kin-verdict-card__caption" },
                  ` · ${FAILURE_REPORT_COPY.j06SourceTag}`,
                ),
              ),
              // Failed goal condition name (especially helpful on S11 unclassified)
              item.isUnclassified && vm.failedConditionLabel
                ? createElement("dt", null, FAILURE_REPORT_COPY.rowFailedCondition)
                : null,
              item.isUnclassified && vm.failedConditionLabel
                ? createElement("dd", null, vm.failedConditionLabel)
                : null,
              // Time row with jump link + V5 sim badge
              createElement("dt", null, FAILURE_REPORT_COPY.rowTime),
              createElement(
                "dd",
                { className: "kin-fr-row__value" },
                createElement(
                  "button",
                  {
                    type: "button",
                    className: "kin-fr-time-link",
                    "data-ctl": `시점 링크: ${item.formattedTimeS}`,
                    "data-jump-to-tick": String(item.tick),
                    "aria-label": `시점 ${item.ariaTimeKo}. 누르면 타임라인의 ${item.labelKo} 표식으로 이동합니다`,
                    onClick: () => handleJumpFromItem(item),
                  },
                  item.formattedTimeS,
                ),
                renderValueBadge({
                  kind: item.timeBadge,
                  stale: vm.isStale,
                  controlName: `값 배지: 시점 (${item.labelKo})`,
                  ariaLabel: vm.isStale
                    ? `${item.labelKo} 시점 값 배지 시뮬 오래됨. 누르면 근거를 엽니다`
                    : `${item.labelKo} 시점 값 배지 시뮬. 누르면 근거를 엽니다`,
                  onClick: () =>
                    props.onInspectBadge?.({
                      kind: "value",
                      controlName: `값 배지: 시점 (${item.labelKo})`,
                      badge: "sim",
                      label: `${item.labelKo} 시점: ${item.formattedTimeS} (tick ${item.tick})`,
                      source: item.timeSource,
                      stale: vm.isStale,
                    }),
                }),
              ),
              // Measured value row (present for all 5 J-06 causes; omitted for unclassified)
              item.measured
                ? createElement("dt", null, FAILURE_REPORT_COPY.rowMeasured)
                : null,
              item.measured
                ? createElement(
                    "dd",
                    { className: "kin-fr-row__value" },
                    createElement(
                      "span",
                      { className: "kin-verdict-card__mono", "data-measured-value": "1" },
                      item.measured.formattedWithUnit,
                    ),
                    createElement(
                      "span",
                      { className: "kin-verdict-card__caption" },
                      descriptor.measuredLabelKo,
                    ),
                    renderValueBadge({
                      kind: item.measured.badge,
                      stale: item.measured.stale,
                      controlName: `값 배지: 측정값 (${item.labelKo})`,
                      ariaLabel: `${item.labelKo} 측정값 값 배지 ${item.measured.badgeLabelKo}. 누르면 근거를 엽니다`,
                      onClick: () =>
                        props.onInspectBadge?.({
                          kind: "value",
                          controlName: `값 배지: 측정값 (${item.labelKo})`,
                          badge: item.measured!.badge,
                          label: `${descriptor.measuredLabelKo}: ${item.measured!.formattedWithUnit}`,
                          source: item.measured!.source,
                          stale: item.measured!.stale,
                        }),
                    }),
                  )
                : null,
              // Threshold value row
              item.threshold
                ? createElement("dt", null, FAILURE_REPORT_COPY.rowThreshold)
                : null,
              item.threshold
                ? createElement(
                    "dd",
                    { className: "kin-fr-row__value" },
                    createElement(
                      "span",
                      { className: "kin-verdict-card__mono", "data-threshold-value": "1" },
                      item.threshold.formattedWithUnit,
                    ),
                    createElement(
                      "span",
                      { className: "kin-verdict-card__caption" },
                      descriptor.thresholdLabelKo,
                    ),
                    renderValueBadge({
                      kind: item.threshold.badge,
                      stale: item.threshold.stale,
                      controlName: `값 배지: 임계값 (${item.labelKo})`,
                      ariaLabel: `${item.labelKo} 임계값 값 배지 ${item.threshold.badgeLabelKo}. 누르면 근거를 엽니다`,
                      onClick: () =>
                        props.onInspectBadge?.({
                          kind: "value",
                          controlName: `값 배지: 임계값 (${item.labelKo})`,
                          badge: item.threshold!.badge,
                          label: `${descriptor.thresholdLabelKo}: ${item.threshold!.formattedWithUnit}`,
                          source: item.threshold!.source,
                          stale: item.threshold!.stale,
                        }),
                    }),
                  )
                : null,
              // Margin vs threshold row (always shown; explicit non-empty message for unclassified)
              createElement("dt", null, FAILURE_REPORT_COPY.rowMargin),
              item.marginRatio !== null && item.marginBadge && item.marginSource
                ? createElement(
                    "dd",
                    { className: "kin-fr-row__value" },
                    createElement(
                      "span",
                      { className: "kin-verdict-card__mono", "data-margin-value": "1" },
                      item.marginSummaryText,
                    ),
                    renderValueBadge({
                      kind: item.marginBadge,
                      stale: vm.isStale,
                      controlName: `값 배지: 여유 (${item.labelKo})`,
                      ariaLabel: `${item.labelKo} 임계 대비 여유 값 배지 시뮬. 누르면 근거를 엽니다`,
                      onClick: () =>
                        props.onInspectBadge?.({
                          kind: "value",
                          controlName: `값 배지: 여유 (${item.labelKo})`,
                          badge: "sim",
                          label: `${item.labelKo} 임계 대비 여유: ${item.marginSummaryText}`,
                          source: item.marginSource!,
                          stale: vm.isStale,
                        }),
                    }),
                  )
                : createElement(
                    "dd",
                    { "data-margin-none": "1" },
                    FAILURE_REPORT_COPY.unclassifiedMarginNone,
                  ),
              // J-06 criterion row (for classified causes)
              item.criterion
                ? createElement("dt", null, FAILURE_REPORT_COPY.rowCriterion)
                : null,
              item.criterion
                ? createElement("dd", { className: "kin-verdict-card__caption" }, item.criterion)
                : null,
            ),
            // Explanatory hint & fixed honesty sentence (SC-06 S9 / S10 / S11)
            createElement(
              "div",
              { className: "kin-verdict-card__caption" },
              item.isUnclassified
                ? FAILURE_REPORT_COPY.unclassifiedTimeNote
                : descriptor.marginHintKo,
            ),
            item.isSimplifiedModel
              ? createElement(
                  "div",
                  { className: "kin-verdict-card__caption" },
                  FAILURE_REPORT_COPY.debrisSimulatedNote,
                )
              : null,
            createElement(
              "div",
              { className: "kin-fr-fixed", "data-honesty-fixed": "1" },
              item.isUnclassified
                ? FAILURE_REPORT_COPY.unclassifiedFixed
                : FAILURE_REPORT_COPY.notCausationFixed,
            ),
          )
        : null,
    );
  };

  // Collapsed non-cause event list (SC-06 S10 / S12: intended separations & non-cause breaks).
  const nonCauseHeadingKo =
    vm.nonCauseBreakEvents.length === 0 && vm.separationEvents.length > 0
      ? `의도한 분리 · ${vm.separationEvents.length}건 기록 · 실패 원인이 아닙니다`
      : vm.goalStatus === null
        ? `사건 목록 · ${vm.nonCauseEvents.length}건 기록`
        : `사건 목록 · ${vm.nonCauseEvents.length}건 기록 · 실패 원인이 아닙니다`;

  return createElement(
    "div",
    {
      className: [
        "kin-failure-report-timeline",
        `kin-fr-tone--${vm.evidenceTone}`,
        vm.invalidated ? "kin-fr--invalid" : "",
      ]
        .filter(Boolean)
        .join(" "),
      "data-failure-report-timeline": "1",
      "data-mode": vm.mode,
      "data-evidence-level": vm.evidenceLevel,
      "data-invalidated": vm.invalidated ? "1" : "0",
      "data-cause-count": String(vm.classifiedCauseCount),
      "data-unclassified": vm.unclassified ? "1" : "0",
      onKeyDown: handleContainerKeyDown,
    },
    // ------------------------------------------------------------------
    // Part A: Timeline Marker Track & Jump Bar (SC-06 4.1절 & S9/S10)
    // ------------------------------------------------------------------
    createElement(
      "section",
      {
        className: "kin-fr-timeline-bar",
        "aria-label": "실패 표식 타임라인",
        "data-failure-timeline-bar": "1",
      },
      createElement(
        "div",
        { className: "kin-fr-timeline-bar__head" },
        createElement(
          "span",
          {
            className: `kin-fr-evidence-chip kin-fr-evidence-chip--${vm.evidenceTone}`,
            "data-evidence-chip": "1",
          },
          createElement(StrengthBarsSvg, { filledCount: vm.evidenceStrengthBars }),
          createElement("span", null, evidenceDisplayText),
        ),
        createElement(
          "div",
          { className: "kin-fr-timeline-bar__nav" },
          createElement(
            "button",
            {
              type: "button",
              className: "kin-fr-btn",
              "data-ctl": FAILURE_REPORT_COPY.prevFailureLabel,
              "aria-label": FAILURE_REPORT_COPY.prevFailureLabel,
              "aria-keyshortcuts": "[",
              disabled: vm.markers.length === 0,
              onClick: () => handleStepMarker("prev", true),
            },
            FAILURE_REPORT_COPY.prevFailureLabel,
          ),
          createElement(
            "button",
            {
              type: "button",
              className: "kin-fr-btn",
              "data-ctl": FAILURE_REPORT_COPY.nextFailureLabel,
              "aria-label": FAILURE_REPORT_COPY.nextFailureLabel,
              "aria-keyshortcuts": "]",
              disabled: vm.markers.length === 0,
              onClick: () => handleStepMarker("next", true),
            },
            FAILURE_REPORT_COPY.nextFailureLabel,
          ),
          createElement(
            "button",
            {
              ref: triggerButtonRef,
              type: "button",
              className: "kin-fr-btn",
              "data-ctl": vm.triggerLabelKo,
              "aria-expanded": isOpen,
              disabled: !vm.hasRun,
              onClick: () => setOpen(!isOpen),
            },
            vm.triggerLabelKo,
          ),
        ),
        createElement(
          "span",
          { className: "kin-fr-l3", "data-l3-honesty": "1" },
          createElement(StrengthBarsSvg, { filledCount: 0 }),
          createElement("span", { className: "kin-verdict-card__mono" }, "L3"),
          createElement("span", null, vm.l3HonestyLabel),
        ),
      ),
      // Two-lane marker rail (up = ◇ intended separations, dn = ▲/✕ run-induced events)
      createElement(
        "div",
        {
          className: "kin-fr-track",
          role: "toolbar",
          "aria-label": FAILURE_REPORT_COPY.markerTrackAriaLabel,
          "data-ctl": "표식 줄",
          onKeyDown: handleTrackKeyDown,
        },
        createElement("div", {
          className: "kin-fr-track__playhead",
          "aria-hidden": true,
          "data-playhead-pct": playheadPct.toFixed(2),
          style: { left: `${playheadPct.toFixed(2)}%` },
        }),
        createElement(
          "div",
          {
            className: "kin-fr-lane kin-fr-lane--up",
            "data-lane": "up",
          },
          ...vm.upperClusters.map((c) => renderMarkerNode(c)),
        ),
        createElement("div", { className: "kin-fr-track__rail", "aria-hidden": true }),
        createElement(
          "div",
          {
            className: "kin-fr-lane kin-fr-lane--dn",
            "data-lane": "dn",
          },
          ...vm.lowerClusters.map((c) => renderMarkerNode(c)),
        ),
      ),
      // One-line hover/focus marker summary popover (SC-06 S7 / S8: no full-card duplication)
      activePopoverMarker
        ? createElement(
            "div",
            {
              role: "tooltip",
              className: "kin-fr-popover",
              "data-marker-popover": activePopoverMarker.id,
            },
            createElement(MarkerShapeGlyph, { shape: activePopoverMarker.shape }),
            createElement("span", null, activePopoverMarker.popoverSummaryKo),
          )
        : null,
    ),
    // ------------------------------------------------------------------
    // Part B: Failure Report Card (SC-06 S9/S10/S11/S12 & SC-04 S12)
    // ------------------------------------------------------------------
    isOpen
      ? createElement(
          "aside",
          {
            className: "kin-fr-card",
            "aria-label": FAILURE_REPORT_COPY.heading,
            "data-failure-report-card": "1",
          },
          createElement(
            "div",
            { className: "kin-fr-card__header" },
            createElement("h2", { className: "kin-fr-card__title" }, FAILURE_REPORT_COPY.heading),
            createElement(
              "button",
              {
                type: "button",
                className: "kin-fr-btn kin-fr-btn--ghost",
                "data-ctl":
                  vm.mode === "verdict_sample"
                    ? FAILURE_REPORT_COPY.backToVerdictLabel
                    : FAILURE_REPORT_COPY.closeLabel,
                "aria-keyshortcuts": "Escape",
                onClick: handleClose,
              },
              vm.mode === "verdict_sample"
                ? FAILURE_REPORT_COPY.backToVerdictLabel
                : FAILURE_REPORT_COPY.closeLabel,
            ),
          ),
          // Invalidated & stale banners (SC-06 S15 / S16b)
          vm.invalidated
            ? createElement(
                "div",
                { className: "kin-fr-banner kin-fr-banner--invalid", "data-invalid-banner": "1" },
                FAILURE_REPORT_COPY.invalidatedBanner,
              )
            : null,
          vm.isStale
            ? createElement(
                "div",
                { className: "kin-fr-banner kin-fr-banner--stale", "data-stale-banner": "1" },
                FAILURE_REPORT_COPY.staleNotice,
              )
            : null,
          createElement(
            "div",
            { className: "kin-fr-card__body" },
            createElement(
              "div",
              { className: "kin-fr-card__evidence-row" },
              createElement(
                "span",
                { className: `kin-fr-evidence-chip kin-fr-evidence-chip--${vm.evidenceTone}` },
                createElement(StrengthBarsSvg, { filledCount: vm.evidenceStrengthBars }),
                createElement("span", null, evidenceDisplayText),
              ),
            ),
            vm.sampleContextNoteKo
              ? createElement(
                  "div",
                  { className: "kin-verdict-card__caption", "data-sample-context": "1" },
                  vm.sampleContextNoteKo,
                )
              : null,
            createElement(
              "div",
              { className: "kin-fr-summary", "data-failure-summary": "1" },
              vm.summaryTextKo,
            ),
            vm.goalStatus === null && vm.hasRun
              ? createElement(
                  "div",
                  { className: "kin-verdict-card__caption" },
                  FAILURE_REPORT_COPY.noGoalSubtext,
                )
              : null,
            // Accordion list of J-06 failure items (causes or explicit unclassified entry)
            vm.items.length > 0
              ? createElement(
                  "div",
                  { className: "kin-fr-accordion", "data-failure-list": "1" },
                  ...vm.items.map((item) => renderCauseItem(item)),
                )
              : null,
            // Collapsed non-cause event list (intended separations & non-cause breaks)
            vm.nonCauseEvents.length > 0
              ? createElement(
                  "div",
                  { className: "kin-fr-noncause", "data-non-cause-section": "1" },
                  createElement(
                    "button",
                    {
                      type: "button",
                      className: "kin-fr-item__head kin-fr-noncause__head",
                      "aria-expanded": nonCauseListOpen,
                      "data-ctl": nonCauseHeadingKo,
                      onClick: () => setNonCauseListOpen((prev) => !prev),
                    },
                    nonCauseListOpen
                      ? createElement(ChevronDownIcon)
                      : createElement(ChevronRightIcon),
                    createElement("span", null, nonCauseHeadingKo),
                  ),
                  nonCauseListOpen
                    ? createElement(
                        "ul",
                        { className: "kin-fr-noncause__list", "data-non-cause-list": "1" },
                        ...vm.nonCauseEvents.map((ev) =>
                          createElement(
                            "li",
                            {
                              key: ev.id,
                              className: "kin-fr-noncause__row",
                              "data-non-cause-kind": ev.eventKind,
                            },
                            createElement(MarkerShapeGlyph, { shape: ev.shape }),
                            createElement("span", null, `${ev.labelKo} · ${ev.subject}`),
                            createElement(
                              "button",
                              {
                                type: "button",
                                className: "kin-fr-time-link",
                                "data-ctl": `사건 시점 링크: ${ev.formattedTimeS}`,
                                "aria-label": `${ev.labelKo} ${ev.subject} 시점 ${formatSimTimeAria(ev.timeS)}로 이동`,
                                onClick: () => handleJumpFromNonCauseEvent(ev),
                              },
                              ev.formattedTimeS,
                            ),
                            createElement(
                              "span",
                              { className: "kin-verdict-card__caption" },
                              ev.honestyNoteKo,
                            ),
                          ),
                        ),
                      )
                    : null,
                )
              : null,
            // J-06 rule disclosure
            createElement(
              "div",
              { className: "kin-verdict-card__caption kin-fr-rule", "data-j06-rule": "1" },
              vm.ruleKo,
            ),
          ),
          // Fixed V1 honesty footer (SC-06 S9/S10/S11/S12)
          createElement(
            "div",
            { className: "kin-fr-card__footer", "data-failure-footer": "1" },
            createElement(
              "span",
              { className: "kin-fr-card__footer-strong" },
              FAILURE_REPORT_COPY.singleRunFooterFixed,
            ),
            createElement(
              "span",
              { className: "kin-verdict-card__caption" },
              FAILURE_REPORT_COPY.agentCitationNote,
            ),
          ),
        )
      : null,
    // Screen-reader live region for jump announcements (SC-06 S17)
    createElement(
      "div",
      {
        role: "status",
        "aria-live": "polite",
        className: "kin-sr-only",
        "data-failure-announcement": "1",
      },
      announcement,
    ),
  );
}
