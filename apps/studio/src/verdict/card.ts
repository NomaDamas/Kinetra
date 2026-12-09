/**
 * J-04a Verdict Card & Evidence Level contract, view-model builder, and React component
 * (`VerdictCard`, issue #171, SC-04 `design/exports/sc-04/`).
 *
 * Authority:
 * - Issue #171 `[J-04a] 판정 카드와 증거 단계` (G1, V1, V5)
 * - `docs/plan/studio-plan.md` 4.5절 (물리 판정 표시)
 * - `design/briefs/design-system.md` 4절(값 배지), 5절(증거 4단계), 6절(판정 카드), 9절(금지 문구)
 * - `design/briefs/sc-04.md` & `design/briefs/sc-04-revision-2.md` (SC-04 S1~S13)
 * - `packages/judge/src/kinetra_judge/asymmetry.py` (J-01d 4종 비대칭 판정)
 * - `packages/judge/src/kinetra_judge/verdict_protocol.py` (J-01c 클라이언트 표시 계약)
 * - `packages/judge/src/kinetra_judge/mc.py` (J-01a Wilson 95% CI, PlatformTag H1/H2/H5)
 * - `apps/studio/src/water/contract.ts` (FL-04b 수역 포함 시 자동 유체 제외 항목)
 *
 * Honesty & design invariants (V1, V5, SC-04):
 * 1. Four asymmetric outcomes: `FEASIBLE_FOUND`, `INFEASIBLE_NECESSARY_CONDITION`,
 *    `NOT_FOUND_IN_BUDGET` (weak evidence), and `OUT_OF_MODEL` (non-verdict, `evidence.none`).
 * 2. Probability (`p_success` + 95% Wilson CI + sample count) and sensitivity are rendered
 *    ONLY for `FEASIBLE_FOUND`; the other three explicitly state `"확률 미산출 · <이유>"` and
 *    `"민감도 미산출 · <이유>"` — never blank, `0%`, or `–`.
 * 3. Every card preserves honesty elements: assumption table header (with count),
 *    `"이 모델이 보지 않는 것"` header (with count, including core 4 items + water items when
 *    water bodies exist + gravity gradient exclusion), and always-visible L3 `"실물 검증 없음"`.
 * 4. Evidence colour represents evidence strength ONLY, never pass/fail or probability tier.
 *    Same L2 colour regardless of whether `p_success` is 0.8% or 15.2%; zero green/red verdict
 *    coding, zero traffic lights, zero heatmaps.
 * 5. Zero `primary` buttons inside the verdict card (SC-04 0절 rule 3: `판정 실행` in the top bar
 *    is the sole primary action in Judge mode).
 * 6. Basic S1 (`FEASIBLE_FOUND`, all accordions collapsed) has <= 8 persistent controls matching
 *    SC-04 5.1절.
 * 7. Platform tag (`PlatformTag`, H1/H2/H5) is always preserved and summarised; verdicts with
 *    different platform tags are never treated as comparable values.
 * 8. Editing assumptions/design or switching planets invalidates the verdict (`color.evidence.none`,
 *    `"무효: 다시 판정해야 합니다"`, previous probability demoted to struck-through small text).
 * 9. A 1-sample preview run (`L1`) is NEVER called a verdict (`"1회 실행. 판정이 아닙니다"`),
 *    and an L0 analytical precheck is NEVER promoted to `INFEASIBLE_NECESSARY_CONDITION`.
 * 10. Zero hardcoded gravity or liquid-density literals anywhere in this module.
 */

import type { Assumption, Badge, PlatformTag, Source, VerdictState } from "@kinetra/schemas";
import { EvidenceLevel, ValueBadge, VALUE_BADGE_LABELS } from "@kinetra/ui";
import { createElement, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import { ChevronDownIcon, ChevronRightIcon, StrengthBarsSvg } from "../icons.tsx";
import { PLANET_LABELS, type PlanetId, type VerdictInvalidationReason } from "../state.ts";
import { platformTagsEqual } from "../wasm-preview/compare.ts";
import { WATER_OUT_OF_MODEL_ITEMS } from "../water/contract.ts";

// ---------------------------------------------------------------------------
// 1. Canonical constants & honesty copy (SC-04 / design-system.md / J-01d)
// ---------------------------------------------------------------------------

/** Four asymmetric verdict / non-verdict categories (`studio-plan.md` 4.5, J-01d). */
export const VERDICT_STATUSES = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "OUT_OF_MODEL",
] as const;

export type VerdictStatus = (typeof VERDICT_STATUSES)[number];

/** Evidence ladder stages (`design-system.md` 5.1). */
export const EVIDENCE_LEVEL_CODES = ["L0", "L1", "L2", "L3", "none"] as const;
export type EvidenceLevelCode = (typeof EVIDENCE_LEVEL_CODES)[number];

/** Extended card lifecycle states covering SC-04 S1~S11 + L0/L1 non-verdict displays. */
export type VerdictCardPhase =
  | "verdict"
  | "l0_precheck"
  | "l1_preview"
  | "running"
  | "invalid"
  | "error"
  | "empty";

/** Invalidation triggers supported by SC-04 S8 and W-04a. */
export type CardInvalidationReason = VerdictInvalidationReason | "assumption_changed";

/** Accordion sections inside the verdict card (only one open at a time, SC-04 0절 rule 4). */
export type VerdictAccordionSection =
  | "sensitivity"
  | "assumptions"
  | "unseen"
  | "execution";

/** Budget preset labels from SC-04 S11 (next verdict only; does not invalidate current verdict). */
export const VERDICT_BUDGET_PRESETS = ["fast", "normal", "generous"] as const;
export type VerdictBudgetPreset = (typeof VERDICT_BUDGET_PRESETS)[number];

export const VERDICT_BUDGET_PRESET_LABELS: Readonly<Record<VerdictBudgetPreset, string>> = {
  fast: "빠르게",
  normal: "보통",
  generous: "넉넉히",
};

/** Fixed honesty phrases (`design-system.md` 5.1, `EvidenceLevel.tsx`, `verdict_protocol.py`). */
export const VERDICT_CARD_COPY = {
  l0Name: "조립",
  l0Phrase: "질량, 무게중심, 정역학 경고",
  l0NotVerdict: "해석 계산입니다. 시뮬레이션 판정이 아닙니다.",
  l1Name: "미리보기",
  l1Phrase: "1회 실행. 판정이 아닙니다",
  l1PhraseNarrow: "1회 실행 · 판정 아님",
  l2Name: "판정",
  l3Code: "L3",
  l3Name: "실측",
  l3EmptyPhrase: "실물 검증 없음",
  l3EmptyWithCount: "실물 검증 없음 (실측 0건)",
  invalidPhrase: "무효: 다시 판정해야 합니다",
  invalidHeading: "현재 설계에는 판정이 없습니다",
  invalidPreviousMeta: "이전 판정 · 무효",
  invalidPlanetReason: "무효: 행성 변경",
  invalidDesignReason: "무효: 설계 변경",
  invalidAssumptionReason: "무효: 가정 변경",
  outOfModelBadge: "증거 없음 · 모델 밖",
  outOfModelTitle: "모델 밖",
  outOfModelPhrase: "모델 밖: 판정할 수 없습니다",
  outOfModelSentence: "모델 밖: 판정할 수 없습니다.",
  runningBadge: "진행 중 · 아직 판정이 아닙니다",
  runningHeading: "몬테카를로 계산 중",
  runningNotice: "진행 중에는 확률을 판정 모양으로 보여 주지 않습니다. 끝나면 이 자리에 판정 카드가 섭니다.",
  offlineHeading: "엔진 연결 끊김",
  offlineStalePrefix: "오래됨 · 마지막 계산 시각",
  offlineDisabledWhy: "엔진 연결이 끊겨 다시 판정할 수 없습니다. 상단바의 다시 연결을 누르세요.",
  errorBadge: "시스템 오류",
  errorHeading: "판정을 계산하지 못했습니다",
  errorPreservedNotice: "설계와 가정은 그대로입니다. 판정은 없습니다.",
  emptyHeading: "판정 없음",
  emptyDescription: "상단바의 판정 실행을 누르면 이 자리에 판정 카드가 나타납니다.",
  unseenHeading: "이 모델이 보지 않는 것",
  assumptionsHeading: "가정표",
  executionHeading: "실행 정보",
  rejudgeLabel: "다시 판정",
  retryLabel: "다시 시도",
  cancelLabel: "취소",
  weakEvidenceTag: "약한 증거",
  weakEvidenceNotice: "약한 증거입니다. 예산을 늘려 더 찾으면 결과가 달라질 수 있습니다.",
  platformHonestyNotice:
    "이 p_success와 95% Wilson 신뢰구간은 함께 기록된 플랫폼 태그에서만 유효합니다. 다른 플랫폼 태그의 판정과 같은 값으로 취급하지 않습니다.",
  wilsonCiHonestyNotice:
    "95% 신뢰구간은 Wilson 점수 구간입니다. 표본 수에서 오는 불확실성만 담고 모델 근사 오차는 담지 않습니다.",
} as const;

/** Mandatory core items in `"이 모델이 보지 않는 것"` (`studio-plan.md` 4.5, SC-04 S6). */
export interface OutOfModelExclusionItem {
  readonly code: string;
  readonly description: string;
  readonly category: "core" | "gravity" | "fluid" | "custom";
}

export const CORE_MODEL_EXCLUSIONS: readonly OutOfModelExclusionItem[] = [
  {
    code: "CFD",
    description: "공기와 분사 가스의 흐름",
    category: "core",
  },
  {
    code: "연소",
    description: "추진제가 타는 과정",
    category: "core",
  },
  {
    code: "FEM",
    description: "부품 안의 변형과 응력. 파단은 결합부 임계값의 단순화 모델로만 봅니다",
    category: "core",
  },
  {
    code: "열",
    description: "온도와 열 전달",
    category: "core",
  },
] as const;

/** W-06 / PC-02 gravity approximation exclusion (`docs/plan/issues.yaml` W-06). */
export const GRAVITY_GRADIENT_EXCLUSION: OutOfModelExclusionItem = {
  code: "중력 구배",
  description: "높이에 따른 중력 변화, 중력 구배",
  category: "gravity",
};

/** FL-04b automatic fluid exclusions appended when water bodies are present. */
export const FLUID_MODEL_EXCLUSIONS: readonly OutOfModelExclusionItem[] =
  WATER_OUT_OF_MODEL_ITEMS.map((item) => ({
    code: "유체",
    description: item,
    category: "fluid" as const,
  }));

/** Forbidden copy that MUST NEVER appear in any rendered verdict card (`design-system.md` 9절). */
export const FORBIDDEN_VERDICT_CARD_PHRASES = [
  "현실과 동일",
  "실제와 똑같이",
  "현실에서 불가능",
  "검증됨",
  "보장",
  "에이전트가 판정",
  "에이전트가 가능하다고",
  "불가능 증명",
  "절대 불가",
] as const;

/** Additional phrases forbidden specifically on `NOT_FOUND_IN_BUDGET` or `OUT_OF_MODEL` cards. */
export const FORBIDDEN_NON_INFEASIBLE_PHRASES = [
  "불가능",
  "실현 불가",
  "합격",
  "불합격",
] as const;

/** Phrases forbidden on `L0` / `L1` non-verdict displays (`modes/contract.ts`, `design-system.md` 9절). */
export const FORBIDDEN_PREVIEW_VERDICT_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "성공 확인",
  "통과",
] as const;

/** Two-sided 95% standard normal quantile (`packages/judge/src/kinetra_judge/mc.py` `Z_95`). */
export const WILSON_Z_95 = 1.959963984540054;

/** Minimum Monte Carlo samples for an L2 verdict (V1: 1 sample is a preview, never a verdict). */
export const MIN_VERDICT_SAMPLES = 2;

// ---------------------------------------------------------------------------
// 2. Data contracts
// ---------------------------------------------------------------------------

/** Per-status canonical descriptor matching `design-system.md` 5.1 & SC-04. */
export interface VerdictStatusDescriptor {
  readonly status: VerdictStatus;
  readonly code: string;
  readonly titleKo: string;
  readonly summaryKo: string;
  readonly evidenceLevel: "L2" | "none";
  readonly evidenceTone: "l2" | "none";
  readonly evidenceBadgeSublabel: string;
  readonly evidenceStrengthBars: 0 | 3;
  readonly isWeakEvidence: boolean;
  readonly isVerdict: boolean;
  readonly hasProbability: boolean;
  readonly probabilityNotComputedReason: string | null;
  readonly sensitivityNotComputedReason: string | null;
  readonly glyphKind: "filled_circle" | "slashed_circle" | "dashed_circle" | "square";
}

export const VERDICT_STATUS_DESCRIPTORS: Readonly<Record<VerdictStatus, VerdictStatusDescriptor>> = {
  FEASIBLE_FOUND: {
    status: "FEASIBLE_FOUND",
    code: "FEASIBLE_FOUND",
    titleKo: "FEASIBLE_FOUND",
    summaryKo: "이 모델에서는 성공 사례를 찾았습니다.",
    evidenceLevel: "L2",
    evidenceTone: "l2",
    evidenceBadgeSublabel: "탐색 + 몬테카를로",
    evidenceStrengthBars: 3,
    isWeakEvidence: false,
    isVerdict: true,
    hasProbability: true,
    probabilityNotComputedReason: null,
    sensitivityNotComputedReason: null,
    glyphKind: "filled_circle",
  },
  INFEASIBLE_NECESSARY_CONDITION: {
    status: "INFEASIBLE_NECESSARY_CONDITION",
    code: "INFEASIBLE_NECESSARY_CONDITION",
    titleKo: "INFEASIBLE_NECESSARY_CONDITION",
    summaryKo: "이 모델에서는 필요조건을 만족하지 못합니다.",
    evidenceLevel: "L2",
    evidenceTone: "l2",
    evidenceBadgeSublabel: "필요조건 검사",
    evidenceStrengthBars: 3,
    isWeakEvidence: false,
    isVerdict: true,
    hasProbability: false,
    probabilityNotComputedReason: "필요조건에서 막혀 몬테카를로를 돌리지 않았습니다",
    sensitivityNotComputedReason: "필요조건에서 막혀 몬테카를로를 돌리지 않았습니다",
    glyphKind: "slashed_circle",
  },
  NOT_FOUND_IN_BUDGET: {
    status: "NOT_FOUND_IN_BUDGET",
    code: "NOT_FOUND_IN_BUDGET",
    titleKo: "NOT_FOUND_IN_BUDGET",
    summaryKo: "예산 안에서 찾지 못했습니다(약한 증거).",
    evidenceLevel: "L2",
    evidenceTone: "l2",
    evidenceBadgeSublabel: "약한 증거",
    evidenceStrengthBars: 3,
    isWeakEvidence: true,
    isVerdict: true,
    hasProbability: false,
    probabilityNotComputedReason: "예산 안에서 성공 사례를 찾지 못했습니다",
    sensitivityNotComputedReason: "예산 안에서 성공 사례를 찾지 못했습니다",
    glyphKind: "dashed_circle",
  },
  OUT_OF_MODEL: {
    status: "OUT_OF_MODEL",
    code: "OUT_OF_MODEL",
    titleKo: "모델 밖",
    summaryKo: "모델 밖: 판정할 수 없습니다.",
    evidenceLevel: "none",
    evidenceTone: "none",
    evidenceBadgeSublabel: "모델 밖",
    evidenceStrengthBars: 0,
    isWeakEvidence: false,
    isVerdict: false,
    hasProbability: false,
    probabilityNotComputedReason: "이 모델이 다루지 않는 현상입니다",
    sensitivityNotComputedReason: "이 모델이 다루지 않는 현상입니다",
    glyphKind: "square",
  },
};

/** Compact platform tag summary matching `verdict_protocol.py` `PlatformDisplaySummary` (H1/H5). */
export interface PlatformTagSummary {
  readonly os: string;
  readonly arch: string;
  readonly engine: string;
  readonly engineVersion: string;
  readonly distribution: PlatformTag["engine"]["distribution"];
  readonly python: string;
  readonly numpy: string;
  readonly integrator: string;
  readonly timestepS: number;
  readonly substepsPerTick: number;
  readonly coreCommit: string;
  readonly imageDigest: string | null;
  readonly threadsSummary: string;
  readonly shortTag: string;
  readonly platform: PlatformTag;
}

/** Wilson 95% CI result & display scale geometry (SC-04 S1/S3). */
export interface WilsonConfidenceInterval {
  readonly method: "wilson_95";
  readonly pSuccess: number;
  readonly ciLow: number;
  readonly ciHigh: number;
  readonly nMet: number;
  readonly nFailed: number;
  readonly nUndetermined: number;
  readonly nSamples: number;
  readonly badge: "sim";
  readonly percentText: string;
  readonly ciBracketText: string;
  readonly sampleSummaryText: string;
  readonly axisMinPercent: number;
  readonly axisMaxPercent: number;
  readonly ciLeftPercent: number;
  readonly ciWidthPercent: number;
  readonly pointPercent: number;
  readonly barAriaLabel: string;
}

/** Sensitivity rank item displayed in SC-04 S1 (1st line) and S3 (rank list). */
export interface VerdictSensitivityItem {
  readonly key: string;
  readonly label: string;
  readonly perturbationText: string;
  readonly pSuccess: number;
  readonly ciLow: number;
  readonly ciHigh: number;
  readonly nSamples: number;
  readonly flipsVerdict?: boolean;
  readonly isExample?: boolean;
  readonly badge: "sim";
}

/** Violated necessary-condition proof details shown for `INFEASIBLE_NECESSARY_CONDITION` (SC-04 S4). */
export interface NecessaryConditionViolation {
  readonly proofId: string;
  readonly summaryKo: string;
  readonly requiredValue: number;
  readonly requiredUnit: string;
  readonly requiredBadge: Badge;
  readonly requiredSource?: Source;
  readonly availableValue: number;
  readonly availableUnit: string;
  readonly availableBadge: Badge;
  readonly availableSource?: Source;
  readonly marginValue: number;
  readonly marginUnit: string;
  readonly marginBadge: Badge;
  readonly marginSource?: Source;
  readonly guidanceKo?: string;
}

/** Search budget usage shown for `NOT_FOUND_IN_BUDGET` (SC-04 S5). */
export interface SearchBudgetUsage {
  readonly evaluatedCandidates: number;
  readonly maxCandidates: number;
  readonly unit?: string;
  readonly badge: "sim";
  readonly nSamples?: number;
  readonly nUndetermined?: number;
}

/** Out-of-model boundary explanation shown for `OUT_OF_MODEL` (SC-04 S6). */
export interface OutOfModelDisclosure {
  readonly code: string;
  readonly titleKo: string;
  readonly detailKo: string;
  readonly guidanceKo?: string;
}

/** Display row for the assumption table accordion (SC-04 S2; full editing belongs to J-04b). */
export interface VerdictAssumptionSummaryRow {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly unit: string;
  readonly badge: Badge;
  readonly badgeModifier?: string;
  readonly distributionText: string;
  readonly confidence?: "low" | "med" | "high";
  readonly source?: Source;
  readonly changed?: boolean;
  readonly readOnly?: boolean;
}

/** Execution metadata displayed in `"실행 정보"` accordion (SC-04 S11). */
export interface VerdictExecutionMeta {
  readonly seed: number | null;
  readonly seedBadge?: Badge;
  readonly nSamples: number | null;
  readonly elapsedS: number | null;
  readonly elapsedBadge?: "sim" | "estimate";
  readonly etaSummaryText?: string;
  readonly durationS?: number;
  readonly definitionHash?: string;
  readonly goalHash?: string;
  readonly assumptionsHash?: string;
  readonly budgetPreset?: VerdictBudgetPreset;
  readonly sampled?: readonly string[];
  readonly notApplied?: readonly string[];
  readonly stoppedEarly?: boolean;
}

/** L0 analytical precheck summary (non-verdict, `studio-plan.md` 4.5). */
export interface L0PrecheckSummary {
  readonly totalMassKg?: number;
  readonly massBadge?: Badge;
  readonly centerOfMassText?: string;
  readonly staticWarningCount: number;
  readonly warningSummaryKo?: string;
  readonly planet?: PlanetId;
}

/** L1 single preview run summary (non-verdict, V1 / F6). */
export interface L1PreviewSummary {
  readonly runId?: string;
  readonly simTimeS?: number;
  readonly planet?: PlanetId;
  readonly narrow?: boolean;
  readonly platform?: PlatformTag;
}

/** In-progress verdict calculation snapshot (SC-04 S7). */
export interface VerdictRunningProgress {
  readonly completedSamples: number;
  readonly totalSamples: number;
  readonly elapsedS: number;
  readonly etaText?: string;
  readonly seed?: number | null;
}

/** Previous verdict record preserved in demoted form when invalidated (SC-04 S8). */
export interface InvalidatedVerdictInfo {
  readonly reason: CardInvalidationReason;
  readonly detailKo: string;
  readonly previousStatus?: VerdictStatus;
  readonly previousPSuccess?: number | null;
  readonly previousCiLow?: number | null;
  readonly previousCiHigh?: number | null;
  readonly previousPlanet?: PlanetId;
  readonly currentPlanet?: PlanetId;
  readonly changedAssumptionCount?: number;
  readonly previousPlatform?: PlatformTag;
}

/** System error snapshot (SC-04 S9a — never used for physical failure). */
export interface VerdictSystemError {
  readonly messageKo: string;
  readonly code: string;
}

/** Stale/offline indicator when engine link is lost (SC-04 S9b). */
export interface VerdictOfflineNotice {
  readonly lastComputedAtText: string;
}

/** Evidence popover payload emitted when a user clicks an evidence badge or V5 value badge. */
export interface BadgeInspectionTarget {
  readonly kind: "evidence" | "value";
  readonly controlName: string;
  readonly badge?: Badge;
  readonly badgeModifier?: string;
  readonly label: string;
  readonly source?: Source;
  readonly stale?: boolean;
  readonly platformSummary?: PlatformTagSummary;
}

/** Complete input model for building a `VerdictCardViewModel` and rendering `VerdictCard`. */
export interface VerdictCardInput {
  readonly phase: VerdictCardPhase;
  /** Verdict category when `phase === "verdict"`. */
  readonly status?: VerdictStatus;
  /** Core verdict state (`"none" | "valid" | "invalid"`). */
  readonly verdictState?: VerdictState;
  readonly planet?: PlanetId;
  /** Monte Carlo sample counts & Wilson CI (required for `FEASIBLE_FOUND`). */
  readonly nSamples?: number;
  readonly nMet?: number;
  readonly nFailed?: number;
  readonly nUndetermined?: number;
  readonly pSuccess?: number | null;
  readonly ciLow?: number | null;
  readonly ciHigh?: number | null;
  /** Authoritative platform tag (H1/H2/H5). */
  readonly platform?: PlatformTag;
  /** One-at-a-time sensitivity items (displayed for `FEASIBLE_FOUND`). */
  readonly sensitivity?: readonly VerdictSensitivityItem[];
  /** Necessary-condition proof details (for `INFEASIBLE_NECESSARY_CONDITION`). */
  readonly necessaryCondition?: NecessaryConditionViolation;
  /** Search budget usage (for `NOT_FOUND_IN_BUDGET`). */
  readonly searchBudget?: SearchBudgetUsage;
  /** Out-of-model explanation (for `OUT_OF_MODEL`). */
  readonly outOfModel?: OutOfModelDisclosure;
  /** Assumption rows (either already formatted summary rows or schema `Assumption[]`). */
  readonly assumptions?: readonly VerdictAssumptionSummaryRow[];
  readonly schemaAssumptions?: readonly Assumption[];
  /** Model approximation labels (e.g. `"근사: 집중 항력"`, `"근사: 균일 중력(행성별 g 하나)"`). */
  readonly modelLabels?: readonly string[];
  /** Additional honesty notices emitted by the core judge. */
  readonly honestyLabels?: readonly string[];
  /** Extra out-of-model exclusions beyond the 4 core items. */
  readonly extraExclusions?: readonly OutOfModelExclusionItem[];
  /** When true, automatically appends FL-04b water out-of-model exclusions (`파도 하중`, `조파 저항`, `슬로싱`, `공동`). */
  readonly hasWaterBodies?: boolean;
  /** When true, includes W-06 `"높이에 따른 중력 변화, 중력 구배"` exclusion. */
  readonly includeGravityGradientExclusion?: boolean;
  /** Execution metadata (seed, sample count, elapsed time, hashes, budget preset). */
  readonly execution?: VerdictExecutionMeta;
  /** Non-verdict L0 summary when `phase === "l0_precheck"`. */
  readonly l0Precheck?: L0PrecheckSummary;
  /** Non-verdict L1 preview summary when `phase === "l1_preview"`. */
  readonly l1Preview?: L1PreviewSummary;
  /** Progress snapshot when `phase === "running"`. */
  readonly progress?: VerdictRunningProgress;
  /** Invalidation details when `phase === "invalid"` or `verdictState === "invalid"`. */
  readonly invalidation?: InvalidatedVerdictInfo;
  /** System error when `phase === "error"`. */
  readonly error?: VerdictSystemError;
  /** Offline / stale overlay when engine link is down (SC-04 S9b). */
  readonly offline?: VerdictOfflineNotice | null;
}

/** Normalized, verified view model produced by `buildVerdictCardViewModel`. */
export interface VerdictCardViewModel {
  readonly phase: VerdictCardPhase;
  readonly verdictState: VerdictState;
  readonly evidenceLevel: EvidenceLevelCode;
  readonly evidenceTone: "l0" | "l1" | "l2" | "none";
  readonly evidenceStrengthBars: 0 | 1 | 2 | 3;
  readonly isWeakEvidence: boolean;
  readonly isStale: boolean;
  readonly isVerdict: boolean;
  readonly statusDescriptor: VerdictStatusDescriptor | null;
  readonly wilsonCi: WilsonConfidenceInterval | null;
  readonly probabilityNotComputedText: string | null;
  readonly sensitivityNotComputedText: string | null;
  readonly sensitivityItems: readonly VerdictSensitivityItem[];
  readonly sensitivityHeaderLabel: string;
  readonly sensitivityHeadlineText: string | null;
  readonly necessaryCondition: NecessaryConditionViolation | null;
  readonly searchBudget: SearchBudgetUsage | null;
  readonly outOfModel: OutOfModelDisclosure | null;
  readonly platformSummary: PlatformTagSummary | null;
  readonly assumptions: readonly VerdictAssumptionSummaryRow[];
  readonly assumptionCountLabel: string;
  readonly exclusions: readonly OutOfModelExclusionItem[];
  readonly exclusionCountLabel: string;
  readonly modelLabels: readonly string[];
  readonly honestyLabels: readonly string[];
  readonly execution: VerdictExecutionMeta;
  readonly executionSubtitle: string;
  readonly l0Precheck: L0PrecheckSummary | null;
  readonly l1Preview: L1PreviewSummary | null;
  readonly progress: VerdictRunningProgress | null;
  readonly invalidation: InvalidatedVerdictInfo | null;
  readonly error: VerdictSystemError | null;
  readonly offline: VerdictOfflineNotice | null;
  readonly l3Notice: typeof VERDICT_CARD_COPY.l3EmptyWithCount;
  readonly planet: PlanetId | null;
  readonly planetLabelKo: string | null;
  readonly cardAriaLabel: string;
  readonly showRejudgeButton: boolean;
  readonly rejudgeDisabled: boolean;
  readonly rejudgeVariant: "ghost" | "secondary";
}

// ---------------------------------------------------------------------------
// 3. Pure helpers: Wilson CI, PlatformTag, Exclusions, View-Model Builder
// ---------------------------------------------------------------------------

/**
 * Compute the 95% Wilson score interval `(low, high)` for `k` successes in `n` determined trials.
 * Exact mirror of `kinetra_judge.mc.wilson_ci` (`packages/judge/src/kinetra_judge/mc.py`):
 * widened to contain `k / n` and clamped to `[0, 1]`.
 */
export function computeWilsonCi(
  nMet: number,
  nDetermined: number,
  z: number = WILSON_Z_95,
): { readonly low: number; readonly high: number; readonly p: number } {
  if (!Number.isInteger(nMet) || !Number.isInteger(nDetermined) || nDetermined < 1 || nMet < 0 || nMet > nDetermined) {
    throw new RangeError(
      `computeWilsonCi requires integers 0 <= nMet <= nDetermined and nDetermined >= 1 (got nMet=${nMet}, nDetermined=${nDetermined})`,
    );
  }
  if (!Number.isFinite(z) || z <= 0) {
    throw new RangeError(`computeWilsonCi requires finite z > 0 (got ${z})`);
  }
  const p = nMet / nDetermined;
  const z2 = z * z;
  const denom = 1 + z2 / nDetermined;
  const centre = (p + z2 / (2 * nDetermined)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / nDetermined + z2 / (4 * nDetermined * nDetermined))) / denom;
  const low = Math.max(0, Math.min(p, centre - half));
  const high = Math.min(1, Math.max(p, centre + half));
  return { low, high, p };
}

/**
 * Choose a readable percentage axis upper bound for the CI bar (`25%`, `50%`, or `100%`)
 * matching SC-04 S1/S3 (where 15.2% [12.3, 18.6] uses 0%–25%).
 */
export function selectCiAxisMaxPercent(ciHighPercent: number): number {
  if (ciHighPercent <= 25) return 25;
  if (ciHighPercent <= 50) return 50;
  return 100;
}

/** Format a `[0, 1]` probability as percentage text with one decimal place (`"15.2%"`). */
export function formatProbabilityPercent(p: number): string {
  const clamped = Math.min(1, Math.max(0, p));
  return `${(clamped * 100).toFixed(1)}%`;
}

/** Format a `[low, high]` interval in `[0, 1]` as SC-04 bracket notation (`"[12.3, 18.6]"`). */
export function formatCiBracket(low: number, high: number): string {
  const lo = (Math.min(1, Math.max(0, low)) * 100).toFixed(1);
  const hi = (Math.min(1, Math.max(0, high)) * 100).toFixed(1);
  return `[${lo}, ${hi}]`;
}

/** Build the complete Wilson CI display geometry from core verdict statistics. */
export function buildWilsonConfidenceInterval(params: {
  readonly nSamples: number;
  readonly nMet: number;
  readonly nFailed: number;
  readonly nUndetermined?: number;
  readonly pSuccess?: number | null;
  readonly ciLow?: number | null;
  readonly ciHigh?: number | null;
}): WilsonConfidenceInterval {
  const nUndetermined = params.nUndetermined ?? 0;
  if (params.nSamples < MIN_VERDICT_SAMPLES) {
    throw new RangeError(
      `V1 violation: Monte Carlo verdict requires nSamples >= ${MIN_VERDICT_SAMPLES} (got ${params.nSamples}); 1-sample run is L1 preview, not a verdict.`,
    );
  }
  if (params.nMet + params.nFailed + nUndetermined !== params.nSamples) {
    throw new RangeError(
      `Sample counts must sum to nSamples: ${params.nMet} + ${params.nFailed} + ${nUndetermined} !== ${params.nSamples}`,
    );
  }
  const determined = params.nMet + params.nFailed;
  if (determined < 1) {
    throw new RangeError("FEASIBLE_FOUND requires at least one determined sample.");
  }

  const computed = computeWilsonCi(params.nMet, determined);
  const pSuccess = params.pSuccess ?? computed.p;
  const ciLow = params.ciLow ?? computed.low;
  const ciHigh = params.ciHigh ?? computed.high;

  if (ciLow < 0 || ciHigh > 1 || ciLow > ciHigh) {
    throw new RangeError(`Invalid Wilson CI bounds: [${ciLow}, ${ciHigh}]`);
  }

  const pPct = pSuccess * 100;
  const loPct = ciLow * 100;
  const hiPct = ciHigh * 100;
  const axisMax = selectCiAxisMaxPercent(hiPct);
  const ciLeftPercent = Number(Math.min(100, Math.max(0, (loPct / axisMax) * 100)).toFixed(2));
  const ciRightPercent = Math.min(100, Math.max(0, (hiPct / axisMax) * 100));
  const ciWidthPercent = Number(Math.max(0, ciRightPercent - ciLeftPercent).toFixed(2));
  const pointPercent = Number(Math.min(100, Math.max(0, (pPct / axisMax) * 100)).toFixed(2));
  const percentText = formatProbabilityPercent(pSuccess);
  const ciBracketText = formatCiBracket(ciLow, ciHigh);
  const sampleSummaryText =
    nUndetermined > 0
      ? `95% CI · n = ${params.nSamples} 표본 (판단 불가 ${nUndetermined})`
      : `95% CI · n = ${params.nSamples} 표본`;
  const barAriaLabel = `신뢰구간 막대: ${loPct.toFixed(1)}%에서 ${hiPct.toFixed(1)}%, 점 추정 ${pPct.toFixed(1)}%. 눈금 0%에서 ${axisMax}%`;

  return {
    method: "wilson_95",
    pSuccess,
    ciLow,
    ciHigh,
    nMet: params.nMet,
    nFailed: params.nFailed,
    nUndetermined,
    nSamples: params.nSamples,
    badge: "sim",
    percentText,
    ciBracketText,
    sampleSummaryText,
    axisMinPercent: 0,
    axisMaxPercent: axisMax,
    ciLeftPercent,
    ciWidthPercent,
    pointPercent,
    barAriaLabel,
  };
}

/**
 * Summarize an H1 `PlatformTag` identically to `packages/judge/src/kinetra_judge/verdict_protocol.py`
 * `summarize_platform`.
 */
export function summarizePlatformTag(platform: PlatformTag): PlatformTagSummary {
  const os = platform.os.kind;
  const arch = platform.cpu.architecture;
  const engine = platform.engine.name;
  const engineVersion = platform.engine.version;
  const integrator = platform.compute.integrator;
  const shortTag = `${os}/${arch} · ${engine} ${engineVersion} · ${integrator}`;
  const threadsSummary = `physics ${platform.threads.physics} / solver ${platform.threads.solver}`;
  return {
    os,
    arch,
    engine,
    engineVersion,
    distribution: platform.engine.distribution,
    python: platform.runtime.python,
    numpy: platform.runtime.numpy,
    integrator,
    timestepS: platform.compute.timestep_s,
    substepsPerTick: platform.compute.substeps_per_tick,
    coreCommit: platform.core_build.commit,
    imageDigest: platform.image_digest,
    threadsSummary,
    shortTag,
    platform,
  };
}

/**
 * H2/H5 platform comparability check for two verdict cards.
 * Returns whether their `p_success` values may be directly compared, and names differing components.
 */
export function compareVerdictPlatforms(
  a: PlatformTag | null | undefined,
  b: PlatformTag | null | undefined,
): { readonly comparable: boolean; readonly reasonKo: string } {
  if (!a || !b) {
    return {
      comparable: false,
      reasonKo: "플랫폼 태그가 누락되어 두 판정을 같은 조건으로 비교할 수 없습니다.",
    };
  }
  if (platformTagsEqual(a, b)) {
    return {
      comparable: true,
      reasonKo: "동일한 플랫폼 태그(H1 8항목 일치)에서 계산된 판정입니다.",
    };
  }
  return {
    comparable: false,
    reasonKo:
      "플랫폼 태그가 다릅니다(H2/H5). 두 판정의 p_success를 같은 값으로 비교할 수 없습니다.",
  };
}

/** Convert schema `Assumption` entries into SC-04 summary rows while preserving V5 badges. */
export function summarizeSchemaAssumptions(
  assumptions: readonly Assumption[],
): readonly VerdictAssumptionSummaryRow[] {
  return assumptions.map((a) => {
    const val = a.value;
    const dist = a.distribution;
    let distributionText: string;
    if (!dist || dist.kind === "fixed") {
      distributionText = "고정값";
    } else if (dist.kind === "uniform") {
      distributionText = `균등 [${dist.low}, ${dist.high}]`;
    } else {
      distributionText = `정규 μ=${dist.mean}, σ=${dist.std}`;
    }
    return {
      key: a.key,
      label: a.label || a.key,
      valueText: String(val.value),
      unit: val.unit,
      badge: val.badge,
      distributionText,
      confidence: a.confidence,
      source: val.source,
      readOnly: a.editable === false,
    };
  });
}

/**
 * Assemble the complete `"이 모델이 보지 않는 것"` exclusion list:
 * always starts with the 4 core items (CFD, 연소, FEM, 열), optionally adds W-06 gravity gradient,
 * appends FL-04b water exclusions whenever water bodies are present, plus any extra exclusions.
 */
export function buildOutOfModelExclusions(options: {
  readonly hasWaterBodies?: boolean;
  readonly includeGravityGradientExclusion?: boolean;
  readonly extraExclusions?: readonly OutOfModelExclusionItem[];
}): readonly OutOfModelExclusionItem[] {
  const result: OutOfModelExclusionItem[] = [...CORE_MODEL_EXCLUSIONS];
  const seen = new Set<string>(result.map((item) => `${item.code}:${item.description}`));

  const appendUnique = (item: OutOfModelExclusionItem) => {
    const k = `${item.code}:${item.description}`;
    if (!seen.has(k)) {
      seen.add(k);
      result.push(item);
    }
  };

  if (options.includeGravityGradientExclusion) {
    appendUnique(GRAVITY_GRADIENT_EXCLUSION);
  }
  if (options.hasWaterBodies) {
    for (const item of FLUID_MODEL_EXCLUSIONS) {
      appendUnique(item);
    }
  }
  if (options.extraExclusions) {
    for (const item of options.extraExclusions) {
      appendUnique(item);
    }
  }
  return result;
}

/** Format the previous invalidated verdict in demoted small single-line format (SC-04 S8). */
export function formatPreviousInvalidatedVerdict(info: InvalidatedVerdictInfo): string | null {
  if (!info.previousStatus) return null;
  if (
    info.previousStatus === "FEASIBLE_FOUND" &&
    info.previousPSuccess != null &&
    info.previousCiLow != null &&
    info.previousCiHigh != null
  ) {
    return `FEASIBLE_FOUND · ${formatProbabilityPercent(info.previousPSuccess)} ${formatCiBracket(info.previousCiLow, info.previousCiHigh)}`;
  }
  return info.previousStatus === "OUT_OF_MODEL"
    ? VERDICT_STATUS_DESCRIPTORS.OUT_OF_MODEL.titleKo
    : info.previousStatus;
}

/** Format an elapsed duration in seconds with unit (`"184 s"` or `"0.4 s"`). */
export function formatElapsedSeconds(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0 s";
  if (seconds >= 10) return `${Math.round(seconds)} s`;
  return `${seconds.toFixed(1)} s`;
}

/**
 * Audit rendered text of a `VerdictCard` against V1 / `design-system.md` 9절 forbidden copy rules
 * and mandatory honesty anchors. Returns violation messages (empty array = clean).
 */
export function auditVerdictCardText(
  text: string,
  context: {
    readonly phase: VerdictCardPhase;
    readonly status?: VerdictStatus;
    readonly hasWaterBodies?: boolean;
    readonly includeGravityGradientExclusion?: boolean;
  },
): readonly string[] {
  const violations: string[] = [];

  for (const phrase of FORBIDDEN_VERDICT_CARD_PHRASES) {
    if (text.includes(phrase)) {
      violations.push(`Forbidden phrase present: "${phrase}"`);
    }
  }

  // L3 honesty notice must always be present on every verdict/running/invalid/error/l0/l1 card
  if (context.phase !== "empty" && !text.includes(VERDICT_CARD_COPY.l3EmptyPhrase)) {
    violations.push(`Missing L3 honesty label: "${VERDICT_CARD_COPY.l3EmptyPhrase}"`);
  }

  if (context.phase === "l1_preview") {
    if (
      !text.includes(VERDICT_CARD_COPY.l1Phrase) &&
      !text.includes(VERDICT_CARD_COPY.l1PhraseNarrow)
    ) {
      violations.push("Missing L1 not-a-verdict phrase");
    }
    for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      if (text.includes(term)) {
        violations.push(`Forbidden verdict term on L1 preview card: "${term}"`);
      }
    }
  }

  if (context.phase === "l0_precheck") {
    for (const term of FORBIDDEN_PREVIEW_VERDICT_TERMS) {
      if (text.includes(term)) {
        violations.push(`Forbidden verdict term on L0 precheck card: "${term}"`);
      }
    }
  }

  if (context.phase === "verdict" && context.status) {
    if (context.status === "NOT_FOUND_IN_BUDGET" || context.status === "OUT_OF_MODEL") {
      for (const phrase of FORBIDDEN_NON_INFEASIBLE_PHRASES) {
        if (text.includes(phrase)) {
          violations.push(`Forbidden impossibility/pass-fail phrase on ${context.status}: "${phrase}"`);
        }
      }
    }
    if (context.status === "FEASIBLE_FOUND") {
      if (!text.includes("95% CI")) {
        violations.push("FEASIBLE_FOUND card must show 95% CI");
      }
    } else {
      if (!text.includes("확률 미산출") || !text.includes("민감도 미산출")) {
        violations.push(`${context.status} card must show explicit "확률 미산출" and "민감도 미산출"`);
      }
    }
    if (!text.includes(VERDICT_CARD_COPY.assumptionsHeading)) {
      violations.push("Verdict card must show assumption table header");
    }
    if (!text.includes(VERDICT_CARD_COPY.unseenHeading)) {
      violations.push('Verdict card must show "이 모델이 보지 않는 것" header');
    }
  }

  if (context.phase === "invalid") {
    if (!text.includes(VERDICT_CARD_COPY.invalidPhrase)) {
      violations.push(`Invalidated card must show "${VERDICT_CARD_COPY.invalidPhrase}"`);
    }
  }

  if (context.phase === "running") {
    if (!text.includes(VERDICT_CARD_COPY.runningBadge)) {
      violations.push(`Running card must show "${VERDICT_CARD_COPY.runningBadge}"`);
    }
  }

  return violations;
}

/**
 * Derive a normalized, invariant-checked `VerdictCardViewModel` from raw `VerdictCardInput`.
 *
 * Enforces:
 * - `verdictState === "invalid"` promotes `phase` to `"invalid"`.
 * - `FEASIBLE_FOUND` requires `nSamples >= 2` and builds 95% Wilson CI.
 * - Non-`FEASIBLE_FOUND` statuses never expose probability or sensitivity numbers; they emit
 *   `"확률 미산출 · <이유>"` and `"민감도 미산출 · <이유>"`.
 * - `L0` and `L1` strictly produce `isVerdict: false` and `wilsonCi: null`.
 * - Core exclusions + optional W-06 gravity gradient + FL-04b water exclusions are always compiled.
 */
export function buildVerdictCardViewModel(input: VerdictCardInput): VerdictCardViewModel {
  const effectivePhase: VerdictCardPhase =
    input.verdictState === "invalid" && input.phase === "verdict" ? "invalid" : input.phase;

  const planet = input.planet ?? input.l0Precheck?.planet ?? input.l1Preview?.planet ?? null;
  const planetLabelKo = planet ? PLANET_LABELS[planet] : null;
  const offline = input.offline ?? null;
  const isStale = offline !== null && effectivePhase === "verdict";

  const assumptions: readonly VerdictAssumptionSummaryRow[] =
    input.assumptions ?? (input.schemaAssumptions ? summarizeSchemaAssumptions(input.schemaAssumptions) : []);

  const exclusions = buildOutOfModelExclusions({
    hasWaterBodies: input.hasWaterBodies,
    includeGravityGradientExclusion: input.includeGravityGradientExclusion ?? false,
    extraExclusions: input.extraExclusions,
  });

  const platform =
    input.platform ??
    input.l1Preview?.platform ??
    input.invalidation?.previousPlatform ??
    undefined;
  const platformSummary = platform ? summarizePlatformTag(platform) : null;

  const execution: VerdictExecutionMeta = input.execution ?? {
    seed: null,
    nSamples: input.nSamples ?? null,
    elapsedS: null,
  };

  const modelLabels = input.modelLabels ?? [];
  const honestyLabels = input.honestyLabels ?? [];

  const changedCount =
    input.invalidation?.changedAssumptionCount ??
    assumptions.filter((row) => row.changed).length;
  const assumptionCountLabel =
    effectivePhase === "invalid" && changedCount > 0
      ? `가정 ${assumptions.length}개 · ${changedCount}개 바뀜`
      : `가정 ${assumptions.length}개`;
  const exclusionCountLabel = `${exclusions.length}개`;

  if (effectivePhase === "verdict") {
    const status = input.status;
    if (!status) {
      throw new Error('VerdictCardInput with phase="verdict" requires `status`');
    }
    const descriptor = VERDICT_STATUS_DESCRIPTORS[status];

    let wilsonCi: WilsonConfidenceInterval | null = null;
    if (status === "FEASIBLE_FOUND") {
      if (
        input.nSamples === undefined ||
        input.nMet === undefined ||
        input.nFailed === undefined
      ) {
        throw new Error(
          "FEASIBLE_FOUND requires nSamples, nMet, and nFailed to display 95% Wilson CI (V1).",
        );
      }
      wilsonCi = buildWilsonConfidenceInterval({
        nSamples: input.nSamples,
        nMet: input.nMet,
        nFailed: input.nFailed,
        nUndetermined: input.nUndetermined ?? 0,
        pSuccess: input.pSuccess,
        ciLow: input.ciLow,
        ciHigh: input.ciHigh,
      });
    }

    const sensitivityItems = status === "FEASIBLE_FOUND" ? (input.sensitivity ?? []) : [];
    const anyFlips = sensitivityItems.some((s) => s.flipsVerdict);
    // SC-04 revision-2 rule: only claim "순위 / 가장 크게" when >= 2 assumptions are compared,
    // and only say "판정을 뒤집는" when a perturbation actually flips the verdict code.
    let sensitivityHeaderLabel: string;
    if (sensitivityItems.length >= 2) {
      sensitivityHeaderLabel = anyFlips
        ? "민감도 1위 · 판정을 뒤집는 가정"
        : "민감도 1위 · 확률을 가장 크게 바꾼 가정";
    } else if (sensitivityItems.length === 1) {
      sensitivityHeaderLabel = anyFlips
        ? "민감도 · 판정을 뒤집는 가정 (비교한 가정 1개)"
        : "민감도 · 이 가정을 바꾸면 확률이 달라집니다 (비교한 가정 1개)";
    } else {
      sensitivityHeaderLabel = "민감도 · 비교한 가정 없음";
    }

    const sensitivityHeadlineText =
      sensitivityItems[0]?.label ??
      (status === "FEASIBLE_FOUND" ? "민감도 분석 결과 없음" : null);

    let executionSubtitle: string;
    if (status === "FEASIBLE_FOUND") {
      executionSubtitle = "시드 · 표본 수 · 소요 시간";
    } else if (status === "NOT_FOUND_IN_BUDGET") {
      executionSubtitle = "시드 · 예산 · 소요 시간";
    } else {
      executionSubtitle = "시드 없음 · 소요 시간";
    }

    return {
      phase: "verdict",
      verdictState: "valid",
      evidenceLevel: descriptor.evidenceLevel,
      evidenceTone: descriptor.evidenceTone,
      evidenceStrengthBars: descriptor.evidenceStrengthBars,
      isWeakEvidence: descriptor.isWeakEvidence,
      isStale,
      isVerdict: descriptor.isVerdict,
      statusDescriptor: descriptor,
      wilsonCi,
      probabilityNotComputedText: descriptor.probabilityNotComputedReason
        ? `확률 미산출 · ${descriptor.probabilityNotComputedReason}`
        : null,
      sensitivityNotComputedText: descriptor.sensitivityNotComputedReason
        ? `민감도 미산출 · ${descriptor.sensitivityNotComputedReason}`
        : null,
      sensitivityItems,
      sensitivityHeaderLabel,
      sensitivityHeadlineText,
      necessaryCondition:
        status === "INFEASIBLE_NECESSARY_CONDITION" ? (input.necessaryCondition ?? null) : null,
      searchBudget: status === "NOT_FOUND_IN_BUDGET" ? (input.searchBudget ?? null) : null,
      outOfModel: status === "OUT_OF_MODEL" ? (input.outOfModel ?? null) : null,
      platformSummary,
      assumptions,
      assumptionCountLabel,
      exclusions,
      exclusionCountLabel,
      modelLabels,
      honestyLabels,
      execution,
      executionSubtitle,
      l0Precheck: null,
      l1Preview: null,
      progress: null,
      invalidation: null,
      error: null,
      offline,
      l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
      planet,
      planetLabelKo,
      cardAriaLabel: isStale ? "판정 카드: 오래됨" : "판정 카드",
      showRejudgeButton: true,
      rejudgeDisabled: isStale,
      rejudgeVariant: "ghost",
    };
  }

  if (effectivePhase === "invalid") {
    const invalidation: InvalidatedVerdictInfo = input.invalidation ?? {
      reason: "design_changed",
      detailKo: "설계나 가정이 바뀌어 이전 판정이 무효가 되었습니다.",
    };
    return {
      phase: "invalid",
      verdictState: "invalid",
      evidenceLevel: "none",
      evidenceTone: "none",
      evidenceStrengthBars: 0,
      isWeakEvidence: false,
      isStale: false,
      isVerdict: false,
      statusDescriptor: null,
      wilsonCi: null,
      probabilityNotComputedText: null,
      sensitivityNotComputedText: null,
      sensitivityItems: [],
      sensitivityHeaderLabel: "",
      sensitivityHeadlineText: null,
      necessaryCondition: null,
      searchBudget: null,
      outOfModel: null,
      platformSummary,
      assumptions,
      assumptionCountLabel,
      exclusions,
      exclusionCountLabel,
      modelLabels,
      honestyLabels,
      execution,
      executionSubtitle: "이전 실행 · 무효",
      l0Precheck: null,
      l1Preview: null,
      progress: null,
      invalidation,
      error: null,
      offline,
      l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
      planet,
      planetLabelKo,
      cardAriaLabel: "판정 카드: 무효",
      showRejudgeButton: true,
      rejudgeDisabled: offline !== null,
      rejudgeVariant: "secondary",
    };
  }

  if (effectivePhase === "running") {
    const progress: VerdictRunningProgress = input.progress ?? {
      completedSamples: 0,
      totalSamples: Math.max(MIN_VERDICT_SAMPLES, input.nSamples ?? MIN_VERDICT_SAMPLES),
      elapsedS: 0,
    };
    return {
      phase: "running",
      verdictState: "none",
      evidenceLevel: "none",
      evidenceTone: "none",
      evidenceStrengthBars: 0,
      isWeakEvidence: false,
      isStale: false,
      isVerdict: false,
      statusDescriptor: null,
      wilsonCi: null,
      probabilityNotComputedText: null,
      sensitivityNotComputedText: null,
      sensitivityItems: [],
      sensitivityHeaderLabel: "",
      sensitivityHeadlineText: null,
      necessaryCondition: null,
      searchBudget: null,
      outOfModel: null,
      platformSummary,
      assumptions,
      assumptionCountLabel,
      exclusions,
      exclusionCountLabel,
      modelLabels,
      honestyLabels,
      execution,
      executionSubtitle: "시드 · 예산",
      l0Precheck: null,
      l1Preview: null,
      progress,
      invalidation: null,
      error: null,
      offline: null,
      l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
      planet,
      planetLabelKo,
      cardAriaLabel: "판정 카드: 진행 중",
      showRejudgeButton: false,
      rejudgeDisabled: false,
      rejudgeVariant: "ghost",
    };
  }

  if (effectivePhase === "error") {
    const error: VerdictSystemError = input.error ?? {
      messageKo: "엔진이 응답하지 않았습니다.",
      code: "ENGINE_UNAVAILABLE",
    };
    return {
      phase: "error",
      verdictState: "none",
      evidenceLevel: "none",
      evidenceTone: "none",
      evidenceStrengthBars: 0,
      isWeakEvidence: false,
      isStale: false,
      isVerdict: false,
      statusDescriptor: null,
      wilsonCi: null,
      probabilityNotComputedText: null,
      sensitivityNotComputedText: null,
      sensitivityItems: [],
      sensitivityHeaderLabel: "",
      sensitivityHeadlineText: null,
      necessaryCondition: null,
      searchBudget: null,
      outOfModel: null,
      platformSummary,
      assumptions,
      assumptionCountLabel,
      exclusions,
      exclusionCountLabel,
      modelLabels,
      honestyLabels,
      execution,
      executionSubtitle: "멈춘 실행 · 시드",
      l0Precheck: null,
      l1Preview: null,
      progress: null,
      invalidation: null,
      error,
      offline,
      l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
      planet,
      planetLabelKo,
      cardAriaLabel: "판정 카드: 오류",
      showRejudgeButton: false,
      rejudgeDisabled: false,
      rejudgeVariant: "secondary",
    };
  }

  if (effectivePhase === "l0_precheck") {
    const l0Precheck: L0PrecheckSummary = input.l0Precheck ?? {
      staticWarningCount: 0,
      planet: planet ?? undefined,
    };
    return {
      phase: "l0_precheck",
      verdictState: "none",
      evidenceLevel: "L0",
      evidenceTone: "l0",
      evidenceStrengthBars: 1,
      isWeakEvidence: false,
      isStale: false,
      isVerdict: false,
      statusDescriptor: null,
      wilsonCi: null,
      probabilityNotComputedText: null,
      sensitivityNotComputedText: null,
      sensitivityItems: [],
      sensitivityHeaderLabel: "",
      sensitivityHeadlineText: null,
      necessaryCondition: null,
      searchBudget: null,
      outOfModel: null,
      platformSummary: null,
      assumptions,
      assumptionCountLabel,
      exclusions,
      exclusionCountLabel,
      modelLabels,
      honestyLabels,
      execution,
      executionSubtitle: "해석 계산 · 시뮬 없음",
      l0Precheck,
      l1Preview: null,
      progress: null,
      invalidation: null,
      error: null,
      offline,
      l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
      planet,
      planetLabelKo,
      cardAriaLabel: "증거 카드: L0 조립",
      showRejudgeButton: false,
      rejudgeDisabled: false,
      rejudgeVariant: "ghost",
    };
  }

  if (effectivePhase === "l1_preview") {
    const l1Preview: L1PreviewSummary = input.l1Preview ?? {
      planet: planet ?? undefined,
      platform,
    };
    return {
      phase: "l1_preview",
      verdictState: "none",
      evidenceLevel: "L1",
      evidenceTone: "l1",
      evidenceStrengthBars: 2,
      isWeakEvidence: false,
      isStale: false,
      isVerdict: false,
      statusDescriptor: null,
      wilsonCi: null,
      probabilityNotComputedText: null,
      sensitivityNotComputedText: null,
      sensitivityItems: [],
      sensitivityHeaderLabel: "",
      sensitivityHeadlineText: null,
      necessaryCondition: null,
      searchBudget: null,
      outOfModel: null,
      platformSummary,
      assumptions,
      assumptionCountLabel,
      exclusions,
      exclusionCountLabel,
      modelLabels,
      honestyLabels,
      execution,
      executionSubtitle: "1회 미리보기 · 판정 아님",
      l0Precheck: null,
      l1Preview,
      progress: null,
      invalidation: null,
      error: null,
      offline,
      l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
      planet,
      planetLabelKo,
      cardAriaLabel: "증거 카드: L1 미리보기",
      showRejudgeButton: false,
      rejudgeDisabled: false,
      rejudgeVariant: "ghost",
    };
  }

  return {
    phase: "empty",
    verdictState: "none",
    evidenceLevel: "none",
    evidenceTone: "none",
    evidenceStrengthBars: 0,
    isWeakEvidence: false,
    isStale: false,
    isVerdict: false,
    statusDescriptor: null,
    wilsonCi: null,
    probabilityNotComputedText: null,
    sensitivityNotComputedText: null,
    sensitivityItems: [],
    sensitivityHeaderLabel: "",
    sensitivityHeadlineText: null,
    necessaryCondition: null,
    searchBudget: null,
    outOfModel: null,
    platformSummary: null,
    assumptions,
    assumptionCountLabel,
    exclusions,
    exclusionCountLabel,
    modelLabels,
    honestyLabels,
    execution,
    executionSubtitle: "시드 없음",
    l0Precheck: null,
    l1Preview: null,
    progress: null,
    invalidation: null,
    error: null,
    offline,
    l3Notice: VERDICT_CARD_COPY.l3EmptyWithCount,
    planet,
    planetLabelKo,
    cardAriaLabel: "판정 카드: 판정 없음",
    showRejudgeButton: false,
    rejudgeDisabled: false,
    rejudgeVariant: "ghost",
  };
}

// ---------------------------------------------------------------------------
// 4. SVG Glyphs (SC-04 / EvidenceLevel.tsx)
// ---------------------------------------------------------------------------

function StatusGlyph({
  kind,
}: {
  readonly kind: VerdictStatusDescriptor["glyphKind"];
}): ReactElement {
  const common = {
    width: 12,
    height: 12,
    viewBox: "0 0 12 12",
    "aria-hidden": true as const,
  };
  switch (kind) {
    case "filled_circle":
      return createElement(
        "svg",
        common,
        createElement("circle", { cx: 6, cy: 6, r: 4.5, fill: "currentColor" }),
      );
    case "slashed_circle":
      return createElement(
        "svg",
        { ...common, fill: "none", stroke: "currentColor", strokeWidth: 1.4 },
        createElement("circle", { cx: 6, cy: 6, r: 4.5 }),
        createElement("path", { d: "M2.8 9.2l6.4-6.4" }),
      );
    case "dashed_circle":
      return createElement(
        "svg",
        {
          ...common,
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.4,
          strokeDasharray: "2 2",
        },
        createElement("circle", { cx: 6, cy: 6, r: 4.5 }),
      );
    case "square":
      return createElement(
        "svg",
        { ...common, fill: "none", stroke: "currentColor", strokeWidth: 1.4 },
        createElement("path", { d: "M1.5 1.5h9v9h-9z" }),
      );
  }
}

function RejudgeIcon(): ReactElement {
  return createElement(
    "svg",
    {
      width: 12,
      height: 12,
      viewBox: "0 0 12 12",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.4,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
    },
    createElement("path", { d: "M10 6a4 4 0 1 1-1.2-2.85M10 1.5v2.5H7.5" }),
  );
}

function ErrorOctagonIcon(): ReactElement {
  return createElement(
    "svg",
    {
      width: 16,
      height: 16,
      viewBox: "0 0 16 16",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
    },
    createElement("path", {
      d: "M5.3 1.5h5.4l3.8 3.8v5.4l-3.8 3.8H5.3l-3.8-3.8V5.3zM5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4",
    }),
  );
}

function OfflineIcon(): ReactElement {
  return createElement(
    "svg",
    {
      width: 14,
      height: 14,
      viewBox: "0 0 14 14",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.4,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": true,
    },
    createElement("path", {
      d: "M2 5.5a7 7 0 0 1 10 0M4 7.8a4 4 0 0 1 6 0M1.5 1.5l11 11",
    }),
    createElement("circle", { cx: 7, cy: 10.5, r: 0.8, fill: "currentColor" }),
  );
}

function makeBadgeProps(
  badge: Badge,
  opts: {
    readonly controlName: string;
    readonly ariaLabel: string;
    readonly modifier?: string;
    readonly stale?: boolean;
    readonly onClick?: () => void;
  },
): ReactElement {
  if (badge === "sim") {
    return createElement(ValueBadge, {
      kind: "sim",
      stale: opts.stale,
      modifier: opts.modifier,
      "data-ctl": opts.controlName,
      "aria-label": opts.ariaLabel,
      onClick: opts.onClick,
    } as Parameters<typeof ValueBadge>[0]);
  }
  return createElement(ValueBadge, {
    kind: badge,
    modifier: opts.modifier,
    "data-ctl": opts.controlName,
    "aria-label": opts.ariaLabel,
    onClick: opts.onClick,
  } as Parameters<typeof ValueBadge>[0]);
}

// ---------------------------------------------------------------------------
// 5. React Component: VerdictCard (SC-04 S1~S13)
// ---------------------------------------------------------------------------

export interface VerdictCardProps {
  /** Input data or pre-built view model. */
  readonly input: VerdictCardInput;
  /** Controlled open accordion section (if omitted, managed internally). */
  readonly expandedSection?: VerdictAccordionSection | null;
  /** Initial expanded section in uncontrolled mode (default `null`: S1 all collapsed). */
  readonly defaultExpandedSection?: VerdictAccordionSection | null;
  /** Called when an accordion section is toggled. */
  readonly onExpandedSectionChange?: (section: VerdictAccordionSection | null) => void;
  /** Optional panel collapse button in header (included when rendered standalone as SC-04 panel). */
  readonly onCollapsePanel?: () => void;
  /** Called when the user clicks the evidence badge or any V5 value badge. */
  readonly onInspectBadge?: (target: BadgeInspectionTarget) => void;
  /** Called when the user clicks `"다시 판정"`. */
  readonly onRejudge?: () => void;
  /** Called when the user clicks `"취소"` during a running verdict. */
  readonly onCancelRun?: () => void;
  /** Called when the user clicks `"다시 시도"` on a system error card. */
  readonly onRetryError?: () => void;
  /** Called when the user clicks `"복사"` on a system error code. */
  readonly onCopyErrorCode?: (code: string) => void;
  /** Called when the user selects a next-run time budget preset in `"실행 정보"`. */
  readonly onSelectBudgetPreset?: (preset: VerdictBudgetPreset) => void;
  /** Announce evidence changes to screen readers (`role="status"`). */
  readonly announceStatus?: boolean;
  /** Optional extra CSS class on the root container. */
  readonly className?: string;
}

/**
 * SC-04 Verdict Card & Evidence Level component (`J-04a`, issue #171).
 *
 * Implements:
 * - All 4 asymmetric verdict / non-verdict outcomes (`FEASIBLE_FOUND`,
 *   `INFEASIBLE_NECESSARY_CONDITION`, `NOT_FOUND_IN_BUDGET` weak evidence, `OUT_OF_MODEL`)
 * - Non-verdict L0 (`조립`) and L1 (`미리보기: 1회 실행. 판정이 아닙니다`) evidence cards
 * - Always-visible L3 (`실물 검증 없음 (실측 0건)`)
 * - 95% Wilson CI point + bracket + bar + sample count (`badge="sim"`)
 * - Platform tag summary (`H1/H5`) inside `"실행 정보"` and evidence popover payload
 * - V5 `ValueBadge` on every numeric measurement
 * - Invalidation banner & demoted struck-through previous verdict (SC-04 S8)
 * - In-progress (`S7`), system error (`S9a`), offline/stale (`S9b`), and empty (`S4` shell) states
 * - Single-open accordion with arrow-key + Home/End keyboard navigation (SC-04 S13)
 * - Zero `primary` buttons inside the card (SC-04 0절 rule 3)
 */
export function VerdictCard({
  input,
  expandedSection,
  defaultExpandedSection = null,
  onExpandedSectionChange,
  onCollapsePanel,
  onInspectBadge,
  onRejudge,
  onCancelRun,
  onRetryError,
  onCopyErrorCode,
  onSelectBudgetPreset,
  announceStatus = false,
  className,
}: VerdictCardProps): ReactElement {
  const vm = buildVerdictCardViewModel(input);
  const uid = useId();
  const [internalExpanded, setInternalExpanded] = useState<VerdictAccordionSection | null>(
    defaultExpandedSection,
  );
  const activeSection = expandedSection !== undefined ? expandedSection : internalExpanded;

  const headerRefs = useRef<Partial<Record<VerdictAccordionSection, HTMLButtonElement | null>>>({});

  const toggleSection = (section: VerdictAccordionSection): void => {
    const next = activeSection === section ? null : section;
    if (expandedSection === undefined) {
      setInternalExpanded(next);
    }
    onExpandedSectionChange?.(next);
  };

  const hasSensitivityHeader = vm.phase === "verdict" && vm.statusDescriptor?.status === "FEASIBLE_FOUND";
  const accordionOrder: readonly VerdictAccordionSection[] = hasSensitivityHeader
    ? ["sensitivity", "assumptions", "unseen", "execution"]
    : ["assumptions", "unseen", "execution"];

  const handleAccordionKeyDown = (
    section: VerdictAccordionSection,
    event: KeyboardEvent<HTMLButtonElement>,
  ): void => {
    const idx = accordionOrder.indexOf(section);
    if (idx < 0) return;

    let targetIndex: number | null = null;
    if (event.key === "ArrowDown") {
      targetIndex = (idx + 1) % accordionOrder.length;
    } else if (event.key === "ArrowUp") {
      targetIndex = (idx - 1 + accordionOrder.length) % accordionOrder.length;
    } else if (event.key === "Home") {
      targetIndex = 0;
    } else if (event.key === "End") {
      targetIndex = accordionOrder.length - 1;
    }

    if (targetIndex !== null) {
      event.preventDefault();
      const targetKey = accordionOrder[targetIndex];
      if (targetKey) {
        headerRefs.current[targetKey]?.focus();
      }
    }
  };

  const renderEvidencePillButton = (): ReactElement | null => {
    if (vm.phase === "error" || vm.phase === "empty") return null;

    if (vm.phase === "invalid") {
      return createElement(
        "button",
        {
          type: "button",
          "data-ctl": "증거 배지",
          "aria-haspopup": "dialog",
          "aria-expanded": false,
          "aria-label": `${VERDICT_CARD_COPY.invalidPhrase}. 누르면 이유를 엽니다`,
          className: "kin-verdict-evidence-btn kin-verdict-evidence-btn--none",
          onClick: () =>
            onInspectBadge?.({
              kind: "evidence",
              controlName: "증거 배지",
              label: VERDICT_CARD_COPY.invalidPhrase,
              platformSummary: vm.platformSummary ?? undefined,
            }),
        },
        createElement(
          "span",
          { className: "kin-verdict-evidence-pill kin-verdict-evidence-pill--none" },
          createElement(StrengthBarsSvg, { filledCount: 0 }),
          VERDICT_CARD_COPY.invalidPhrase,
        ),
      );
    }

    if (vm.phase === "running") {
      return createElement(
        "button",
        {
          type: "button",
          "data-ctl": "증거 배지",
          "aria-haspopup": "dialog",
          "aria-expanded": false,
          "aria-label": "진행 중, 아직 판정이 아닙니다. 누르면 근거를 엽니다",
          className: "kin-verdict-evidence-btn kin-verdict-evidence-btn--none",
          onClick: () =>
            onInspectBadge?.({
              kind: "evidence",
              controlName: "증거 배지",
              label: VERDICT_CARD_COPY.runningBadge,
              platformSummary: vm.platformSummary ?? undefined,
            }),
        },
        createElement(
          "span",
          { className: "kin-verdict-evidence-pill kin-verdict-evidence-pill--none" },
          createElement(StrengthBarsSvg, { filledCount: 0 }),
          VERDICT_CARD_COPY.runningBadge,
        ),
      );
    }

    if (vm.phase === "l0_precheck") {
      return createElement(
        "button",
        {
          type: "button",
          "data-ctl": "증거 배지",
          "aria-haspopup": "dialog",
          "aria-expanded": false,
          "aria-label": "증거 단계 L0 조립, 해석 계산. 누르면 근거를 엽니다",
          className: "kin-verdict-evidence-btn kin-verdict-evidence-btn--l0",
          onClick: () =>
            onInspectBadge?.({
              kind: "evidence",
              controlName: "증거 배지",
              label: `L0 ${VERDICT_CARD_COPY.l0Name} · ${VERDICT_CARD_COPY.l0Phrase}`,
            }),
        },
        createElement(EvidenceLevel, { level: "L0", announce: announceStatus }),
      );
    }

    if (vm.phase === "l1_preview") {
      return createElement(
        "button",
        {
          type: "button",
          "data-ctl": "증거 배지",
          "aria-haspopup": "dialog",
          "aria-expanded": false,
          "aria-label": `증거 단계 L1 미리보기. ${VERDICT_CARD_COPY.l1Phrase}. 누르면 근거를 엽니다`,
          className: "kin-verdict-evidence-btn kin-verdict-evidence-btn--l1",
          onClick: () =>
            onInspectBadge?.({
              kind: "evidence",
              controlName: "증거 배지",
              label: `L1 ${VERDICT_CARD_COPY.l1Name} · ${VERDICT_CARD_COPY.l1Phrase}`,
              platformSummary: vm.platformSummary ?? undefined,
            }),
        },
        createElement(EvidenceLevel, {
          level: "L1",
          narrow: vm.l1Preview?.narrow,
          announce: announceStatus,
        }),
      );
    }

    // phase === "verdict"
    const desc = vm.statusDescriptor!;
    if (desc.status === "OUT_OF_MODEL") {
      return createElement(
        "button",
        {
          type: "button",
          "data-ctl": "증거 배지",
          "aria-haspopup": "dialog",
          "aria-expanded": false,
          "aria-label": "증거 없음, 모델 밖. 누르면 근거를 엽니다",
          className: "kin-verdict-evidence-btn kin-verdict-evidence-btn--none",
          onClick: () =>
            onInspectBadge?.({
              kind: "evidence",
              controlName: "증거 배지",
              label: VERDICT_CARD_COPY.outOfModelBadge,
              platformSummary: vm.platformSummary ?? undefined,
            }),
        },
        createElement(
          "span",
          { className: "kin-verdict-evidence-pill kin-verdict-evidence-pill--none" },
          createElement(StrengthBarsSvg, { filledCount: 0 }),
          VERDICT_CARD_COPY.outOfModelBadge,
        ),
      );
    }

    const sublabel = vm.isStale ? "오래됨" : desc.evidenceBadgeSublabel;
    const pillClass = [
      "kin-verdict-evidence-pill",
      "kin-verdict-evidence-pill--l2",
      vm.isWeakEvidence ? "kin-verdict-evidence-pill--weak" : "",
    ]
      .filter(Boolean)
      .join(" ");

    return createElement(
      "button",
      {
        type: "button",
        "data-ctl": "증거 배지",
        "aria-haspopup": "dialog",
        "aria-expanded": false,
        "aria-label": `증거 단계 L2 판정, ${sublabel}. 누르면 근거를 엽니다`,
        className: "kin-verdict-evidence-btn kin-verdict-evidence-btn--l2",
        onClick: () =>
          onInspectBadge?.({
            kind: "evidence",
            controlName: "증거 배지",
            label: `L2 판정 · ${sublabel}`,
            stale: vm.isStale,
            platformSummary: vm.platformSummary ?? undefined,
          }),
      },
      createElement(
        "span",
        { className: pillClass, "data-evidence-level": "L2" },
        createElement(StrengthBarsSvg, { filledCount: 3 }),
        `L2 판정 · ${sublabel}`,
      ),
    );
  };

  const renderTopSection = (): ReactElement => {
    if (vm.phase === "empty") {
      return createElement(
        "div",
        { className: "kin-verdict-card__empty" },
        createElement("div", { className: "kin-verdict-card__title" }, VERDICT_CARD_COPY.emptyHeading),
        createElement(
          "p",
          { className: "kin-verdict-card__muted" },
          VERDICT_CARD_COPY.emptyDescription,
        ),
      );
    }

    if (vm.phase === "error" && vm.error) {
      return createElement(
        "div",
        { className: "kin-verdict-card__top", role: "alert" },
        createElement(
          "div",
          { className: "kin-verdict-card__error-tag" },
          createElement(ErrorOctagonIcon),
          VERDICT_CARD_COPY.errorBadge,
        ),
        createElement("div", { className: "kin-verdict-card__title" }, VERDICT_CARD_COPY.errorHeading),
        createElement("div", { className: "kin-verdict-card__muted" }, vm.error.messageKo),
        createElement(
          "div",
          { className: "kin-verdict-card__body" },
          VERDICT_CARD_COPY.errorPreservedNotice,
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__error-code-row" },
          createElement("span", { className: "kin-verdict-card__caption" }, "오류 코드"),
          createElement("span", { className: "kin-verdict-card__mono" }, vm.error.code),
          createElement(
            "button",
            {
              type: "button",
              "data-ctl": "오류 코드 복사",
              "aria-label": "오류 코드 복사",
              className: "kin-verdict-btn kin-verdict-btn--link",
              onClick: () => onCopyErrorCode?.(vm.error!.code),
            },
            "복사",
          ),
        ),
        createElement(
          "button",
          {
            type: "button",
            "data-ctl": "다시 시도",
            className: "kin-verdict-btn kin-verdict-btn--secondary",
            onClick: onRetryError,
          },
          VERDICT_CARD_COPY.retryLabel,
        ),
      );
    }

    if (vm.phase === "running" && vm.progress) {
      const pct =
        vm.progress.totalSamples > 0
          ? Math.min(100, Math.max(0, (vm.progress.completedSamples / vm.progress.totalSamples) * 100))
          : 0;
      const sampleText = `${vm.progress.completedSamples} / ${vm.progress.totalSamples}`;
      const elapsedText = formatElapsedSeconds(vm.progress.elapsedS);
      return createElement(
        "div",
        { className: "kin-verdict-card__top" },
        renderEvidencePillButton(),
        createElement(
          "div",
          { className: "kin-verdict-card__title" },
          VERDICT_CARD_COPY.runningHeading,
        ),
        createElement(
          "div",
          {
            role: "progressbar",
            "aria-label": "표본 진행",
            "aria-valuemin": 0,
            "aria-valuemax": vm.progress.totalSamples,
            "aria-valuenow": vm.progress.completedSamples,
            "aria-valuetext": `${sampleText} 표본`,
            className: "kin-verdict-progress",
          },
          createElement("div", {
            className: "kin-verdict-progress__fill",
            style: { width: `${pct.toFixed(1)}%` },
          }),
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__kv-list" },
          createElement(
            "div",
            { className: "kin-verdict-card__kv-row" },
            createElement("span", { className: "kin-verdict-card__kv-key" }, "표본"),
            createElement(
              "span",
              { className: "kin-verdict-card__mono" },
              `${sampleText} `,
              createElement("span", { className: "kin-verdict-card__unit" }, "표본"),
            ),
            makeBadgeProps("sim", {
              controlName: "값 배지: 표본 진행",
              ariaLabel: "값 배지 시뮬. 누르면 근거를 엽니다",
              onClick: () =>
                onInspectBadge?.({
                  kind: "value",
                  controlName: "값 배지: 표본 진행",
                  badge: "sim",
                  label: `표본 진행 ${sampleText} 표본`,
                }),
            }),
          ),
          createElement(
            "div",
            { className: "kin-verdict-card__kv-row" },
            createElement("span", { className: "kin-verdict-card__kv-key" }, "경과 시간"),
            createElement("span", { className: "kin-verdict-card__mono" }, elapsedText),
            makeBadgeProps("sim", {
              controlName: "값 배지: 경과 시간",
              ariaLabel: "값 배지 시뮬. 누르면 근거를 엽니다",
              onClick: () =>
                onInspectBadge?.({
                  kind: "value",
                  controlName: "값 배지: 경과 시간",
                  badge: "sim",
                  label: `경과 시간 ${elapsedText}`,
                }),
            }),
          ),
          vm.progress.etaText
            ? createElement(
                "div",
                { className: "kin-verdict-card__kv-row" },
                createElement("span", { className: "kin-verdict-card__kv-key" }, "예상 남은"),
                createElement("span", { className: "kin-verdict-card__mono" }, vm.progress.etaText),
                makeBadgeProps("estimate", {
                  controlName: "값 배지: 예상 남은 시간",
                  ariaLabel: "값 배지 추정. 누르면 근거를 엽니다",
                  onClick: () =>
                    onInspectBadge?.({
                      kind: "value",
                      controlName: "값 배지: 예상 남은 시간",
                      badge: "estimate",
                      label: vm.progress!.etaText!,
                    }),
                }),
              )
            : null,
        ),
        createElement("div", { className: "kin-verdict-card__muted" }, VERDICT_CARD_COPY.runningNotice),
        createElement(
          "button",
          {
            type: "button",
            "data-ctl": "취소",
            className: "kin-verdict-btn kin-verdict-btn--secondary",
            onClick: onCancelRun,
          },
          VERDICT_CARD_COPY.cancelLabel,
        ),
      );
    }

    if (vm.phase === "invalid" && vm.invalidation) {
      const prevLine = formatPreviousInvalidatedVerdict(vm.invalidation);
      const reasonTag =
        vm.invalidation.reason === "planet_changed"
          ? VERDICT_CARD_COPY.invalidPlanetReason
          : vm.invalidation.reason === "assumption_changed"
            ? VERDICT_CARD_COPY.invalidAssumptionReason
            : VERDICT_CARD_COPY.invalidDesignReason;

      return createElement(
        "div",
        { className: "kin-verdict-card__invalid-wrap" },
        createElement(
          "div",
          {
            role: "status",
            className: "kin-verdict-card__invalid-strip",
            "data-invalidation-reason": vm.invalidation.reason,
          },
          renderEvidencePillButton(),
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__top" },
          createElement(
            "div",
            { className: "kin-verdict-card__title" },
            VERDICT_CARD_COPY.invalidHeading,
          ),
          createElement(
            "div",
            { className: "kin-verdict-card__muted" },
            `${reasonTag} · ${vm.invalidation.detailKo}`,
          ),
          prevLine
            ? createElement(
                "div",
                { className: "kin-verdict-card__prev-verdict" },
                createElement(
                  "div",
                  { className: "kin-verdict-card__caption" },
                  vm.invalidation.previousPlanet
                    ? `${VERDICT_CARD_COPY.invalidPreviousMeta} · ${PLANET_LABELS[vm.invalidation.previousPlanet]}`
                    : VERDICT_CARD_COPY.invalidPreviousMeta,
                ),
                createElement(
                  "div",
                  { className: "kin-verdict-card__prev-row" },
                  createElement(
                    "span",
                    { className: "kin-verdict-card__mono kin-verdict-card__prev-strike" },
                    prevLine,
                  ),
                  makeBadgeProps("sim", {
                    controlName: "값 배지: 이전 판정",
                    ariaLabel: "값 배지 시뮬, 무효가 된 이전 판정. 누르면 근거를 엽니다",
                    onClick: () =>
                      onInspectBadge?.({
                        kind: "value",
                        controlName: "값 배지: 이전 판정",
                        badge: "sim",
                        label: prevLine,
                        platformSummary: vm.platformSummary ?? undefined,
                      }),
                  }),
                ),
              )
            : null,
          createElement(
            "div",
            { className: "kin-verdict-card__rejudge-group" },
            createElement(
              "button",
              {
                type: "button",
                "data-ctl": "다시 판정",
                "aria-disabled": vm.rejudgeDisabled ? true : undefined,
                disabled: vm.rejudgeDisabled,
                className: "kin-verdict-btn kin-verdict-btn--secondary",
                onClick: vm.rejudgeDisabled ? undefined : onRejudge,
              },
              createElement(RejudgeIcon),
              VERDICT_CARD_COPY.rejudgeLabel,
            ),
            createElement(
              "div",
              { className: "kin-verdict-card__caption" },
              "상단바의 판정 실행과 같은 계산입니다.",
            ),
          ),
        ),
      );
    }

    if (vm.phase === "l0_precheck" && vm.l0Precheck) {
      return createElement(
        "div",
        { className: "kin-verdict-card__top" },
        renderEvidencePillButton(),
        createElement(
          "div",
          { className: "kin-verdict-card__body" },
          VERDICT_CARD_COPY.l0NotVerdict,
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__kv-list" },
          vm.l0Precheck.totalMassKg !== undefined
            ? createElement(
                "div",
                { className: "kin-verdict-card__kv-row" },
                createElement("span", { className: "kin-verdict-card__kv-key" }, "총 질량"),
                createElement(
                  "span",
                  { className: "kin-verdict-card__mono" },
                  `${vm.l0Precheck.totalMassKg} `,
                  createElement("span", { className: "kin-verdict-card__unit" }, "kg"),
                ),
                makeBadgeProps(vm.l0Precheck.massBadge ?? "sim", {
                  controlName: "값 배지: 총 질량",
                  ariaLabel: `값 배지 ${VALUE_BADGE_LABELS[vm.l0Precheck.massBadge ?? "sim"]}. 누르면 근거를 엽니다`,
                  onClick: () =>
                    onInspectBadge?.({
                      kind: "value",
                      controlName: "값 배지: 총 질량",
                      badge: vm.l0Precheck!.massBadge ?? "sim",
                      label: `총 질량 ${vm.l0Precheck!.totalMassKg} kg`,
                    }),
                }),
              )
            : null,
          vm.l0Precheck.centerOfMassText
            ? createElement(
                "div",
                { className: "kin-verdict-card__kv-row" },
                createElement("span", { className: "kin-verdict-card__kv-key" }, "무게중심"),
                createElement(
                  "span",
                  { className: "kin-verdict-card__mono" },
                  vm.l0Precheck.centerOfMassText,
                ),
                makeBadgeProps("sim", {
                  controlName: "값 배지: 무게중심",
                  ariaLabel: "값 배지 시뮬. 누르면 근거를 엽니다",
                  onClick: () =>
                    onInspectBadge?.({
                      kind: "value",
                      controlName: "값 배지: 무게중심",
                      badge: "sim",
                      label: `무게중심 ${vm.l0Precheck!.centerOfMassText}`,
                    }),
                }),
              )
            : null,
          createElement(
            "div",
            { className: "kin-verdict-card__kv-row" },
            createElement("span", { className: "kin-verdict-card__kv-key" }, "정역학 경고"),
            createElement(
              "span",
              { className: "kin-verdict-card__mono" },
              `${vm.l0Precheck.staticWarningCount} 건`,
            ),
          ),
        ),
        vm.l0Precheck.warningSummaryKo
          ? createElement(
              "div",
              { className: "kin-verdict-card__muted" },
              vm.l0Precheck.warningSummaryKo,
            )
          : null,
      );
    }

    if (vm.phase === "l1_preview" && vm.l1Preview) {
      return createElement(
        "div",
        { className: "kin-verdict-card__top" },
        renderEvidencePillButton(),
        createElement(
          "div",
          { className: "kin-verdict-card__body" },
          "명목 모델 1회 실행 결과입니다. 확률·신뢰구간·판정은 몬테카를로 실행(L2)에서만 산출됩니다.",
        ),
        vm.l1Preview.simTimeS !== undefined
          ? createElement(
              "div",
              { className: "kin-verdict-card__kv-row" },
              createElement("span", { className: "kin-verdict-card__kv-key" }, "시뮬 시간"),
              createElement(
                "span",
                { className: "kin-verdict-card__mono" },
                `${vm.l1Preview.simTimeS.toFixed(2)} `,
                createElement("span", { className: "kin-verdict-card__unit" }, "s"),
              ),
              makeBadgeProps("sim", {
                controlName: "값 배지: 시뮬 시간",
                ariaLabel: "값 배지 시뮬. 누르면 근거를 엽니다",
                onClick: () =>
                  onInspectBadge?.({
                    kind: "value",
                    controlName: "값 배지: 시뮬 시간",
                    badge: "sim",
                    label: `시뮬 시간 ${vm.l1Preview!.simTimeS!.toFixed(2)} s`,
                    platformSummary: vm.platformSummary ?? undefined,
                  }),
              }),
            )
          : null,
      );
    }

    // phase === "verdict"
    const desc = vm.statusDescriptor!;
    const ci = vm.wilsonCi;

    return createElement(
      "div",
      { className: "kin-verdict-card__top" },
      renderEvidencePillButton(),
      createElement(
        "div",
        { className: "kin-verdict-card__status-block" },
        createElement(
          "div",
          {
            className:
              desc.status === "OUT_OF_MODEL"
                ? "kin-verdict-card__status-code kin-verdict-card__status-code--ui"
                : "kin-verdict-card__status-code kin-verdict-card__mono",
            "data-verdict-status": desc.status,
          },
          createElement(StatusGlyph, { kind: desc.glyphKind }),
          desc.titleKo,
        ),
        createElement("div", { className: "kin-verdict-card__body" }, desc.summaryKo),
      ),
      createElement(
        "div",
        { className: "kin-verdict-card__prob-block" },
        createElement(
          "div",
          { className: "kin-verdict-card__caption" },
          "확률 · ",
          createElement("span", { className: "kin-verdict-card__mono" }, "p_success"),
          vm.isStale ? " · 마지막 계산" : null,
        ),
        ci
          ? createElement(
              "div",
              {
                className: vm.isStale
                  ? "kin-verdict-card__prob-values kin-verdict-card__prob-values--stale"
                  : "kin-verdict-card__prob-values",
              },
              createElement(
                "span",
                { className: "kin-verdict-card__display", "data-p-success": ci.percentText },
                ci.percentText,
              ),
              createElement(
                "span",
                { className: "kin-verdict-card__mono", "data-wilson-ci": ci.ciBracketText },
                ci.ciBracketText,
              ),
              makeBadgeProps("sim", {
                controlName: vm.isStale ? "p_success 값 배지 (오래됨)" : "p_success 값 배지",
                stale: vm.isStale,
                ariaLabel: vm.isStale
                  ? "값 배지 시뮬, 오래됨. 누르면 마지막 계산 시각과 근거를 엽니다"
                  : "값 배지 시뮬. 누르면 근거를 엽니다",
                onClick: () =>
                  onInspectBadge?.({
                    kind: "value",
                    controlName: vm.isStale ? "p_success 값 배지 (오래됨)" : "p_success 값 배지",
                    badge: "sim",
                    stale: vm.isStale,
                    label: `p_success ${ci.percentText} ${ci.ciBracketText} (n=${ci.nSamples})`,
                    platformSummary: vm.platformSummary ?? undefined,
                  }),
              }),
            )
          : createElement(
              "div",
              { className: "kin-verdict-card__not-computed", "data-prob-not-computed": "1" },
              createElement("span", { className: "kin-verdict-card__strong" }, "확률 미산출"),
              ` · ${desc.probabilityNotComputedReason}`,
            ),
        ci
          ? createElement(
              "div",
              {
                role: "img",
                "aria-label": vm.isStale ? `${ci.barAriaLabel}. 오래된 값` : ci.barAriaLabel,
                className: "kin-verdict-ci-bar",
                "data-ci-tone": "l2",
              },
              createElement("div", { className: "kin-verdict-ci-bar__track" }),
              createElement("div", {
                className: "kin-verdict-ci-bar__range",
                style: {
                  left: `${ci.ciLeftPercent}%`,
                  width: `${ci.ciWidthPercent}%`,
                },
              }),
              createElement("div", {
                className: "kin-verdict-ci-bar__point",
                style: { left: `${ci.pointPercent}%` },
              }),
            )
          : null,
        ci
          ? createElement(
              "div",
              { className: "kin-verdict-ci-scale kin-verdict-card__mono" },
              createElement("span", null, `${ci.axisMinPercent}%`),
              createElement("span", null, ci.sampleSummaryText),
              createElement("span", null, `${ci.axisMaxPercent}%`),
            )
          : null,
      ),
    );
  };

  const renderStatusSpecificBody = (): ReactNode => {
    if (vm.phase !== "verdict" || !vm.statusDescriptor) return null;
    const status = vm.statusDescriptor.status;

    if (status === "FEASIBLE_FOUND") {
      const sensOpen = activeSection === "sensitivity";
      const sensPanelId = `${uid}-sens`;
      return createElement(
        "div",
        { className: "kin-verdict-accordion-group" },
        createElement(
          "button",
          {
            ref: (el: HTMLButtonElement | null) => {
              headerRefs.current.sensitivity = el;
            },
            type: "button",
            "data-ctl": "민감도 1위",
            "aria-expanded": sensOpen,
            "aria-controls": sensPanelId,
            className: "kin-verdict-sens-head",
            onClick: () => toggleSection("sensitivity"),
            onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) =>
              handleAccordionKeyDown("sensitivity", e),
          },
          createElement(
            "span",
            { className: "kin-verdict-sens-head__text" },
            createElement(
              "span",
              { className: "kin-verdict-card__caption" },
              vm.sensitivityHeaderLabel,
            ),
            createElement(
              "span",
              { className: "kin-verdict-sens-head__name" },
              vm.sensitivityHeadlineText ?? "비교한 가정 없음",
            ),
          ),
          vm.sensitivityItems.length >= 2
            ? createElement("span", { className: "kin-verdict-card__caption" }, "순위")
            : null,
          sensOpen ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
        ),
        sensOpen
          ? createElement(
              "div",
              {
                id: sensPanelId,
                role: "region",
                "aria-label": "민감도 순위",
                className: "kin-verdict-section-body",
              },
              vm.sensitivityItems.length > 0
                ? createElement(
                    "ol",
                    { className: "kin-verdict-sens-list" },
                    ...vm.sensitivityItems.map((item, idx) => {
                      const pctText = formatProbabilityPercent(item.pSuccess);
                      const ciText = formatCiBracket(item.ciLow, item.ciHigh);
                      const axisMax = selectCiAxisMaxPercent(item.ciHigh * 100);
                      const leftPct = Math.min(100, Math.max(0, ((item.ciLow * 100) / axisMax) * 100));
                      const widthPct = Math.max(
                        0,
                        Math.min(100, ((item.ciHigh * 100) / axisMax) * 100) - leftPct,
                      );
                      const pointPct = Math.min(
                        100,
                        Math.max(0, ((item.pSuccess * 100) / axisMax) * 100),
                      );
                      return createElement(
                        "li",
                        { key: item.key, className: "kin-verdict-sens-item" },
                        createElement(
                          "div",
                          { className: "kin-verdict-sens-item__head" },
                          vm.sensitivityItems.length >= 2
                            ? createElement(
                                "span",
                                { className: "kin-verdict-card__mono kin-verdict-card__muted" },
                                String(idx + 1),
                              )
                            : null,
                          createElement("span", { className: "kin-verdict-sens-item__label" }, item.label),
                          createElement(
                            "span",
                            { className: "kin-verdict-card__caption" },
                            item.perturbationText,
                          ),
                          item.isExample
                            ? createElement("span", { className: "kin-verdict-example-tag" }, "예시")
                            : null,
                        ),
                        createElement(
                          "div",
                          { className: "kin-verdict-sens-item__vals" },
                          createElement(
                            "span",
                            { className: "kin-verdict-card__mono" },
                            `${pctText} ${ciText}`,
                          ),
                          makeBadgeProps(item.badge, {
                            controlName: `값 배지: ${item.label}`,
                            ariaLabel: item.isExample
                              ? "값 배지 시뮬. 시안용 예시 값입니다. 누르면 근거를 엽니다"
                              : "값 배지 시뮬. 누르면 근거를 엽니다",
                            onClick: () =>
                              onInspectBadge?.({
                                kind: "value",
                                controlName: `값 배지: ${item.label}`,
                                badge: item.badge,
                                label: `${item.label} (${item.perturbationText}): ${pctText} ${ciText}`,
                              }),
                          }),
                          item.isExample
                            ? createElement("span", { className: "kin-verdict-example-tag" }, "예시")
                            : null,
                        ),
                        createElement(
                          "div",
                          {
                            role: "img",
                            "aria-label": `${item.label} ${item.perturbationText}: ${(item.ciLow * 100).toFixed(1)}%에서 ${(item.ciHigh * 100).toFixed(1)}%, 점 추정 ${(item.pSuccess * 100).toFixed(1)}%. 눈금 0%에서 ${axisMax}%`,
                            className: "kin-verdict-ci-bar kin-verdict-ci-bar--sm",
                          },
                          createElement("div", { className: "kin-verdict-ci-bar__track" }),
                          createElement("div", {
                            className: "kin-verdict-ci-bar__range",
                            style: {
                              left: `${leftPct.toFixed(2)}%`,
                              width: `${widthPct.toFixed(2)}%`,
                            },
                          }),
                          createElement("div", {
                            className: "kin-verdict-ci-bar__point",
                            style: { left: `${pointPct.toFixed(2)}%` },
                          }),
                        ),
                        createElement(
                          "div",
                          { className: "kin-verdict-ci-scale kin-verdict-card__mono" },
                          createElement("span", null, "0%"),
                          createElement("span", null, `95% CI · n = ${item.nSamples} 표본`),
                          createElement("span", null, `${axisMax}%`),
                        ),
                      );
                    }),
                  )
                : createElement(
                    "div",
                    { className: "kin-verdict-card__muted" },
                    "민감도 분석 결과가 아직 없습니다.",
                  ),
            )
          : null,
        createElement("div", { className: "kin-verdict-divider", "aria-hidden": true }),
      );
    }

    // Non-FEASIBLE_FOUND verdicts: explicit "민감도 미산출 · 이유" + status-specific block
    const sensNotComputed = createElement(
      "div",
      { className: "kin-verdict-non-feasible-block" },
      createElement("div", { className: "kin-verdict-card__caption" }, "민감도"),
      createElement(
        "div",
        { className: "kin-verdict-card__not-computed", "data-sens-not-computed": "1" },
        createElement("span", { className: "kin-verdict-card__strong" }, "민감도 미산출"),
        ` · ${vm.statusDescriptor.sensitivityNotComputedReason}`,
      ),
    );

    let specificBlock: ReactElement | null = null;

    if (status === "INFEASIBLE_NECESSARY_CONDITION" && vm.necessaryCondition) {
      const nc = vm.necessaryCondition;
      specificBlock = createElement(
        "div",
        {
          role: "group",
          "aria-label": "어긴 필요조건과 여유",
          className: "kin-verdict-specific-block",
        },
        createElement("div", { className: "kin-verdict-card__caption" }, "어긴 필요조건과 여유"),
        createElement("div", { className: "kin-verdict-card__body" }, nc.summaryKo),
        createElement(
          "div",
          { className: "kin-verdict-card__kv-row" },
          createElement("span", { className: "kin-verdict-card__kv-key" }, "필요한 값"),
          createElement(
            "span",
            { className: "kin-verdict-card__mono" },
            `${nc.requiredValue} `,
            createElement("span", { className: "kin-verdict-card__unit" }, nc.requiredUnit),
          ),
          makeBadgeProps(nc.requiredBadge, {
            controlName: "값 배지: 필요한 값",
            ariaLabel: `값 배지 ${VALUE_BADGE_LABELS[nc.requiredBadge]}. 누르면 근거를 엽니다`,
            onClick: () =>
              onInspectBadge?.({
                kind: "value",
                controlName: "값 배지: 필요한 값",
                badge: nc.requiredBadge,
                label: `필요한 값 ${nc.requiredValue} ${nc.requiredUnit}`,
                source: nc.requiredSource,
              }),
          }),
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__kv-row" },
          createElement("span", { className: "kin-verdict-card__kv-key" }, "쓸 수 있는 값"),
          createElement(
            "span",
            { className: "kin-verdict-card__mono" },
            `${nc.availableValue} `,
            createElement("span", { className: "kin-verdict-card__unit" }, nc.availableUnit),
          ),
          makeBadgeProps(nc.availableBadge, {
            controlName: "값 배지: 쓸 수 있는 값",
            ariaLabel: `값 배지 ${VALUE_BADGE_LABELS[nc.availableBadge]}. 누르면 근거를 엽니다`,
            onClick: () =>
              onInspectBadge?.({
                kind: "value",
                controlName: "값 배지: 쓸 수 있는 값",
                badge: nc.availableBadge,
                label: `쓸 수 있는 값 ${nc.availableValue} ${nc.availableUnit}`,
                source: nc.availableSource,
              }),
          }),
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__kv-row" },
          createElement("span", { className: "kin-verdict-card__kv-key" }, "여유"),
          createElement(
            "span",
            { className: "kin-verdict-card__mono" },
            `${nc.marginValue} `,
            createElement("span", { className: "kin-verdict-card__unit" }, nc.marginUnit),
          ),
          makeBadgeProps(nc.marginBadge, {
            controlName: "값 배지: 여유",
            ariaLabel: `값 배지 ${VALUE_BADGE_LABELS[nc.marginBadge]}. 누르면 근거를 엽니다`,
            onClick: () =>
              onInspectBadge?.({
                kind: "value",
                controlName: "값 배지: 여유",
                badge: nc.marginBadge,
                label: `여유 ${nc.marginValue} ${nc.marginUnit}`,
                source: nc.marginSource,
              }),
          }),
        ),
        nc.guidanceKo
          ? createElement("div", { className: "kin-verdict-card__caption" }, nc.guidanceKo)
          : null,
      );
    } else if (status === "NOT_FOUND_IN_BUDGET") {
      const sb = vm.searchBudget;
      specificBlock = createElement(
        "div",
        {
          role: "group",
          "aria-label": "쓴 탐색 예산",
          className: "kin-verdict-specific-block",
        },
        createElement("div", { className: "kin-verdict-card__caption" }, "쓴 탐색 예산"),
        sb
          ? createElement(
              "div",
              { className: "kin-verdict-card__kv-row" },
              createElement("span", { className: "kin-verdict-card__kv-key" }, "살펴본 후보"),
              createElement(
                "span",
                { className: "kin-verdict-card__mono" },
                `${sb.evaluatedCandidates} / ${sb.maxCandidates} `,
                createElement("span", { className: "kin-verdict-card__unit" }, sb.unit ?? "개"),
              ),
              makeBadgeProps(sb.badge, {
                controlName: "값 배지: 살펴본 후보",
                ariaLabel: "값 배지 시뮬. 누르면 근거를 엽니다",
                onClick: () =>
                  onInspectBadge?.({
                    kind: "value",
                    controlName: "값 배지: 살펴본 후보",
                    badge: sb.badge,
                    label: `살펴본 후보 ${sb.evaluatedCandidates} / ${sb.maxCandidates} ${sb.unit ?? "개"}`,
                  }),
              }),
            )
          : null,
        createElement(
          "div",
          { className: "kin-verdict-card__body" },
          VERDICT_CARD_COPY.weakEvidenceNotice,
        ),
        createElement(
          "div",
          { className: "kin-verdict-card__caption" },
          "예산은 실행 정보 머리에서 바꿉니다.",
        ),
      );
    } else if (status === "OUT_OF_MODEL" && vm.outOfModel) {
      specificBlock = createElement(
        "div",
        { className: "kin-verdict-specific-block" },
        createElement("div", { className: "kin-verdict-card__caption" }, "모델이 다루지 않는 현상"),
        createElement("div", { className: "kin-verdict-card__body" }, vm.outOfModel.detailKo),
        vm.outOfModel.guidanceKo
          ? createElement("div", { className: "kin-verdict-card__caption" }, vm.outOfModel.guidanceKo)
          : null,
      );
    }

    return createElement(
      "div",
      { className: "kin-verdict-non-feasible-wrap" },
      sensNotComputed,
      specificBlock,
      createElement("div", { className: "kin-verdict-divider", "aria-hidden": true }),
    );
  };

  const renderAccordions = (): ReactElement | null => {
    if (vm.phase === "empty") return null;

    const assumeOpen = activeSection === "assumptions";
    const unseenOpen = activeSection === "unseen";
    const execOpen = activeSection === "execution";
    const assumePanelId = `${uid}-assume`;
    const unseenPanelId = `${uid}-unseen`;
    const execPanelId = `${uid}-exec`;
    const elapsedText =
      vm.execution.elapsedS !== null ? formatElapsedSeconds(vm.execution.elapsedS) : null;

    return createElement(
      "div",
      { className: "kin-verdict-accordions" },
      // 1. 가정표 머리
      createElement(
        "button",
        {
          ref: (el: HTMLButtonElement | null) => {
            headerRefs.current.assumptions = el;
          },
          type: "button",
          "data-ctl": "가정표 머리",
          "aria-expanded": assumeOpen,
          "aria-controls": assumePanelId,
          className: "kin-verdict-acc-head",
          onClick: () => toggleSection("assumptions"),
          onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) =>
            handleAccordionKeyDown("assumptions", e),
        },
        assumeOpen ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
        createElement("span", { className: "kin-verdict-acc-head__title" }, VERDICT_CARD_COPY.assumptionsHeading),
        createElement("span", { className: "kin-verdict-card__caption" }, vm.assumptionCountLabel),
      ),
      assumeOpen
        ? createElement(
            "div",
            {
              id: assumePanelId,
              role: "region",
              "aria-label": VERDICT_CARD_COPY.assumptionsHeading,
              className: "kin-verdict-section-body",
            },
            vm.modelLabels.length > 0
              ? createElement(
                  "ul",
                  { className: "kin-verdict-model-labels", "aria-label": "모델 근사 라벨" },
                  ...vm.modelLabels.map((lbl) =>
                    createElement("li", { key: lbl, className: "kin-verdict-model-labels__item" }, lbl),
                  ),
                )
              : null,
            vm.assumptions.length > 0
              ? createElement(
                  "ul",
                  { className: "kin-verdict-assume-list" },
                  ...vm.assumptions.map((row) =>
                    createElement(
                      "li",
                      {
                        key: row.key,
                        className: row.changed
                          ? "kin-verdict-assume-row kin-verdict-assume-row--changed"
                          : "kin-verdict-assume-row",
                      },
                      createElement(
                        "div",
                        { className: "kin-verdict-assume-row__top" },
                        createElement("span", { className: "kin-verdict-assume-row__label" }, row.label),
                        createElement(
                          "span",
                          { className: "kin-verdict-card__mono" },
                          row.valueText,
                          row.unit ? ` ${row.unit}` : "",
                        ),
                      ),
                      createElement(
                        "div",
                        { className: "kin-verdict-assume-row__meta" },
                        makeBadgeProps(row.badge, {
                          controlName: `값 배지: ${row.label}`,
                          modifier: row.badgeModifier,
                          ariaLabel: `값 배지 ${row.badgeModifier ? `${row.badgeModifier} · ` : ""}${VALUE_BADGE_LABELS[row.badge]}. 누르면 근거를 엽니다`,
                          onClick: () =>
                            onInspectBadge?.({
                              kind: "value",
                              controlName: `값 배지: ${row.label}`,
                              badge: row.badge,
                              badgeModifier: row.badgeModifier,
                              label: `${row.label}: ${row.valueText}${row.unit ? ` ${row.unit}` : ""}`,
                              source: row.source,
                            }),
                        }),
                        createElement(
                          "span",
                          { className: "kin-verdict-card__caption" },
                          row.distributionText,
                        ),
                        row.confidence
                          ? createElement(
                              "span",
                              { className: "kin-verdict-card__caption" },
                              `신뢰도 ${row.confidence}`,
                            )
                          : null,
                      ),
                    ),
                  ),
                )
              : createElement(
                  "div",
                  { className: "kin-verdict-card__muted" },
                  "표시할 가정이 없습니다.",
                ),
          )
        : null,
      createElement("div", { className: "kin-verdict-divider", "aria-hidden": true }),

      // 2. 이 모델이 보지 않는 것 머리
      createElement(
        "button",
        {
          ref: (el: HTMLButtonElement | null) => {
            headerRefs.current.unseen = el;
          },
          type: "button",
          "data-ctl": "이 모델이 보지 않는 것 머리",
          "aria-expanded": unseenOpen,
          "aria-controls": unseenPanelId,
          className: "kin-verdict-acc-head",
          onClick: () => toggleSection("unseen"),
          onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => handleAccordionKeyDown("unseen", e),
        },
        unseenOpen ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
        createElement("span", { className: "kin-verdict-acc-head__title" }, VERDICT_CARD_COPY.unseenHeading),
        createElement("span", { className: "kin-verdict-card__caption" }, vm.exclusionCountLabel),
      ),
      unseenOpen
        ? createElement(
            "ul",
            {
              id: unseenPanelId,
              "aria-label": VERDICT_CARD_COPY.unseenHeading,
              className: "kin-verdict-unseen-list",
            },
            ...vm.exclusions.map((item) =>
              createElement(
                "li",
                { key: `${item.code}:${item.description}`, className: "kin-verdict-unseen-item" },
                createElement("span", { className: "kin-verdict-unseen-item__code" }, item.code),
                createElement(
                  "span",
                  { className: "kin-verdict-unseen-item__desc" },
                  item.description,
                ),
              ),
            ),
          )
        : null,
      createElement("div", { className: "kin-verdict-divider", "aria-hidden": true }),

      // 3. 실행 정보 머리 (includes PlatformTag H1/H5, seed, n_samples, elapsed, budget)
      createElement(
        "button",
        {
          ref: (el: HTMLButtonElement | null) => {
            headerRefs.current.execution = el;
          },
          type: "button",
          "data-ctl": "실행 정보 머리",
          "aria-expanded": execOpen,
          "aria-controls": execPanelId,
          className: "kin-verdict-acc-head",
          onClick: () => toggleSection("execution"),
          onKeyDown: (e: KeyboardEvent<HTMLButtonElement>) => handleAccordionKeyDown("execution", e),
        },
        execOpen ? createElement(ChevronDownIcon) : createElement(ChevronRightIcon),
        createElement("span", { className: "kin-verdict-acc-head__title" }, VERDICT_CARD_COPY.executionHeading),
        createElement("span", { className: "kin-verdict-card__caption" }, vm.executionSubtitle),
      ),
      execOpen
        ? createElement(
            "div",
            {
              id: execPanelId,
              role: "region",
              "aria-label": VERDICT_CARD_COPY.executionHeading,
              className: "kin-verdict-section-body",
            },
            vm.execution.seed !== null
              ? createElement(
                  "div",
                  { className: "kin-verdict-card__kv-row" },
                  createElement("span", { className: "kin-verdict-card__kv-key" }, "시드"),
                  createElement(
                    "span",
                    { className: "kin-verdict-card__mono" },
                    String(vm.execution.seed),
                  ),
                  makeBadgeProps(vm.execution.seedBadge ?? "default", {
                    controlName: "값 배지: 시드",
                    ariaLabel: `값 배지 ${VALUE_BADGE_LABELS[vm.execution.seedBadge ?? "default"]}. 누르면 근거를 엽니다`,
                    onClick: () =>
                      onInspectBadge?.({
                        kind: "value",
                        controlName: "값 배지: 시드",
                        badge: vm.execution.seedBadge ?? "default",
                        label: `시드 ${vm.execution.seed}`,
                      }),
                  }),
                )
              : createElement(
                  "div",
                  { className: "kin-verdict-card__kv-row" },
                  createElement("span", { className: "kin-verdict-card__kv-key" }, "시드"),
                  createElement("span", { className: "kin-verdict-card__muted" }, "시드 없음"),
                ),
            vm.execution.nSamples !== null
              ? createElement(
                  "div",
                  { className: "kin-verdict-card__kv-row" },
                  createElement("span", { className: "kin-verdict-card__kv-key" }, "표본 수"),
                  createElement(
                    "span",
                    { className: "kin-verdict-card__mono" },
                    `n = ${vm.execution.nSamples} `,
                    createElement("span", { className: "kin-verdict-card__unit" }, "표본"),
                  ),
                  makeBadgeProps("sim", {
                    controlName: "값 배지: 표본 수",
                    ariaLabel: "값 배지 시뮬. 누르면 근거를 엽니다",
                    onClick: () =>
                      onInspectBadge?.({
                        kind: "value",
                        controlName: "값 배지: 표본 수",
                        badge: "sim",
                        label: `표본 수 n = ${vm.execution.nSamples} 표본`,
                      }),
                  }),
                )
              : null,
            elapsedText !== null
              ? createElement(
                  "div",
                  { className: "kin-verdict-card__kv-row" },
                  createElement("span", { className: "kin-verdict-card__kv-key" }, "소요 시간"),
                  createElement("span", { className: "kin-verdict-card__mono" }, elapsedText),
                  makeBadgeProps(vm.execution.elapsedBadge ?? "sim", {
                    controlName: "값 배지: 소요 시간",
                    ariaLabel: `값 배지 ${VALUE_BADGE_LABELS[vm.execution.elapsedBadge ?? "sim"]}. 누르면 근거를 엽니다`,
                    onClick: () =>
                      onInspectBadge?.({
                        kind: "value",
                        controlName: "값 배지: 소요 시간",
                        badge: vm.execution.elapsedBadge ?? "sim",
                        label: `소요 시간 ${elapsedText}`,
                      }),
                  }),
                )
              : null,
            vm.platformSummary
              ? createElement(
                  "div",
                  { className: "kin-verdict-platform-block", "data-platform-tag": vm.platformSummary.shortTag },
                  createElement("div", { className: "kin-verdict-card__caption" }, "플랫폼 태그 (H1/H5)"),
                  createElement(
                    "div",
                    { className: "kin-verdict-card__mono kin-verdict-platform-block__short" },
                    vm.platformSummary.shortTag,
                  ),
                  createElement(
                    "div",
                    { className: "kin-verdict-card__caption" },
                    `dt = ${vm.platformSummary.timestepS} s · substeps ${vm.platformSummary.substepsPerTick} · Python ${vm.platformSummary.python} · NumPy ${vm.platformSummary.numpy} · commit ${vm.platformSummary.coreCommit}`,
                  ),
                  createElement(
                    "div",
                    { className: "kin-verdict-card__caption" },
                    VERDICT_CARD_COPY.platformHonestyNotice,
                  ),
                )
              : null,
            vm.execution.budgetPreset !== undefined || onSelectBudgetPreset
              ? createElement(
                  "div",
                  { className: "kin-verdict-budget-block" },
                  createElement(
                    "div",
                    { id: `${uid}-budget-l`, className: "kin-verdict-card__caption" },
                    "소요 시간 예산 · 다음 판정부터",
                  ),
                  createElement(
                    "div",
                    {
                      role: "radiogroup",
                      "aria-labelledby": `${uid}-budget-l`,
                      "data-ctl": "소요 시간 예산",
                      className: "kin-verdict-budget-radio",
                    },
                    ...VERDICT_BUDGET_PRESETS.map((preset) => {
                      const checked = (vm.execution.budgetPreset ?? "normal") === preset;
                      return createElement(
                        "button",
                        {
                          key: preset,
                          type: "button",
                          role: "radio",
                          "aria-checked": checked,
                          tabIndex: checked ? 0 : -1,
                          className: checked
                            ? "kin-verdict-budget-radio__btn kin-verdict-budget-radio__btn--active"
                            : "kin-verdict-budget-radio__btn",
                          onClick: () => onSelectBudgetPreset?.(preset),
                        },
                        VERDICT_BUDGET_PRESET_LABELS[preset],
                      );
                    }),
                  ),
                  createElement(
                    "div",
                    { className: "kin-verdict-card__caption" },
                    "예산이 작으면 성공 사례를 찾지 못해 NOT_FOUND_IN_BUDGET(약한 증거)이 나올 수 있습니다.",
                  ),
                )
              : null,
          )
        : null,
    );
  };

  const renderFooter = (): ReactElement | null => {
    if (vm.phase === "empty") return null;

    const offlineWhyId = `${uid}-offline-why`;
    return createElement(
      "div",
      { className: "kin-verdict-card__footer" },
      // Always-visible L3 honesty row (never collapsed or hidden, V1 / SC-04)
      createElement(
        "div",
        { className: "kin-verdict-l3-row", "data-evidence-l3": "1" },
        createElement(StrengthBarsSvg, { filledCount: 0 }),
        createElement("span", { className: "kin-verdict-card__mono" }, VERDICT_CARD_COPY.l3Code),
        VERDICT_CARD_COPY.l3EmptyWithCount,
      ),
      vm.showRejudgeButton && vm.phase !== "invalid"
        ? createElement(
            "div",
            { className: "kin-verdict-card__rejudge-group" },
            createElement(
              "button",
              {
                type: "button",
                "data-ctl": "다시 판정",
                "aria-disabled": vm.rejudgeDisabled ? true : undefined,
                "aria-describedby": vm.rejudgeDisabled ? offlineWhyId : undefined,
                disabled: vm.rejudgeDisabled,
                className:
                  vm.rejudgeVariant === "secondary"
                    ? "kin-verdict-btn kin-verdict-btn--secondary"
                    : "kin-verdict-btn kin-verdict-btn--ghost",
                onClick: vm.rejudgeDisabled ? undefined : onRejudge,
              },
              createElement(RejudgeIcon),
              VERDICT_CARD_COPY.rejudgeLabel,
            ),
            vm.rejudgeDisabled
              ? createElement(
                  "div",
                  { id: offlineWhyId, className: "kin-verdict-card__caption" },
                  VERDICT_CARD_COPY.offlineDisabledWhy,
                )
              : null,
          )
        : null,
    );
  };

  const articleClass = [
    "kin-verdict-card",
    vm.phase === "invalid" ? "kin-verdict-card--invalid" : "",
    vm.isWeakEvidence ? "kin-verdict-card--weak" : "",
    vm.isStale ? "kin-verdict-card--stale" : "",
    className ?? "",
  ]
    .filter(Boolean)
    .join(" ");

  const cardArticle = createElement(
    "article",
    {
      "aria-label": vm.cardAriaLabel,
      "aria-busy": vm.phase === "running" ? true : undefined,
      "data-verdict-phase": vm.phase,
      "data-evidence-level": vm.evidenceLevel,
      "data-evidence-tone": vm.evidenceTone,
      "data-platform-short": vm.platformSummary?.shortTag ?? undefined,
      className: articleClass,
    },
    vm.isStale && vm.offline
      ? createElement(
          "div",
          { role: "status", className: "kin-verdict-card__offline-strip" },
          createElement(
            "div",
            { className: "kin-verdict-card__offline-tag" },
            createElement(OfflineIcon),
            VERDICT_CARD_COPY.offlineHeading,
          ),
          createElement(
            "div",
            { className: "kin-verdict-card__caption" },
            `${VERDICT_CARD_COPY.offlineStalePrefix} ${vm.offline.lastComputedAtText}`,
          ),
        )
      : null,
    renderTopSection(),
    vm.phase !== "empty"
      ? createElement(
          "div",
          { className: "kin-verdict-card__scroll" },
          renderStatusSpecificBody(),
          renderAccordions(),
        )
      : null,
    renderFooter(),
  );

  if (!onCollapsePanel) {
    return cardArticle;
  }

  return createElement(
    "aside",
    { "aria-label": "판정", className: "kin-verdict-panel" },
    createElement(
      "div",
      { className: "kin-verdict-panel__header" },
      createElement("span", { className: "kin-verdict-panel__title" }, "판정"),
      createElement(
        "button",
        {
          type: "button",
          "data-ctl": "패널 접기",
          "aria-label": "판정 패널 접기",
          "aria-expanded": true,
          className: "kin-verdict-icon-btn",
          onClick: onCollapsePanel,
        },
        createElement(ChevronRightIcon),
      ),
    ),
    createElement("div", { className: "kin-verdict-panel__body" }, cardArticle),
  );
}
