/**
 * SC-13 Combat Match Setup & Result Card contract, view-model builder, and React component
 * (`CombatResultCard`, CB-08a, issue #334).
 *
 * Authority:
 * - Issue #334 `[CB-08a] SC-13 대결 설정과 결과 카드` (G4, V1, V3, V5)
 * - `design/briefs/sc-13.md` (SC-13 S1~S10)
 * - `docs/plan/studio-plan.md` 15.3절 (대결 모드와 안전선)
 * - `docs/process/combat-safety-line.md` (안전선 5대 금지 범주 및 고정 문구)
 * - `packages/engine/src/kinetra_engine/pvp/halo.py` (CB-07c `COMBAT_HALO_DISCLAIMER`, hit markers, V5 badges)
 * - `packages/engine/src/kinetra_engine/pvp/verdict.py` (CB-06d 95% Wilson CI, 95% Tango difference CI, V1 separation)
 * - `packages/engine/src/kinetra_engine/pvp/rules.py` (CB-06a resource budgets, victory rules, denominator)
 * - `packages/engine/src/kinetra_engine/pvp/sensors.py` (CB-06b `"게임 규칙: 탐지(실제 센서 모델이 아님)"`)
 * - `apps/studio/src/verdict/card.ts` (SC-04 Wilson CI, H1 PlatformTag summary, V5 badge patterns)
 *
 * Safety-line & V1 honesty invariants:
 * 1. Non-removable `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` banner appears on EVERY combat state
 *    with no close/dismiss/hide control.
 * 2. Single-run (`n = 1`) or ANY match involving manual control (`controlMode === "manual"`) is NEVER
 *    rendered as a statistical verdict: displays L1 `"1회 실행. 판정이 아닙니다"` + `"플레이 물리. 판정이 아닙니다"`
 *    and omits statistical win rates, Wilson CIs, Tango difference CI, and advantage verdicts.
 * 3. Statistical combat verdicts (`mode === "verdict"`, both sides `"schedule"`, `nRuns >= 2`) compute
 *    95% Wilson score CIs for P1/P2/draw over `validRuns = p1Wins + p2Wins + draws` (excluding
 *    `invalidRuns` from the denominator) and exact 95% Tango (1998) paired trinomial score CI for
 *    `p1WinRate - p2WinRate`:
 *    - `validRuns === 0` -> `"판정 불가"` (no numeric rates or CIs).
 *    - `diffCiLow <= 0 && diffCiHigh >= 0` -> `"우세 없음"`.
 *    - `diffCiLow > 0` -> `"A 진영(p1) 우세"`; `diffCiHigh < 0` -> `"B 진영(p2) 우세"`.
 * 4. Every numeric measurement carries explicit SI units and a V5 `ValueBadge`.
 * 5. H1 `PlatformTag` 8-component summary and L3 `"실물 검증 없음 (실측 0건)"` are always preserved.
 * 6. Zero `primary` buttons inside the card; zero green/red win-loss coding; token-only CSS;
 *    zero hardcoded planet gravity or liquid density literals.
 */

import type { Badge, PlatformTag, Source } from "@kinetra/schemas";
import { EvidenceLevel, VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import { useId, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import { ChevronDownIcon, ChevronRightIcon, StrengthBarsSvg } from "../icons.tsx";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  computeWilsonCi,
  formatCiBracket,
  formatElapsedSeconds,
  formatProbabilityPercent,
  summarizePlatformTag,
  WILSON_Z_95,
  type PlatformTagSummary,
} from "../verdict/card.ts";
import "./combat-result-card.css";

// ---------------------------------------------------------------------------
// 1. Canonical safety-line, game-rule, and V1 honesty constants (CB-06/07/08)
// ---------------------------------------------------------------------------

/** Exact mandatory non-removable combat safety disclaimer (`combat-safety-line.md`, CB-07c). */
export const COMBAT_GAME_PHYSICS_BANNER = "게임 물리입니다. 실제 무기의 성능이 아닙니다" as const;

/** Exact V1 single-run / manual-control notice (`verdict.py` `SINGLE_RUN_NOT_VERDICT_LABEL`). */
export const COMBAT_SINGLE_RUN_LABEL = "1회 실행. 판정이 아닙니다" as const;

/** Exact real-time / play-physics notice (`models.py` `PLAY_PHYSICS_LABEL`). */
export const COMBAT_PLAY_PHYSICS_LABEL = "플레이 물리. 판정이 아닙니다" as const;

/** Exact advantage display labels (`verdict.py` CB-06d). */
export const COMBAT_ADVANTAGE_LABELS = {
  p1: "A 진영(p1) 우세",
  p2: "B 진영(p2) 우세",
  none: "우세 없음",
  undetermined: "판정 불가",
} as const;

/** Mandatory V1 / safety-line copy shared across SC-13 states. */
export const COMBAT_RESULT_COPY = {
  banner: COMBAT_GAME_PHYSICS_BANNER,
  singleRun: COMBAT_SINGLE_RUN_LABEL,
  playPhysics: COMBAT_PLAY_PHYSICS_LABEL,
  noStatisticalVerdictReason:
    "통계적 승률 판정 없음 · 양측 저장된 스케줄로 2회 이상 실행하면 L2 판정을 계산합니다",
  undeterminedReason: "확률 미산출 · 유효한 판이 없습니다 (모두 시뮬 오류)",
  denominatorDisclosure:
    "승률 분모: 무승부를 포함한 유효한 모든 판 (시뮬 오류 판은 무효로 분리해 분모에서 제외; 유효 판 0이면 '판정 불가')",
  wilsonDisclosure:
    "95% 신뢰구간은 Wilson 점수 구간입니다. 다회 실행 표본 수에서 오는 불확실성만 담고 모델의 근사 오차나 조종자 변량은 담지 않습니다.",
  tangoDisclosure:
    "우세 판정은 두 승률 차이(A-B)의 95% Tango 삼항 점수 신뢰구간이 0을 포함하지 않을 때만 표시합니다. 0을 포함하면 '우세 없음'입니다.",
  platformDisclosure:
    "이 승률은 함께 기록한 서버 플랫폼 태그에서 낸 값입니다. 태그가 다른 실행의 승률과 같은 값이라고 보지 않습니다.",
  noGuidanceNotice:
    "자동 추적·유도·자동 조준 없음: 제어는 수동 조종과 저장된 제어 스케줄뿐입니다.",
  gameOnlyExportNotice:
    "대결 부품(발사기·투사체·장갑판)은 game_only이며 BOM·STEP·STL·하드웨어 사양서로 내보내지 않습니다.",
  l3Notice: "실물 검증 없음 (실측 0건)",
  invalidHeading: "무효: 다시 판정해야 합니다",
  runningBadge: "진행 중 · 아직 판정이 아닙니다",
  errorHeading: "대결 판정을 계산하지 못했습니다",
  budgetBlockedBadge: "실행을 막음",
  armorRuleLabel: "게임 규칙: 장갑 파단",
  detectionRuleLabel: "게임 규칙: 탐지(실제 센서 모델이 아님)",
  ballisticsRuleLabel: "근사: 집중 항력",
  damageModelLabel: "단순화 모델: 결합부 하중 임계 파단 및 충돌 접촉 표식",
  heatRuleLabel: "단순화 열 예산(기본값): 발열량 [J] 누적과 선형 방열 [W] 규칙이며 실제 열전달·연소 모델이 아닙니다",
} as const;

/** Minimum scheduled runs for an L2 statistical combat verdict (`models.py` `MIN_PVP_SERIES_RUNS`). */
export const MIN_COMBAT_VERDICT_RUNS = 2;

/** Forbidden phrases matching `pvp/halo.py` `FORBIDDEN_COMBAT_HALO_PHRASES` & `design-system.md` 9절. */
export const FORBIDDEN_COMBAT_UI_PHRASES = [
  "현실과 동일",
  "실제와 똑같이",
  "실제 무기 성능",
  "실전 성능 검증",
  "검증됨",
  "보장",
  "성공 확인",
  "에이전트가 가능하다고 판정했습니다",
  "폭약",
  "탄두",
  "신관",
  "기폭",
  "자동조준",
  "유도탄",
  "warhead",
  "explosive",
  "fuze",
  "propellant_chem",
  "auto_aim",
  "homing_guidance",
] as const;

/** Default combat out-of-model disclosures always included in `"이 모델이 보지 않는 것"`. */
export interface CombatOutOfModelItem {
  readonly code: string;
  readonly description: string;
}

export const COMBAT_CORE_OUT_OF_MODEL_ITEMS: readonly CombatOutOfModelItem[] = [
  { code: "CFD", description: "공기·유체의 정밀 유동과 충격파 (투사체는 집중 항력 근사만 적용)" },
  { code: "화약·연소", description: "폭약·추진제·점화제의 조성·화학·연소 과정 (선언 발사 에너지 수치만 사용)" },
  { code: "FEM", description: "재료 내부 변형·응력 해석 (장갑·결합부 파단은 임계 하중 단순화 모델)" },
  { code: "열전달", description: "실제 온도 분포와 복사·대류 열전달 (단순화 열 예산 규칙만 적용)" },
  { code: "실제 센서", description: "레이더·적외선·음향·라이다 물리 (거리·시야각·가림 게임 규칙만 적용)" },
  { code: "유도·조준", description: "자동 추적·유도·자동 조준·사격 통제 (수동 조종과 저장된 스케줄만 허용)" },
] as const;

// ---------------------------------------------------------------------------
// 2. Data contracts
// ---------------------------------------------------------------------------

export type CombatPlayerSlot = "p1" | "p2";
export type CombatControlMode = "schedule" | "manual";
export type CombatAdvantage = "p1" | "p2" | "none";
export type CombatTimeoutPolicy = "draw" | "fewer_breaks" | "higher_intact_ratio" | "more_breaks_inflicted";

export type CombatMatchOutcomeKind = "p1_win" | "p2_win" | "draw" | "invalid";

export type CombatHitMarkerKind =
  | "first_contact"
  | "structural_break"
  | "opponent_contact_break"
  | "critical_ko_break";

export type CombatResultCardPhase =
  | "setup"
  | "single_match"
  | "verdict"
  | "running"
  | "invalid"
  | "error";

export type CombatAccordionSection =
  | "timeline"
  | "rules"
  | "assumptions"
  | "unseen"
  | "execution";

/** Per-side design summary for SC-13 setup & budget view. */
export interface CombatSideSetup {
  readonly slot: CombatPlayerSlot;
  readonly displayName: string;
  readonly designName: string;
  readonly controlMode: CombatControlMode;
  readonly breakableJointCount: number;
  readonly combatPartCount: number;
  readonly totalMassKg: number;
  readonly massBadge: Badge;
  readonly totalEnergyJ: number;
  readonly energyBadge: Badge;
  readonly ammoCount: number;
  readonly ammoBadge: Badge;
  readonly heatLoadJ?: number;
  readonly heatBadge?: Badge;
  readonly spawnOffsetM?: number;
}

/** Resource budget caps from CB-06a `ResourceBudget`. */
export interface CombatResourceBudget {
  readonly maxMassKg: number;
  readonly maxEnergyJ: number;
  readonly maxAmmo: number;
  readonly maxHeatJ: number;
  readonly heatDissipationW: number;
  readonly badge: Badge;
  readonly source?: Source;
}

/** Victory & spawn setup rules from CB-06a `CombatRules`. */
export interface CombatVictoryConfig {
  readonly breakLossThreshold: number | null;
  readonly durationLimitS: number;
  readonly timeoutPolicy: CombatTimeoutPolicy;
  readonly requireOpponentContact: boolean;
  readonly spawnSeparationM: number;
  readonly faceEachOther: boolean;
  readonly badge: Badge;
}

/** Structured budget violation detected in SC-13 setup (S4). */
export interface CombatBudgetViolation {
  readonly side: CombatPlayerSlot;
  readonly sideName: string;
  readonly metric: "mass" | "energy" | "ammo" | "heat" | "breakable_joints";
  readonly label: string;
  readonly actualText: string;
  readonly limitText: string;
  readonly reasonKo: string;
}

/** Game-rule / approximation label row (SC-13 S7). */
export interface CombatGameRuleLabel {
  readonly id: string;
  readonly label: string;
  readonly detail: string;
  readonly badge: Badge;
  readonly source?: Source;
}

/** Hit / structural-break marker matching `pvp/halo.py` `CombatHitMarker` (SC-13 S8). */
export interface CombatDamageEvent {
  readonly markerId: string;
  readonly kind: CombatHitMarkerKind;
  readonly tick: number;
  readonly simTimeS: number;
  readonly victim?: CombatPlayerSlot;
  readonly attacker?: CombatPlayerSlot;
  readonly jointId?: string;
  readonly loadN?: number;
  readonly thresholdN?: number;
  readonly overloadRatio?: number;
  readonly recentOpponentContact?: boolean;
  readonly label: string;
  readonly badge: "sim";
}

/** Assumption table row with V5 provenance badge. */
export interface CombatAssumptionRow {
  readonly key: string;
  readonly label: string;
  readonly valueText: string;
  readonly unit: string;
  readonly badge: Badge;
  readonly badgeModifier?: string;
  readonly distributionText: string;
  readonly source?: Source;
}

/** OAT sensitivity item matching `pvp/verdict.py` `CombatSensitivityItem`. */
export interface CombatSensitivityItem {
  readonly key: string;
  readonly label: string;
  readonly deltaSpanPct: number;
  readonly flipsAdvantage: boolean;
  readonly summaryText: string;
  readonly badge: "sim";
}

/** Formatted 95% Wilson CI row for one combat outcome category. */
export interface CombatWilsonRate {
  readonly key: "p1" | "p2" | "draw";
  readonly label: string;
  readonly count: number;
  readonly denominator: number;
  readonly rate: number | null;
  readonly ciLow: number | null;
  readonly ciHigh: number | null;
  readonly percentText: string;
  readonly ciBracketText: string;
  readonly formatted: string;
  readonly ciLeftPercent: number;
  readonly ciWidthPercent: number;
  readonly pointPercent: number;
  readonly badge: "sim";
}

/** Formatted 95% Tango difference CI (`p1_win_rate - p2_win_rate`). */
export interface CombatTangoDifference {
  readonly diff: number;
  readonly ciLow: number;
  readonly ciHigh: number;
  readonly advantage: CombatAdvantage;
  readonly advantageLabel: string;
  readonly formatted: string;
  readonly ciLeftPercent: number;
  readonly ciWidthPercent: number;
  readonly pointPercent: number;
  readonly badge: "sim";
}

/** Single-match summary (`n = 1` or manual piloting; NEVER statistical). */
export interface CombatSingleMatchInput {
  readonly matchId: string;
  readonly outcome: CombatMatchOutcomeKind;
  readonly terminationLabel: string;
  readonly durationSimulatedS: number;
  readonly p1ControlMode: CombatControlMode;
  readonly p2ControlMode: CombatControlMode;
  readonly p1BrokenJoints: number;
  readonly p2BrokenJoints: number;
  readonly seed?: number | null;
  readonly replayHash?: string;
  readonly trajectoryHash?: string | null;
}

/** Multi-run scheduled Monte Carlo verdict input (`pvp/verdict.py` `CombatVerdict`). */
export interface CombatVerdictStatsInput {
  readonly p1ControlMode: CombatControlMode;
  readonly p2ControlMode: CombatControlMode;
  readonly nRuns: number;
  readonly p1Wins: number;
  readonly p2Wins: number;
  readonly draws: number;
  readonly invalidRuns?: number;
  /** Optional precomputed Tango CI bounds from server; if omitted, computed via exact Tango (1998). */
  readonly diffCiLow?: number;
  readonly diffCiHigh?: number;
  readonly seed?: number | null;
  readonly elapsedS?: number | null;
  readonly rulesHash?: string;
  readonly assumptionsHash?: string;
  readonly dominantFlipAssumption?: string | null;
  readonly sensitivity?: readonly CombatSensitivityItem[];
}

export interface CombatRunningInput {
  readonly completedRuns: number;
  readonly totalRuns: number;
  readonly elapsedS: number;
  readonly seed?: number | null;
}

export interface CombatInvalidationInput {
  readonly reasonKo: string;
  readonly previousSummary?: string;
}

export interface CombatErrorInput {
  readonly code: string;
  readonly messageKo: string;
}

/** Badge inspection event emitted when a user clicks an evidence or V5 value badge. */
export interface CombatBadgeInspectionTarget {
  readonly kind: "evidence" | "value";
  readonly badge?: Badge;
  readonly label: string;
  readonly valueText?: string;
  readonly detailKo: string;
  readonly source?: Source;
}

/** Unified input accepted by `buildCombatResultCardViewModel` and `CombatResultCard`. */
export interface CombatResultCardInput {
  readonly phase: CombatResultCardPhase;
  readonly planet?: PlanetId;
  readonly p1Name?: string;
  readonly p2Name?: string;
  readonly setup?: {
    readonly p1: CombatSideSetup;
    readonly p2: CombatSideSetup;
    readonly budget: CombatResourceBudget;
    readonly victory: CombatVictoryConfig;
  };
  readonly singleMatch?: CombatSingleMatchInput;
  readonly verdict?: CombatVerdictStatsInput;
  readonly running?: CombatRunningInput;
  readonly invalidation?: CombatInvalidationInput;
  readonly error?: CombatErrorInput;
  readonly damageEvents?: readonly CombatDamageEvent[];
  readonly gameRuleLabels?: readonly CombatGameRuleLabel[];
  readonly assumptions?: readonly CombatAssumptionRow[];
  readonly extraOutOfModel?: readonly CombatOutOfModelItem[];
  readonly platform?: PlatformTag;
}

/** Normalized, invariant-checked view model for SC-13 `CombatResultCard`. */
export interface CombatResultCardViewModel {
  readonly phase: CombatResultCardPhase;
  readonly bannerText: typeof COMBAT_GAME_PHYSICS_BANNER;
  readonly bannerLocked: true;
  readonly planet: PlanetId | null;
  readonly planetLabelKo: string | null;
  readonly p1Name: string;
  readonly p2Name: string;
  readonly evidenceLevel: "L1" | "L2" | "none";
  readonly evidenceTone: "l1" | "l2" | "none";
  readonly evidenceStrengthBars: 0 | 2 | 3;
  readonly isStatisticalVerdict: boolean;
  readonly isUndetermined: boolean;
  readonly headline: string;
  readonly statusLabel: string;
  readonly subcopy: string;
  readonly singleMatch: CombatSingleMatchInput | null;
  readonly singleRunForcedReason: string | null;
  readonly nRuns: number | null;
  readonly validRuns: number | null;
  readonly invalidRuns: number | null;
  readonly p1Rate: CombatWilsonRate | null;
  readonly p2Rate: CombatWilsonRate | null;
  readonly drawRate: CombatWilsonRate | null;
  readonly difference: CombatTangoDifference | null;
  readonly sensitivity: readonly CombatSensitivityItem[];
  readonly dominantFlipAssumption: string | null;
  readonly setup: CombatResultCardInput["setup"] | null;
  readonly budgetViolations: readonly CombatBudgetViolation[];
  readonly executionBlockedByBudget: boolean;
  readonly damageEvents: readonly CombatDamageEvent[];
  readonly gameRuleLabels: readonly CombatGameRuleLabel[];
  readonly assumptions: readonly CombatAssumptionRow[];
  readonly outOfModelItems: readonly CombatOutOfModelItem[];
  readonly platformSummary: PlatformTagSummary | null;
  readonly running: CombatRunningInput | null;
  readonly invalidation: CombatInvalidationInput | null;
  readonly error: CombatErrorInput | null;
  readonly seed: number | null;
  readonly elapsedS: number | null;
  readonly replayHash: string | null;
  readonly rulesHash: string | null;
  readonly l3Notice: typeof COMBAT_RESULT_COPY.l3Notice;
  readonly showRejudgeButton: boolean;
  readonly rejudgeVariant: "ghost" | "secondary";
}

// ---------------------------------------------------------------------------
// 3. Pure math helpers: 95% Tango (1998) paired trinomial score CI & rules
// ---------------------------------------------------------------------------

function tangoQMle(w1: number, w2: number, draws: number, delta: number): number {
  const qMin = Math.max(0, -delta);
  const qMax = 0.5 * (1 - delta);
  if (qMax <= qMin + 1e-15) return qMin;
  if (draws === 0) return qMax;
  if (w1 === 0 && w2 === 0) return qMin;
  if (w2 === 0 && delta >= 0) {
    const q = (w1 * (1 - delta) - 2 * draws * delta) / (2 * (w1 + draws));
    return Math.max(qMin, Math.min(qMax, q));
  }
  if (w1 === 0 && delta <= 0) {
    const q = (w2 * (1 - delta)) / (2 * (w2 + draws));
    return Math.max(qMin, Math.min(qMax, q));
  }

  const n = w1 + w2 + draws;
  const a = 2 * n;
  const b = -(w1 + w2) * (1 - delta) + 2 * (w2 + draws) * delta;
  const c = -w2 * delta * (1 - delta);
  const disc = Math.max(0, b * b - 4 * a * c);
  const sqrtDisc = Math.sqrt(disc);
  const r1 = (-b + sqrtDisc) / (2 * a);
  const r2 = (-b - sqrtDisc) / (2 * a);
  const inside = [r1, r2].filter((r) => r >= qMin - 1e-12 && r <= qMax + 1e-12);
  if (inside.length === 1 && inside[0] !== undefined) {
    return Math.max(qMin, Math.min(qMax, inside[0]));
  }

  const loglik = (q: number): number => {
    let total = 0;
    if (w1 > 0) total += w1 * Math.log(Math.max(1e-300, q + delta));
    if (w2 > 0) total += w2 * Math.log(Math.max(1e-300, q));
    if (draws > 0) total += draws * Math.log(Math.max(1e-300, 1 - 2 * q - delta));
    return total;
  };

  const candidates = [
    qMin,
    qMax,
    Math.max(qMin, Math.min(qMax, r1)),
    Math.max(qMin, Math.min(qMax, r2)),
  ];
  let best = candidates[0] ?? qMin;
  let bestVal = loglik(best);
  for (let i = 1; i < candidates.length; i += 1) {
    const cand = candidates[i]!;
    const val = loglik(cand);
    if (val > bestVal) {
      best = cand;
      bestVal = val;
    }
  }
  return best;
}

function tangoScore(w1: number, w2: number, draws: number, delta: number): number {
  const n = w1 + w2 + draws;
  const q = tangoQMle(w1, w2, draws, delta);
  const variance = Math.max(0, 2 * q + delta * (1 - delta));
  const num = w1 - w2 - n * delta;
  if (variance <= 0) {
    if (Math.abs(num) <= 1e-15) return 0;
    return num > 0 ? Number.POSITIVE_INFINITY : Number.NEGATIVE_INFINITY;
  }
  return num / Math.sqrt(n * variance);
}

/**
 * Exact 95% Tango (1998) paired trinomial score CI for `p1_win_rate - p2_win_rate`
 * over `n = p1Wins + p2Wins + draws`.
 *
 * Exact TypeScript mirror of `packages/engine/src/kinetra_engine/pvp/verdict.py` `win_rate_diff_ci`.
 */
export function computeTangoDiffCi(
  p1Wins: number,
  p2Wins: number,
  draws: number,
  z: number = WILSON_Z_95,
): { readonly diff: number; readonly low: number; readonly high: number } {
  if (
    !Number.isInteger(p1Wins) ||
    !Number.isInteger(p2Wins) ||
    !Number.isInteger(draws) ||
    p1Wins < 0 ||
    p2Wins < 0 ||
    draws < 0
  ) {
    throw new RangeError(`computeTangoDiffCi requires non-negative integers, got (${p1Wins}, ${p2Wins}, ${draws})`);
  }
  const n = p1Wins + p2Wins + draws;
  if (n < 1) {
    throw new RangeError("computeTangoDiffCi requires at least 1 valid match");
  }
  if (!Number.isFinite(z) || z <= 0) {
    throw new RangeError(`computeTangoDiffCi requires finite z > 0, got ${z}`);
  }

  const diff = (p1Wins - p2Wins) / n;

  let lo: number;
  if (diff <= -1) {
    lo = -1;
  } else if (tangoScore(p1Wins, p2Wins, draws, -1) <= z) {
    lo = -1;
  } else {
    let a = -1;
    let b = diff;
    for (let i = 0; i < 80; i += 1) {
      const mid = 0.5 * (a + b);
      if (tangoScore(p1Wins, p2Wins, draws, mid) > z) a = mid;
      else b = mid;
    }
    lo = 0.5 * (a + b);
  }

  let hi: number;
  if (diff >= 1) {
    hi = 1;
  } else if (tangoScore(p1Wins, p2Wins, draws, 1) >= -z) {
    hi = 1;
  } else {
    let a = diff;
    let b = 1;
    for (let i = 0; i < 80; i += 1) {
      const mid = 0.5 * (a + b);
      if (tangoScore(p1Wins, p2Wins, draws, mid) < -z) b = mid;
      else a = mid;
    }
    hi = 0.5 * (a + b);
  }

  return {
    diff,
    low: Math.max(-1, Math.min(diff, lo)),
    high: Math.min(1, Math.max(diff, hi)),
  };
}

/** Classify advantage strictly from 95% Tango difference CI (`0` inside CI => `"none"`). */
export function classifyCombatAdvantage(ciLow: number, ciHigh: number): CombatAdvantage {
  if (ciLow > 0) return "p1";
  if (ciHigh < 0) return "p2";
  return "none";
}

/** Format signed percentage-point value (e.g., `"+38.0%p"`, `"-12.5%p"`, `"+0.0%p"`). */
export function formatSignedPercentPoints(value: number): string {
  const pct = value * 100;
  const sign = pct >= 0 ? "+" : "";
  return `${sign}${pct.toFixed(1)}%p`;
}

/** Evaluate per-side resource budget violations against `CombatResourceBudget` (CB-06a / SC-13 S4). */
export function evaluateCombatBudgetViolations(
  p1: CombatSideSetup,
  p2: CombatSideSetup,
  budget: CombatResourceBudget,
  minBreakableJoints = 1,
): readonly CombatBudgetViolation[] {
  const violations: CombatBudgetViolation[] = [];
  for (const side of [p1, p2]) {
    if (side.totalMassKg > budget.maxMassKg) {
      violations.push({
        side: side.slot,
        sideName: side.displayName,
        metric: "mass",
        label: "총질량",
        actualText: `${side.totalMassKg.toFixed(1)} kg`,
        limitText: `${budget.maxMassKg.toFixed(1)} kg`,
        reasonKo: `${side.displayName} 총질량(${side.totalMassKg.toFixed(1)} kg)이 예산 상한(${budget.maxMassKg.toFixed(1)} kg)을 초과했습니다`,
      });
    }
    if (side.totalEnergyJ > budget.maxEnergyJ) {
      violations.push({
        side: side.slot,
        sideName: side.displayName,
        metric: "energy",
        label: "저장·선언 에너지",
        actualText: `${Math.round(side.totalEnergyJ)} J`,
        limitText: `${Math.round(budget.maxEnergyJ)} J`,
        reasonKo: `${side.displayName} 에너지(${Math.round(side.totalEnergyJ)} J)가 예산 상한(${Math.round(budget.maxEnergyJ)} J)을 초과했습니다`,
      });
    }
    if (side.ammoCount > budget.maxAmmo) {
      violations.push({
        side: side.slot,
        sideName: side.displayName,
        metric: "ammo",
        label: "투사체 수",
        actualText: `${side.ammoCount} 개`,
        limitText: `${budget.maxAmmo} 개`,
        reasonKo: `${side.displayName} 투사체 수(${side.ammoCount} 개)가 예산 상한(${budget.maxAmmo} 개)을 초과했습니다`,
      });
    }
    if (side.heatLoadJ !== undefined && side.heatLoadJ > budget.maxHeatJ) {
      violations.push({
        side: side.slot,
        sideName: side.displayName,
        metric: "heat",
        label: "단순화 열 예산",
        actualText: `${Math.round(side.heatLoadJ)} J`,
        limitText: `${Math.round(budget.maxHeatJ)} J`,
        reasonKo: `${side.displayName} 누적 열(${Math.round(side.heatLoadJ)} J)이 열 예산(${Math.round(budget.maxHeatJ)} J)을 초과했습니다`,
      });
    }
    if (side.breakableJointCount < minBreakableJoints) {
      violations.push({
        side: side.slot,
        sideName: side.displayName,
        metric: "breakable_joints",
        label: "파단 가능 결합",
        actualText: `${side.breakableJointCount} 개`,
        limitText: `최소 ${minBreakableJoints} 개`,
        reasonKo: `${side.displayName}에 파단 가능한 결합이 부족합니다 (최소 ${minBreakableJoints}개 필요)`,
      });
    }
  }
  return violations;
}

/** Default game-rule / approximation labels displayed in SC-13 S7. */
export const DEFAULT_COMBAT_GAME_RULE_LABELS: readonly CombatGameRuleLabel[] = [
  {
    id: "armor-break",
    label: COMBAT_RESULT_COPY.armorRuleLabel,
    detail: "임계 하중 [N] = 재료 강도 [Pa] × 단면적 [m²] 비교 규칙입니다.",
    badge: "default",
  },
  {
    id: "detection-rule",
    label: COMBAT_RESULT_COPY.detectionRuleLabel,
    detail: "거리·시야각·지형 가림의 기하 규칙이며 자동 추적·유도·자동 조준에 쓰이지 않습니다.",
    badge: "default",
  },
  {
    id: "lumped-drag",
    label: COMBAT_RESULT_COPY.ballisticsRuleLabel,
    detail: "운동에너지 투사체는 발사 뒤 중력과 집중 항력만 받습니다.",
    badge: "default",
  },
  {
    id: "simplified-break",
    label: COMBAT_RESULT_COPY.damageModelLabel,
    detail: "충돌 하중은 고정 물리 시간 창으로 평균한 구속력으로 계산합니다.",
    badge: "default",
  },
] as const;

const TIMEOUT_POLICY_LABELS: Readonly<Record<CombatTimeoutPolicy, string>> = {
  draw: "무승부 (기본)",
  fewer_breaks: "파단 적음 승",
  higher_intact_ratio: "생존율 높음 승",
  more_breaks_inflicted: "타격 많음 승",
};

function buildWilsonRateRow(
  key: "p1" | "p2" | "draw",
  label: string,
  count: number,
  denominator: number,
): CombatWilsonRate {
  if (denominator === 0) {
    return {
      key,
      label,
      count: 0,
      denominator: 0,
      rate: null,
      ciLow: null,
      ciHigh: null,
      percentText: COMBAT_ADVANTAGE_LABELS.undetermined,
      ciBracketText: "—",
      formatted: `${label}: ${COMBAT_ADVANTAGE_LABELS.undetermined}`,
      ciLeftPercent: 0,
      ciWidthPercent: 0,
      pointPercent: 0,
      badge: "sim",
    };
  }
  const { p, low, high } = computeWilsonCi(count, denominator);
  const percentText = formatProbabilityPercent(p);
  const ciBracketText = formatCiBracket(low, high);
  const loPct = low * 100;
  const hiPct = high * 100;
  const pPct = p * 100;
  return {
    key,
    label,
    count,
    denominator,
    rate: p,
    ciLow: low,
    ciHigh: high,
    percentText,
    ciBracketText,
    formatted: `${label} ${percentText} [95% Wilson CI ${ciBracketText}] (${count}/${denominator}, 시뮬)`,
    ciLeftPercent: Number(loPct.toFixed(2)),
    ciWidthPercent: Number(Math.max(0, hiPct - loPct).toFixed(2)),
    pointPercent: Number(pPct.toFixed(2)),
    badge: "sim",
  };
}

function formatSingleMatchHeadline(
  outcome: CombatMatchOutcomeKind,
  p1Name: string,
  p2Name: string,
): string {
  switch (outcome) {
    case "p1_win":
      return `${p1Name} 승리 (1회 실행)`;
    case "p2_win":
      return `${p2Name} 승리 (1회 실행)`;
    case "draw":
      return "무승부 (1회 실행)";
    case "invalid":
      return "시뮬레이션 오류 · 판정 불가 (1회 실행)";
  }
}

/**
 * Audit rendered SC-13 card text against safety-line & V1 honesty invariants.
 * Returns violation strings (empty array = clean).
 */
export function auditCombatResultCardText(
  text: string,
  context: {
    readonly phase: CombatResultCardPhase;
    readonly isStatisticalVerdict?: boolean;
    readonly isUndetermined?: boolean;
  },
): readonly string[] {
  const violations: string[] = [];

  if (!text.includes(COMBAT_GAME_PHYSICS_BANNER)) {
    violations.push(`Missing mandatory safety banner: "${COMBAT_GAME_PHYSICS_BANNER}"`);
  }

  for (const phrase of FORBIDDEN_COMBAT_UI_PHRASES) {
    if (text.toLowerCase().includes(phrase.toLowerCase())) {
      violations.push(`Forbidden safety/V1 phrase present: "${phrase}"`);
    }
  }

  if (!text.includes("실물 검증 없음")) {
    violations.push('Missing L3 honesty notice: "실물 검증 없음"');
  }

  if (context.phase === "single_match") {
    if (!text.includes(COMBAT_SINGLE_RUN_LABEL)) {
      violations.push(`Single-match card must include "${COMBAT_SINGLE_RUN_LABEL}"`);
    }
    if (text.includes("95% Wilson") || text.includes("95% Tango")) {
      violations.push("Single-match card must NEVER display statistical Wilson/Tango CIs");
    }
  }

  if (context.phase === "verdict" && context.isStatisticalVerdict) {
    if (context.isUndetermined) {
      if (!text.includes(COMBAT_ADVANTAGE_LABELS.undetermined)) {
        violations.push(`Zero valid runs must display "${COMBAT_ADVANTAGE_LABELS.undetermined}"`);
      }
    } else {
      if (!text.includes("95% Wilson CI")) {
        violations.push("Statistical combat verdict must display 95% Wilson CI");
      }
      if (!text.includes("95% Tango CI")) {
        violations.push("Statistical combat verdict must display 95% Tango CI");
      }
    }
  }

  return violations;
}

/**
 * Build a normalized, invariant-checked `CombatResultCardViewModel` for SC-13.
 *
 * V1 enforcement:
 * - If `phase === "verdict"` receives `nRuns < 2` OR either side uses `controlMode === "manual"`,
 *   it automatically demotes to `"single_match"` (L1 `"1회 실행. 판정이 아닙니다"`) with zero
 *   statistical rates/CIs so a caller can never accidentally render a manual or 1-run match as L2.
 */
export function buildCombatResultCardViewModel(
  input: CombatResultCardInput,
): CombatResultCardViewModel {
  const p1Name = input.p1Name ?? input.setup?.p1.displayName ?? "진영 A (p1)";
  const p2Name = input.p2Name ?? input.setup?.p2.displayName ?? "진영 B (p2)";
  const planet = input.planet ?? null;
  const planetLabelKo = planet ? PLANET_LABELS[planet] : null;

  const damageEvents = [...(input.damageEvents ?? [])].sort((a, b) => a.tick - b.tick);
  const gameRuleLabels = input.gameRuleLabels ?? DEFAULT_COMBAT_GAME_RULE_LABELS;
  const assumptions = input.assumptions ?? [];
  const outOfModelItems: readonly CombatOutOfModelItem[] = [
    ...COMBAT_CORE_OUT_OF_MODEL_ITEMS,
    ...(input.extraOutOfModel ?? []),
  ];
  const platformSummary = input.platform ? summarizePlatformTag(input.platform) : null;

  const budgetViolations = input.setup
    ? evaluateCombatBudgetViolations(input.setup.p1, input.setup.p2, input.setup.budget)
    : [];

  // V1 hard guard: manual control or n < 2 is NEVER an L2 statistical verdict.
  let effectivePhase: CombatResultCardPhase = input.phase;
  let singleRunForcedReason: string | null = null;
  if (input.phase === "verdict" && input.verdict) {
    const hasManual =
      input.verdict.p1ControlMode === "manual" || input.verdict.p2ControlMode === "manual";
    if (hasManual) {
      effectivePhase = "single_match";
      singleRunForcedReason =
        "수동 조종이 포함된 대결은 통계적 승률 판정(L2)을 내지 않고 1회 실행(L1)으로만 표시합니다.";
    } else if (input.verdict.nRuns < MIN_COMBAT_VERDICT_RUNS) {
      effectivePhase = "single_match";
      singleRunForcedReason = `표본 수 n=${input.verdict.nRuns}은 1회 실행(L1)이며 통계적 승률 판정(n ≥ ${MIN_COMBAT_VERDICT_RUNS})이 아닙니다.`;
    }
  }

  if (effectivePhase === "verdict") {
    const v = input.verdict;
    if (!v) {
      throw new Error('CombatResultCardInput with phase="verdict" requires `verdict`');
    }
    const invalidRuns = v.invalidRuns ?? 0;
    const validRuns = v.p1Wins + v.p2Wins + v.draws;
    if (validRuns + invalidRuns !== v.nRuns) {
      throw new RangeError(
        `Combat run counts must sum to nRuns: ${v.p1Wins} + ${v.p2Wins} + ${v.draws} + ${invalidRuns} !== ${v.nRuns}`,
      );
    }

    if (validRuns === 0) {
      return {
        phase: "verdict",
        bannerText: COMBAT_GAME_PHYSICS_BANNER,
        bannerLocked: true,
        planet,
        planetLabelKo,
        p1Name,
        p2Name,
        evidenceLevel: "none",
        evidenceTone: "none",
        evidenceStrengthBars: 0,
        isStatisticalVerdict: true,
        isUndetermined: true,
        headline: `대결 판정: ${COMBAT_ADVANTAGE_LABELS.undetermined}`,
        statusLabel: COMBAT_ADVANTAGE_LABELS.undetermined,
        subcopy: `${COMBAT_RESULT_COPY.undeterminedReason} (n = ${v.nRuns}, 유효 0, 무효 ${invalidRuns})`,
        singleMatch: null,
        singleRunForcedReason: null,
        nRuns: v.nRuns,
        validRuns: 0,
        invalidRuns,
        p1Rate: buildWilsonRateRow("p1", `${p1Name} 승률`, 0, 0),
        p2Rate: buildWilsonRateRow("p2", `${p2Name} 승률`, 0, 0),
        drawRate: buildWilsonRateRow("draw", "무승부율", 0, 0),
        difference: null,
        sensitivity: [],
        dominantFlipAssumption: null,
        setup: input.setup ?? null,
        budgetViolations,
        executionBlockedByBudget: budgetViolations.length > 0,
        damageEvents,
        gameRuleLabels,
        assumptions,
        outOfModelItems,
        platformSummary,
        running: null,
        invalidation: null,
        error: null,
        seed: v.seed ?? null,
        elapsedS: v.elapsedS ?? null,
        replayHash: null,
        rulesHash: v.rulesHash ?? null,
        l3Notice: COMBAT_RESULT_COPY.l3Notice,
        showRejudgeButton: true,
        rejudgeVariant: "ghost",
      };
    }

    const p1Rate = buildWilsonRateRow("p1", `${p1Name} 승률`, v.p1Wins, validRuns);
    const p2Rate = buildWilsonRateRow("p2", `${p2Name} 승률`, v.p2Wins, validRuns);
    const drawRate = buildWilsonRateRow("draw", "무승부율", v.draws, validRuns);

    const computedTango = computeTangoDiffCi(v.p1Wins, v.p2Wins, v.draws);
    const diff = computedTango.diff;
    const diffCiLow = v.diffCiLow ?? computedTango.low;
    const diffCiHigh = v.diffCiHigh ?? computedTango.high;
    const advantage = classifyCombatAdvantage(diffCiLow, diffCiHigh);
    const advantageLabel = COMBAT_ADVANTAGE_LABELS[advantage];

    // Map [-1, +1] diff axis to [0%, 100%] bar geometry (0%p sits at 50%).
    const mapDiffToPct = (d: number): number => Number((((d + 1) / 2) * 100).toFixed(2));
    const ciLeftPercent = mapDiffToPct(diffCiLow);
    const ciRightPercent = mapDiffToPct(diffCiHigh);
    const difference: CombatTangoDifference = {
      diff,
      ciLow: diffCiLow,
      ciHigh: diffCiHigh,
      advantage,
      advantageLabel,
      formatted:
        `승률 차이(A-B) ${formatSignedPercentPoints(diff)} ` +
        `[95% Tango CI ${formatSignedPercentPoints(diffCiLow)} ~ ${formatSignedPercentPoints(diffCiHigh)}] → ${advantageLabel}`,
      ciLeftPercent,
      ciWidthPercent: Number(Math.max(0, ciRightPercent - ciLeftPercent).toFixed(2)),
      pointPercent: mapDiffToPct(diff),
      badge: "sim",
    };

    const sampleSummary =
      invalidRuns > 0
        ? `n = ${v.nRuns} (유효 ${validRuns}, 무효 ${invalidRuns})`
        : `n = ${v.nRuns} (유효 ${validRuns})`;

    return {
      phase: "verdict",
      bannerText: COMBAT_GAME_PHYSICS_BANNER,
      bannerLocked: true,
      planet,
      planetLabelKo,
      p1Name,
      p2Name,
      evidenceLevel: "L2",
      evidenceTone: "l2",
      evidenceStrengthBars: 3,
      isStatisticalVerdict: true,
      isUndetermined: false,
      headline: `대결 판정 · ${advantageLabel}`,
      statusLabel: advantageLabel,
      subcopy: `양측 저장된 스케줄 몬테카를로 · ${sampleSummary}`,
      singleMatch: null,
      singleRunForcedReason: null,
      nRuns: v.nRuns,
      validRuns,
      invalidRuns,
      p1Rate,
      p2Rate,
      drawRate,
      difference,
      sensitivity: v.sensitivity ?? [],
      dominantFlipAssumption: v.dominantFlipAssumption ?? null,
      setup: input.setup ?? null,
      budgetViolations,
      executionBlockedByBudget: budgetViolations.length > 0,
      damageEvents,
      gameRuleLabels,
      assumptions,
      outOfModelItems,
      platformSummary,
      running: null,
      invalidation: null,
      error: null,
      seed: v.seed ?? null,
      elapsedS: v.elapsedS ?? null,
      replayHash: null,
      rulesHash: v.rulesHash ?? null,
      l3Notice: COMBAT_RESULT_COPY.l3Notice,
      showRejudgeButton: true,
      rejudgeVariant: "ghost",
    };
  }

  if (effectivePhase === "single_match") {
    const sm: CombatSingleMatchInput = input.singleMatch ?? {
      matchId: "single-match",
      outcome:
        input.verdict && input.verdict.p1Wins > input.verdict.p2Wins
          ? "p1_win"
          : input.verdict && input.verdict.p2Wins > input.verdict.p1Wins
            ? "p2_win"
            : "draw",
      terminationLabel: "1회 실행 종료",
      durationSimulatedS: input.verdict?.elapsedS ?? 0,
      p1ControlMode: input.verdict?.p1ControlMode ?? "manual",
      p2ControlMode: input.verdict?.p2ControlMode ?? "schedule",
      p1BrokenJoints: 0,
      p2BrokenJoints: 0,
      seed: input.verdict?.seed ?? null,
    };
    return {
      phase: "single_match",
      bannerText: COMBAT_GAME_PHYSICS_BANNER,
      bannerLocked: true,
      planet,
      planetLabelKo,
      p1Name,
      p2Name,
      evidenceLevel: "L1",
      evidenceTone: "l1",
      evidenceStrengthBars: 2,
      isStatisticalVerdict: false,
      isUndetermined: sm.outcome === "invalid",
      headline: formatSingleMatchHeadline(sm.outcome, p1Name, p2Name),
      statusLabel: COMBAT_SINGLE_RUN_LABEL,
      subcopy: `${COMBAT_PLAY_PHYSICS_LABEL} · ${sm.terminationLabel}`,
      singleMatch: sm,
      singleRunForcedReason,
      nRuns: 1,
      validRuns: sm.outcome === "invalid" ? 0 : 1,
      invalidRuns: sm.outcome === "invalid" ? 1 : 0,
      p1Rate: null,
      p2Rate: null,
      drawRate: null,
      difference: null,
      sensitivity: [],
      dominantFlipAssumption: null,
      setup: input.setup ?? null,
      budgetViolations,
      executionBlockedByBudget: budgetViolations.length > 0,
      damageEvents,
      gameRuleLabels,
      assumptions,
      outOfModelItems,
      platformSummary,
      running: null,
      invalidation: null,
      error: null,
      seed: sm.seed ?? null,
      elapsedS: sm.durationSimulatedS,
      replayHash: sm.replayHash ?? null,
      rulesHash: null,
      l3Notice: COMBAT_RESULT_COPY.l3Notice,
      showRejudgeButton: false,
      rejudgeVariant: "ghost",
    };
  }

  if (effectivePhase === "setup") {
    const blocked = budgetViolations.length > 0;
    return {
      phase: "setup",
      bannerText: COMBAT_GAME_PHYSICS_BANNER,
      bannerLocked: true,
      planet,
      planetLabelKo,
      p1Name,
      p2Name,
      evidenceLevel: "none",
      evidenceTone: "none",
      evidenceStrengthBars: 0,
      isStatisticalVerdict: false,
      isUndetermined: false,
      headline: blocked ? `대결 설정 · 예산 초과 ${budgetViolations.length}건` : "대결 설정",
      statusLabel: blocked ? COMBAT_RESULT_COPY.budgetBlockedBadge : "실행 준비됨",
      subcopy: blocked
        ? "자원 예산을 초과한 진영이 있어 대결 실행이 막혀 있습니다."
        : COMBAT_RESULT_COPY.noGuidanceNotice,
      singleMatch: null,
      singleRunForcedReason: null,
      nRuns: null,
      validRuns: null,
      invalidRuns: null,
      p1Rate: null,
      p2Rate: null,
      drawRate: null,
      difference: null,
      sensitivity: [],
      dominantFlipAssumption: null,
      setup: input.setup ?? null,
      budgetViolations,
      executionBlockedByBudget: blocked,
      damageEvents,
      gameRuleLabels,
      assumptions,
      outOfModelItems,
      platformSummary,
      running: null,
      invalidation: null,
      error: null,
      seed: null,
      elapsedS: null,
      replayHash: null,
      rulesHash: null,
      l3Notice: COMBAT_RESULT_COPY.l3Notice,
      showRejudgeButton: false,
      rejudgeVariant: "secondary",
    };
  }

  if (effectivePhase === "running") {
    const run = input.running ?? { completedRuns: 0, totalRuns: MIN_COMBAT_VERDICT_RUNS, elapsedS: 0 };
    return {
      phase: "running",
      bannerText: COMBAT_GAME_PHYSICS_BANNER,
      bannerLocked: true,
      planet,
      planetLabelKo,
      p1Name,
      p2Name,
      evidenceLevel: "none",
      evidenceTone: "none",
      evidenceStrengthBars: 0,
      isStatisticalVerdict: false,
      isUndetermined: false,
      headline: "대결 몬테카를로 계산 중",
      statusLabel: COMBAT_RESULT_COPY.runningBadge,
      subcopy: "진행 중에는 승률과 우세를 판정 모양으로 보여 주지 않습니다.",
      singleMatch: null,
      singleRunForcedReason: null,
      nRuns: run.totalRuns,
      validRuns: null,
      invalidRuns: null,
      p1Rate: null,
      p2Rate: null,
      drawRate: null,
      difference: null,
      sensitivity: [],
      dominantFlipAssumption: null,
      setup: input.setup ?? null,
      budgetViolations,
      executionBlockedByBudget: budgetViolations.length > 0,
      damageEvents,
      gameRuleLabels,
      assumptions,
      outOfModelItems,
      platformSummary,
      running: run,
      invalidation: null,
      error: null,
      seed: run.seed ?? null,
      elapsedS: run.elapsedS,
      replayHash: null,
      rulesHash: null,
      l3Notice: COMBAT_RESULT_COPY.l3Notice,
      showRejudgeButton: false,
      rejudgeVariant: "ghost",
    };
  }

  if (effectivePhase === "invalid") {
    const inv = input.invalidation ?? {
      reasonKo: "진영 설계, 규칙, 가정 또는 행성이 바뀌어 이전 대결 판정이 무효가 되었습니다.",
    };
    return {
      phase: "invalid",
      bannerText: COMBAT_GAME_PHYSICS_BANNER,
      bannerLocked: true,
      planet,
      planetLabelKo,
      p1Name,
      p2Name,
      evidenceLevel: "none",
      evidenceTone: "none",
      evidenceStrengthBars: 0,
      isStatisticalVerdict: false,
      isUndetermined: false,
      headline: COMBAT_RESULT_COPY.invalidHeading,
      statusLabel: COMBAT_RESULT_COPY.invalidHeading,
      subcopy: inv.reasonKo,
      singleMatch: null,
      singleRunForcedReason: null,
      nRuns: null,
      validRuns: null,
      invalidRuns: null,
      p1Rate: null,
      p2Rate: null,
      drawRate: null,
      difference: null,
      sensitivity: [],
      dominantFlipAssumption: null,
      setup: input.setup ?? null,
      budgetViolations,
      executionBlockedByBudget: budgetViolations.length > 0,
      damageEvents,
      gameRuleLabels,
      assumptions,
      outOfModelItems,
      platformSummary,
      running: null,
      invalidation: inv,
      error: null,
      seed: null,
      elapsedS: null,
      replayHash: null,
      rulesHash: null,
      l3Notice: COMBAT_RESULT_COPY.l3Notice,
      showRejudgeButton: true,
      rejudgeVariant: "secondary",
    };
  }

  // phase === "error"
  const err = input.error ?? {
    code: "COMBAT_ENGINE_ERROR",
    messageKo: "대결 시뮬레이션 엔진이 응답하지 않았습니다.",
  };
  return {
    phase: "error",
    bannerText: COMBAT_GAME_PHYSICS_BANNER,
    bannerLocked: true,
    planet,
    planetLabelKo,
    p1Name,
    p2Name,
    evidenceLevel: "none",
    evidenceTone: "none",
    evidenceStrengthBars: 0,
    isStatisticalVerdict: false,
    isUndetermined: false,
    headline: COMBAT_RESULT_COPY.errorHeading,
    statusLabel: "시스템 오류",
    subcopy: `${err.messageKo} 설계와 대결 규칙은 그대로입니다.`,
    singleMatch: null,
    singleRunForcedReason: null,
    nRuns: null,
    validRuns: null,
    invalidRuns: null,
    p1Rate: null,
    p2Rate: null,
    drawRate: null,
    difference: null,
    sensitivity: [],
    dominantFlipAssumption: null,
    setup: input.setup ?? null,
    budgetViolations,
    executionBlockedByBudget: budgetViolations.length > 0,
    damageEvents,
    gameRuleLabels,
    assumptions,
    outOfModelItems,
    platformSummary,
    running: null,
    invalidation: null,
    error: err,
    seed: null,
    elapsedS: null,
    replayHash: null,
    rulesHash: null,
    l3Notice: COMBAT_RESULT_COPY.l3Notice,
    showRejudgeButton: false,
    rejudgeVariant: "secondary",
  };
}

// ---------------------------------------------------------------------------
// 4. Icons (strictly geometric, zero third-party / military insignia)
// ---------------------------------------------------------------------------

function SafetyBannerIcon(): ReactElement {
  return (
    <svg
      className="kin-combat-safety-banner__icon"
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      aria-hidden="true"
    >
      <circle cx="7" cy="7" r="5.5" />
      <path d="M3.2 10.8L10.8 3.2" />
    </svg>
  );
}

function HitMarkerGlyph({ kind }: { readonly kind: CombatHitMarkerKind }): ReactElement {
  switch (kind) {
    case "first_contact":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <circle cx="6" cy="6" r="4" />
        </svg>
      );
    case "critical_ko_break":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
          <rect x="2" y="2" width="8" height="8" rx="1" />
        </svg>
      );
    case "opponent_contact_break":
    case "structural_break":
      return (
        <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
          <path d="M2.5 2.5l7 7M9.5 2.5l-7 7" />
        </svg>
      );
  }
}

function renderV5Badge(
  badge: Badge,
  opts: {
    readonly controlId: string;
    readonly ariaLabel: string;
    readonly modifier?: string;
    readonly onClick?: () => void;
  },
): ReactElement {
  if (badge === "sim") {
    return (
      <ValueBadge
        kind="sim"
        modifier={opts.modifier}
        aria-label={opts.ariaLabel}
        data-combat-ctl={opts.controlId}
        onClick={opts.onClick}
      />
    );
  }
  return (
    <ValueBadge
      kind={badge}
      modifier={opts.modifier}
      aria-label={opts.ariaLabel}
      data-combat-ctl={opts.controlId}
      onClick={opts.onClick}
    />
  );
}

// ---------------------------------------------------------------------------
// 5. React Component: CombatResultCard (SC-13)
// ---------------------------------------------------------------------------

export interface CombatResultCardProps {
  readonly input: CombatResultCardInput;
  readonly expandedSection?: CombatAccordionSection | null;
  readonly defaultExpandedSection?: CombatAccordionSection | null;
  readonly onExpandedSectionChange?: (section: CombatAccordionSection | null) => void;
  readonly onSelectDamageEvent?: (event: CombatDamageEvent) => void;
  readonly onInspectBadge?: (target: CombatBadgeInspectionTarget) => void;
  readonly onRejudge?: () => void;
  readonly onOpenReplay?: () => void;
  readonly onCancelRun?: () => void;
  readonly onRetryError?: () => void;
  readonly onEditBudget?: () => void;
  readonly className?: string;
}

/**
 * SC-13 Combat Match Setup & Result Card React component (`CB-08a`, issue #334).
 *
 * Guarantees:
 * - Non-removable `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` banner at top of EVERY state.
 * - Strict V1 separation between L1 single-run (`"1회 실행. 판정이 아닙니다"`) and L2 Monte Carlo
 *   verdict (95% Wilson CI + 95% Tango difference CI + `"우세 없음"` / `"판정 불가"`).
 * - H1 `PlatformTag`, V5 `ValueBadge`s, game-rule labels, damage event timeline, and L3 `"실물 검증 없음"`.
 * - Zero `primary` buttons inside the card; zero green/red win-loss colour coding.
 */
export function CombatResultCard({
  input,
  expandedSection,
  defaultExpandedSection = null,
  onExpandedSectionChange,
  onSelectDamageEvent,
  onInspectBadge,
  onRejudge,
  onOpenReplay,
  onCancelRun,
  onRetryError,
  onEditBudget,
  className,
}: CombatResultCardProps): ReactElement {
  const vm = buildCombatResultCardViewModel(input);
  const headingId = useId();
  const [internalOpen, setInternalOpen] = useState<CombatAccordionSection | null>(
    defaultExpandedSection,
  );
  const [sensitivityOpen, setSensitivityOpen] = useState(false);

  const openSection = expandedSection !== undefined ? expandedSection : internalOpen;

  const toggleSection = (section: CombatAccordionSection): void => {
    const next = openSection === section ? null : section;
    if (expandedSection === undefined) {
      setInternalOpen(next);
    }
    onExpandedSectionChange?.(next);
  };

  const accordionOrder: readonly CombatAccordionSection[] = [
    "timeline",
    "rules",
    "assumptions",
    "unseen",
    "execution",
  ];

  const handleAccordionKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    current: CombatAccordionSection,
  ): void => {
    const idx = accordionOrder.indexOf(current);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowDown") nextIdx = (idx + 1) % accordionOrder.length;
    else if (e.key === "ArrowUp") nextIdx = (idx - 1 + accordionOrder.length) % accordionOrder.length;
    if (nextIdx !== null) {
      e.preventDefault();
      const target = e.currentTarget
        .closest("[data-combat-accordions]")
        ?.querySelector<HTMLButtonElement>(
          `[data-combat-accordion-trigger="${accordionOrder[nextIdx]}"]`,
        );
      target?.focus();
    }
  };

  const cardToneClass =
    vm.phase === "invalid"
      ? "kin-combat-card kin-combat-card--invalid"
      : `kin-combat-card kin-combat-card--${vm.evidenceTone}`;

  return (
    <section
      className={["kin-combat-panel", className].filter(Boolean).join(" ")}
      data-combat-card="1"
      data-combat-phase={vm.phase}
      data-combat-evidence={vm.evidenceLevel}
      aria-labelledby={headingId}
    >
      <header className="kin-combat-panel__header">
        <h2 id={headingId} className="kin-combat-panel__title">
          {vm.phase === "setup" ? "대결 설정" : "대결 결과 카드"}
        </h2>
        {vm.planetLabelKo && (
          <span className="kin-combat-panel__planet" data-combat-planet={vm.planet}>
            행성: {vm.planetLabelKo}
          </span>
        )}
      </header>

      {/* Non-removable safety-line banner (CB-07c / combat-safety-line.md): NO close/hide control */}
      <div
        className="kin-combat-safety-banner"
        role="note"
        aria-label="대결 모드 안전선 안내"
        data-combat-safety-banner="1"
        data-locked="true"
        data-disableable="false"
      >
        <SafetyBannerIcon />
        <p className="kin-combat-safety-banner__text">{vm.bannerText}</p>
      </div>

      <div className="kin-combat-panel__body">
        <article className={cardToneClass}>
          <div className="kin-combat-card__top">
            {/* Evidence badge */}
            <div className="kin-combat-card__status-row">
              <button
                type="button"
                className="kin-combat-evidence-btn"
                data-combat-ctl="evidence-badge"
                aria-label={`증거 단계 ${vm.evidenceLevel}: ${vm.statusLabel}`}
                onClick={() =>
                  onInspectBadge?.({
                    kind: "evidence",
                    label: `증거 단계 ${vm.evidenceLevel}`,
                    detailKo: vm.isStatisticalVerdict
                      ? COMBAT_RESULT_COPY.wilsonDisclosure
                      : COMBAT_RESULT_COPY.noStatisticalVerdictReason,
                  })
                }
              >
                {vm.phase === "single_match" ? (
                  <EvidenceLevel level="L1" />
                ) : vm.phase === "invalid" ? (
                  <EvidenceLevel level="none" reason="invalid" />
                ) : (
                  <span className={`kin-combat-evidence-pill kin-combat-evidence-pill--${vm.evidenceTone}`}>
                    <StrengthBarsSvg filledCount={vm.evidenceStrengthBars} />
                    <span className="kin-combat-mono">{vm.evidenceLevel}</span>
                    <span>{vm.isStatisticalVerdict ? "대결 판정" : vm.statusLabel}</span>
                  </span>
                )}
              </button>
            </div>

            <h3 className="kin-combat-card__headline" data-combat-headline="1">
              {vm.headline}
            </h3>
            <p className="kin-combat-card__subcopy">{vm.subcopy}</p>

            {/* Phase: setup (진영 배치, 승리 조건, 예산 초과) */}
            {vm.phase === "setup" && vm.setup && (
              <div className="kin-combat-setup-section" data-combat-setup="1">
                <div className="kin-combat-kv-row">
                  <span className="kin-combat-kv-row__label">
                    {vm.setup.p1.displayName} · {vm.setup.p1.designName}
                  </span>
                  <span className="kin-combat-kv-row__value">
                    {vm.setup.p1.controlMode === "schedule" ? "저장된 스케줄" : "수동 조종 (1회 실행)"}
                  </span>
                </div>
                <div className="kin-combat-kv-row">
                  <span className="kin-combat-kv-row__label">
                    {vm.setup.p2.displayName} · {vm.setup.p2.designName}
                  </span>
                  <span className="kin-combat-kv-row__value">
                    {vm.setup.p2.controlMode === "schedule" ? "저장된 스케줄" : "수동 조종 (1회 실행)"}
                  </span>
                </div>
                <div className="kin-combat-kv-row">
                  <span className="kin-combat-kv-row__label">시작 수평 이격</span>
                  <span className="kin-combat-kv-row__value">
                    {vm.setup.victory.spawnSeparationM.toFixed(1)} m
                    {renderV5Badge(vm.setup.victory.badge, {
                      controlId: "setup-spawn-badge",
                      ariaLabel: `시작 이격 거리 배지: ${VALUE_BADGE_LABELS[vm.setup.victory.badge]}`,
                      onClick: () =>
                        onInspectBadge?.({
                          kind: "value",
                          badge: vm.setup!.victory.badge,
                          label: "시작 수평 이격",
                          valueText: `${vm.setup!.victory.spawnSeparationM.toFixed(1)} m`,
                          detailKo: "두 진영의 시작 시점 AABB 수평 이격 거리입니다.",
                        }),
                    })}
                  </span>
                </div>
                <div className="kin-combat-kv-row">
                  <span className="kin-combat-kv-row__label">승리 · 제한 시간</span>
                  <span className="kin-combat-kv-row__value">
                    {vm.setup.victory.breakLossThreshold === null
                      ? "전 결합 파단"
                      : `파단 ${vm.setup.victory.breakLossThreshold}개 KO`}{" "}
                    · {vm.setup.victory.durationLimitS.toFixed(1)} s ·{" "}
                    {TIMEOUT_POLICY_LABELS[vm.setup.victory.timeoutPolicy]}
                  </span>
                </div>

                {/* Budget summary & violations (S4) */}
                <div
                  className={`kin-combat-budget-row${vm.executionBlockedByBudget ? " kin-combat-budget-row--exceeded" : ""}`}
                  data-combat-budget="1"
                  data-budget-blocked={vm.executionBlockedByBudget ? "true" : "false"}
                >
                  <div className="kin-combat-budget-row__head">
                    <span>자원 예산 상한</span>
                    {renderV5Badge(vm.setup.budget.badge, {
                      controlId: "setup-budget-badge",
                      ariaLabel: `자원 예산 배지: ${VALUE_BADGE_LABELS[vm.setup.budget.badge]}`,
                      onClick: () =>
                        onInspectBadge?.({
                          kind: "value",
                          badge: vm.setup!.budget.badge,
                          label: "자원 예산 상한",
                          valueText: `${vm.setup!.budget.maxMassKg} kg / ${vm.setup!.budget.maxEnergyJ} J`,
                          detailKo: "CB-06a 자원 예산 상한을 넘는 설계는 대결을 시작할 수 없습니다.",
                          source: vm.setup!.budget.source,
                        }),
                    })}
                  </div>
                  <p className="kin-combat-card__notice-text kin-combat-mono">
                    질량 {vm.setup.budget.maxMassKg.toFixed(1)} kg · 에너지{" "}
                    {Math.round(vm.setup.budget.maxEnergyJ)} J · 투사체 {vm.setup.budget.maxAmmo} 개 · 열{" "}
                    {Math.round(vm.setup.budget.maxHeatJ)} J
                  </p>
                  {vm.budgetViolations.length > 0 && (
                    <ul className="kin-combat-list" data-combat-budget-violations="1">
                      {vm.budgetViolations.map((vio) => (
                        <li
                          key={`${vio.side}-${vio.metric}`}
                          className="kin-combat-budget-row__blocker"
                        >
                          ■ {COMBAT_RESULT_COPY.budgetBlockedBadge} · {vio.reasonKo}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>

                <p className="kin-combat-card__notice-text">
                  {COMBAT_RESULT_COPY.gameOnlyExportNotice}
                </p>
              </div>
            )}

            {/* Phase: single_match (L1, NEVER statistical) */}
            {vm.phase === "single_match" && vm.singleMatch && (
              <div
                className="kin-combat-card__notice-box kin-combat-card__notice-box--l1"
                data-combat-single-match="1"
              >
                <p className="kin-combat-card__notice-title">{COMBAT_SINGLE_RUN_LABEL}</p>
                <p className="kin-combat-card__notice-text">
                  {vm.singleRunForcedReason ?? COMBAT_RESULT_COPY.noStatisticalVerdictReason}
                </p>
                <div className="kin-combat-kv-row">
                  <span className="kin-combat-kv-row__label">시뮬 시간</span>
                  <span className="kin-combat-kv-row__value">
                    {vm.singleMatch.durationSimulatedS.toFixed(2)} s
                    {renderV5Badge("sim", {
                      controlId: "single-duration-badge",
                      ariaLabel: "1회 실행 시뮬 시간 배지: 시뮬",
                      onClick: () =>
                        onInspectBadge?.({
                          kind: "value",
                          badge: "sim",
                          label: "1회 실행 시뮬 시간",
                          valueText: `${vm.singleMatch!.durationSimulatedS.toFixed(2)} s`,
                          detailKo: COMBAT_SINGLE_RUN_LABEL,
                        }),
                    })}
                  </span>
                </div>
                <div className="kin-combat-kv-row">
                  <span className="kin-combat-kv-row__label">파단 결합 수 (A / B)</span>
                  <span className="kin-combat-kv-row__value">
                    {vm.singleMatch.p1BrokenJoints} 개 / {vm.singleMatch.p2BrokenJoints} 개
                  </span>
                </div>
              </div>
            )}

            {/* Phase: verdict (L2 Wilson 95% CI + Tango 95% diff CI, or undetermined) */}
            {vm.phase === "verdict" && vm.isUndetermined && (
              <div
                className="kin-combat-card__notice-box kin-combat-card__notice-box--none"
                data-combat-undetermined="1"
              >
                <p className="kin-combat-card__notice-title">
                  {COMBAT_ADVANTAGE_LABELS.undetermined}
                </p>
                <p className="kin-combat-card__notice-text">
                  {COMBAT_RESULT_COPY.undeterminedReason}
                </p>
              </div>
            )}

            {vm.phase === "verdict" &&
              !vm.isUndetermined &&
              vm.p1Rate &&
              vm.p2Rate &&
              vm.drawRate &&
              vm.difference && (
                <>
                  <div className="kin-combat-rates" data-combat-wilson-rates="1">
                    {[vm.p1Rate, vm.p2Rate, vm.drawRate].map((rateRow) => (
                      <div
                        key={rateRow.key}
                        className="kin-combat-rate-row"
                        data-combat-rate={rateRow.key}
                      >
                        <div className="kin-combat-rate-row__head">
                          <span className="kin-combat-rate-row__label">{rateRow.label}</span>
                          <span className="kin-combat-rate-row__value">
                            {rateRow.percentText}{" "}
                            <span>{rateRow.ciBracketText}</span>
                          </span>
                        </div>
                        <div
                          className="kin-combat-ci-track"
                          role="img"
                          aria-label={`${rateRow.label} 95% Wilson CI ${rateRow.ciBracketText}, 점 추정 ${rateRow.percentText}`}
                        >
                          <div
                            className="kin-combat-ci-interval"
                            style={{
                              left: `${rateRow.ciLeftPercent}%`,
                              width: `${rateRow.ciWidthPercent}%`,
                            }}
                          />
                          <div
                            className="kin-combat-ci-point"
                            style={{ left: `${rateRow.pointPercent}%` }}
                          />
                        </div>
                        <div className="kin-combat-rate-row__meta">
                          <span>
                            95% Wilson CI · {rateRow.count}/{rateRow.denominator} 판
                          </span>
                          {rateRow.key === "p1" &&
                            renderV5Badge("sim", {
                              controlId: "verdict-wilson-badge",
                              ariaLabel: "승률 및 95% Wilson 신뢰구간 배지: 시뮬",
                              onClick: () =>
                                onInspectBadge?.({
                                  kind: "value",
                                  badge: "sim",
                                  label: "승률 · 95% Wilson CI",
                                  valueText: `${rateRow.percentText} ${rateRow.ciBracketText}`,
                                  detailKo: COMBAT_RESULT_COPY.wilsonDisclosure,
                                }),
                            })}
                        </div>
                      </div>
                    ))}
                  </div>

                  {/* 95% Tango difference CI block */}
                  <div className="kin-combat-diff-block" data-combat-tango-diff="1">
                    <div className="kin-combat-diff-block__head">
                      <span className="kin-combat-rate-row__label">승률 차이 (A - B)</span>
                      <span
                        className="kin-combat-diff-block__advantage"
                        data-combat-advantage={vm.difference.advantage}
                      >
                        {vm.difference.advantageLabel}
                      </span>
                    </div>
                    <div className="kin-combat-diff-block__value">
                      {formatSignedPercentPoints(vm.difference.diff)}{" "}
                      <span>
                        [95% Tango CI {formatSignedPercentPoints(vm.difference.ciLow)} ~{" "}
                        {formatSignedPercentPoints(vm.difference.ciHigh)}]
                      </span>
                    </div>
                    <div
                      className="kin-combat-ci-track"
                      role="img"
                      aria-label={`승률 차이 95% Tango CI ${formatSignedPercentPoints(vm.difference.ciLow)}에서 ${formatSignedPercentPoints(vm.difference.ciHigh)}, 우세: ${vm.difference.advantageLabel}`}
                    >
                      <div className="kin-combat-ci-zero" aria-hidden="true" />
                      <div
                        className="kin-combat-ci-interval"
                        style={{
                          left: `${vm.difference.ciLeftPercent}%`,
                          width: `${vm.difference.ciWidthPercent}%`,
                        }}
                      />
                      <div
                        className="kin-combat-ci-point"
                        style={{ left: `${vm.difference.pointPercent}%` }}
                      />
                    </div>
                    <div className="kin-combat-diff-block__axis">
                      <span>-100%p</span>
                      <span>0%p</span>
                      <span>+100%p</span>
                    </div>
                    <p className="kin-combat-card__notice-text">
                      {COMBAT_RESULT_COPY.denominatorDisclosure}
                    </p>
                  </div>

                  {/* Sensitivity headline + toggle */}
                  {vm.sensitivity.length > 0 && (
                    <div data-combat-sensitivity="1">
                      <button
                        type="button"
                        className="kin-combat-sensitivity-btn"
                        aria-expanded={sensitivityOpen}
                        data-combat-ctl="sensitivity-toggle"
                        onClick={() => setSensitivityOpen((prev) => !prev)}
                      >
                        <span>
                          민감도 1위: {vm.sensitivity[0]!.label}
                          {vm.sensitivity[0]!.flipsAdvantage ? " · 우세 뒤집힘" : ""}
                        </span>
                        {sensitivityOpen ? <ChevronDownIcon /> : <ChevronRightIcon />}
                      </button>
                      {sensitivityOpen && (
                        <ul className="kin-combat-list">
                          {vm.sensitivity.map((item) => (
                            <li key={item.key} className="kin-combat-kv-row">
                              <span className="kin-combat-kv-row__label">
                                {item.label}
                                {item.flipsAdvantage ? " (우세 뒤집힘)" : ""}
                              </span>
                              <span className="kin-combat-kv-row__value">
                                {item.summaryText}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}
                </>
              )}

            {/* Phase: running */}
            {vm.phase === "running" && vm.running && (
              <div className="kin-combat-card__notice-box" data-combat-running="1">
                <p className="kin-combat-card__notice-title">{COMBAT_RESULT_COPY.runningBadge}</p>
                <div className="kin-combat-progress-track" role="progressbar" aria-valuenow={vm.running.completedRuns} aria-valuemin={0} aria-valuemax={vm.running.totalRuns}>
                  <div
                    className="kin-combat-progress-fill"
                    style={{
                      width: `${Math.min(100, Math.round((vm.running.completedRuns / Math.max(1, vm.running.totalRuns)) * 100))}%`,
                    }}
                  />
                </div>
                <p className="kin-combat-card__notice-text kin-combat-mono">
                  {vm.running.completedRuns} / {vm.running.totalRuns} 판 · 경과{" "}
                  {formatElapsedSeconds(vm.running.elapsedS)}
                </p>
              </div>
            )}

            {/* Phase: invalid */}
            {vm.phase === "invalid" && vm.invalidation && (
              <div
                className="kin-combat-card__notice-box kin-combat-card__notice-box--none"
                data-combat-invalid="1"
              >
                <p className="kin-combat-card__notice-title">
                  {COMBAT_RESULT_COPY.invalidHeading}
                </p>
                <p className="kin-combat-card__notice-text">{vm.invalidation.reasonKo}</p>
                {vm.invalidation.previousSummary && (
                  <p className="kin-combat-previous-demoted">
                    이전 판정 · 무효: {vm.invalidation.previousSummary}
                  </p>
                )}
              </div>
            )}

            {/* Phase: error */}
            {vm.phase === "error" && vm.error && (
              <div
                className="kin-combat-card__notice-box kin-combat-card__notice-box--danger"
                data-combat-error="1"
              >
                <p className="kin-combat-card__notice-title">
                  {COMBAT_RESULT_COPY.errorHeading}
                </p>
                <p className="kin-combat-card__notice-text">{vm.error.messageKo}</p>
                <p className="kin-combat-card__notice-text kin-combat-mono">
                  오류 코드: {vm.error.code}
                </p>
              </div>
            )}
          </div>

          {/* Progressive-disclosure accordions (one open at a time) */}
          <div className="kin-combat-accordions" data-combat-accordions="1">
            {/* 1. Damage event timeline */}
            <div className="kin-combat-accordion">
              <button
                type="button"
                className="kin-combat-accordion__trigger"
                aria-expanded={openSection === "timeline"}
                data-combat-accordion-trigger="timeline"
                onClick={() => toggleSection("timeline")}
                onKeyDown={(e) => handleAccordionKeyDown(e, "timeline")}
              >
                <span className="kin-combat-accordion__left">
                  {openSection === "timeline" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>피해 이벤트 타임라인</span>
                </span>
                <span className="kin-combat-accordion__count">{vm.damageEvents.length}건</span>
              </button>
              {openSection === "timeline" && (
                <div className="kin-combat-accordion__body" data-combat-section="timeline">
                  {vm.damageEvents.length === 0 ? (
                    <p className="kin-combat-card__notice-text">
                      기록된 충돌·파단 이벤트가 없습니다.
                    </p>
                  ) : (
                    <ul className="kin-combat-list">
                      {vm.damageEvents.map((ev) => (
                        <li key={ev.markerId}>
                          <button
                            type="button"
                            className="kin-combat-event-btn"
                            data-combat-event-id={ev.markerId}
                            onClick={() => onSelectDamageEvent?.(ev)}
                          >
                            <span className="kin-combat-event-btn__head">
                              <span className="kin-combat-accordion__left">
                                <HitMarkerGlyph kind={ev.kind} />
                                <span>{ev.label}</span>
                              </span>
                              <span className="kin-combat-mono">t = {ev.simTimeS.toFixed(3)} s</span>
                            </span>
                            <span className="kin-combat-event-btn__meta">
                              <span>
                                {ev.loadN !== undefined && ev.thresholdN !== undefined
                                  ? `${ev.loadN.toFixed(1)} N / 임계 ${ev.thresholdN.toFixed(1)} N (${(ev.overloadRatio ?? ev.loadN / ev.thresholdN).toFixed(2)}x) · 단순화 모델`
                                  : "최초 접촉 표식 · 단순화 모델"}
                              </span>
                              <span className="kin-combat-mono">tick {ev.tick} · 시뮬</span>
                            </span>
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            {/* 2. Game rule & approximation labels */}
            <div className="kin-combat-accordion">
              <button
                type="button"
                className="kin-combat-accordion__trigger"
                aria-expanded={openSection === "rules"}
                data-combat-accordion-trigger="rules"
                onClick={() => toggleSection("rules")}
                onKeyDown={(e) => handleAccordionKeyDown(e, "rules")}
              >
                <span className="kin-combat-accordion__left">
                  {openSection === "rules" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>게임 규칙 · 모델 라벨</span>
                </span>
                <span className="kin-combat-accordion__count">{vm.gameRuleLabels.length}개</span>
              </button>
              {openSection === "rules" && (
                <div className="kin-combat-accordion__body" data-combat-section="rules">
                  <ul className="kin-combat-list">
                    {vm.gameRuleLabels.map((rule) => (
                      <li key={rule.id} className="kin-combat-rule-item">
                        <div className="kin-combat-rule-item__head">
                          <span>{rule.label}</span>
                          {renderV5Badge(rule.badge, {
                            controlId: `rule-badge-${rule.id}`,
                            ariaLabel: `${rule.label} 배지: ${VALUE_BADGE_LABELS[rule.badge]}`,
                            onClick: () =>
                              onInspectBadge?.({
                                kind: "value",
                                badge: rule.badge,
                                label: rule.label,
                                detailKo: rule.detail,
                                source: rule.source,
                              }),
                          })}
                        </div>
                        <p className="kin-combat-rule-item__detail">{rule.detail}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* 3. Assumption table */}
            <div className="kin-combat-accordion">
              <button
                type="button"
                className="kin-combat-accordion__trigger"
                aria-expanded={openSection === "assumptions"}
                data-combat-accordion-trigger="assumptions"
                onClick={() => toggleSection("assumptions")}
                onKeyDown={(e) => handleAccordionKeyDown(e, "assumptions")}
              >
                <span className="kin-combat-accordion__left">
                  {openSection === "assumptions" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>가정표</span>
                </span>
                <span className="kin-combat-accordion__count">가정 {vm.assumptions.length}개</span>
              </button>
              {openSection === "assumptions" && (
                <div className="kin-combat-accordion__body" data-combat-section="assumptions">
                  {vm.assumptions.length === 0 ? (
                    <p className="kin-combat-card__notice-text">등록된 추가 가정이 없습니다.</p>
                  ) : (
                    <ul className="kin-combat-list">
                      {vm.assumptions.map((row) => (
                        <li key={row.key} className="kin-combat-kv-row">
                          <span className="kin-combat-kv-row__label">
                            {row.label} ({row.distributionText})
                          </span>
                          <span className="kin-combat-kv-row__value">
                            {row.valueText}
                            {row.unit ? ` ${row.unit}` : " –"}
                            {renderV5Badge(row.badge, {
                              controlId: `assumption-badge-${row.key}`,
                              modifier: row.badgeModifier,
                              ariaLabel: `${row.label} 배지: ${VALUE_BADGE_LABELS[row.badge]}`,
                              onClick: () =>
                                onInspectBadge?.({
                                  kind: "value",
                                  badge: row.badge,
                                  label: row.label,
                                  valueText: row.unit ? `${row.valueText} ${row.unit}` : row.valueText,
                                  detailKo: `분포: ${row.distributionText}`,
                                  source: row.source,
                                }),
                            })}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              )}
            </div>

            {/* 4. Out of model exclusions */}
            <div className="kin-combat-accordion">
              <button
                type="button"
                className="kin-combat-accordion__trigger"
                aria-expanded={openSection === "unseen"}
                data-combat-accordion-trigger="unseen"
                onClick={() => toggleSection("unseen")}
                onKeyDown={(e) => handleAccordionKeyDown(e, "unseen")}
              >
                <span className="kin-combat-accordion__left">
                  {openSection === "unseen" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>이 모델이 보지 않는 것</span>
                </span>
                <span className="kin-combat-accordion__count">{vm.outOfModelItems.length}개</span>
              </button>
              {openSection === "unseen" && (
                <div className="kin-combat-accordion__body" data-combat-section="unseen">
                  <ul className="kin-combat-list">
                    {vm.outOfModelItems.map((item) => (
                      <li key={item.code} className="kin-combat-rule-item">
                        <div className="kin-combat-rule-item__head">
                          <span>{item.code}</span>
                        </div>
                        <p className="kin-combat-rule-item__detail">{item.description}</p>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>

            {/* 5. Execution & H1 PlatformTag */}
            <div className="kin-combat-accordion">
              <button
                type="button"
                className="kin-combat-accordion__trigger"
                aria-expanded={openSection === "execution"}
                data-combat-accordion-trigger="execution"
                onClick={() => toggleSection("execution")}
                onKeyDown={(e) => handleAccordionKeyDown(e, "execution")}
              >
                <span className="kin-combat-accordion__left">
                  {openSection === "execution" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>실행 정보 · 플랫폼</span>
                </span>
                <span className="kin-combat-accordion__count">
                  {vm.platformSummary ? vm.platformSummary.shortTag : "플랫폼 미기록"}
                </span>
              </button>
              {openSection === "execution" && (
                <div className="kin-combat-accordion__body" data-combat-section="execution">
                  {vm.platformSummary ? (
                    <div data-combat-platform-tag="1">
                      <div className="kin-combat-kv-row">
                        <span className="kin-combat-kv-row__label">플랫폼 (H1)</span>
                        <span className="kin-combat-kv-row__value">
                          {vm.platformSummary.shortTag}
                        </span>
                      </div>
                      <div className="kin-combat-kv-row">
                        <span className="kin-combat-kv-row__label">런타임 · 커밋</span>
                        <span className="kin-combat-kv-row__value">
                          Py {vm.platformSummary.python} / NumPy {vm.platformSummary.numpy} ·{" "}
                          {vm.platformSummary.coreCommit}
                        </span>
                      </div>
                      <div className="kin-combat-kv-row">
                        <span className="kin-combat-kv-row__label">스텝 · 스레드</span>
                        <span className="kin-combat-kv-row__value">
                          dt {vm.platformSummary.timestepS} s (×{vm.platformSummary.substepsPerTick}) ·{" "}
                          {vm.platformSummary.threadsSummary}
                        </span>
                      </div>
                      <p className="kin-combat-card__notice-text">
                        {COMBAT_RESULT_COPY.platformDisclosure}
                      </p>
                    </div>
                  ) : (
                    <p className="kin-combat-card__notice-text">
                      플랫폼 태그(H1)가 아직 기록되지 않았습니다.
                    </p>
                  )}
                  {vm.seed !== null && (
                    <div className="kin-combat-kv-row">
                      <span className="kin-combat-kv-row__label">시드</span>
                      <span className="kin-combat-kv-row__value">{vm.seed}</span>
                    </div>
                  )}
                  {vm.elapsedS !== null && (
                    <div className="kin-combat-kv-row">
                      <span className="kin-combat-kv-row__label">소요 시간</span>
                      <span className="kin-combat-kv-row__value">
                        {formatElapsedSeconds(vm.elapsedS)}
                      </span>
                    </div>
                  )}
                  {vm.replayHash && (
                    <div className="kin-combat-kv-row">
                      <span className="kin-combat-kv-row__label">리플레이 해시</span>
                      <span className="kin-combat-kv-row__value">{vm.replayHash.slice(0, 19)}…</span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Footer: Always-visible L3 + non-primary actions only */}
          <footer className="kin-combat-card__footer">
            <div className="kin-combat-l3-row" data-combat-l3="1">
              <EvidenceLevel level="L3" />
              <span>(실측 0건)</span>
            </div>

            <div className="kin-combat-actions">
              {vm.phase === "setup" && vm.executionBlockedByBudget && onEditBudget && (
                <button
                  type="button"
                  className="kin-combat-btn kin-combat-btn--secondary"
                  data-combat-ctl="edit-budget"
                  onClick={onEditBudget}
                >
                  예산 조정
                </button>
              )}
              {vm.phase === "running" && onCancelRun && (
                <button
                  type="button"
                  className="kin-combat-btn kin-combat-btn--secondary"
                  data-combat-ctl="cancel-run"
                  onClick={onCancelRun}
                >
                  취소
                </button>
              )}
              {vm.phase === "error" && onRetryError && (
                <button
                  type="button"
                  className="kin-combat-btn kin-combat-btn--secondary"
                  data-combat-ctl="retry-error"
                  onClick={onRetryError}
                >
                  다시 시도
                </button>
              )}
              {(vm.phase === "single_match" || vm.phase === "verdict") && onOpenReplay && (
                <button
                  type="button"
                  className="kin-combat-btn kin-combat-btn--ghost"
                  data-combat-ctl="open-replay"
                  onClick={onOpenReplay}
                >
                  리플레이 보기
                </button>
              )}
              {vm.showRejudgeButton && onRejudge && (
                <button
                  type="button"
                  className={`kin-combat-btn kin-combat-btn--${vm.rejudgeVariant}`}
                  data-combat-ctl="rejudge"
                  onClick={onRejudge}
                >
                  다시 판정
                </button>
              )}
            </div>
          </footer>
        </article>
      </div>
    </section>
  );
}
