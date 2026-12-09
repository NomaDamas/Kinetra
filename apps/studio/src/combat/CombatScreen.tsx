/**
 * SC-13 Interactive Combat Match Setup & Result Screen (`CombatScreen` + `CombatScreenController`,
 * CB-08b, issue #335).
 *
 * Authority:
 * - Issue #335 `[CB-08b] 대결 설정·결과 화면 구현` (G4, V1, V4)
 * - `design/briefs/sc-13.md` (SC-13 S1~S10)
 * - `docs/plan/studio-plan.md` 15.3절 (대결 모드와 안전선)
 * - `docs/process/combat-safety-line.md` (안전선 5대 금지 범주, 고정 문구, 대결 부품 실물 내보내기 차단)
 * - `apps/studio/src/combat/CombatResultCard.tsx` (CB-08a SC-13 result card & exact Tango/Wilson math)
 * - `packages/engine/src/kinetra_engine/pvp/rules.py` (CB-06a default budgets, victory/timeout rules, spawn separation)
 * - `packages/engine/src/kinetra_engine/pvp/verdict.py` (CB-06d 1-run vs multi-run verdict separation)
 * - `packages/engine/src/kinetra_engine/pvp/halo.py` (CB-07c mandatory disclaimer & export guard)
 *
 * Safety-line & V1/V4/V5 invariants:
 * 1. Non-removable `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` banner is rendered at the top
 *    of EVERY tab and phase with NO close, dismiss, collapse, or disable control.
 * 2. Combat parts (`export_policy: "game_only"` — launcher, projectile, armor) are permanently locked
 *    out of BOM, STEP·STL, hardware spec sheet, and kit export (`guardCombatPartExport`). There is
 *    no override flag, role bypass, or hidden setting.
 * 3. Strict V1 separation between 1-run preview (`L1`, `"1회 실행. 판정이 아닙니다"`,
 *    `"플레이 물리. 판정이 아닙니다"`, zero Wilson/Tango CIs) and multi-run Monte Carlo verdict
 *    (`L2`, both sides `"schedule"` AND `nRuns >= 2`, 95% Wilson CIs + 95% Tango difference CI).
 * 4. Editing faction assignment, control mode, spawn separation, victory conditions, resource budget,
 *    or planet immediately invalidates any prior L2 verdict (`phase: "invalid"`, `"무효: 다시 판정해야 합니다"`).
 * 5. Resource budget violations (mass, stored+declared energy, ammo, simplified heat, or minimum
 *    breakable joints) and invalid spawn separation block BOTH 1-run preview and multi-run verdict
 *    triggers with explicit Korean reasons (`"실행을 막음"`).
 * 6. Zero `primary` buttons inside the setup/result panel (`sc-13.md` 0절 rule 3); zero green/red
 *    win-loss colour coding (`sc-13.md` 0절 rule 6); zero hardcoded planet gravity or liquid density
 *    literals (planet metadata is loaded strictly from `data/bodies/*.json`).
 */

import type { Badge, Body, PlatformTag } from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge } from "@kinetra/ui";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement } from "react";
import earthBodyJson from "../../../../data/bodies/earth.json" with { type: "json" };
import marsBodyJson from "../../../../data/bodies/mars.json" with { type: "json" };
import moonBodyJson from "../../../../data/bodies/moon.json" with { type: "json" };
import { ChevronDownIcon, ChevronRightIcon } from "../icons.tsx";
import { PLANET_LABELS, PLANETS, type PlanetId } from "../state.ts";
import {
  auditCombatResultCardText,
  buildCombatResultCardViewModel,
  COMBAT_GAME_PHYSICS_BANNER,
  COMBAT_PLAY_PHYSICS_LABEL,
  COMBAT_RESULT_COPY,
  COMBAT_SINGLE_RUN_LABEL,
  CombatResultCard,
  DEFAULT_COMBAT_GAME_RULE_LABELS,
  evaluateCombatBudgetViolations,
  FORBIDDEN_COMBAT_UI_PHRASES,
  MIN_COMBAT_VERDICT_RUNS,
  type CombatAccordionSection,
  type CombatAssumptionRow,
  type CombatBadgeInspectionTarget,
  type CombatBudgetViolation,
  type CombatControlMode,
  type CombatDamageEvent,
  type CombatErrorInput,
  type CombatGameRuleLabel,
  type CombatOutOfModelItem,
  type CombatPlayerSlot,
  type CombatResourceBudget,
  type CombatResultCardInput,
  type CombatResultCardPhase,
  type CombatRunningInput,
  type CombatSideSetup,
  type CombatSingleMatchInput,
  type CombatTimeoutPolicy,
  type CombatVerdictStatsInput,
  type CombatVictoryConfig,
} from "./CombatResultCard.tsx";
import "./combat-screen.css";

// ---------------------------------------------------------------------------
// 1. Canonical defaults & safety-line constants (synced with pvp/rules.py & combat-safety-line.md)
// ---------------------------------------------------------------------------

/** Authoritative planet definitions imported from `data/bodies/*.json` (zero hardcoded gravities). */
export const COMBAT_PLANET_BODIES: Readonly<Record<PlanetId, Body>> = Object.freeze({
  earth: earthBodyJson as Body,
  mars: marsBodyJson as Body,
  moon: moonBodyJson as Body,
});

/** Exact verbatim refusal for combat hardware/CAD/BOM export (`docs/process/combat-safety-line.md` 2.2절 #5). */
export const COMBAT_EXPORT_LOCK_REFUSAL =
  "대결 부품(발사기, 투사체, 장갑판)은 BOM, STEP·STL, 하드웨어 사양서, 키트로 내보내지 않습니다. 사양서에는 이 부품을 뺀 플랫폼만 들어갑니다." as const;

/** Exact export policy enforced on every combat part (launcher / projectile / armor). */
export const COMBAT_PART_EXPORT_POLICY = "game_only" as const;

/** Hardware/CAD export channels permanently blocked for `game_only` combat parts. */
export const BLOCKED_COMBAT_EXPORT_TARGETS = [
  "bom",
  "step",
  "stl",
  "hardware_spec",
  "kit",
] as const;

export type BlockedCombatExportTarget = (typeof BLOCKED_COMBAT_EXPORT_TARGETS)[number];

/** Default CB-06a resource budget values (`pvp/rules.py`, badge: `default`). */
export const DEFAULT_COMBAT_RESOURCE_BUDGET: CombatResourceBudget = Object.freeze({
  maxMassKg: 250,
  maxEnergyJ: 50_000,
  maxAmmo: 20,
  maxHeatJ: 25_000,
  heatDissipationW: 500,
  badge: "default",
});

/** Default CB-06a victory & spawn rules (`pvp/rules.py`, badge: `default`). */
export const DEFAULT_COMBAT_VICTORY_CONFIG: CombatVictoryConfig = Object.freeze({
  breakLossThreshold: 2,
  durationLimitS: 30,
  timeoutPolicy: "draw",
  requireOpponentContact: true,
  spawnSeparationM: 12,
  faceEachOther: true,
  badge: "default",
});

/** Spawn separation bounds synced with `pvp/rules.py` (`DEFAULT_MIN/MAX_SPAWN_SEPARATION_M`). */
export const MIN_SPAWN_SEPARATION_M = 2;
export const MAX_SPAWN_SEPARATION_M = 50;
export const DEFAULT_SPAWN_SYMMETRY_TOLERANCE_M = 0.25;
export const DEFAULT_CONTACT_LOOKBACK_TICKS = 25;
export const DEFAULT_VERDICT_RUN_COUNT = 20;
export const MAX_VERDICT_RUN_COUNT = 500;

export const TIMEOUT_POLICY_OPTIONS: readonly {
  readonly value: CombatTimeoutPolicy;
  readonly label: string;
}[] = Object.freeze([
  { value: "draw", label: "무승부 (기본)" },
  { value: "fewer_breaks", label: "파단 적음 승" },
  { value: "higher_intact_ratio", label: "생존율 높음 승" },
  { value: "more_breaks_inflicted", label: "타격 많음 승" },
]);

export type CombatScreenTab = "setup" | "result";
export type CombatSetupSection = "factions" | "victory" | "budget";
export type CombatExportPolicy = "exportable" | "visual_only" | "game_only";

// ---------------------------------------------------------------------------
// 2. Design catalog & screen state contracts
// ---------------------------------------------------------------------------

/** Part descriptor attached to a combat design candidate to enforce `game_only` export lock. */
export interface CombatDesignPartRef {
  readonly partId: string;
  readonly name: string;
  readonly role: "platform" | "launcher" | "projectile" | "armor";
  readonly exportPolicy: CombatExportPolicy;
}

/** Assignable design candidate for faction A (p1) or faction B (p2). */
export interface CombatDesignCandidate {
  readonly designId: string;
  readonly designName: string;
  readonly summaryKo: string;
  readonly breakableJointCount: number;
  readonly combatPartCount: number;
  readonly totalMassKg: number;
  readonly massBadge: Badge;
  readonly totalEnergyJ: number;
  readonly energyBadge: Badge;
  readonly ammoCount: number;
  readonly ammoBadge: Badge;
  readonly heatLoadJ: number;
  readonly heatBadge: Badge;
  readonly parts: readonly CombatDesignPartRef[];
}

/** Starter generic, non-real-weapon design candidates (`combat-safety-line.md` 2.3절). */
export const DEFAULT_COMBAT_DESIGN_CANDIDATES: readonly CombatDesignCandidate[] = Object.freeze([
  {
    designId: "kinetic-rover-a",
    designName: "차량 A · 균형형 운동에너지 플랫폼",
    summaryKo: "4륜 구동 플랫폼 + 선언 에너지 발사기 1기 + 알루미늄 장갑판",
    breakableJointCount: 4,
    combatPartCount: 3,
    totalMassKg: 180,
    massBadge: "sim",
    totalEnergyJ: 14_000,
    energyBadge: "declared",
    ammoCount: 10,
    ammoBadge: "declared",
    heatLoadJ: 8_500,
    heatBadge: "default",
    parts: [
      { partId: "chassis-a", name: "4륜 구동 차체", role: "platform", exportPolicy: "exportable" },
      { partId: "launcher-ke-1", name: "운동에너지 발사기", role: "launcher", exportPolicy: "game_only" },
      { partId: "proj-sphere-1", name: "구형 투사체", role: "projectile", exportPolicy: "game_only" },
      { partId: "armor-plate-a", name: "장갑판 (전면)", role: "armor", exportPolicy: "game_only" },
    ],
  },
  {
    designId: "kinetic-rover-b",
    designName: "차량 B · 경량 고속 충돌 플랫폼",
    summaryKo: "경량 구동 플랫폼 + 선언 에너지 발사기 1기 + 전면 장갑판",
    breakableJointCount: 3,
    combatPartCount: 3,
    totalMassKg: 155,
    massBadge: "sim",
    totalEnergyJ: 18_500,
    energyBadge: "declared",
    ammoCount: 12,
    ammoBadge: "declared",
    heatLoadJ: 11_000,
    heatBadge: "default",
    parts: [
      { partId: "chassis-b", name: "경량 구동 차체", role: "platform", exportPolicy: "exportable" },
      { partId: "launcher-ke-2", name: "운동에너지 발사기", role: "launcher", exportPolicy: "game_only" },
      { partId: "proj-sphere-2", name: "구형 투사체", role: "projectile", exportPolicy: "game_only" },
      { partId: "armor-plate-b", name: "장갑판 (전면)", role: "armor", exportPolicy: "game_only" },
    ],
  },
  {
    designId: "heavy-bumper-c",
    designName: "차량 C · 중장갑 플랫폼 (예산 초과 예시)",
    summaryKo: "중량 프레임 + 고강도 장갑판 다수 (기본 질량·탄수 상한 초과 확인용)",
    breakableJointCount: 4,
    combatPartCount: 4,
    totalMassKg: 280,
    massBadge: "sim",
    totalEnergyJ: 22_000,
    energyBadge: "declared",
    ammoCount: 24,
    ammoBadge: "declared",
    heatLoadJ: 15_000,
    heatBadge: "default",
    parts: [
      { partId: "chassis-c", name: "중량 프레임 차체", role: "platform", exportPolicy: "exportable" },
      { partId: "launcher-ke-3", name: "운동에너지 발사기", role: "launcher", exportPolicy: "game_only" },
      { partId: "proj-sphere-3", name: "구형 투사체", role: "projectile", exportPolicy: "game_only" },
      { partId: "armor-plate-c", name: "장갑판 (복합 배치)", role: "armor", exportPolicy: "game_only" },
    ],
  },
]);

/** Structured result returned by `guardCombatPartExport`. */
export interface CombatExportGuardResult {
  readonly allowed: boolean;
  readonly target: BlockedCombatExportTarget;
  readonly excludedPartIds: readonly string[];
  readonly exportablePartIds: readonly string[];
  readonly noticeKo: typeof COMBAT_EXPORT_LOCK_REFUSAL;
}

/** Structured launch request emitted when triggering 1-run preview (`L1`) or multi-run verdict (`L2`). */
export interface CombatRunRequest {
  readonly kind: "single_preview" | "verdict_series";
  readonly planet: PlanetId;
  readonly p1DesignId: string;
  readonly p2DesignId: string;
  readonly setup: {
    readonly p1: CombatSideSetup;
    readonly p2: CombatSideSetup;
    readonly budget: CombatResourceBudget;
    readonly victory: CombatVictoryConfig;
  };
  readonly requestedRuns: number;
  readonly seed: number;
  readonly safetyDisclaimer: typeof COMBAT_GAME_PHYSICS_BANNER;
}

/** Result payload passed back into controller when a 1-run preview finishes. */
export interface CombatSingleRunResultPayload {
  readonly singleMatch: CombatSingleMatchInput;
  readonly damageEvents?: readonly CombatDamageEvent[];
  readonly gameRuleLabels?: readonly CombatGameRuleLabel[];
  readonly assumptions?: readonly CombatAssumptionRow[];
  readonly platform?: PlatformTag;
}

/** Result payload passed back into controller when a multi-run verdict finishes. */
export interface CombatVerdictResultPayload {
  readonly verdict: CombatVerdictStatsInput;
  readonly damageEvents?: readonly CombatDamageEvent[];
  readonly gameRuleLabels?: readonly CombatGameRuleLabel[];
  readonly assumptions?: readonly CombatAssumptionRow[];
  readonly platform?: PlatformTag;
}

/** Setup validation issue beyond per-side resource budgets (e.g., spawn separation, duration). */
export interface CombatSetupIssue {
  readonly code: "spawn_separation" | "duration_limit" | "break_threshold" | "run_count" | "safety_policy";
  readonly messageKo: string;
}

/** Complete immutable state snapshot managed by `CombatScreenController`. */
export interface CombatScreenState {
  readonly activeTab: CombatScreenTab;
  readonly activeSetupSection: CombatSetupSection;
  readonly planet: PlanetId;
  readonly candidates: readonly CombatDesignCandidate[];
  readonly p1DesignId: string;
  readonly p2DesignId: string;
  readonly p1ControlMode: CombatControlMode;
  readonly p2ControlMode: CombatControlMode;
  readonly budget: CombatResourceBudget;
  readonly victory: CombatVictoryConfig;
  readonly verdictRunCount: number;
  readonly verdictRunCountBadge: Badge;
  readonly seed: number;
  readonly phase: CombatResultCardPhase;
  readonly singleMatch: CombatSingleMatchInput | null;
  readonly verdict: CombatVerdictStatsInput | null;
  readonly running: CombatRunningInput | null;
  readonly invalidation: { readonly reasonKo: string; readonly previousSummary?: string } | null;
  readonly error: CombatErrorInput | null;
  readonly damageEvents: readonly CombatDamageEvent[];
  readonly gameRuleLabels: readonly CombatGameRuleLabel[];
  readonly assumptions: readonly CombatAssumptionRow[];
  readonly extraOutOfModel: readonly CombatOutOfModelItem[];
  readonly platform: PlatformTag | null;
  readonly lastExportGuardNotice: string | null;
}

/** Derived execution eligibility & safety summary computed from `CombatScreenState`. */
export interface CombatLaunchEligibility {
  readonly p1Setup: CombatSideSetup;
  readonly p2Setup: CombatSideSetup;
  readonly budgetViolations: readonly CombatBudgetViolation[];
  readonly setupIssues: readonly CombatSetupIssue[];
  readonly canRunSinglePreview: boolean;
  readonly singlePreviewBlockReason: string | null;
  readonly canRunVerdictSeries: boolean;
  readonly verdictBlockReason: string | null;
  readonly hasManualControl: boolean;
  readonly totalCombatParts: number;
  readonly gameOnlyLockedPartCount: number;
}

// ---------------------------------------------------------------------------
// 3. Pure safety, export-lock, and validation helpers
// ---------------------------------------------------------------------------

/**
 * Enforce `combat-safety-line.md` 1.5 & 2.2 #5:
 * Combat parts (launcher, projectile, armor, or `exportPolicy === "game_only"`) NEVER export
 * to BOM, STEP, STL, hardware spec sheet, or kit packages. No bypass parameter exists.
 */
export function guardCombatPartExport(
  parts: readonly CombatDesignPartRef[],
  target: BlockedCombatExportTarget,
): CombatExportGuardResult {
  const excludedPartIds: string[] = [];
  const exportablePartIds: string[] = [];

  for (const part of parts) {
    const isCombatRole =
      part.role === "launcher" || part.role === "projectile" || part.role === "armor";
    if (isCombatRole || part.exportPolicy === COMBAT_PART_EXPORT_POLICY) {
      excludedPartIds.push(part.partId);
    } else if (part.exportPolicy === "exportable") {
      exportablePartIds.push(part.partId);
    }
  }

  return {
    allowed: excludedPartIds.length === 0,
    target,
    excludedPartIds,
    exportablePartIds,
    noticeKo: COMBAT_EXPORT_LOCK_REFUSAL,
  };
}

/** Check whether a design candidate violates combat part export-policy invariants. */
export function hasUnlockedCombatPart(candidate: CombatDesignCandidate): boolean {
  return candidate.parts.some(
    (part) =>
      (part.role === "launcher" || part.role === "projectile" || part.role === "armor") &&
      part.exportPolicy !== COMBAT_PART_EXPORT_POLICY,
  );
}

/** Build `CombatSideSetup` from a design candidate, slot, and control mode. */
export function buildCombatSideSetup(
  slot: CombatPlayerSlot,
  candidate: CombatDesignCandidate,
  controlMode: CombatControlMode,
  spawnSeparationM: number,
): CombatSideSetup {
  const halfOffset = Number((spawnSeparationM / 2).toFixed(2));
  return {
    slot,
    displayName: slot === "p1" ? "진영 A (p1)" : "진영 B (p2)",
    designName: candidate.designName,
    controlMode,
    breakableJointCount: candidate.breakableJointCount,
    combatPartCount: candidate.combatPartCount,
    totalMassKg: candidate.totalMassKg,
    massBadge: candidate.massBadge,
    totalEnergyJ: candidate.totalEnergyJ,
    energyBadge: candidate.energyBadge,
    ammoCount: candidate.ammoCount,
    ammoBadge: candidate.ammoBadge,
    heatLoadJ: candidate.heatLoadJ,
    heatBadge: candidate.heatBadge,
    spawnOffsetM: slot === "p1" ? -halfOffset : halfOffset,
  };
}

/** Build default assumption rows for the current setup (including selected planet ground friction from `data/bodies`). */
export function buildDefaultCombatAssumptions(
  planet: PlanetId,
  p1: CombatSideSetup,
  p2: CombatSideSetup,
): readonly CombatAssumptionRow[] {
  const body = COMBAT_PLANET_BODIES[planet];
  const frictionVal = body.ground_friction.value;
  const frictionDist = body.ground_friction.distribution;
  const distText =
    frictionDist && "low" in frictionDist && "high" in frictionDist
      ? `균일 [${frictionDist.low.toFixed(2)}, ${frictionDist.high.toFixed(2)}]`
      : "고정값";

  return [
    {
      key: "ground_friction",
      label: `${PLANET_LABELS[planet]} 지면 마찰계수`,
      valueText: frictionVal.value.toFixed(2),
      unit: "",
      badge: frictionVal.badge,
      distributionText: distText,
      source: frictionVal.source,
    },
    {
      key: "p1:declared_energy",
      label: `${p1.displayName} 저장·선언 에너지`,
      valueText: `${Math.round(p1.totalEnergyJ)}`,
      unit: "J",
      badge: p1.energyBadge,
      distributionText: "고정값",
    },
    {
      key: "p2:declared_energy",
      label: `${p2.displayName} 저장·선언 에너지`,
      valueText: `${Math.round(p2.totalEnergyJ)}`,
      unit: "J",
      badge: p2.energyBadge,
      distributionText: "고정값",
    },
  ];
}

function findCandidate(
  candidates: readonly CombatDesignCandidate[],
  designId: string,
): CombatDesignCandidate {
  const found = candidates.find((c) => c.designId === designId);
  if (found) return found;
  if (candidates[0]) return candidates[0];
  throw new Error("CombatScreen requires at least one CombatDesignCandidate");
}

/** Evaluate full launch eligibility (budget violations, setup rules, V1 manual guard, game_only lock). */
export function evaluateCombatLaunchEligibility(state: CombatScreenState): CombatLaunchEligibility {
  const p1Cand = findCandidate(state.candidates, state.p1DesignId);
  const p2Cand = findCandidate(state.candidates, state.p2DesignId);

  const p1Setup = buildCombatSideSetup(
    "p1",
    p1Cand,
    state.p1ControlMode,
    state.victory.spawnSeparationM,
  );
  const p2Setup = buildCombatSideSetup(
    "p2",
    p2Cand,
    state.p2ControlMode,
    state.victory.spawnSeparationM,
  );

  const budgetViolations = evaluateCombatBudgetViolations(p1Setup, p2Setup, state.budget);
  const setupIssues: CombatSetupIssue[] = [];

  if (
    !Number.isFinite(state.victory.spawnSeparationM) ||
    state.victory.spawnSeparationM < MIN_SPAWN_SEPARATION_M ||
    state.victory.spawnSeparationM > MAX_SPAWN_SEPARATION_M
  ) {
    setupIssues.push({
      code: "spawn_separation",
      messageKo: `시작 수평 이격 거리는 ${MIN_SPAWN_SEPARATION_M} m ~ ${MAX_SPAWN_SEPARATION_M} m 범위여야 합니다`,
    });
  }

  if (!Number.isFinite(state.victory.durationLimitS) || state.victory.durationLimitS < 5) {
    setupIssues.push({
      code: "duration_limit",
      messageKo: "제한 시간은 5.0 s 이상이어야 합니다",
    });
  }

  if (
    state.victory.breakLossThreshold !== null &&
    (!Number.isInteger(state.victory.breakLossThreshold) || state.victory.breakLossThreshold < 1)
  ) {
    setupIssues.push({
      code: "break_threshold",
      messageKo: "파단 KO 임계 결합 수는 1개 이상의 정수여야 합니다",
    });
  }

  if (
    !Number.isInteger(state.verdictRunCount) ||
    state.verdictRunCount < MIN_COMBAT_VERDICT_RUNS ||
    state.verdictRunCount > MAX_VERDICT_RUN_COUNT
  ) {
    setupIssues.push({
      code: "run_count",
      messageKo: `다회 판정 표본 수 n은 ${MIN_COMBAT_VERDICT_RUNS} ~ ${MAX_VERDICT_RUN_COUNT} 사이 정수여야 합니다`,
    });
  }

  if (hasUnlockedCombatPart(p1Cand) || hasUnlockedCombatPart(p2Cand)) {
    setupIssues.push({
      code: "safety_policy",
      messageKo: "모든 대결 부품은 export_policy='game_only'여야 합니다 (안전선 정책 위반)",
    });
  }

  const hasManualControl = state.p1ControlMode === "manual" || state.p2ControlMode === "manual";
  const isRunning = state.phase === "running";

  const blockingReasons: string[] = [];
  if (budgetViolations.length > 0) {
    blockingReasons.push(`${COMBAT_RESULT_COPY.budgetBlockedBadge}: ${budgetViolations[0]!.reasonKo}`);
  }
  const coreSetupIssue = setupIssues.find((issue) => issue.code !== "run_count");
  if (coreSetupIssue) {
    blockingReasons.push(coreSetupIssue.messageKo);
  }
  if (isRunning) {
    blockingReasons.push("현재 대결 시뮬레이션이 진행 중입니다");
  }

  const singlePreviewBlockReason = blockingReasons[0] ?? null;

  let verdictBlockReason: string | null = singlePreviewBlockReason;
  if (!verdictBlockReason && hasManualControl) {
    verdictBlockReason =
      "수동 조종이 선택된 상태에서는 다회 판정(L2)을 실행할 수 없습니다. 양측을 '저장된 스케줄'로 바꾸거나 1회 대결(L1)을 실행하세요.";
  }
  const runCountIssue = setupIssues.find((issue) => issue.code === "run_count");
  if (!verdictBlockReason && runCountIssue) {
    verdictBlockReason = runCountIssue.messageKo;
  }

  const allParts = [...p1Cand.parts, ...p2Cand.parts];
  const exportGuard = guardCombatPartExport(allParts, "bom");

  return {
    p1Setup,
    p2Setup,
    budgetViolations,
    setupIssues,
    canRunSinglePreview: singlePreviewBlockReason === null,
    singlePreviewBlockReason,
    canRunVerdictSeries: verdictBlockReason === null,
    verdictBlockReason,
    hasManualControl,
    totalCombatParts: p1Cand.combatPartCount + p2Cand.combatPartCount,
    gameOnlyLockedPartCount: exportGuard.excludedPartIds.length,
  };
}

/** Convert `CombatScreenState` into the `CombatResultCardInput` consumed by CB-08a `CombatResultCard`. */
export function buildCombatResultInputFromScreen(state: CombatScreenState): CombatResultCardInput {
  const eligibility = evaluateCombatLaunchEligibility(state);
  const assumptions =
    state.assumptions.length > 0
      ? state.assumptions
      : buildDefaultCombatAssumptions(state.planet, eligibility.p1Setup, eligibility.p2Setup);

  return {
    phase: state.phase,
    planet: state.planet,
    p1Name: eligibility.p1Setup.displayName,
    p2Name: eligibility.p2Setup.displayName,
    setup: {
      p1: eligibility.p1Setup,
      p2: eligibility.p2Setup,
      budget: state.budget,
      victory: state.victory,
    },
    singleMatch: state.singleMatch ?? undefined,
    verdict: state.verdict ?? undefined,
    running: state.running ?? undefined,
    invalidation: state.invalidation ?? undefined,
    error: state.error ?? undefined,
    damageEvents: state.damageEvents,
    gameRuleLabels: state.gameRuleLabels,
    assumptions,
    extraOutOfModel: state.extraOutOfModel,
    platform: state.platform ?? undefined,
  };
}

/** Audit full rendered `CombatScreen` text against safety-line & V1 invariants. */
export function auditCombatScreenText(
  text: string,
  state: CombatScreenState,
): readonly string[] {
  const violations: string[] = [];
  if (!text.includes(COMBAT_GAME_PHYSICS_BANNER)) {
    violations.push(`Missing mandatory non-removable banner: "${COMBAT_GAME_PHYSICS_BANNER}"`);
  }
  for (const phrase of FORBIDDEN_COMBAT_UI_PHRASES) {
    if (text.toLowerCase().includes(phrase.toLowerCase())) {
      violations.push(`Forbidden combat/V1 phrase present: "${phrase}"`);
    }
  }
  if (state.activeTab === "result") {
    const cardInput = buildCombatResultInputFromScreen(state);
    const vm = buildCombatResultCardViewModel(cardInput);
    violations.push(
      ...auditCombatResultCardText(text, {
        phase: vm.phase,
        isStatisticalVerdict: vm.isStatisticalVerdict,
        isUndetermined: vm.isUndetermined,
      }),
    );
  }
  return violations;
}

// ---------------------------------------------------------------------------
// 4. CombatScreenController (immutable command-driven state manager + undo)
// ---------------------------------------------------------------------------

export interface CombatScreenControllerInit {
  readonly activeTab?: CombatScreenTab;
  readonly activeSetupSection?: CombatSetupSection;
  readonly planet?: PlanetId;
  readonly candidates?: readonly CombatDesignCandidate[];
  readonly p1DesignId?: string;
  readonly p2DesignId?: string;
  readonly p1ControlMode?: CombatControlMode;
  readonly p2ControlMode?: CombatControlMode;
  readonly budget?: Partial<CombatResourceBudget>;
  readonly victory?: Partial<CombatVictoryConfig>;
  readonly verdictRunCount?: number;
  readonly seed?: number;
  readonly phase?: CombatResultCardPhase;
  readonly singleMatch?: CombatSingleMatchInput | null;
  readonly verdict?: CombatVerdictStatsInput | null;
  readonly running?: CombatRunningInput | null;
  readonly invalidation?: { readonly reasonKo: string; readonly previousSummary?: string } | null;
  readonly error?: CombatErrorInput | null;
  readonly damageEvents?: readonly CombatDamageEvent[];
  readonly gameRuleLabels?: readonly CombatGameRuleLabel[];
  readonly assumptions?: readonly CombatAssumptionRow[];
  readonly extraOutOfModel?: readonly CombatOutOfModelItem[];
  readonly platform?: PlatformTag | null;
}

type StateListener = (state: CombatScreenState) => void;

function summarizePreviousVerdict(verdict: CombatVerdictStatsInput): string {
  const valid = verdict.p1Wins + verdict.p2Wins + verdict.draws;
  if (valid <= 0) {
    return `n = ${verdict.nRuns} (유효 0판)`;
  }
  const p1Pct = ((verdict.p1Wins / valid) * 100).toFixed(1);
  const p2Pct = ((verdict.p2Wins / valid) * 100).toFixed(1);
  return `A ${p1Pct}% vs B ${p2Pct}% (n = ${verdict.nRuns})`;
}

/**
 * Stateful controller for SC-13 `CombatScreen` (`CB-08b`, issue #335).
 *
 * Manages faction assignment, control mode, victory conditions, resource budgets,
 * planet switching, V1 verdict invalidation, 1-run preview vs multi-run verdict
 * request creation, and hardware/CAD export-lock enforcement.
 */
export class CombatScreenController {
  private state: CombatScreenState;
  private readonly listeners = new Set<StateListener>();

  constructor(init: CombatScreenControllerInit = {}) {
    const candidates =
      init.candidates && init.candidates.length > 0
        ? init.candidates
        : DEFAULT_COMBAT_DESIGN_CANDIDATES;
    const p1DesignId = init.p1DesignId ?? candidates[0]!.designId;
    const p2DesignId =
      init.p2DesignId ?? (candidates[1]?.designId ?? candidates[0]!.designId);

    this.state = {
      activeTab: init.activeTab ?? (init.phase && init.phase !== "setup" ? "result" : "setup"),
      activeSetupSection: init.activeSetupSection ?? "factions",
      planet: init.planet ?? "earth",
      candidates,
      p1DesignId,
      p2DesignId,
      p1ControlMode: init.p1ControlMode ?? "schedule",
      p2ControlMode: init.p2ControlMode ?? "schedule",
      budget: { ...DEFAULT_COMBAT_RESOURCE_BUDGET, ...init.budget },
      victory: { ...DEFAULT_COMBAT_VICTORY_CONFIG, ...init.victory },
      verdictRunCount: init.verdictRunCount ?? DEFAULT_VERDICT_RUN_COUNT,
      verdictRunCountBadge: init.verdictRunCount !== undefined ? "declared" : "default",
      seed: init.seed ?? 20261209,
      phase: init.phase ?? "setup",
      singleMatch: init.singleMatch ?? null,
      verdict: init.verdict ?? null,
      running: init.running ?? null,
      invalidation: init.invalidation ?? null,
      error: init.error ?? null,
      damageEvents: init.damageEvents ?? [],
      gameRuleLabels: init.gameRuleLabels ?? DEFAULT_COMBAT_GAME_RULE_LABELS,
      assumptions: init.assumptions ?? [],
      extraOutOfModel: init.extraOutOfModel ?? [],
      platform: init.platform ?? null,
      lastExportGuardNotice: null,
    };
  }

  getState(): CombatScreenState {
    return this.state;
  }

  getEligibility(): CombatLaunchEligibility {
    return evaluateCombatLaunchEligibility(this.state);
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private commit(next: CombatScreenState): void {
    this.state = next;
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  /** Invalidate any active L2 verdict or L1 single-match summary when setup changes (V1). */
  private withInvalidation(
    partial: Partial<CombatScreenState>,
    reasonKo: string,
  ): CombatScreenState {
    const hadVerdict = this.state.phase === "verdict" && this.state.verdict !== null;
    if (hadVerdict) {
      return {
        ...this.state,
        ...partial,
        phase: "invalid",
        invalidation: {
          reasonKo,
          previousSummary: summarizePreviousVerdict(this.state.verdict!),
        },
        verdict: null,
        running: null,
      };
    }
    if (this.state.phase === "single_match") {
      return {
        ...this.state,
        ...partial,
        phase: "setup",
        singleMatch: null,
        running: null,
      };
    }
    return {
      ...this.state,
      ...partial,
    };
  }

  setActiveTab(tab: CombatScreenTab): void {
    if (this.state.activeTab === tab) return;
    this.commit({ ...this.state, activeTab: tab });
  }

  setActiveSetupSection(section: CombatSetupSection): void {
    this.commit({ ...this.state, activeSetupSection: section });
  }

  setPlanet(planet: PlanetId): void {
    if (this.state.planet === planet) return;
    const fromLabel = PLANET_LABELS[this.state.planet];
    const toLabel = PLANET_LABELS[planet];
    this.commit(
      this.withInvalidation(
        { planet, assumptions: [] },
        `행성을 ${fromLabel}에서 ${toLabel}(으)로 바꾸어 이전 대결 판정이 무효가 되었습니다.`,
      ),
    );
  }

  assignDesign(slot: CombatPlayerSlot, designId: string): void {
    const candidate = this.state.candidates.find((c) => c.designId === designId);
    if (!candidate) return;
    const currentId = slot === "p1" ? this.state.p1DesignId : this.state.p2DesignId;
    if (currentId === designId) return;
    const patch = slot === "p1" ? { p1DesignId: designId } : { p2DesignId: designId };
    const slotLabel = slot === "p1" ? "진영 A (p1)" : "진영 B (p2)";
    this.commit(
      this.withInvalidation(
        patch,
        `${slotLabel} 설계를 '${candidate.designName}'(으)로 바꾸어 이전 대결 판정이 무효가 되었습니다.`,
      ),
    );
  }

  swapFactions(): void {
    this.commit(
      this.withInvalidation(
        {
          p1DesignId: this.state.p2DesignId,
          p2DesignId: this.state.p1DesignId,
          p1ControlMode: this.state.p2ControlMode,
          p2ControlMode: this.state.p1ControlMode,
        },
        "진영 A와 진영 B 배치를 서로 바꾸어 이전 대결 판정이 무효가 되었습니다.",
      ),
    );
  }

  setControlMode(slot: CombatPlayerSlot, controlMode: CombatControlMode): void {
    const current = slot === "p1" ? this.state.p1ControlMode : this.state.p2ControlMode;
    if (current === controlMode) return;
    const patch = slot === "p1" ? { p1ControlMode: controlMode } : { p2ControlMode: controlMode };
    const slotLabel = slot === "p1" ? "진영 A (p1)" : "진영 B (p2)";
    this.commit(
      this.withInvalidation(
        patch,
        `${slotLabel} 제어 모드를 바꾸어 이전 대결 판정이 무효가 되었습니다.`,
      ),
    );
  }

  updateVictoryConfig(patch: Partial<Omit<CombatVictoryConfig, "badge">>): void {
    this.commit(
      this.withInvalidation(
        {
          victory: {
            ...this.state.victory,
            ...patch,
            badge: "declared",
          },
        },
        "승리 조건 또는 시작 배치 규칙을 바꾸어 이전 대결 판정이 무효가 되었습니다.",
      ),
    );
  }

  updateBudget(patch: Partial<Omit<CombatResourceBudget, "badge">>): void {
    this.commit(
      this.withInvalidation(
        {
          budget: {
            ...this.state.budget,
            ...patch,
            badge: "declared",
          },
        },
        "자원 예산 상한을 바꾸어 이전 대결 판정이 무효가 되었습니다.",
      ),
    );
  }

  resetDefaults(): void {
    this.commit(
      this.withInvalidation(
        {
          budget: { ...DEFAULT_COMBAT_RESOURCE_BUDGET },
          victory: { ...DEFAULT_COMBAT_VICTORY_CONFIG },
          verdictRunCount: DEFAULT_VERDICT_RUN_COUNT,
          verdictRunCountBadge: "default",
        },
        "대결 규칙과 자원 예산을 기본값으로 되돌려 이전 판정이 무효가 되었습니다.",
      ),
    );
  }

  setVerdictRunCount(nRuns: number): void {
    this.commit({
      ...this.state,
      verdictRunCount: nRuns,
      verdictRunCountBadge: "declared",
    });
  }

  setSeed(seed: number): void {
    if (!Number.isInteger(seed) || seed < 0) return;
    this.commit({ ...this.state, seed });
  }

  /**
   * Request a 1-run preview (`L1`, `"1회 실행. 판정이 아닙니다"`).
   * Blocked whenever budget or setup rules fail.
   */
  requestSinglePreview(): CombatRunRequest | null {
    const eligibility = this.getEligibility();
    if (!eligibility.canRunSinglePreview) {
      return null;
    }
    const request: CombatRunRequest = {
      kind: "single_preview",
      planet: this.state.planet,
      p1DesignId: this.state.p1DesignId,
      p2DesignId: this.state.p2DesignId,
      setup: {
        p1: eligibility.p1Setup,
        p2: eligibility.p2Setup,
        budget: this.state.budget,
        victory: this.state.victory,
      },
      requestedRuns: 1,
      seed: this.state.seed,
      safetyDisclaimer: COMBAT_GAME_PHYSICS_BANNER,
    };
    this.commit({
      ...this.state,
      activeTab: "result",
      phase: "running",
      running: { completedRuns: 0, totalRuns: 1, elapsedS: 0, seed: this.state.seed },
      error: null,
      invalidation: null,
    });
    return request;
  }

  /**
   * Request a multi-run scheduled Monte Carlo verdict (`L2`, `n >= 2`, both sides `"schedule"`).
   * Blocked whenever budget fails, setup is invalid, or either side uses manual control.
   */
  requestVerdictSeries(): CombatRunRequest | null {
    const eligibility = this.getEligibility();
    if (!eligibility.canRunVerdictSeries) {
      return null;
    }
    const request: CombatRunRequest = {
      kind: "verdict_series",
      planet: this.state.planet,
      p1DesignId: this.state.p1DesignId,
      p2DesignId: this.state.p2DesignId,
      setup: {
        p1: eligibility.p1Setup,
        p2: eligibility.p2Setup,
        budget: this.state.budget,
        victory: this.state.victory,
      },
      requestedRuns: this.state.verdictRunCount,
      seed: this.state.seed,
      safetyDisclaimer: COMBAT_GAME_PHYSICS_BANNER,
    };
    this.commit({
      ...this.state,
      activeTab: "result",
      phase: "running",
      running: {
        completedRuns: 0,
        totalRuns: this.state.verdictRunCount,
        elapsedS: 0,
        seed: this.state.seed,
      },
      error: null,
      invalidation: null,
    });
    return request;
  }

  updateRunningProgress(running: CombatRunningInput): void {
    this.commit({
      ...this.state,
      activeTab: "result",
      phase: "running",
      running,
    });
  }

  completeSinglePreview(payload: CombatSingleRunResultPayload): void {
    this.commit({
      ...this.state,
      activeTab: "result",
      phase: "single_match",
      singleMatch: payload.singleMatch,
      verdict: null,
      running: null,
      invalidation: null,
      error: null,
      damageEvents: payload.damageEvents ?? this.state.damageEvents,
      gameRuleLabels: payload.gameRuleLabels ?? this.state.gameRuleLabels,
      assumptions: payload.assumptions ?? this.state.assumptions,
      platform: payload.platform ?? this.state.platform,
    });
  }

  completeVerdictSeries(payload: CombatVerdictResultPayload): void {
    const v = payload.verdict;
    const mustDemoteToSingle =
      v.p1ControlMode === "manual" ||
      v.p2ControlMode === "manual" ||
      v.nRuns < MIN_COMBAT_VERDICT_RUNS;

    if (mustDemoteToSingle) {
      this.commit({
        ...this.state,
        activeTab: "result",
        phase: "single_match",
        verdict: v,
        singleMatch: {
          matchId: `single-${this.state.seed}`,
          outcome: v.p1Wins > v.p2Wins ? "p1_win" : v.p2Wins > v.p1Wins ? "p2_win" : "draw",
          terminationLabel: "1회 실행 종료",
          durationSimulatedS: v.elapsedS ?? 0,
          p1ControlMode: v.p1ControlMode,
          p2ControlMode: v.p2ControlMode,
          p1BrokenJoints: 0,
          p2BrokenJoints: 0,
          seed: v.seed ?? this.state.seed,
        },
        running: null,
        invalidation: null,
        error: null,
        damageEvents: payload.damageEvents ?? this.state.damageEvents,
        gameRuleLabels: payload.gameRuleLabels ?? this.state.gameRuleLabels,
        assumptions: payload.assumptions ?? this.state.assumptions,
        platform: payload.platform ?? this.state.platform,
      });
      return;
    }

    this.commit({
      ...this.state,
      activeTab: "result",
      phase: "verdict",
      verdict: v,
      singleMatch: null,
      running: null,
      invalidation: null,
      error: null,
      damageEvents: payload.damageEvents ?? this.state.damageEvents,
      gameRuleLabels: payload.gameRuleLabels ?? this.state.gameRuleLabels,
      assumptions: payload.assumptions ?? this.state.assumptions,
      platform: payload.platform ?? this.state.platform,
    });
  }

  failRun(error: CombatErrorInput): void {
    this.commit({
      ...this.state,
      activeTab: "result",
      phase: "error",
      running: null,
      error,
    });
  }

  cancelRun(): void {
    this.commit({
      ...this.state,
      phase: "setup",
      running: null,
    });
  }

  /**
   * Attempt a hardware/CAD/BOM export for the active combat designs.
   * Always enforces `guardCombatPartExport` (`combat-safety-line.md` 2.2절 #5).
   */
  attemptHardwareExport(target: BlockedCombatExportTarget): CombatExportGuardResult {
    const p1Cand = findCandidate(this.state.candidates, this.state.p1DesignId);
    const p2Cand = findCandidate(this.state.candidates, this.state.p2DesignId);
    const guard = guardCombatPartExport([...p1Cand.parts, ...p2Cand.parts], target);
    this.commit({
      ...this.state,
      lastExportGuardNotice: guard.allowed ? null : guard.noticeKo,
    });
    return guard;
  }
}

// ---------------------------------------------------------------------------
// 5. Internal UI helpers
// ---------------------------------------------------------------------------

function parsePositiveNumber(raw: string): number {
  const trimmed = raw.trim();
  if (trimmed === "") return Number.NaN;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : Number.NaN;
}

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

// ---------------------------------------------------------------------------
// 6. React Component: CombatScreen (SC-13 full interactive screen, CB-08b)
// ---------------------------------------------------------------------------

export interface CombatScreenProps {
  /** Optional external controller; if omitted, an internal controller is created from `initialState`. */
  readonly controller?: CombatScreenController;
  /** Initial configuration used when `controller` is not provided. */
  readonly initialState?: CombatScreenControllerInit;
  /** Called when the user triggers a 1-run preview (`L1`) and all guards pass. */
  readonly onRunSinglePreview?: (request: CombatRunRequest) => void;
  /** Called when the user triggers a multi-run Monte Carlo verdict (`L2`) and all guards pass. */
  readonly onRunVerdictSeries?: (request: CombatRunRequest) => void;
  /** Called when the user cancels an active run. */
  readonly onCancelRun?: () => void;
  /** Called when the user clicks a damage event in the `CombatResultCard` timeline. */
  readonly onSelectDamageEvent?: (event: CombatDamageEvent) => void;
  /** Called when the user clicks "리플레이 보기" on the result card. */
  readonly onOpenReplay?: () => void;
  /** Called when the user inspects a V5 value or evidence badge. */
  readonly onInspectBadge?: (target: CombatBadgeInspectionTarget) => void;
  /** Called whenever the combat part export guard intercepts a hardware/CAD/BOM export attempt. */
  readonly onExportGuardBlocked?: (result: CombatExportGuardResult) => void;
  /** Optional collapse panel callback for shell integration. */
  readonly onCollapsePanel?: () => void;
  /** Optional expanded accordion section passed through to `CombatResultCard`. */
  readonly defaultResultSection?: CombatAccordionSection | null;
  readonly className?: string;
}

/**
 * SC-13 Interactive Combat Match Setup & Result Screen (`CB-08b`, issue #335).
 *
 * Combines:
 * - Permanent, non-removable `"게임 물리입니다. 실제 무기의 성능이 아닙니다"` banner at the top of
 *   every tab & phase (zero close/hide buttons).
 * - Setup tab (`설정`) with 3 progressive-disclosure sections (one open at a time):
 *   1. `진영 배치`: faction A/B design selector, swap, control mode (`저장된 스케줄` / `수동 조종`),
 *      horizontal spawn separation [m], face-each-other toggle, `"자동 추적·유도·자동 조준 없음"`
 *      notice, and permanent `game_only` combat part export-lock disclosure.
 *   2. `승리 조건`: break-loss KO threshold [개], match duration limit [s], timeout policy
 *      (`무승부` / `파단 적음` / `생존율 높음` / `타격 많음`), opponent-contact prerequisite,
 *      and CB-06a denominator disclosure.
 *   3. `자원 예산`: per-side caps for total mass [kg], stored+declared energy [J], projectile count
 *      [개], simplified heat budget [J] & dissipation [W], with per-side violation highlighting and
 *      `"실행을 막음"` badges.
 * - Distinct L1 (`▶ 1회 대결 (L1)`) vs L2 (`대결 판정 실행 (L2)`) triggers that strictly enforce
 *   budget blocking and V1 manual-control separation.
 * - Result tab (`결과`) embedding CB-08a `CombatResultCard` (L1 single match, L2 Wilson + Tango CI
 *   verdict, running, invalid, error, damage event timeline, game rules, assumptions, out-of-model,
 *   H1 PlatformTag, and always-visible L3 `"실물 검증 없음"`).
 */
export function CombatScreen({
  controller: externalController,
  initialState,
  onRunSinglePreview,
  onRunVerdictSeries,
  onCancelRun,
  onSelectDamageEvent,
  onOpenReplay,
  onInspectBadge,
  onExportGuardBlocked,
  onCollapsePanel,
  defaultResultSection = null,
  className,
}: CombatScreenProps): ReactElement {
  const internalControllerRef = useRef<CombatScreenController | null>(null);
  if (!externalController && !internalControllerRef.current) {
    internalControllerRef.current = new CombatScreenController(initialState);
  }
  const ctrl = externalController ?? internalControllerRef.current!;

  const [state, setState] = useState<CombatScreenState>(() => ctrl.getState());
  const [inspectedBadge, setInspectedBadge] = useState<CombatBadgeInspectionTarget | null>(null);

  useEffect(() => {
    setState(ctrl.getState());
    return ctrl.subscribe((next) => setState(next));
  }, [ctrl]);

  const headingId = useId();
  const setupOrder: readonly CombatSetupSection[] = ["factions", "victory", "budget"];

  const eligibility = useMemo(() => evaluateCombatLaunchEligibility(state), [state]);
  const resultInput = useMemo(() => buildCombatResultInputFromScreen(state), [state]);

  const handleInspectBadge = (target: CombatBadgeInspectionTarget): void => {
    setInspectedBadge(target);
    onInspectBadge?.(target);
  };

  const handleSetupAccordionKeyDown = (
    e: KeyboardEvent<HTMLButtonElement>,
    current: CombatSetupSection,
  ): void => {
    const idx = setupOrder.indexOf(current);
    if (idx < 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowDown") nextIdx = (idx + 1) % setupOrder.length;
    else if (e.key === "ArrowUp") nextIdx = (idx - 1 + setupOrder.length) % setupOrder.length;
    if (nextIdx !== null) {
      e.preventDefault();
      const target = e.currentTarget
        .closest("[data-combat-setup-accordions]")
        ?.querySelector<HTMLButtonElement>(
          `[data-combat-setup-trigger="${setupOrder[nextIdx]}"]`,
        );
      target?.focus();
    }
  };

  const handleTriggerSinglePreview = (): void => {
    const req = ctrl.requestSinglePreview();
    if (req) {
      onRunSinglePreview?.(req);
    }
  };

  const handleTriggerVerdictSeries = (): void => {
    const req = ctrl.requestVerdictSeries();
    if (req) {
      onRunVerdictSeries?.(req);
    }
  };

  const handleCancel = (): void => {
    ctrl.cancelRun();
    onCancelRun?.();
  };

  const handleRejudge = (): void => {
    const req = ctrl.requestVerdictSeries();
    if (req) {
      onRunVerdictSeries?.(req);
    } else {
      ctrl.setActiveTab("setup");
      if (eligibility.budgetViolations.length > 0) {
        ctrl.setActiveSetupSection("budget");
      }
    }
  };

  const handleEditBudgetFromCard = (): void => {
    ctrl.setActiveTab("setup");
    ctrl.setActiveSetupSection("budget");
  };

  const handleAttemptBlockedExport = (target: BlockedCombatExportTarget): void => {
    const guard = ctrl.attemptHardwareExport(target);
    if (!guard.allowed) {
      onExportGuardBlocked?.(guard);
    }
  };

  const p1Exceeded = eligibility.budgetViolations.some((v) => v.side === "p1");
  const p2Exceeded = eligibility.budgetViolations.some((v) => v.side === "p2");

  const planetBody = COMBAT_PLANET_BODIES[state.planet];

  return (
    <section
      className={["kin-combat-screen", className].filter(Boolean).join(" ")}
      data-combat-screen="1"
      data-combat-tab={state.activeTab}
      data-combat-phase={state.phase}
      aria-labelledby={headingId}
    >
      {/* Header */}
      <header className="kin-combat-screen__header">
        <div className="kin-combat-screen__heading-group">
          <h2 id={headingId} className="kin-combat-screen__title">
            대결 모드 (SC-13)
          </h2>
          <span className="kin-combat-screen__planet" data-combat-screen-planet={state.planet}>
            행성: {PLANET_LABELS[state.planet]} · {planetBody.id}
          </span>
        </div>
        <div className="kin-combat-screen__header-actions">
          <label className="kin-combat-field__label" htmlFor={`${headingId}-planet`} hidden>
            대결 행성 선택
          </label>
          <select
            id={`${headingId}-planet`}
            className="kin-combat-field__select"
            aria-label="대결 행성 선택"
            data-combat-ctl="planet-select"
            value={state.planet}
            disabled={state.phase === "running"}
            onChange={(e) => ctrl.setPlanet(e.target.value as PlanetId)}
          >
            {PLANETS.map((planetId) => (
              <option key={planetId} value={planetId}>
                {PLANET_LABELS[planetId]}
              </option>
            ))}
          </select>
          {onCollapsePanel && (
            <button
              type="button"
              className="kin-combat-screen__icon-btn"
              data-combat-ctl="collapse-panel"
              aria-label="대결 패널 접기"
              onClick={onCollapsePanel}
            >
              접기
            </button>
          )}
        </div>
      </header>

      {/* Permanent, non-removable safety-line banner (CB-07c / combat-safety-line.md) */}
      <div
        className="kin-combat-safety-banner"
        role="note"
        aria-label="대결 모드 안전선 안내"
        data-combat-screen-safety-banner="1"
        data-locked="true"
        data-disableable="false"
      >
        <SafetyBannerIcon />
        <p className="kin-combat-safety-banner__text">{COMBAT_GAME_PHYSICS_BANNER}</p>
      </div>

      {/* Tab strip: 설정 / 결과 */}
      <div className="kin-combat-screen__tabs" role="tablist" aria-label="대결 화면 탭">
        <button
          type="button"
          role="tab"
          aria-selected={state.activeTab === "setup"}
          data-combat-tab-btn="setup"
          className="kin-combat-screen__tab"
          onClick={() => ctrl.setActiveTab("setup")}
        >
          대결 설정
          {eligibility.budgetViolations.length > 0 && (
            <span className="kin-combat-setup-group__meta--danger">
              · {eligibility.budgetViolations.length}
            </span>
          )}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={state.activeTab === "result"}
          data-combat-tab-btn="result"
          className="kin-combat-screen__tab"
          onClick={() => ctrl.setActiveTab("result")}
        >
          결과 카드
          {state.phase === "verdict" && <span>· L2</span>}
          {state.phase === "single_match" && <span>· L1</span>}
          {state.phase === "invalid" && <span>· 무효</span>}
        </button>
      </div>

      {/* Distinct 1-run preview (L1) vs multi-run Monte Carlo verdict (L2) triggers (zero primary buttons inside panel) */}
      <div className="kin-combat-screen__launch-bar" data-combat-launch-bar="1">
        <div className="kin-combat-screen__launch-row">
          <button
            type="button"
            className="kin-combat-screen__run-btn kin-combat-screen__run-btn--l1"
            data-combat-ctl="run-single-preview"
            aria-disabled={!eligibility.canRunSinglePreview}
            disabled={!eligibility.canRunSinglePreview}
            title={eligibility.singlePreviewBlockReason ?? COMBAT_SINGLE_RUN_LABEL}
            onClick={handleTriggerSinglePreview}
          >
            ▶ 1회 대결 (L1)
          </button>
          <button
            type="button"
            className="kin-combat-screen__run-btn kin-combat-screen__run-btn--l2"
            data-combat-ctl="run-verdict-series"
            aria-disabled={!eligibility.canRunVerdictSeries}
            disabled={!eligibility.canRunVerdictSeries}
            title={
              eligibility.verdictBlockReason ??
              `양측 저장된 스케줄 다회 몬테카를로 판정 (n = ${state.verdictRunCount})`
            }
            onClick={handleTriggerVerdictSeries}
          >
            판정 실행 (n={state.verdictRunCount})
          </button>
        </div>

        {eligibility.singlePreviewBlockReason ? (
          <p className="kin-combat-screen__launch-blocker" role="alert" data-combat-launch-blocker="1">
            ■ {eligibility.singlePreviewBlockReason}
          </p>
        ) : eligibility.verdictBlockReason ? (
          <p className="kin-combat-screen__launch-hint" data-combat-verdict-guard="1">
            {eligibility.verdictBlockReason}
          </p>
        ) : (
          <p className="kin-combat-screen__launch-hint">
            1회 대결은 L1({COMBAT_PLAY_PHYSICS_LABEL}), n ≥ {MIN_COMBAT_VERDICT_RUNS} 다회 실행은 L2 몬테카를로 판정입니다.
          </p>
        )}
      </div>

      {/* Optional badge inspection popover */}
      {inspectedBadge && (
        <div className="kin-combat-screen__body">
          <div className="kin-combat-screen__popover" role="region" aria-label="배지 근거 상세" data-combat-badge-popover="1">
            <div className="kin-combat-screen__popover-head">
              <span>{inspectedBadge.label}</span>
              <button
                type="button"
                className="kin-combat-screen__icon-btn"
                data-combat-ctl="close-badge-popover"
                onClick={() => setInspectedBadge(null)}
              >
                닫기
              </button>
            </div>
            {inspectedBadge.valueText && (
              <p className="kin-combat-card__notice-text kin-combat-mono">
                값: {inspectedBadge.valueText}
              </p>
            )}
            <p className="kin-combat-card__notice-text">{inspectedBadge.detailKo}</p>
          </div>
        </div>
      )}

      {/* Main body: Setup tab OR embedded CombatResultCard */}
      {state.activeTab === "setup" ? (
        <div className="kin-combat-screen__body" data-combat-setup-panel="1">
          {state.phase === "invalid" && state.invalidation && (
            <div className="kin-combat-screen__invalidation-banner" role="status" data-combat-invalidation-banner="1">
              <p className="kin-combat-screen__invalidation-title">
                {COMBAT_RESULT_COPY.invalidHeading}
              </p>
              <p className="kin-combat-screen__invalidation-text">
                {state.invalidation.reasonKo}
              </p>
            </div>
          )}

          <div className="kin-combat-setup-card" data-combat-setup-accordions="1">
            {/* Section 1: 진영 배치 (S2) */}
            <div className="kin-combat-setup-group">
              <button
                type="button"
                className="kin-combat-setup-group__trigger"
                aria-expanded={state.activeSetupSection === "factions"}
                data-combat-setup-trigger="factions"
                onClick={() => ctrl.setActiveSetupSection("factions")}
                onKeyDown={(e) => handleSetupAccordionKeyDown(e, "factions")}
              >
                <span className="kin-combat-setup-group__left">
                  {state.activeSetupSection === "factions" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>진영 배치 · 제어</span>
                </span>
                <span className="kin-combat-setup-group__meta">
                  {eligibility.hasManualControl ? "수동 포함 (L1)" : "양측 스케줄"}
                </span>
              </button>

              {state.activeSetupSection === "factions" && (
                <div className="kin-combat-setup-group__body" data-combat-setup-section="factions">
                  {(["p1", "p2"] as const).map((slot) => {
                    const side = slot === "p1" ? eligibility.p1Setup : eligibility.p2Setup;
                    const designId = slot === "p1" ? state.p1DesignId : state.p2DesignId;
                    const exceeded = slot === "p1" ? p1Exceeded : p2Exceeded;
                    const slotViolations = eligibility.budgetViolations.filter((v) => v.side === slot);
                    const hasViolation = (m: CombatBudgetViolation["metric"]): boolean =>
                      slotViolations.some((v) => v.metric === m);

                    return (
                      <div
                        key={slot}
                        className={`kin-combat-faction-card${exceeded ? " kin-combat-faction-card--exceeded" : ""}`}
                        data-combat-faction={slot}
                      >
                        <div className="kin-combat-faction-card__head">
                          <h3 className="kin-combat-faction-card__title">{side.displayName}</h3>
                          <span className="kin-combat-export-lock__pill">
                            game_only {side.combatPartCount}개
                          </span>
                        </div>

                        <div className="kin-combat-field">
                          <label
                            className="kin-combat-field__label"
                            htmlFor={`${headingId}-${slot}-design`}
                          >
                            설계 선택
                          </label>
                          <select
                            id={`${headingId}-${slot}-design`}
                            className="kin-combat-field__select"
                            data-combat-ctl={`${slot}-design-select`}
                            value={designId}
                            disabled={state.phase === "running"}
                            onChange={(e) => ctrl.assignDesign(slot, e.target.value)}
                          >
                            {state.candidates.map((cand) => (
                              <option key={cand.designId} value={cand.designId}>
                                {cand.designName}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="kin-combat-field">
                          <label
                            className="kin-combat-field__label"
                            htmlFor={`${headingId}-${slot}-control`}
                          >
                            제어 모드
                          </label>
                          <select
                            id={`${headingId}-${slot}-control`}
                            className="kin-combat-field__select"
                            data-combat-ctl={`${slot}-control-select`}
                            value={side.controlMode}
                            disabled={state.phase === "running"}
                            onChange={(e) =>
                              ctrl.setControlMode(slot, e.target.value as CombatControlMode)
                            }
                          >
                            <option value="schedule">저장된 스케줄 (L2 판정 가능)</option>
                            <option value="manual">수동 조종 (1회 실행 L1 전용)</option>
                          </select>
                        </div>

                        <div className="kin-combat-faction-card__stats">
                          <div
                            className={`kin-combat-faction-card__stat${hasViolation("mass") ? " kin-combat-faction-card__stat--exceeded" : ""}`}
                          >
                            <span>질량</span>
                            <span className="kin-combat-mono">{side.totalMassKg.toFixed(1)} kg</span>
                          </div>
                          <div
                            className={`kin-combat-faction-card__stat${hasViolation("energy") ? " kin-combat-faction-card__stat--exceeded" : ""}`}
                          >
                            <span>에너지</span>
                            <span className="kin-combat-mono">{Math.round(side.totalEnergyJ)} J</span>
                          </div>
                          <div
                            className={`kin-combat-faction-card__stat${hasViolation("ammo") ? " kin-combat-faction-card__stat--exceeded" : ""}`}
                          >
                            <span>투사체</span>
                            <span className="kin-combat-mono">{side.ammoCount} 개</span>
                          </div>
                          <div
                            className={`kin-combat-faction-card__stat${hasViolation("breakable_joints") ? " kin-combat-faction-card__stat--exceeded" : ""}`}
                          >
                            <span>파단 결합</span>
                            <span className="kin-combat-mono">{side.breakableJointCount} 개</span>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  <button
                    type="button"
                    className="kin-combat-btn kin-combat-btn--ghost"
                    data-combat-ctl="swap-factions"
                    disabled={state.phase === "running"}
                    onClick={() => ctrl.swapFactions()}
                  >
                    진영 A ↔ 진영 B 배치 맞바꾸기
                  </button>

                  {/* Spawn separation & orientation */}
                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label
                        className="kin-combat-field__label"
                        htmlFor={`${headingId}-spawn-sep`}
                      >
                        시작 수평 이격 거리 (대칭 오차 ±{DEFAULT_SPAWN_SYMMETRY_TOLERANCE_M} m)
                      </label>
                      <ValueBadge
                        kind={state.victory.badge}
                        aria-label={`시작 이격 거리 배지: ${VALUE_BADGE_LABELS[state.victory.badge]}`}
                        onClick={() =>
                          handleInspectBadge({
                            kind: "value",
                            badge: state.victory.badge,
                            label: "시작 수평 이격 거리",
                            valueText: `${state.victory.spawnSeparationM.toFixed(1)} m`,
                            detailKo: `CB-06a 시작 AABB 수평 이격 거리 (${MIN_SPAWN_SEPARATION_M}~${MAX_SPAWN_SEPARATION_M} m).`,
                          })
                        }
                      />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-spawn-sep`}
                        type="number"
                        step="0.5"
                        min={MIN_SPAWN_SEPARATION_M}
                        max={MAX_SPAWN_SEPARATION_M}
                        className="kin-combat-field__input"
                        data-combat-ctl="spawn-separation-input"
                        value={Number.isFinite(state.victory.spawnSeparationM) ? state.victory.spawnSeparationM : ""}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateVictoryConfig({
                            spawnSeparationM: parsePositiveNumber(e.target.value),
                          })
                        }
                      />
                      <span className="kin-combat-field__unit">m</span>
                    </div>
                  </div>

                  <label className="kin-combat-checkbox-row">
                    <input
                      type="checkbox"
                      data-combat-ctl="face-each-other-checkbox"
                      checked={state.victory.faceEachOther}
                      disabled={state.phase === "running"}
                      onChange={(e) =>
                        ctrl.updateVictoryConfig({ faceEachOther: e.target.checked })
                      }
                    />
                    <span>시작 시 두 진영이 서로 마주 보기</span>
                  </label>

                  <p className="kin-combat-card__notice-text" data-combat-no-guidance="1">
                    {COMBAT_RESULT_COPY.noGuidanceNotice}
                  </p>

                  {/* Mandatory combat part export lock (game_only, zero bypass) */}
                  <div
                    className="kin-combat-export-lock"
                    data-combat-export-lock="1"
                    data-export-policy={COMBAT_PART_EXPORT_POLICY}
                  >
                    <div className="kin-combat-export-lock__head">
                      <span>대결 부품 실물 내보내기 잠금</span>
                      <span className="kin-combat-export-lock__pill">
                        export_policy: {COMBAT_PART_EXPORT_POLICY} ({eligibility.gameOnlyLockedPartCount}개)
                      </span>
                    </div>
                    <p className="kin-combat-export-lock__text">
                      {COMBAT_EXPORT_LOCK_REFUSAL}
                    </p>
                    <div className="kin-combat-screen__export-guard-row">
                      <button
                        type="button"
                        className="kin-combat-btn kin-combat-btn--ghost"
                        data-combat-ctl="export-bom-guard"
                        onClick={() => handleAttemptBlockedExport("bom")}
                      >
                        BOM/CAD 내보내기 확인
                      </button>
                    </div>
                    {state.lastExportGuardNotice && (
                      <p
                        className="kin-combat-screen__export-blocked-msg"
                        role="status"
                        data-combat-export-blocked-msg="1"
                      >
                        ■ 내보내기 차단됨 · {state.lastExportGuardNotice}
                      </p>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Section 2: 승리 조건 (S3) */}
            <div className="kin-combat-setup-group">
              <button
                type="button"
                className="kin-combat-setup-group__trigger"
                aria-expanded={state.activeSetupSection === "victory"}
                data-combat-setup-trigger="victory"
                onClick={() => ctrl.setActiveSetupSection("victory")}
                onKeyDown={(e) => handleSetupAccordionKeyDown(e, "victory")}
              >
                <span className="kin-combat-setup-group__left">
                  {state.activeSetupSection === "victory" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>승리 조건 · 표본 수</span>
                </span>
                <span className="kin-combat-setup-group__meta">
                  {state.victory.breakLossThreshold === null
                    ? "전 결합"
                    : `KO ${state.victory.breakLossThreshold}개`}{" "}
                  · {Number.isFinite(state.victory.durationLimitS) ? `${state.victory.durationLimitS} s` : "—"}
                </span>
              </button>

              {state.activeSetupSection === "victory" && (
                <div className="kin-combat-setup-group__body" data-combat-setup-section="victory">
                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label
                        className="kin-combat-field__label"
                        htmlFor={`${headingId}-ko-threshold`}
                      >
                        파단 KO 임계 결합 수
                      </label>
                      <ValueBadge kind={state.victory.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-ko-threshold`}
                        type="number"
                        step="1"
                        min={1}
                        className="kin-combat-field__input"
                        data-combat-ctl="break-threshold-input"
                        value={state.victory.breakLossThreshold ?? ""}
                        placeholder="비우면 전 결합"
                        disabled={state.phase === "running"}
                        onChange={(e) => {
                          const raw = e.target.value.trim();
                          ctrl.updateVictoryConfig({
                            breakLossThreshold: raw === "" ? null : Number(raw),
                          });
                        }}
                      />
                      <span className="kin-combat-field__unit">개</span>
                    </div>
                  </div>

                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label
                        className="kin-combat-field__label"
                        htmlFor={`${headingId}-duration`}
                      >
                        제한 시간
                      </label>
                      <ValueBadge kind={state.victory.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-duration`}
                        type="number"
                        step="5"
                        min={5}
                        className="kin-combat-field__input"
                        data-combat-ctl="duration-limit-input"
                        value={Number.isFinite(state.victory.durationLimitS) ? state.victory.durationLimitS : ""}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateVictoryConfig({
                            durationLimitS: parsePositiveNumber(e.target.value),
                          })
                        }
                      />
                      <span className="kin-combat-field__unit">s</span>
                    </div>
                  </div>

                  <div className="kin-combat-field">
                    <label
                      className="kin-combat-field__label"
                      htmlFor={`${headingId}-timeout-policy`}
                    >
                      시간 초과 판정 정책
                    </label>
                    <select
                      id={`${headingId}-timeout-policy`}
                      className="kin-combat-field__select"
                      data-combat-ctl="timeout-policy-select"
                      value={state.victory.timeoutPolicy}
                      disabled={state.phase === "running"}
                      onChange={(e) =>
                        ctrl.updateVictoryConfig({
                          timeoutPolicy: e.target.value as CombatTimeoutPolicy,
                        })
                      }
                    >
                      {TIMEOUT_POLICY_OPTIONS.map((opt) => (
                        <option key={opt.value} value={opt.value}>
                          {opt.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <label className="kin-combat-checkbox-row">
                    <input
                      type="checkbox"
                      data-combat-ctl="require-contact-checkbox"
                      checked={state.victory.requireOpponentContact}
                      disabled={state.phase === "running"}
                      onChange={(e) =>
                        ctrl.updateVictoryConfig({ requireOpponentContact: e.target.checked })
                      }
                    />
                    <span>
                      상대 접촉 필수 (탐색 창 {DEFAULT_CONTACT_LOOKBACK_TICKS} 틱 · 기본값)
                    </span>
                  </label>

                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label
                        className="kin-combat-field__label"
                        htmlFor={`${headingId}-verdict-runs`}
                      >
                        다회 판정 표본 수 (n ≥ {MIN_COMBAT_VERDICT_RUNS})
                      </label>
                      <ValueBadge kind={state.verdictRunCountBadge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-verdict-runs`}
                        type="number"
                        step="10"
                        min={MIN_COMBAT_VERDICT_RUNS}
                        max={MAX_VERDICT_RUN_COUNT}
                        className="kin-combat-field__input"
                        data-combat-ctl="verdict-runs-input"
                        value={Number.isFinite(state.verdictRunCount) ? state.verdictRunCount : ""}
                        disabled={state.phase === "running"}
                        onChange={(e) => ctrl.setVerdictRunCount(Number(e.target.value))}
                      />
                      <span className="kin-combat-field__unit">판</span>
                    </div>
                  </div>

                  <p className="kin-combat-card__notice-text">
                    {COMBAT_RESULT_COPY.denominatorDisclosure}
                  </p>
                </div>
              )}
            </div>

            {/* Section 3: 자원 예산 (S4) */}
            <div className="kin-combat-setup-group">
              <button
                type="button"
                className="kin-combat-setup-group__trigger"
                aria-expanded={state.activeSetupSection === "budget"}
                data-combat-setup-trigger="budget"
                onClick={() => ctrl.setActiveSetupSection("budget")}
                onKeyDown={(e) => handleSetupAccordionKeyDown(e, "budget")}
              >
                <span className="kin-combat-setup-group__left">
                  {state.activeSetupSection === "budget" ? <ChevronDownIcon /> : <ChevronRightIcon />}
                  <span>자원 예산 상한</span>
                </span>
                <span
                  className={
                    eligibility.budgetViolations.length > 0
                      ? "kin-combat-setup-group__meta kin-combat-setup-group__meta--danger"
                      : "kin-combat-setup-group__meta"
                  }
                >
                  {eligibility.budgetViolations.length > 0
                    ? `초과 ${eligibility.budgetViolations.length}건 · ${COMBAT_RESULT_COPY.budgetBlockedBadge}`
                    : "예산 이내"}
                </span>
              </button>

              {state.activeSetupSection === "budget" && (
                <div className="kin-combat-setup-group__body" data-combat-setup-section="budget">
                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label className="kin-combat-field__label" htmlFor={`${headingId}-max-mass`}>
                        최대 총질량
                      </label>
                      <ValueBadge kind={state.budget.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-max-mass`}
                        type="number"
                        step="10"
                        min={1}
                        className="kin-combat-field__input"
                        data-combat-ctl="budget-mass-input"
                        value={state.budget.maxMassKg}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateBudget({ maxMassKg: parsePositiveNumber(e.target.value) })
                        }
                      />
                      <span className="kin-combat-field__unit">kg</span>
                    </div>
                  </div>

                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label className="kin-combat-field__label" htmlFor={`${headingId}-max-energy`}>
                        최대 저장·선언 운동에너지
                      </label>
                      <ValueBadge kind={state.budget.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-max-energy`}
                        type="number"
                        step="1000"
                        min={1}
                        className="kin-combat-field__input"
                        data-combat-ctl="budget-energy-input"
                        value={state.budget.maxEnergyJ}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateBudget({ maxEnergyJ: parsePositiveNumber(e.target.value) })
                        }
                      />
                      <span className="kin-combat-field__unit">J</span>
                    </div>
                  </div>

                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label className="kin-combat-field__label" htmlFor={`${headingId}-max-ammo`}>
                        최대 투사체 수
                      </label>
                      <ValueBadge kind={state.budget.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-max-ammo`}
                        type="number"
                        step="1"
                        min={0}
                        className="kin-combat-field__input"
                        data-combat-ctl="budget-ammo-input"
                        value={state.budget.maxAmmo}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateBudget({ maxAmmo: Math.max(0, Math.floor(Number(e.target.value))) })
                        }
                      />
                      <span className="kin-combat-field__unit">개</span>
                    </div>
                  </div>

                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label className="kin-combat-field__label" htmlFor={`${headingId}-max-heat`}>
                        단순화 열 예산 상한
                      </label>
                      <ValueBadge kind={state.budget.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-max-heat`}
                        type="number"
                        step="1000"
                        min={1}
                        className="kin-combat-field__input"
                        data-combat-ctl="budget-heat-input"
                        value={state.budget.maxHeatJ}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateBudget({ maxHeatJ: parsePositiveNumber(e.target.value) })
                        }
                      />
                      <span className="kin-combat-field__unit">J</span>
                    </div>
                  </div>

                  <div className="kin-combat-field">
                    <div className="kin-combat-field__label-row">
                      <label className="kin-combat-field__label" htmlFor={`${headingId}-heat-diss`}>
                        선형 방열률
                      </label>
                      <ValueBadge kind={state.budget.badge} />
                    </div>
                    <div className="kin-combat-field__control-row">
                      <input
                        id={`${headingId}-heat-diss`}
                        type="number"
                        step="50"
                        min={0}
                        className="kin-combat-field__input"
                        data-combat-ctl="budget-dissipation-input"
                        value={state.budget.heatDissipationW}
                        disabled={state.phase === "running"}
                        onChange={(e) =>
                          ctrl.updateBudget({
                            heatDissipationW: parsePositiveNumber(e.target.value),
                          })
                        }
                      />
                      <span className="kin-combat-field__unit">W</span>
                    </div>
                  </div>

                  <p className="kin-combat-card__notice-text">{COMBAT_RESULT_COPY.heatRuleLabel}</p>

                  {eligibility.budgetViolations.length > 0 && (
                    <div
                      className="kin-combat-budget-row kin-combat-budget-row--exceeded"
                      data-combat-setup-budget-violations="1"
                    >
                      <div className="kin-combat-budget-row__head">
                        <span>예산 초과 항목</span>
                        <span className="kin-combat-budget-row__blocker">
                          ■ {COMBAT_RESULT_COPY.budgetBlockedBadge}
                        </span>
                      </div>
                      <ul className="kin-combat-list">
                        {eligibility.budgetViolations.map((vio) => (
                          <li
                            key={`${vio.side}-${vio.metric}`}
                            className="kin-combat-budget-row__blocker"
                          >
                            ■ {vio.reasonKo} ({vio.actualText} / 상한 {vio.limitText})
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}

                  <button
                    type="button"
                    className="kin-combat-btn kin-combat-btn--ghost"
                    data-combat-ctl="reset-defaults"
                    disabled={state.phase === "running"}
                    onClick={() => ctrl.resetDefaults()}
                  >
                    기본 규칙·예산으로 되돌리기
                  </button>
                </div>
              )}
            </div>
          </div>

          <div className="kin-combat-screen__footer-row">
            <span className="kin-combat-card__notice-text">{COMBAT_RESULT_COPY.l3Notice}</span>
            <button
              type="button"
              className="kin-combat-btn kin-combat-btn--secondary"
              data-combat-ctl="open-result-tab"
              onClick={() => ctrl.setActiveTab("result")}
            >
              결과 카드 보기
            </button>
          </div>
        </div>
      ) : (
        <div className="kin-combat-screen__result-wrap" data-combat-result-tab="1">
          <CombatResultCard
            input={resultInput}
            defaultExpandedSection={defaultResultSection}
            onSelectDamageEvent={onSelectDamageEvent}
            onInspectBadge={handleInspectBadge}
            onRejudge={handleRejudge}
            onOpenReplay={onOpenReplay}
            onCancelRun={handleCancel}
            onRetryError={handleRejudge}
            onEditBudget={handleEditBudgetFromCard}
          />
        </div>
      )}
    </section>
  );
}
