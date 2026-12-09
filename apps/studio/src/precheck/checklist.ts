/**
 * Integrated pre-run checklist (`X-11`, Issue #454; SC-15 S1, S6, S7, S16, S17).
 *
 * Unifies all pre-run L0 diagnostics into one deduplicated, viewport-linked checklist:
 * - C-02c validator findings (`overlap`, `floating`, `invalid_snap`, `forbidden`, etc.)
 * - C-06 / C-07 missing part/material definitions (`MissingDefinition`, `OpenReport`)
 * - X-01d compiler errors (all 17 `CompileErrorCode` values, including `compile_reason` wire payloads)
 * - X-03a / X-03b / X-03c analytic statics warnings (`Tipover`, `StaticLoads`, `GroundOverlap`)
 * - X-06 thrust center / off-center torque / pure-couple diagnostics
 * - X-07 thrust-to-weight / propellant burn-time diagnostics (no propellant, unmetered thrusters)
 * - X-09 simultaneous separator + thruster schedule advisories
 * - Direct client-side `Project` inspection for unattached parts, overlaps, floating components,
 *   missing definitions, unactuated drive parts, unmetered thrusters, and schedule conflicts
 *
 * Honesty & design invariants (`docs/plan/values.md` V1, V2, V3, V5; `design/briefs/sc-15.md`):
 * 1. Every row leads with the `L0` (`해석 계산`) evidence tag and carries the non-dismissible
 *    honesty statement: `"이 패널의 값은 모두 L0 해석 계산입니다. 판정이 아닙니다."`.
 * 2. Blocking vs advisory is distinguished by explicit Korean text (`실행을 막음` / `알림`),
 *    shape glyph (`■` / `○`), and sort order (blocking first) — NEVER by green/red pass/fail color.
 *    Every row shares `--kin-color-evidence-l0`.
 * 3. Same root cause reported by multiple subsystems (e.g., X-01d `floating` + C-02c `floating` +
 *    X-03a `support_none`, or X-07 `no_propellant` + Project scan) is merged into ONE row with
 *    combined targets (`×N`) and merged sources; if any source is blocking, the merged row blocks.
 * 4. Clicking a row highlights its parts/joints in the viewport (`뷰포트에서 강조 중`) and supports
 *    jump-to-part selection + progressive-disclosure detail (`자세히`) with a single-line guidance
 *    hint. Auto-fix buttons are strictly out of scope.
 * 5. Blocking items gate `run` (`실행하기`), `verdict` (`판정 실행`), and — for missing
 *    definitions — `export_halo` (`내보내기`), using focusable `aria-disabled="true"` with explicit
 *    Korean reason text and popover (SC-15 S16). Advisory-only checklists NEVER block execution.
 * 6. Zero `primary` buttons inside the checklist panel or popover (SC-15 rule 3).
 * 7. Zero hardcoded planet gravity or liquid density literals.
 */

import type {
  ActuateEntry,
  Actuator,
  CatalogDifference,
  Instance,
  Joint,
  MissingDefinition,
  OpenReport,
  PartDef,
  Project,
  Reason,
  ReasonCode,
  Ref,
  SeparateEntry,
} from "@kinetra/schemas";
import { createElement, useEffect, useId, useMemo, useRef, useState } from "react";
import type { KeyboardEvent, ReactElement, ReactNode } from "react";
import {
  buildInstanceWorldBodies,
  doBodySetsOverlap,
  lowestWorldZ,
  type ConvexBody,
} from "../snap/geometry.ts";
import {
  buildPrecheckReport,
  FORBIDDEN_PRECHECK_VERDICT_TERMS,
  PRECHECK_EVIDENCE_LABEL,
  PRECHECK_EVIDENCE_LEVEL,
  type PrecheckDerivationOptions,
  type PrecheckInput,
  type PrecheckMetric,
  type PrecheckReport,
  type PrecheckWarning,
  type PrecheckWarningCategory,
} from "./contract.ts";

// ---------------------------------------------------------------------------
// 1. Canonical SC-15 & V1 constants (zero forbidden terms, zero pass/fail color)
// ---------------------------------------------------------------------------

export const CHECKLIST_EVIDENCE_LEVEL = PRECHECK_EVIDENCE_LEVEL;
export const CHECKLIST_EVIDENCE_LABEL = PRECHECK_EVIDENCE_LABEL;
export const CHECKLIST_EVIDENCE_TOKEN = "--kin-color-evidence-l0" as const;

export const CHECKLIST_HONESTY_NOTE =
  "이 패널의 값은 모두 L0 해석 계산입니다. 판정이 아닙니다." as const;

export const CHECKLIST_EVIDENCE_POPOVER_NOTE =
  "L0 조립: 질량, 무게중심, 정역학 경고, 추력중심·추력선, 행성별 추력 대 중량비와 연소 시간 · 해석 계산 · 판정이 아닙니다" as const;

export const CHECKLIST_EMPTY_MESSAGE_KO =
  "이 점검이 보는 범위에서 걸린 항목이 없습니다. 판정이 아닙니다" as const;

export const CHECKLIST_ADVISORY_ONLY_MESSAGE_KO =
  "실행을 막는 점검이 없습니다. 실행하기는 막히지 않습니다" as const;

export const CHECKLIST_NO_AUTOFIX_HINT_KO =
  "줄을 누르면 뷰포트에서 강조합니다. 고쳐 주지는 않습니다." as const;

export const CHECKLIST_HIGHLIGHT_STATUS_KO = "뷰포트에서 강조 중" as const;

export const CHECKLIST_OFFLINE_REASON_KO = "엔진에 연결되어야 실행할 수 있습니다" as const;

export const CHECKLIST_SEVERITY_LABELS = Object.freeze({
  blocking: "실행을 막음",
  advisory: "알림",
} as const);

export const CHECKLIST_SEVERITY_GLYPHS = Object.freeze({
  blocking: "■",
  advisory: "○",
} as const);

export const CHECKLIST_OPERATION_LABELS = Object.freeze({
  run: "실행하기",
  verdict: "판정 실행",
  export_halo: "내보내기",
} as const);

/**
 * Terms strictly forbidden in X-11 checklist output (V1 + SC-15 4.2 + design-system.md §9).
 */
export const FORBIDDEN_CHECKLIST_TERMS = [
  ...FORBIDDEN_PRECHECK_VERDICT_TERMS,
  "실제와 똑같이",
  "검증됨",
  "보장",
  "판정했",
  "성공 확인",
  "통과",
  "뜬다",
  "못 뜬다",
  "확정했",
  "정밀 해석",
  "Engineer's Report",
  "Action Groups",
  "Staging",
  "Time warp",
  "Kerbal",
  "KSP",
] as const;

export const DEFAULT_PLACEMENT_TOLERANCE_M = 1e-6;
export const DEFAULT_MOMENT_ARM_WARNING_M = 1e-4;
export const DEFAULT_SEPARATION_TIME_TOLERANCE_S = 1e-6;

// ---------------------------------------------------------------------------
// 2. Domain types (X-01d, C-02c, C-06/C-07, X-03a/b/c, X-06, X-07, X-09)
// ---------------------------------------------------------------------------

export type ChecklistSeverity = "blocking" | "advisory";

export type ChecklistOperation = "run" | "verdict" | "export_halo";

export type ChecklistSourceKind =
  | "compile_error"
  | "validator"
  | "missing_definition"
  | "statics"
  | "thrust"
  | "twr"
  | "separation"
  | "project_scan";

/**
 * Closed set of X-01d compiler error codes (`packages/engine/src/kinetra_engine/compiler/errors.py`).
 */
export const COMPILE_ERROR_CODES = [
  "planet",
  "no_instance",
  "part",
  "no_curve",
  "snap_mismatch",
  "axis_mismatch",
  "fixed_loop",
  "welded_joint",
  "loop",
  "not_one_piece",
  "floating",
  "spring_joint",
  "motor_joint",
  "no_current",
  "separation_unjoined",
  "separation_conflict",
  "separation_twice",
] as const;

export type CompileErrorCode = (typeof COMPILE_ERROR_CODES)[number];

const COMPILE_ERROR_CODE_SET: ReadonlySet<string> = new Set(COMPILE_ERROR_CODES);

/** Structured X-01d compile error payload from core or client pre-validation. */
export interface CompileErrorInput {
  readonly code: CompileErrorCode;
  readonly message: string;
  readonly instances?: readonly string[];
  readonly parts?: readonly string[];
  readonly joints?: readonly string[];
  readonly actuators?: readonly string[];
}

/** X-06 thrust-center diagnostic snapshot (mirrors `kinetra_engine.statics.thrust_center.ThrustCenter`). */
export interface ThrustThrusterCheckEntry {
  readonly actuator: string;
  readonly instance: string;
  readonly thrustN: number;
  readonly tankEmpty?: boolean;
}

export interface ThrustCheckInput {
  readonly basis: "schedule" | "max_thrust";
  readonly timeS?: number | null;
  readonly thrusters: readonly ThrustThrusterCheckEntry[];
  readonly momentArmM?: number | null;
  readonly torqueMagnitudeNm?: number | null;
  readonly resultantForceN?: number | null;
  readonly coupleOnly?: boolean;
}

/** X-07 TWR / burn-time diagnostic snapshot (mirrors `kinetra_engine.statics.twr.ThrustToWeight`). */
export interface TwrThrusterBurnEntry {
  readonly actuator: string;
  readonly instance: string;
  readonly tank: string | null;
  readonly burnTimeS: number | null;
  readonly noValueReason?: "no_propellant" | null;
}

export interface TwrCheckInput {
  readonly noValueReason?: "no_thruster" | null;
  readonly thrusters?: readonly TwrThrusterBurnEntry[];
}

/** X-09 separation + thruster simultaneous schedule entry overlap. */
export interface SeparationOverlapInput {
  readonly separatorId: string;
  readonly actuatorId: string;
  readonly thrusterInstanceId: string;
  readonly separateEntryId?: string;
  readonly actuateEntryId?: string;
  readonly atS: number;
}

/**
 * Canonical deduplication key: findings from any source sharing one `ChecklistCauseKey`
 * are collapsed into a single checklist row.
 */
export type ChecklistCauseKey =
  | "missing_part_definition"
  | "missing_material_definition"
  | "invalid_planet"
  | "no_instance"
  | "invalid_part_compile"
  | "part_overlap"
  | "ground_overlap"
  | "floating_assembly"
  | "unattached_parts"
  | "invalid_snap"
  | "joint_axis_mismatch"
  | "fixed_joint_loop"
  | "welded_joint"
  | "kinematic_loop"
  | "actuator_no_curve"
  | "spring_joint_invalid"
  | "motor_joint_invalid"
  | "motor_no_current_spec"
  | "separation_unjoined"
  | "separation_conflict"
  | "separation_twice"
  | "validator_forbidden"
  | "validator_invalid_project"
  | "thruster_no_propellant"
  | "no_actuators"
  | "unactuated_drive_part"
  | "unscheduled_actuator"
  | "tipover_unstable"
  | "tipover_low_margin"
  | "support_degenerate"
  | "joint_exceeds_threshold"
  | "joint_near_threshold"
  | "joint_free_axis_load"
  | "joint_indeterminate_interval"
  | "thrust_off_center"
  | "thrust_pure_couple"
  | "separation_thruster_simultaneous"
  | "catalog_difference";

export type ChecklistTargetKind =
  | "instance"
  | "joint"
  | "actuator"
  | "part"
  | "material"
  | "schedule_entry"
  | "prop"
  | "assembly";

export interface ChecklistTarget {
  readonly kind: ChecklistTargetKind;
  readonly id: string;
  readonly label: string;
  readonly instanceIds: readonly string[];
  readonly jointIds: readonly string[];
}

export interface ChecklistItem {
  readonly id: string;
  readonly causeKey: ChecklistCauseKey;
  readonly evidenceLevel: typeof CHECKLIST_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof CHECKLIST_EVIDENCE_LABEL;
  readonly severity: ChecklistSeverity;
  readonly severityLabel: string;
  readonly severityGlyph: string;
  readonly colorToken: typeof CHECKLIST_EVIDENCE_TOKEN;
  readonly blocksOperations: readonly ChecklistOperation[];
  readonly title: string;
  readonly detail: string;
  readonly guidance: string;
  readonly targets: readonly ChecklistTarget[];
  readonly targetIds: readonly string[];
  readonly highlightInstanceIds: readonly string[];
  readonly highlightJointIds: readonly string[];
  readonly targetSummary: string;
  readonly targetCount: number;
  readonly sources: readonly ChecklistSourceKind[];
  readonly sourceCount: number;
  readonly metrics: readonly PrecheckMetric[];
  readonly missingDefinitions: readonly MissingDefinition[];
}

export interface OperationGateState {
  readonly operation: ChecklistOperation;
  readonly label: string;
  readonly allowed: boolean;
  readonly ariaDisabled: boolean;
  readonly engineOffline: boolean;
  readonly blockingItems: readonly ChecklistItem[];
  readonly missingDefinitions: readonly MissingDefinition[];
  readonly blockingCount: number;
  readonly reasonSummary: string | null;
}

export interface ChecklistHighlightState {
  readonly activeItemId: string | null;
  readonly expandedItemId: string | null;
  readonly highlightedInstanceIds: readonly string[];
  readonly highlightedJointIds: readonly string[];
  readonly highlightedTargetIds: readonly string[];
  readonly focusTargetId: string | null;
  readonly statusText: string | null;
}

export interface PrecheckChecklistOptions {
  /** Moment-arm threshold [m] above which off-center thrust raises an advisory. Default `1e-4` m. */
  readonly momentArmWarningM?: number;
  /** Placement overlap / floating tolerance [m] for client-side Project scan. Default `1e-6` m. */
  readonly placementToleranceM?: number;
  /** Time tolerance [s] for detecting separator + thruster simultaneous schedule firing. Default `1e-6` s. */
  readonly separationTimeToleranceS?: number;
  /**
   * When `true`, unmetered thrusters without a propellant tank (`supply === null`) are classified
   * as `blocking` (SC-15 S1 strict preflight mode). Default `false` (advisory, matching X-01c).
   */
  readonly treatUnmeteredThrusterAsBlocking?: boolean;
  /** Optional display labels keyed by instance/joint/part/actuator ID. */
  readonly displayLabels?: Readonly<Record<string, string>>;
}

export interface PrecheckChecklistInput {
  readonly project?: Project | null;
  readonly precheck?: PrecheckInput | null;
  readonly precheckReport?: PrecheckReport | null;
  readonly precheckOptions?: PrecheckDerivationOptions;
  readonly compileErrors?: readonly CompileErrorInput[];
  readonly validationReasons?: readonly Reason[];
  readonly missingDefinitions?: readonly MissingDefinition[];
  readonly openReport?: OpenReport | null;
  readonly thrust?: ThrustCheckInput | null;
  readonly twr?: TwrCheckInput | null;
  readonly separationOverlaps?: readonly SeparationOverlapInput[];
  readonly engineOnline?: boolean;
  /** When `project` is given, run lightweight client-side structural/placement/schedule scan. Default `true`. */
  readonly scanProject?: boolean;
  readonly options?: PrecheckChecklistOptions;
}

export interface PrecheckChecklistReport {
  readonly evidenceLevel: typeof CHECKLIST_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof CHECKLIST_EVIDENCE_LABEL;
  readonly honestyNote: typeof CHECKLIST_HONESTY_NOTE;
  readonly items: readonly ChecklistItem[];
  readonly blockingItems: readonly ChecklistItem[];
  readonly advisoryItems: readonly ChecklistItem[];
  readonly totalCount: number;
  readonly blockingCount: number;
  readonly advisoryCount: number;
  /** Number of duplicate raw findings merged into existing rows (`rawCount - totalCount`). */
  readonly deduplicatedCount: number;
  readonly missingDefinitions: readonly MissingDefinition[];
  readonly gates: Readonly<Record<ChecklistOperation, OperationGateState>>;
  readonly canRun: boolean;
  readonly canJudge: boolean;
  readonly canExportHalo: boolean;
  readonly headerSummary: string;
  readonly headerMeta: string;
  readonly emptyMessage: string | null;
  readonly advisoryOnlyNotice: string | null;
  readonly precheckReport: PrecheckReport | null;
  readonly caveats: readonly string[];
  readonly approximations: readonly string[];
  readonly assumptions: readonly string[];
}

// ---------------------------------------------------------------------------
// 3. Canonical cause metadata catalog (Korean copy, SC-15 compliant)
// ---------------------------------------------------------------------------

interface CauseSpec {
  readonly defaultSeverity: ChecklistSeverity;
  readonly defaultBlocks: readonly ChecklistOperation[];
  readonly title: string;
  readonly guidance: string;
  readonly priority: number;
}

const ALL_OPS: readonly ChecklistOperation[] = ["run", "verdict", "export_halo"];
const RUN_AND_VERDICT_OPS: readonly ChecklistOperation[] = ["run", "verdict"];
const NO_OPS: readonly ChecklistOperation[] = [];

const CAUSE_SPECS: Readonly<Record<ChecklistCauseKey, CauseSpec>> = {
  missing_part_definition: {
    defaultSeverity: "blocking",
    defaultBlocks: ALL_OPS,
    title: "부품 정의 없음",
    guidance:
      "빠진 부품 정의를 다시 연결하거나 해당 자리표시 부품을 지우세요. 자동으로 고치지 않습니다.",
    priority: 10,
  },
  missing_material_definition: {
    defaultSeverity: "blocking",
    defaultBlocks: ALL_OPS,
    title: "재질 정의 없음",
    guidance:
      "빠진 재질 정의를 다시 연결하거나 인스턴스의 재질을 다른 재질로 지정하세요. 자동으로 고치지 않습니다.",
    priority: 11,
  },
  no_instance: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "배치된 부품이 없습니다",
    guidance: "라이브러리에서 부품을 하나 이상 작업대에 놓으세요. 자동으로 고치지 않습니다.",
    priority: 15,
  },
  invalid_planet: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "행성 데이터를 읽을 수 없습니다",
    guidance: "지구·화성·달 가운데 지원되는 행성을 다시 선택하세요. 자동으로 고치지 않습니다.",
    priority: 16,
  },
  invalid_part_compile: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "부품 치수 또는 형상을 컴파일할 수 없습니다",
    guidance: "문제가 난 부품의 파라미터 값과 형상 정의를 확인하세요. 자동으로 고치지 않습니다.",
    priority: 18,
  },
  ground_overlap: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "지면 아래로 파고든 부품이 있습니다",
    guidance: "지면(z = 0) 위로 부품을 옮겨 겹침을 없애세요. 자동으로 고치지 않습니다.",
    priority: 20,
  },
  part_overlap: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "부품이 서로 또는 지형 소품과 겹칩니다",
    guidance: "겹친 부품의 위치나 자세를 조정해 간섭을 없애세요. 자동으로 고치지 않습니다.",
    priority: 21,
  },
  floating_assembly: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "지면에 닿지 않고 공중에 떠 있는 조립체가 있습니다",
    guidance:
      "부품을 지면(z = 0) 또는 지형 소품에 닿게 내리거나 받침 구조와 결합하세요. 자동으로 고치지 않습니다.",
    priority: 22,
  },
  unattached_parts: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "결합되지 않은 떨어진 부품 묶음이 있습니다",
    guidance:
      "떨어져 있는 부품들을 스냅 결합으로 하나의 조립체로 잇거나 불필요한 부품을 지우세요. 자동으로 고치지 않습니다.",
    priority: 23,
  },
  invalid_snap: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "스냅 포인트가 맞지 않거나 호환되지 않는 결합이 있습니다",
    guidance:
      "호환되는 스냅 포인트끼리 맞닿도록 부품을 다시 스냅하거나 결합을 수정하세요. 자동으로 고치지 않습니다.",
    priority: 24,
  },
  joint_axis_mismatch: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "힌지·슬라이더의 두 스냅 축이 일치하지 않습니다",
    guidance:
      "결합된 두 부품의 회전을 맞춰 힌지·슬라이더 축이 한 직선이 되게 조정하세요. 자동으로 고치지 않습니다.",
    priority: 25,
  },
  fixed_joint_loop: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "고정 결합이 닫힌 고리를 이룹니다",
    guidance: "고정 결합 고리를 만드는 중복 결합 중 하나를 제거하세요. 자동으로 고치지 않습니다.",
    priority: 26,
  },
  welded_joint: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "고정 결합으로 이미 한 몸체인 부품 사이에 움직이는 결합이 있습니다",
    guidance:
      "같은 강체로 묶인 두 부품 사이의 중복 고정 결합이나 힌지·슬라이더 결합을 정리하세요. 자동으로 고치지 않습니다.",
    priority: 27,
  },
  kinematic_loop: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "힌지·슬라이더 결합이 닫힌 기구 고리를 이룹니다",
    guidance:
      "현재 컴파일러는 트리 구조만 지원하므로 닫힌 고리를 이루는 결합 하나를 분리하세요. 자동으로 고치지 않습니다.",
    priority: 28,
  },
  actuator_no_curve: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "구동 곡선이 없는 부품에 액추에이터가 달려 있습니다",
    guidance:
      "모터·추력기 역할이 있는 부품으로 바꾸거나 해당 액추에이터를 제거하세요. 자동으로 고치지 않습니다.",
    priority: 30,
  },
  spring_joint_invalid: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "스프링·댐퍼가 슬라이더 결합에 올바르게 연결되지 않았습니다",
    guidance:
      "스프링·댐퍼 부품이 정확히 하나의 슬라이더 결합에만 연결되도록 결합을 정리하세요. 자동으로 고치지 않습니다.",
    priority: 31,
  },
  motor_joint_invalid: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "모터 액추에이터가 힌지 결합에 연결되지 않았습니다",
    guidance: "모터 액추에이터의 대상을 힌지 결합으로 지정하세요. 자동으로 고치지 않습니다.",
    priority: 32,
  },
  motor_no_current_spec: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "배터리에 연결된 모터에 전류 사양이 없습니다",
    guidance:
      "모터 부품 정의에 무부하 전류와 구속 전류 사양을 추가하거나 배터리 연결을 해제하세요. 자동으로 고치지 않습니다.",
    priority: 33,
  },
  separation_unjoined: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "분리 스케줄의 분리기 face_b에 연결된 부품이 없습니다",
    guidance:
      "분리기의 face_b 스냅 포인트에 부품을 결합하거나 분리 스케줄 항목을 제거하세요. 자동으로 고치지 않습니다.",
    priority: 34,
  },
  separation_conflict: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "같은 분리기에 같은 시점의 분리 항목이 중복되었습니다",
    guidance: "중복된 분리 스케줄 항목 중 하나를 지우세요. 자동으로 고치지 않습니다.",
    priority: 35,
  },
  separation_twice: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "같은 분리기를 두 번 분리하도록 예약되어 있습니다",
    guidance:
      "분리는 되돌릴 수 없으므로 분리기마다 하나의 분리 항목만 남기세요. 자동으로 고치지 않습니다.",
    priority: 36,
  },
  validator_forbidden: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "허용되지 않은 값 변경 요청이 포함되었습니다",
    guidance:
      "행성 상수·재료 카탈로그·판정 필드는 직접 수정할 수 없습니다. 입력을 되돌리세요. 자동으로 고치지 않습니다.",
    priority: 38,
  },
  validator_invalid_project: {
    defaultSeverity: "blocking",
    defaultBlocks: RUN_AND_VERDICT_OPS,
    title: "설계 검증 오류가 있습니다",
    guidance: "지목된 부품이나 결합의 참조와 값을 확인하세요. 자동으로 고치지 않습니다.",
    priority: 39,
  },
  thruster_no_propellant: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "추진제 없는 추력기",
    guidance:
      "추진제 탱크를 결합해 연결하거나 추력기 설정을 확인하세요. 자동으로 고치지 않습니다.",
    priority: 50,
  },
  no_actuators: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "구동 액추에이터가 없습니다",
    guidance:
      "모터나 추력기 액추에이터를 추가해 설계를 구동할 수 있습니다. 자동으로 고치지 않습니다.",
    priority: 52,
  },
  unactuated_drive_part: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "구동이 연결되지 않은 구동 부품이 있습니다",
    guidance:
      "모터·추력기 부품에 액추에이터를 연결해야 실행 중 힘을 낼 수 있습니다. 자동으로 고치지 않습니다.",
    priority: 53,
  },
  unscheduled_actuator: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "제어 스케줄이 없는 액추에이터가 있습니다",
    guidance:
      "제어 스케줄에 항목을 추가하거나 실행 모드에서 수동 조종으로 구동하세요. 자동으로 고치지 않습니다.",
    priority: 54,
  },
  tipover_unstable: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "무게중심이 지지 다각형 밖입니다. 이 모델에서는 전복할 수 있습니다",
    guidance:
      "받침 폭을 넓히거나 무게중심 위치를 지지 다각형 안으로 옮겨 보세요. 자동으로 고치지 않습니다.",
    priority: 60,
  },
  support_degenerate: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "지지 영역이 점 또는 선 접촉이라 정적 안정 여유가 없습니다",
    guidance:
      "세 곳 이상이 지면에 닿도록 받침 구조를 배치해 지지 다각형을 넓히세요. 자동으로 고치지 않습니다.",
    priority: 61,
  },
  tipover_low_margin: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "전복각이 작아 작은 기울기에도 넘어질 수 있습니다",
    guidance: "무게중심을 낮추거나 받침 간격을 넓혀 보세요. 자동으로 고치지 않습니다.",
    priority: 62,
  },
  joint_exceeds_threshold: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "결합부 정적 하중이 파단 임계를 넘습니다",
    guidance:
      "해당 결합의 파단 임계나 지지 구조를 점검하고 하중을 분산해 보세요. 자동으로 고치지 않습니다.",
    priority: 65,
  },
  joint_near_threshold: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "결합부 정적 하중이 파단 임계에 가깝습니다",
    guidance: "동적 하중에 대비해 결합 강도나 무게 배치를 확인하세요. 자동으로 고치지 않습니다.",
    priority: 66,
  },
  joint_free_axis_load: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "자유축에 정적 하중이 걸리는 결합이 있습니다",
    guidance:
      "저장된 자세를 유지하려면 모터·한계·스프링 설정을 확인하세요. 자동으로 고치지 않습니다.",
    priority: 67,
  },
  joint_indeterminate_interval: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "정적 하중이 부정정 구간으로만 계산되는 결합이 있습니다",
    guidance:
      "보수적 상·하한을 참고하고 실제 하중 분배는 실행 결과에서 확인하세요. 자동으로 고치지 않습니다.",
    priority: 68,
  },
  thrust_off_center: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "추력선이 무게중심에서 벗어나 토크가 생깁니다",
    guidance:
      "추력기 배치나 질량 분포를 조정해 추력선을 무게중심에 가깝게 맞춰 보세요. 자동으로 고치지 않습니다.",
    priority: 70,
  },
  thrust_pure_couple: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "추력 합력이 0이고 짝힘 토크만 작용합니다",
    guidance:
      "추력기 노즐 방향이 서로 상쇄되지 않도록 배치와 방향을 확인하세요. 자동으로 고치지 않습니다.",
    priority: 71,
  },
  separation_thruster_simultaneous: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "분리기와 추력기가 같은 시점에 작동합니다",
    guidance:
      "분리 시점과 추력기 점화 구간이 겹치지 않도록 제어 스케줄을 확인하세요. 자동으로 고치지 않습니다.",
    priority: 72,
  },
  catalog_difference: {
    defaultSeverity: "advisory",
    defaultBlocks: NO_OPS,
    title: "카탈로그와 다른 정의를 사용 중입니다",
    guidance:
      "프로젝트에 저장된 정의가 그대로 쓰입니다. 의도한 사양인지 확인하세요. 자동으로 고치지 않습니다.",
    priority: 80,
  },
};

// ---------------------------------------------------------------------------
// 4. Helper utilities (ID resolution, formatting, deduplication accumulator)
// ---------------------------------------------------------------------------

interface ProjectIndex {
  readonly partsById: ReadonlyMap<string, PartDef>;
  readonly instancesById: ReadonlyMap<string, Instance>;
  readonly jointsById: ReadonlyMap<string, Joint>;
  readonly actuatorsById: ReadonlyMap<string, Actuator>;
  readonly materialIds: ReadonlySet<string>;
  readonly displayLabels: Readonly<Record<string, string>>;
}

function buildProjectIndex(
  project: Project | null | undefined,
  displayLabels?: Readonly<Record<string, string>>,
): ProjectIndex {
  const partsById = new Map<string, PartDef>();
  const instancesById = new Map<string, Instance>();
  const jointsById = new Map<string, Joint>();
  const actuatorsById = new Map<string, Actuator>();
  const materialIds = new Set<string>();

  if (project?.design) {
    for (const part of project.design.parts ?? []) {
      partsById.set(part.id, part);
    }
    for (const mat of project.design.materials ?? []) {
      materialIds.add(mat.id);
    }
    for (const inst of project.design.instances ?? []) {
      instancesById.set(inst.id, inst);
    }
    for (const joint of project.design.joints ?? []) {
      jointsById.set(joint.id, joint);
    }
    for (const act of project.design.actuators ?? []) {
      actuatorsById.set(act.id, act);
    }
  }

  return {
    partsById,
    instancesById,
    jointsById,
    actuatorsById,
    materialIds,
    displayLabels: displayLabels ?? {},
  };
}

function resolveLabel(kind: ChecklistTargetKind, id: string, index: ProjectIndex): string {
  const override = index.displayLabels[id];
  if (override) return override;
  if (kind === "instance") {
    const inst = index.instancesById.get(id);
    if (inst) {
      const part = index.partsById.get(inst.part);
      return part ? `${part.name} (${inst.id})` : inst.id;
    }
  }
  if (kind === "part") {
    const part = index.partsById.get(id);
    if (part) return part.name;
  }
  if (kind === "joint") {
    const joint = index.jointsById.get(id);
    if (joint) return `${joint.id} (${joint.a.instance} ↔ ${joint.b.instance})`;
  }
  if (kind === "actuator") {
    const act = index.actuatorsById.get(id);
    if (act) return `${act.id} (${act.instance})`;
  }
  return id;
}

function makeTarget(
  kind: ChecklistTargetKind,
  id: string,
  index: ProjectIndex,
  extraInstanceIds: readonly string[] = [],
  extraJointIds: readonly string[] = [],
): ChecklistTarget {
  const instSet = new Set<string>(extraInstanceIds);
  const jointSet = new Set<string>(extraJointIds);

  if (kind === "instance") {
    instSet.add(id);
  } else if (kind === "joint") {
    jointSet.add(id);
    const j = index.jointsById.get(id);
    if (j) {
      instSet.add(j.a.instance);
      instSet.add(j.b.instance);
    }
  } else if (kind === "actuator") {
    const a = index.actuatorsById.get(id);
    if (a) {
      instSet.add(a.instance);
      if (a.joint) jointSet.add(a.joint);
    }
  } else if (kind === "part") {
    for (const inst of index.instancesById.values()) {
      if (inst.part === id) instSet.add(inst.id);
    }
  } else if (kind === "material") {
    for (const inst of index.instancesById.values()) {
      if (inst.material === id) instSet.add(inst.id);
    }
  }

  return {
    kind,
    id,
    label: resolveLabel(kind, id, index),
    instanceIds: [...instSet],
    jointIds: [...jointSet],
  };
}

function refToTarget(ref: Ref, index: ProjectIndex): ChecklistTarget {
  switch (ref.kind) {
    case "instance":
      return makeTarget("instance", ref.id, index);
    case "joint":
      return makeTarget("joint", ref.id, index);
    case "actuator":
      return makeTarget("actuator", ref.id, index);
    case "part":
      return makeTarget("part", ref.id, index);
    case "material":
      return makeTarget("material", ref.id, index);
    case "schedule_entry":
      return makeTarget("schedule_entry", ref.id, index);
    case "prop":
      return makeTarget("prop", ref.id, index);
    case "snap_point": {
      const slashIdx = ref.id.indexOf("/");
      const instId = slashIdx > 0 ? ref.id.slice(0, slashIdx) : ref.id;
      return makeTarget("instance", instId, index);
    }
    case "parameter": {
      const slashIdx = ref.id.indexOf("/");
      const instId = slashIdx > 0 ? ref.id.slice(0, slashIdx) : ref.id;
      return makeTarget("instance", instId, index);
    }
    default:
      return makeTarget("assembly", ref.id, index);
  }
}

interface RawFinding {
  readonly causeKey: ChecklistCauseKey;
  readonly source: ChecklistSourceKind;
  readonly severity?: ChecklistSeverity;
  readonly blocksOperations?: readonly ChecklistOperation[];
  readonly title?: string;
  readonly detail?: string;
  readonly guidance?: string;
  readonly targets: readonly ChecklistTarget[];
  readonly metrics?: readonly PrecheckMetric[];
  readonly missingDefinitions?: readonly MissingDefinition[];
}

interface MergedBucket {
  readonly causeKey: ChecklistCauseKey;
  severity: ChecklistSeverity;
  readonly blocksOps: Set<ChecklistOperation>;
  title: string;
  readonly details: string[];
  readonly detailSet: Set<string>;
  guidance: string;
  readonly targetsByKey: Map<string, ChecklistTarget>;
  readonly sources: ChecklistSourceKind[];
  readonly sourceSet: Set<ChecklistSourceKind>;
  sourceCount: number;
  readonly metricsByLabel: Map<string, PrecheckMetric>;
  readonly missingByKey: Map<string, MissingDefinition>;
}

function mergeMissingDefinition(
  existing: MissingDefinition | undefined,
  incoming: MissingDefinition,
): MissingDefinition {
  if (!existing) {
    return {
      kind: incoming.kind,
      id: incoming.id,
      instances: [...new Set(incoming.instances)],
    };
  }
  const merged = new Set<string>(existing.instances);
  for (const id of incoming.instances) merged.add(id);
  return {
    kind: existing.kind,
    id: existing.id,
    instances: [...merged],
  };
}

function formatTargetSummary(
  targets: readonly ChecklistTarget[],
  index: ProjectIndex,
): string {
  if (targets.length === 0) return "조립체 전체";

  // Prefer instance targets for concise part-group summary (e.g., "냉가스 추력기 ×2").
  const instanceTargets = targets.filter((t) => t.kind === "instance");
  const primaryList = instanceTargets.length > 0 ? instanceTargets : targets;

  if (primaryList.length === 1) {
    return primaryList[0]!.label;
  }

  // If all instances share one part name, show "<part name> ×N" matching SC-15 S1 ("냉가스 추력기 ×2").
  if (instanceTargets.length > 1) {
    const partNames = new Set<string>();
    for (const t of instanceTargets) {
      const inst = index.instancesById.get(t.id);
      const part = inst ? index.partsById.get(inst.part) : undefined;
      if (part) {
        partNames.add(part.name);
      } else {
        partNames.add("");
      }
    }
    if (partNames.size === 1) {
      const [onlyName] = partNames;
      if (onlyName) return `${onlyName} ×${instanceTargets.length}`;
    }
  }

  return `${primaryList[0]!.label} 외 ${primaryList.length - 1}건 (×${primaryList.length})`;
}

// ---------------------------------------------------------------------------
// 5. Source adapters (X-01d, C-02c, C-06/C-07, X-03a/b/c, X-06, X-07, X-09, Project)
// ---------------------------------------------------------------------------

function compileCodeToCauseKey(code: CompileErrorCode): ChecklistCauseKey {
  switch (code) {
    case "planet":
      return "invalid_planet";
    case "no_instance":
      return "no_instance";
    case "part":
      return "invalid_part_compile";
    case "no_curve":
      return "actuator_no_curve";
    case "snap_mismatch":
      return "invalid_snap";
    case "axis_mismatch":
      return "joint_axis_mismatch";
    case "fixed_loop":
      return "fixed_joint_loop";
    case "welded_joint":
      return "welded_joint";
    case "loop":
      return "kinematic_loop";
    case "not_one_piece":
      return "unattached_parts";
    case "floating":
      return "floating_assembly";
    case "spring_joint":
      return "spring_joint_invalid";
    case "motor_joint":
      return "motor_joint_invalid";
    case "no_current":
      return "motor_no_current_spec";
    case "separation_unjoined":
      return "separation_unjoined";
    case "separation_conflict":
      return "separation_conflict";
    case "separation_twice":
      return "separation_twice";
  }
}

function adaptCompileError(err: CompileErrorInput, index: ProjectIndex): RawFinding {
  const causeKey = compileCodeToCauseKey(err.code);
  const targets: ChecklistTarget[] = [];
  for (const id of err.instances ?? []) targets.push(makeTarget("instance", id, index));
  for (const id of err.joints ?? []) targets.push(makeTarget("joint", id, index));
  for (const id of err.actuators ?? []) targets.push(makeTarget("actuator", id, index));
  for (const id of err.parts ?? []) {
    if (targets.length === 0) {
      targets.push(makeTarget("part", id, index));
    }
  }
  return {
    causeKey,
    source: "compile_error",
    severity: "blocking",
    blocksOperations: RUN_AND_VERDICT_OPS,
    detail: err.message,
    targets,
  };
}

/**
 * Detect whether a `Reason` was encoded by `kinetra_engine.protocol.server.compile_reason`:
 * `"<compile_code>: the design does not compile: ..."`.
 */
function extractCompileCodeFromReason(reason: Reason): CompileErrorCode | null {
  const colonIdx = reason.message.indexOf(":");
  if (colonIdx <= 0) return null;
  const prefix = reason.message.slice(0, colonIdx).trim();
  if (COMPILE_ERROR_CODE_SET.has(prefix)) {
    return prefix as CompileErrorCode;
  }
  return null;
}

function isGroundOverlapMessage(message: string): boolean {
  const lower = message.toLowerCase();
  return (
    lower.includes("ground") ||
    lower.includes("z = 0") ||
    lower.includes("below the ground") ||
    message.includes("지면")
  );
}

function adaptValidationReason(reason: Reason, index: ProjectIndex): RawFinding {
  const refs = reason.ids ?? [];
  const targets = refs.map((r) => refToTarget(r, index));

  // Unwrap wire compile_reason() payloads so they merge identically with CompileErrorInput.
  const embeddedCompileCode = extractCompileCodeFromReason(reason);
  if (embeddedCompileCode !== null) {
    return {
      causeKey: compileCodeToCauseKey(embeddedCompileCode),
      source: "compile_error",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: reason.message,
      targets,
    };
  }

  const code: ReasonCode = reason.code;
  if (code === "missing_definition") {
    const hasMaterialRef = refs.some((r) => r.kind === "material");
    const hasPartRef = refs.some((r) => r.kind === "part");
    const kind: "part" | "material" = hasMaterialRef && !hasPartRef ? "material" : "part";
    const defRef = refs.find((r) => r.kind === kind);
    const instRefs = refs.filter((r) => r.kind === "instance").map((r) => r.id);
    const missingDefinitions: MissingDefinition[] =
      defRef && instRefs.length > 0
        ? [{ kind, id: defRef.id, instances: instRefs }]
        : [];
    return {
      causeKey: kind === "material" ? "missing_material_definition" : "missing_part_definition",
      source: "validator",
      severity: "blocking",
      blocksOperations: ALL_OPS,
      detail: reason.message,
      targets,
      missingDefinitions,
    };
  }

  if (code === "overlap") {
    const causeKey: ChecklistCauseKey = isGroundOverlapMessage(reason.message)
      ? "ground_overlap"
      : "part_overlap";
    return {
      causeKey,
      source: "validator",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: reason.message,
      targets,
    };
  }

  if (code === "floating") {
    return {
      causeKey: "floating_assembly",
      source: "validator",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: reason.message,
      targets,
    };
  }

  if (code === "invalid_snap") {
    return {
      causeKey: "invalid_snap",
      source: "validator",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: reason.message,
      targets,
    };
  }

  if (code === "unknown_id" && refs.some((r) => r.kind === "planet")) {
    return {
      causeKey: "invalid_planet",
      source: "validator",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: reason.message,
      targets,
    };
  }

  if (code === "forbidden") {
    return {
      causeKey: "validator_forbidden",
      source: "validator",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: reason.message,
      targets,
    };
  }

  return {
    causeKey: "validator_invalid_project",
    source: "validator",
    severity: "blocking",
    blocksOperations: RUN_AND_VERDICT_OPS,
    detail: reason.message,
    targets,
  };
}

function adaptMissingDefinition(missing: MissingDefinition, index: ProjectIndex): RawFinding {
  const causeKey: ChecklistCauseKey =
    missing.kind === "material" ? "missing_material_definition" : "missing_part_definition";
  const targets: ChecklistTarget[] = missing.instances.map((instId) =>
    makeTarget("instance", instId, index),
  );
  const kindKo = missing.kind === "material" ? "재질" : "부품";
  return {
    causeKey,
    source: "missing_definition",
    severity: "blocking",
    blocksOperations: ALL_OPS,
    detail: `정의 없음 (${kindKo} '${missing.id}'): ${missing.instances.join(", ")}`,
    targets,
    missingDefinitions: [missing],
  };
}

function adaptCatalogDifference(diff: CatalogDifference, index: ProjectIndex): RawFinding {
  const kindKo = diff.kind === "material" ? "재질" : "부품";
  const target = makeTarget(diff.kind === "material" ? "material" : "part", diff.id, index);
  return {
    causeKey: "catalog_difference",
    source: "missing_definition",
    severity: "advisory",
    blocksOperations: NO_OPS,
    detail: `카탈로그와 다름 (${kindKo} '${diff.id}'): 프로젝트에 담긴 정의를 사용합니다.`,
    targets: [target],
  };
}

function staticsCategoryToCauseKey(category: PrecheckWarningCategory): ChecklistCauseKey {
  switch (category) {
    case "ground_overlap":
      return "ground_overlap";
    case "tipover_unstable":
      return "tipover_unstable";
    case "tipover_low_margin":
      return "tipover_low_margin";
    case "support_degenerate":
      return "support_degenerate";
    case "support_none":
      return "floating_assembly";
    case "joint_exceeds_threshold":
      return "joint_exceeds_threshold";
    case "joint_near_threshold":
      return "joint_near_threshold";
    case "joint_free_axis_load":
      return "joint_free_axis_load";
    case "joint_indeterminate_interval":
      return "joint_indeterminate_interval";
    case "joint_unsupported":
      return "floating_assembly";
  }
}

function adaptPrecheckWarning(warning: PrecheckWarning, index: ProjectIndex): RawFinding {
  const causeKey = staticsCategoryToCauseKey(warning.category);
  const targets: ChecklistTarget[] = warning.targetIds.map((id) => {
    if (index.jointsById.has(id)) return makeTarget("joint", id, index);
    if (index.instancesById.has(id)) return makeTarget("instance", id, index);
    // Infer kind from warning category when project is not supplied.
    if (warning.category.startsWith("joint_") && id === warning.targetIds[0]) {
      return makeTarget("joint", id, index);
    }
    return makeTarget("instance", id, index);
  });
  return {
    causeKey,
    source: "statics",
    severity: "advisory",
    blocksOperations: NO_OPS,
    detail: warning.detail,
    targets,
    metrics: warning.metrics,
  };
}

function adaptThrustCheck(
  thrust: ThrustCheckInput,
  index: ProjectIndex,
  options: PrecheckChecklistOptions,
): RawFinding[] {
  const out: RawFinding[] = [];
  const momentArmTol = options.momentArmWarningM ?? DEFAULT_MOMENT_ARM_WARNING_M;
  const unmeteredSeverity: ChecklistSeverity = options.treatUnmeteredThrusterAsBlocking
    ? "blocking"
    : "advisory";
  const unmeteredOps =
    unmeteredSeverity === "blocking" ? RUN_AND_VERDICT_OPS : NO_OPS;

  const thrusterTargets = thrust.thrusters.map((t) =>
    makeTarget("instance", t.instance, index, [t.instance]),
  );

  // Empty tanks flagged during thrust-center computation
  for (const th of thrust.thrusters) {
    if (th.tankEmpty) {
      out.push({
        causeKey: "thruster_no_propellant",
        source: "thrust",
        severity: unmeteredSeverity,
        blocksOperations: unmeteredOps,
        detail: `추력기 ${th.actuator}(${th.instance})의 연결된 추진제 탱크가 비어 있습니다.`,
        targets: [makeTarget("instance", th.instance, index)],
      });
    }
  }

  // Pure couple (zero net force, non-zero torque)
  if (thrust.coupleOnly && (thrust.torqueMagnitudeNm ?? 0) > 0) {
    out.push({
      causeKey: "thrust_pure_couple",
      source: "thrust",
      severity: "advisory",
      blocksOperations: NO_OPS,
      detail: "추력 합력이 0이고 짝힘 토크만 남아 회전만 일으킵니다.",
      targets: thrusterTargets,
    });
  } else if (
    thrust.momentArmM !== null &&
    thrust.momentArmM !== undefined &&
    Number.isFinite(thrust.momentArmM) &&
    thrust.momentArmM > momentArmTol
  ) {
    out.push({
      causeKey: "thrust_off_center",
      source: "thrust",
      severity: "advisory",
      blocksOperations: NO_OPS,
      detail: `추력선이 무게중심에서 ${thrust.momentArmM.toFixed(3)} m 벗어나 토크가 생깁니다.`,
      targets: thrusterTargets,
    });
  }

  return out;
}

function adaptTwrCheck(
  twr: TwrCheckInput,
  index: ProjectIndex,
  options: PrecheckChecklistOptions,
): RawFinding[] {
  const out: RawFinding[] = [];
  const unmeteredSeverity: ChecklistSeverity = options.treatUnmeteredThrusterAsBlocking
    ? "blocking"
    : "advisory";
  const unmeteredOps =
    unmeteredSeverity === "blocking" ? RUN_AND_VERDICT_OPS : NO_OPS;

  for (const th of twr.thrusters ?? []) {
    if (th.noValueReason === "no_propellant" || th.tank === null) {
      out.push({
        causeKey: "thruster_no_propellant",
        source: "twr",
        severity: unmeteredSeverity,
        blocksOperations: unmeteredOps,
        detail: `추력기 ${th.actuator}(${th.instance})에 연결된 추진제 탱크가 없습니다(연소 시간 산출 불가).`,
        targets: [makeTarget("instance", th.instance, index)],
      });
    }
  }

  return out;
}

function adaptSeparationOverlap(
  overlap: SeparationOverlapInput,
  index: ProjectIndex,
): RawFinding {
  const targets: ChecklistTarget[] = [
    makeTarget("instance", overlap.separatorId, index),
    makeTarget("instance", overlap.thrusterInstanceId, index),
  ];
  return {
    causeKey: "separation_thruster_simultaneous",
    source: "separation",
    severity: "advisory",
    blocksOperations: NO_OPS,
    detail: `시점 t = ${overlap.atS} s에 분리기(${overlap.separatorId})와 추력기(${overlap.actuatorId})가 동시에 작동합니다.`,
    targets,
  };
}

// ---------------------------------------------------------------------------
// 6. Client-side Project L0 structural, placement, actuator & schedule scan
// ---------------------------------------------------------------------------

/**
 * Scan `Project` for missing definitions in exact `kinetra_core.missing.missing_definitions` order
 * (parts first, then materials, each in first-user instance order).
 */
export function detectMissingDefinitions(project: Project): readonly MissingDefinition[] {
  const design = project.design;
  if (!design) return [];
  const partIds = new Set((design.parts ?? []).map((p) => p.id));
  const materialIds = new Set((design.materials ?? []).map((m) => m.id));

  const partUsers = new Map<string, string[]>();
  const matUsers = new Map<string, string[]>();

  for (const inst of design.instances ?? []) {
    if (!partIds.has(inst.part)) {
      const list = partUsers.get(inst.part) ?? [];
      list.push(inst.id);
      partUsers.set(inst.part, list);
    }
  }
  for (const inst of design.instances ?? []) {
    if (inst.material !== null && inst.material !== undefined && !materialIds.has(inst.material)) {
      const list = matUsers.get(inst.material) ?? [];
      list.push(inst.id);
      matUsers.set(inst.material, list);
    }
  }

  const out: MissingDefinition[] = [];
  for (const [id, instances] of partUsers.entries()) {
    out.push({ kind: "part", id, instances });
  }
  for (const [id, instances] of matUsers.entries()) {
    out.push({ kind: "material", id, instances });
  }
  return out;
}

function computeConnectedComponents(
  instanceIds: readonly string[],
  joints: readonly Joint[],
): readonly (readonly string[])[] {
  const adj = new Map<string, Set<string>>();
  for (const id of instanceIds) adj.set(id, new Set());
  for (const j of joints) {
    adj.get(j.a.instance)?.add(j.b.instance);
    adj.get(j.b.instance)?.add(j.a.instance);
  }
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const id of instanceIds) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const queue: string[] = [id];
    visited.add(id);
    while (queue.length > 0) {
      const curr = queue.shift()!;
      comp.push(curr);
      for (const nxt of adj.get(curr) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    components.push(comp);
  }
  return components;
}

function scanProjectFindings(
  project: Project,
  index: ProjectIndex,
  options: PrecheckChecklistOptions,
): RawFinding[] {
  const findings: RawFinding[] = [];
  const design = project.design;
  const instances = design?.instances ?? [];
  const joints = design?.joints ?? [];
  const actuators = design?.actuators ?? [];
  const scheduleEntries = design?.schedule?.entries ?? [];
  const tol = options.placementToleranceM ?? DEFAULT_PLACEMENT_TOLERANCE_M;
  const sepTol = options.separationTimeToleranceS ?? DEFAULT_SEPARATION_TIME_TOLERANCE_S;
  const unmeteredSeverity: ChecklistSeverity = options.treatUnmeteredThrusterAsBlocking
    ? "blocking"
    : "advisory";
  const unmeteredOps =
    unmeteredSeverity === "blocking" ? RUN_AND_VERDICT_OPS : NO_OPS;

  // 6.1 Empty design
  if (instances.length === 0) {
    findings.push({
      causeKey: "no_instance",
      source: "project_scan",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: "설계에 배치된 부품 인스턴스가 없습니다.",
      targets: [],
    });
    return findings;
  }

  // 6.2 Missing definitions (C-06 / C-07)
  const missingDefs = detectMissingDefinitions(project);
  for (const m of missingDefs) {
    findings.push(adaptMissingDefinition(m, index));
  }
  const missingPartInstances = new Set<string>();
  for (const m of missingDefs) {
    if (m.kind === "part") {
      for (const instId of m.instances) missingPartInstances.add(instId);
    }
  }

  // 6.3 Disconnected / unattached parts (`not_one_piece`)
  const components = computeConnectedComponents(
    instances.map((i) => i.id),
    joints,
  );
  if (components.length > 1) {
    // Highlight instances outside the largest component (or all when tied).
    const sortedComps = [...components].sort((a, b) => b.length - a.length);
    const detachedIds = sortedComps.slice(1).flat();
    findings.push({
      causeKey: "unattached_parts",
      source: "project_scan",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: `설계가 ${components.length}개의 떨어진 묶음으로 나뉘어 있습니다(미결합 부품: ${detachedIds.join(", ")}).`,
      targets: detachedIds.map((id) => makeTarget("instance", id, index)),
    });
  }

  // 6.4 World geometry checks: ground overlap, part-part overlap, floating
  // Per `missing.py` / `validator.py`, placeholders without a part definition or parts without
  // a shape recipe have no geometry and are skipped by placement checks.
  const bodiesByInstance = new Map<string, readonly ConvexBody[]>();
  const groundPenetrators: string[] = [];
  for (const inst of instances) {
    if (missingPartInstances.has(inst.id)) continue;
    const part = index.partsById.get(inst.part);
    if (!part?.shape) continue;
    const bodies = buildInstanceWorldBodies(part, inst);
    if (bodies.length === 0) continue;
    bodiesByInstance.set(inst.id, bodies);
    const minZ = lowestWorldZ(bodies);
    if (minZ !== null && minZ < -tol) {
      groundPenetrators.push(inst.id);
    }
  }

  if (groundPenetrators.length > 0) {
    findings.push({
      causeKey: "ground_overlap",
      source: "project_scan",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: `부품(${groundPenetrators.join(", ")})이 지면(z = 0) 아래로 파고들었습니다.`,
      targets: groundPenetrators.map((id) => makeTarget("instance", id, index)),
    });
  }

  // Pairwise convex overlap between instances
  const shapeInstIds = [...bodiesByInstance.keys()];
  const overlappingSet = new Set<string>();
  const overlapPairs: string[] = [];
  for (let i = 0; i < shapeInstIds.length; i += 1) {
    const idA = shapeInstIds[i]!;
    const bodiesA = bodiesByInstance.get(idA)!;
    for (let j = i + 1; j < shapeInstIds.length; j += 1) {
      const idB = shapeInstIds[j]!;
      const bodiesB = bodiesByInstance.get(idB)!;
      if (doBodySetsOverlap(bodiesA, bodiesB, tol)) {
        overlappingSet.add(idA);
        overlappingSet.add(idB);
        overlapPairs.push(`${idA} ↔ ${idB}`);
      }
    }
  }
  if (overlappingSet.size > 0) {
    findings.push({
      causeKey: "part_overlap",
      source: "project_scan",
      severity: "blocking",
      blocksOperations: RUN_AND_VERDICT_OPS,
      detail: `부품 형상이 서로 겹칩니다: ${overlapPairs.join(", ")}.`,
      targets: [...overlappingSet].map((id) => makeTarget("instance", id, index)),
    });
  }

  // Floating check per connected component (skipping components with terrain props or shapeless parts)
  const hasTerrainProps = (project.world.terrain_props?.length ?? 0) > 0;
  if (!hasTerrainProps) {
    const floatingIds: string[] = [];
    for (const comp of components) {
      const hasShapelessOrMissing = comp.some((id) => !bodiesByInstance.has(id));
      if (hasShapelessOrMissing) continue;
      let minCompZ = Infinity;
      for (const id of comp) {
        const bodies = bodiesByInstance.get(id);
        if (bodies) {
          const z = lowestWorldZ(bodies);
          if (z !== null && z < minCompZ) minCompZ = z;
        }
      }
      if (Number.isFinite(minCompZ) && minCompZ > tol) {
        floatingIds.push(...comp);
      }
    }
    if (floatingIds.length > 0) {
      findings.push({
        causeKey: "floating_assembly",
        source: "project_scan",
        severity: "blocking",
        blocksOperations: RUN_AND_VERDICT_OPS,
        detail: `지면에 닿지 않고 공중에 떠 있습니다: ${floatingIds.join(", ")}.`,
        targets: floatingIds.map((id) => makeTarget("instance", id, index)),
      });
    }
  }

  // 6.5 Actuator, drive-part, propellant & schedule checks
  const actuatorsByInstance = new Map<string, Actuator[]>();
  for (const act of actuators) {
    const list = actuatorsByInstance.get(act.instance) ?? [];
    list.push(act);
    actuatorsByInstance.set(act.instance, list);

    const inst = index.instancesById.get(act.instance);
    const part = inst ? index.partsById.get(inst.part) : undefined;

    if (part && (part.role === null || part.role === undefined)) {
      findings.push({
        causeKey: "actuator_no_curve",
        source: "project_scan",
        severity: "blocking",
        blocksOperations: RUN_AND_VERDICT_OPS,
        detail: `액추에이터 ${act.id}가 역할(구동 곡선)이 없는 부품(${part.id})에 달려 있습니다.`,
        targets: [makeTarget("instance", act.instance, index)],
      });
    }

    if (act.kind === "motor") {
      const j = act.joint ? index.jointsById.get(act.joint) : undefined;
      if (!j || j.kind !== "hinge") {
        findings.push({
          causeKey: "motor_joint_invalid",
          source: "project_scan",
          severity: "blocking",
          blocksOperations: RUN_AND_VERDICT_OPS,
          detail: `모터 액추에이터 ${act.id}는 힌지 결합에 연결되어야 합니다.`,
          targets: [
            makeTarget("instance", act.instance, index),
            ...(act.joint ? [makeTarget("joint", act.joint, index)] : []),
          ],
        });
      }
    }

    if (act.kind === "thruster" && (act.supply === null || act.supply === undefined)) {
      findings.push({
        causeKey: "thruster_no_propellant",
        source: "project_scan",
        severity: unmeteredSeverity,
        blocksOperations: unmeteredOps,
        detail: `추력기 ${act.id}(${act.instance})에 연결된 추진제 탱크가 없습니다.`,
        targets: [makeTarget("instance", act.instance, index)],
      });
    }
  }

  // Drive parts (motor / thruster) with no actuator attached
  for (const inst of instances) {
    const part = index.partsById.get(inst.part);
    if (!part) continue;
    if (
      (part.role === "motor" || part.role === "thruster") &&
      (actuatorsByInstance.get(inst.id)?.length ?? 0) === 0
    ) {
      findings.push({
        causeKey: "unactuated_drive_part",
        source: "project_scan",
        severity: "advisory",
        blocksOperations: NO_OPS,
        detail: `구동 부품 ${inst.id}(${part.name})에 연결된 액추에이터가 없습니다.`,
        targets: [makeTarget("instance", inst.id, index)],
      });
    }
  }

  // No actuators at all in design
  if (actuators.length === 0) {
    findings.push({
      causeKey: "no_actuators",
      source: "project_scan",
      severity: "advisory",
      blocksOperations: NO_OPS,
      detail: "설계에 모터나 추력기 액추에이터가 없습니다.",
      targets: [],
    });
  }

  // Schedule analysis: unscheduled actuators, separation conflicts, and X-09 simultaneous firing
  const actuateEntries: ActuateEntry[] = [];
  const separateEntries: SeparateEntry[] = [];
  for (const entry of scheduleEntries) {
    if (entry.type === "actuate") actuateEntries.push(entry);
    else if (entry.type === "separate") separateEntries.push(entry);
  }

  const scheduledActuatorIds = new Set(actuateEntries.map((e) => e.actuator));
  if (actuateEntries.length > 0) {
    for (const act of actuators) {
      if (!scheduledActuatorIds.has(act.id)) {
        findings.push({
          causeKey: "unscheduled_actuator",
          source: "project_scan",
          severity: "advisory",
          blocksOperations: NO_OPS,
          detail: `액추에이터 ${act.id}(${act.instance})에 예약된 제어 스케줄 항목이 없습니다.`,
          targets: [makeTarget("instance", act.instance, index)],
        });
      }
    }
  }

  // Separator compile checks & X-09 simultaneous firing with thruster
  if (separateEntries.length > 0) {
    const bySep = new Map<string, SeparateEntry[]>();
    for (const sep of separateEntries) {
      const list = bySep.get(sep.separator) ?? [];
      list.push(sep);
      bySep.set(sep.separator, list);
    }

    const faceBJoinedSeparators = new Set<string>();
    for (const j of joints) {
      if (j.a.snap_point === "face_b") faceBJoinedSeparators.add(j.a.instance);
      if (j.b.snap_point === "face_b") faceBJoinedSeparators.add(j.b.instance);
    }

    for (const [sepId, entries] of bySep.entries()) {
      if (!faceBJoinedSeparators.has(sepId)) {
        findings.push({
          causeKey: "separation_unjoined",
          source: "project_scan",
          severity: "blocking",
          blocksOperations: RUN_AND_VERDICT_OPS,
          detail: `분리기 ${sepId}의 face_b에 결합된 부품이 없어 분리할 결합이 없습니다.`,
          targets: [makeTarget("instance", sepId, index)],
        });
      }
      const sorted = [...entries].sort((a, b) => a.at - b.at);
      for (let i = 1; i < sorted.length; i += 1) {
        const prev = sorted[i - 1]!;
        const curr = sorted[i]!;
        const sameTime = Math.abs(curr.at - prev.at) <= sepTol;
        findings.push({
          causeKey: sameTime ? "separation_conflict" : "separation_twice",
          source: "project_scan",
          severity: "blocking",
          blocksOperations: RUN_AND_VERDICT_OPS,
          detail: sameTime
            ? `분리기 ${sepId}에 같은 시점(${curr.at} s) 분리 항목이 중복되었습니다.`
            : `분리기 ${sepId}에 두 번째 분리 항목(${curr.at} s)이 예약되어 있습니다.`,
          targets: [makeTarget("instance", sepId, index)],
        });
      }
    }

    // X-09: separator fires while a thruster actuator is active at the same timestamp
    for (const sep of separateEntries) {
      for (const actEntry of actuateEntries) {
        if (actEntry.command <= 0) continue;
        const act = index.actuatorsById.get(actEntry.actuator);
        if (!act || act.kind !== "thruster") continue;
        if (sep.at >= actEntry.start - sepTol && sep.at < actEntry.end + sepTol) {
          findings.push(
            adaptSeparationOverlap(
              {
                separatorId: sep.separator,
                actuatorId: act.id,
                thrusterInstanceId: act.instance,
                separateEntryId: sep.id,
                actuateEntryId: actEntry.id,
                atS: sep.at,
              },
              index,
            ),
          );
        }
      }
    }
  }

  return findings;
}

// ---------------------------------------------------------------------------
// 7. Deduplication & unified checklist builder
// ---------------------------------------------------------------------------

function dedupeStrings(lists: readonly (readonly string[])[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const s of list) {
      if (s && !seen.has(s)) {
        seen.add(s);
        out.push(s);
      }
    }
  }
  return out;
}

/**
 * Evaluate the blocking gate for one Studio operation (`run`, `verdict`, or `export_halo`).
 */
export function evaluateOperationGate(
  items: readonly ChecklistItem[],
  missingDefinitions: readonly MissingDefinition[],
  operation: ChecklistOperation,
  engineOnline = true,
): OperationGateState {
  const label = CHECKLIST_OPERATION_LABELS[operation];
  const blockingItems = items.filter(
    (item) => item.severity === "blocking" && item.blocksOperations.includes(operation),
  );
  const offlineBlocks = !engineOnline && operation !== "export_halo";

  const allowed = !offlineBlocks && blockingItems.length === 0;
  let reasonSummary: string | null = null;
  if (offlineBlocks) {
    reasonSummary = CHECKLIST_OFFLINE_REASON_KO;
  } else if (blockingItems.length > 0) {
    reasonSummary = `실행을 막는 이유 ${blockingItems.length}건`;
  }

  return {
    operation,
    label,
    allowed,
    ariaDisabled: !allowed,
    engineOffline: offlineBlocks,
    blockingItems,
    missingDefinitions: operation === "export_halo" || blockingItems.length > 0
      ? missingDefinitions
      : [],
    blockingCount: blockingItems.length,
    reasonSummary,
  };
}

/**
 * Build the integrated L0 pre-run checklist (`X-11`, SC-15 S1/S6/S16).
 *
 * Pure function: aggregates C-02c validation errors, C-06/C-07 missing definitions,
 * X-01d compile errors, X-03a/b/c statics warnings, X-06 thrust checks, X-07 TWR/propellant
 * checks, X-09 separation overlaps, and optional direct `Project` inspection; deduplicates
 * same-cause findings into one row; sorts blocking items ahead of advisories; and computes
 * blocking gates for `run`, `verdict`, and `export_halo`.
 */
export function buildPrecheckChecklist(
  input: PrecheckChecklistInput,
): PrecheckChecklistReport {
  const options = input.options ?? {};
  const engineOnline = input.engineOnline ?? true;
  const index = buildProjectIndex(input.project, options.displayLabels);

  const rawFindings: RawFinding[] = [];

  // 1. Project direct scan (when provided and enabled)
  if (input.project && (input.scanProject ?? true)) {
    rawFindings.push(...scanProjectFindings(input.project, index, options));
  }

  // 2. Explicit missing definitions & OpenReport (C-06 / C-07)
  const explicitMissing: MissingDefinition[] = [
    ...(input.missingDefinitions ?? []),
    ...(input.openReport?.missing ?? []),
  ];
  for (const m of explicitMissing) {
    rawFindings.push(adaptMissingDefinition(m, index));
  }
  for (const diff of input.openReport?.differs_from_catalog ?? []) {
    rawFindings.push(adaptCatalogDifference(diff, index));
  }

  // 3. Explicit X-01d compile errors
  for (const err of input.compileErrors ?? []) {
    rawFindings.push(adaptCompileError(err, index));
  }

  // 4. Explicit C-02c validator reasons
  for (const reason of input.validationReasons ?? []) {
    rawFindings.push(adaptValidationReason(reason, index));
  }

  // 5. X-03a / X-03b / X-03c statics precheck report
  const precheckReport: PrecheckReport | null =
    input.precheckReport ??
    (input.precheck ? buildPrecheckReport(input.precheck, input.precheckOptions) : null);
  if (precheckReport) {
    for (const w of precheckReport.warnings) {
      rawFindings.push(adaptPrecheckWarning(w, index));
    }
  }

  // 6. X-06 thrust center diagnostics
  if (input.thrust) {
    rawFindings.push(...adaptThrustCheck(input.thrust, index, options));
  }

  // 7. X-07 TWR / propellant burn-time diagnostics
  if (input.twr) {
    rawFindings.push(...adaptTwrCheck(input.twr, index, options));
  }

  // 8. X-09 separation + thruster simultaneous firing
  for (const overlap of input.separationOverlaps ?? []) {
    rawFindings.push(adaptSeparationOverlap(overlap, index));
  }

  // Merge & deduplicate by canonical causeKey
  const buckets = new Map<ChecklistCauseKey, MergedBucket>();
  const globalMissingMap = new Map<string, MissingDefinition>();

  for (const finding of rawFindings) {
    const spec = CAUSE_SPECS[finding.causeKey];
    let bucket = buckets.get(finding.causeKey);
    if (!bucket) {
      bucket = {
        causeKey: finding.causeKey,
        severity: finding.severity ?? spec.defaultSeverity,
        blocksOps: new Set(finding.blocksOperations ?? spec.defaultBlocks),
        title: finding.title ?? spec.title,
        details: [],
        detailSet: new Set(),
        guidance: finding.guidance ?? spec.guidance,
        targetsByKey: new Map(),
        sources: [],
        sourceSet: new Set(),
        sourceCount: 0,
        metricsByLabel: new Map(),
        missingByKey: new Map(),
      };
      buckets.set(finding.causeKey, bucket);
    } else {
      // Blocking always wins over advisory when the same root cause comes from multiple sources.
      const incomingSeverity = finding.severity ?? spec.defaultSeverity;
      if (incomingSeverity === "blocking") {
        bucket.severity = "blocking";
      }
      for (const op of finding.blocksOperations ?? spec.defaultBlocks) {
        bucket.blocksOps.add(op);
      }
    }

    bucket.sourceCount += 1;
    if (!bucket.sourceSet.has(finding.source)) {
      bucket.sourceSet.add(finding.source);
      bucket.sources.push(finding.source);
    }

    if (finding.detail && !bucket.detailSet.has(finding.detail)) {
      bucket.detailSet.add(finding.detail);
      bucket.details.push(finding.detail);
    }

    for (const target of finding.targets) {
      const tKey = `${target.kind}:${target.id}`;
      const existing = bucket.targetsByKey.get(tKey);
      if (!existing) {
        bucket.targetsByKey.set(tKey, target);
      } else {
        const mergedInsts = [...new Set([...existing.instanceIds, ...target.instanceIds])];
        const mergedJoints = [...new Set([...existing.jointIds, ...target.jointIds])];
        bucket.targetsByKey.set(tKey, {
          ...existing,
          instanceIds: mergedInsts,
          jointIds: mergedJoints,
        });
      }
    }

    for (const metric of finding.metrics ?? []) {
      if (!bucket.metricsByLabel.has(metric.label)) {
        bucket.metricsByLabel.set(metric.label, metric);
      }
    }

    for (const m of finding.missingDefinitions ?? []) {
      const mKey = `${m.kind}:${m.id}`;
      bucket.missingByKey.set(mKey, mergeMissingDefinition(bucket.missingByKey.get(mKey), m));
      globalMissingMap.set(mKey, mergeMissingDefinition(globalMissingMap.get(mKey), m));
    }
  }

  // Convert buckets to immutable ChecklistItems and sort: blocking first, then cause priority.
  const items: ChecklistItem[] = [...buckets.values()]
    .map((bucket): ChecklistItem => {
      const targets = [...bucket.targetsByKey.values()];
      const highlightInstanceSet = new Set<string>();
      const highlightJointSet = new Set<string>();
      const targetIdSet = new Set<string>();

      for (const t of targets) {
        targetIdSet.add(t.id);
        for (const id of t.instanceIds) highlightInstanceSet.add(id);
        for (const id of t.jointIds) highlightJointSet.add(id);
      }

      const blocksOperations =
        bucket.severity === "blocking"
          ? (["run", "verdict", "export_halo"] as const).filter((op) => bucket.blocksOps.has(op))
          : NO_OPS;

      const effectiveCount =
        targets.filter((t) => t.kind === "instance").length ||
        targets.length ||
        0;

      return {
        id: `checklist-${bucket.causeKey}`,
        causeKey: bucket.causeKey,
        evidenceLevel: CHECKLIST_EVIDENCE_LEVEL,
        evidenceLabel: CHECKLIST_EVIDENCE_LABEL,
        severity: bucket.severity,
        severityLabel: CHECKLIST_SEVERITY_LABELS[bucket.severity],
        severityGlyph: CHECKLIST_SEVERITY_GLYPHS[bucket.severity],
        colorToken: CHECKLIST_EVIDENCE_TOKEN,
        blocksOperations,
        title: bucket.title,
        detail: bucket.details.join(" / ") || bucket.title,
        guidance: bucket.guidance,
        targets,
        targetIds: [...targetIdSet],
        highlightInstanceIds: [...highlightInstanceSet],
        highlightJointIds: [...highlightJointSet],
        targetSummary: formatTargetSummary(targets, index),
        targetCount: effectiveCount,
        sources: [...bucket.sources],
        sourceCount: bucket.sourceCount,
        metrics: [...bucket.metricsByLabel.values()],
        missingDefinitions: [...bucket.missingByKey.values()],
      };
    })
    .sort((a, b) => {
      if (a.severity !== b.severity) {
        return a.severity === "blocking" ? -1 : 1;
      }
      const pa = CAUSE_SPECS[a.causeKey].priority;
      const pb = CAUSE_SPECS[b.causeKey].priority;
      if (pa !== pb) return pa - pb;
      return a.causeKey.localeCompare(b.causeKey);
    });

  const blockingItems = items.filter((i) => i.severity === "blocking");
  const advisoryItems = items.filter((i) => i.severity === "advisory");
  const missingDefinitions = [...globalMissingMap.values()];

  const gates: Record<ChecklistOperation, OperationGateState> = {
    run: evaluateOperationGate(items, missingDefinitions, "run", engineOnline),
    verdict: evaluateOperationGate(items, missingDefinitions, "verdict", engineOnline),
    export_halo: evaluateOperationGate(items, missingDefinitions, "export_halo", engineOnline),
  };

  const totalCount = items.length;
  const blockingCount = blockingItems.length;
  const advisoryCount = advisoryItems.length;
  const deduplicatedCount = Math.max(0, rawFindings.length - totalCount);

  return {
    evidenceLevel: CHECKLIST_EVIDENCE_LEVEL,
    evidenceLabel: CHECKLIST_EVIDENCE_LABEL,
    honestyNote: CHECKLIST_HONESTY_NOTE,
    items,
    blockingItems,
    advisoryItems,
    totalCount,
    blockingCount,
    advisoryCount,
    deduplicatedCount,
    missingDefinitions,
    gates,
    canRun: gates.run.allowed,
    canJudge: gates.verdict.allowed,
    canExportHalo: gates.export_halo.allowed,
    headerSummary: `실행 전 점검 · ${totalCount}건`,
    headerMeta: `막음 ${blockingCount} · 알림 ${advisoryCount}`,
    emptyMessage: totalCount === 0 ? CHECKLIST_EMPTY_MESSAGE_KO : null,
    advisoryOnlyNotice:
      blockingCount === 0 && advisoryCount > 0 ? CHECKLIST_ADVISORY_ONLY_MESSAGE_KO : null,
    precheckReport,
    caveats: dedupeStrings([precheckReport?.caveats ?? []]),
    approximations: dedupeStrings([precheckReport?.approximations ?? []]),
    assumptions: dedupeStrings([precheckReport?.assumptions ?? []]),
  };
}

// ---------------------------------------------------------------------------
// 8. Highlight & jump-to-part resolution
// ---------------------------------------------------------------------------

export function resolveChecklistHighlight(
  report: PrecheckChecklistReport,
  activeItemId: string | null,
  expandedItemId: string | null = null,
): ChecklistHighlightState {
  if (!activeItemId) {
    return {
      activeItemId: null,
      expandedItemId: null,
      highlightedInstanceIds: [],
      highlightedJointIds: [],
      highlightedTargetIds: [],
      focusTargetId: null,
      statusText: null,
    };
  }
  const item = report.items.find((i) => i.id === activeItemId);
  if (!item) {
    return {
      activeItemId: null,
      expandedItemId: null,
      highlightedInstanceIds: [],
      highlightedJointIds: [],
      highlightedTargetIds: [],
      focusTargetId: null,
      statusText: null,
    };
  }
  const focusTargetId =
    item.highlightInstanceIds[0] ?? item.highlightJointIds[0] ?? item.targetIds[0] ?? null;

  return {
    activeItemId: item.id,
    expandedItemId: expandedItemId === item.id ? item.id : null,
    highlightedInstanceIds: item.highlightInstanceIds,
    highlightedJointIds: item.highlightJointIds,
    highlightedTargetIds: item.targetIds,
    focusTargetId,
    statusText: CHECKLIST_HIGHLIGHT_STATUS_KO,
  };
}

// ---------------------------------------------------------------------------
// 9. Stateful transport-agnostic controller (highlight, jump, keyboard, gates)
// ---------------------------------------------------------------------------

export interface ChecklistGateAttemptResult {
  readonly allowed: boolean;
  readonly gate: OperationGateState;
}

export interface PrecheckChecklistControllerCallbacks {
  /** Called whenever highlighted viewport instances/joints change (including clearing on Esc). */
  readonly onHighlightChange?: (highlight: ChecklistHighlightState) => void;
  /** Called when the user selects a row or clicks a specific target to jump to a part/joint. */
  readonly onJumpToTarget?: (target: ChecklistTarget, item: ChecklistItem) => void;
  /** Called when an operation gate passes (`run`, `verdict`, or `export_halo`). */
  readonly onExecuteOperation?: (operation: ChecklistOperation) => void;
  /** Called when an operation is refused by blocking items or offline engine. */
  readonly onBlockedOperation?: (gate: OperationGateState) => void;
  /** Called when the user triggers missing-definition actions from S16 blocking popover. */
  readonly onRelinkMissingDefinition?: (missing: MissingDefinition) => void;
  readonly onRemoveMissingDefinition?: (missing: MissingDefinition) => void;
  /** Called when `점검 보기` is clicked inside S16 blocking popover. */
  readonly onOpenChecklistPanel?: () => void;
}

export interface PrecheckChecklistControllerSnapshot {
  readonly report: PrecheckChecklistReport;
  readonly highlight: ChecklistHighlightState;
  readonly focusedIndex: number;
  readonly openPopoverOperation: ChecklistOperation | null;
}

/**
 * Stateful, transport-agnostic controller for X-11 integrated precheck checklist (SC-15 S1/S6/S16/S17).
 *
 * - Clicking a checklist row highlights its targets in the viewport and notifies `onJumpToTarget`
 *   for its primary target (jump-to-part selection).
 * - Progressive disclosure: at most ONE row's `자세히` detail drawer is expanded at a time.
 * - Keyboard navigation: `ArrowDown` / `ArrowUp` move focus across rows, `Enter` / `Space`
 *   toggle highlight, `ArrowRight` expands detail of the active row, `ArrowLeft` collapses detail,
 *   `Escape` clears highlight and closes detail/popover.
 * - Gate enforcement: `attemptOperation("run" | "verdict" | "export_halo")` blocks execution when
 *   any blocking item applies (or engine is offline), opens the S16 reason popover, and reports
 *   the exact blocking items and missing definitions.
 */
export class PrecheckChecklistController {
  private report: PrecheckChecklistReport;
  private activeItemId: string | null = null;
  private expandedItemId: string | null = null;
  private focusedIndex = 0;
  private openPopoverOperation: ChecklistOperation | null = null;
  private readonly callbacks: PrecheckChecklistControllerCallbacks;
  private readonly listeners = new Set<(snap: PrecheckChecklistControllerSnapshot) => void>();

  constructor(
    initialInput: PrecheckChecklistInput | PrecheckChecklistReport,
    callbacks: PrecheckChecklistControllerCallbacks = {},
  ) {
    this.report = isChecklistReport(initialInput)
      ? initialInput
      : buildPrecheckChecklist(initialInput);
    this.callbacks = callbacks;
  }

  getSnapshot(): PrecheckChecklistControllerSnapshot {
    return {
      report: this.report,
      highlight: resolveChecklistHighlight(this.report, this.activeItemId, this.expandedItemId),
      focusedIndex: this.focusedIndex,
      openPopoverOperation: this.openPopoverOperation,
    };
  }

  subscribe(listener: (snap: PrecheckChecklistControllerSnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Refresh the checklist from updated inputs while preserving active highlight when still present. */
  update(input: PrecheckChecklistInput | PrecheckChecklistReport): PrecheckChecklistReport {
    const prevHighlightKey = this.highlightKey();
    this.report = isChecklistReport(input) ? input : buildPrecheckChecklist(input);

    if (this.activeItemId && !this.report.items.some((i) => i.id === this.activeItemId)) {
      this.activeItemId = null;
      this.expandedItemId = null;
    }
    if (this.expandedItemId && this.expandedItemId !== this.activeItemId) {
      this.expandedItemId = null;
    }
    if (this.focusedIndex >= this.report.items.length) {
      this.focusedIndex = Math.max(0, this.report.items.length - 1);
    }
    if (
      this.openPopoverOperation &&
      this.report.gates[this.openPopoverOperation].allowed
    ) {
      this.openPopoverOperation = null;
    }

    if (prevHighlightKey !== this.highlightKey()) {
      this.callbacks.onHighlightChange?.(
        resolveChecklistHighlight(this.report, this.activeItemId, this.expandedItemId),
      );
    }
    this.emit();
    return this.report;
  }

  /** Select a row to highlight its parts/joints in the viewport and jump to its primary target. */
  selectItem(itemId: string): ChecklistHighlightState {
    const idx = this.report.items.findIndex((i) => i.id === itemId);
    if (idx < 0) return this.clearHighlight();

    const item = this.report.items[idx]!;
    this.focusedIndex = idx;

    if (this.activeItemId === item.id) {
      // Pressing an already active row toggles highlight off (SC-15 S6a aria-pressed toggle).
      return this.clearHighlight();
    }

    this.activeItemId = item.id;
    this.expandedItemId = null;
    const highlight = resolveChecklistHighlight(this.report, this.activeItemId, this.expandedItemId);
    this.callbacks.onHighlightChange?.(highlight);
    if (item.targets.length > 0) {
      this.callbacks.onJumpToTarget?.(item.targets[0]!, item);
    }
    this.emit();
    return highlight;
  }

  /** Toggle the progressive-disclosure `자세히` section for a row (at most one open at a time). */
  toggleDetail(itemId: string): boolean {
    const item = this.report.items.find((i) => i.id === itemId);
    if (!item) return false;
    if (this.activeItemId !== item.id) {
      this.activeItemId = item.id;
      const idx = this.report.items.findIndex((i) => i.id === item.id);
      if (idx >= 0) this.focusedIndex = idx;
      this.callbacks.onHighlightChange?.(
        resolveChecklistHighlight(this.report, this.activeItemId, item.id),
      );
    }
    const nextExpanded = this.expandedItemId === item.id ? null : item.id;
    this.expandedItemId = nextExpanded;
    this.emit();
    return nextExpanded !== null;
  }

  /** Jump directly to a specific target (part instance or joint) inside a checklist row. */
  jumpToTarget(itemId: string, targetId: string): ChecklistTarget | null {
    const item = this.report.items.find((i) => i.id === itemId);
    if (!item) return null;
    const target = item.targets.find((t) => t.id === targetId);
    if (!target) return null;

    this.activeItemId = item.id;
    const idx = this.report.items.findIndex((i) => i.id === item.id);
    if (idx >= 0) this.focusedIndex = idx;

    const focusedHighlight: ChecklistHighlightState = {
      activeItemId: item.id,
      expandedItemId: this.expandedItemId,
      highlightedInstanceIds:
        target.instanceIds.length > 0 ? target.instanceIds : item.highlightInstanceIds,
      highlightedJointIds:
        target.jointIds.length > 0 ? target.jointIds : item.highlightJointIds,
      highlightedTargetIds: [target.id],
      focusTargetId: target.id,
      statusText: CHECKLIST_HIGHLIGHT_STATUS_KO,
    };
    this.callbacks.onHighlightChange?.(focusedHighlight);
    this.callbacks.onJumpToTarget?.(target, item);
    this.emit();
    return target;
  }

  /** Clear viewport highlight and close detail/popover (`Esc`). */
  clearHighlight(): ChecklistHighlightState {
    const hadAny =
      this.activeItemId !== null ||
      this.expandedItemId !== null ||
      this.openPopoverOperation !== null;
    this.activeItemId = null;
    this.expandedItemId = null;
    this.openPopoverOperation = null;
    const empty = resolveChecklistHighlight(this.report, null, null);
    if (hadAny) {
      this.callbacks.onHighlightChange?.(empty);
      this.emit();
    }
    return empty;
  }

  /** Handle SC-15 S6/S17 keyboard commands across checklist rows. */
  handleKey(key: string): ChecklistHighlightState {
    const count = this.report.items.length;
    if (key === "Escape") {
      return this.clearHighlight();
    }
    if (count === 0) {
      return resolveChecklistHighlight(this.report, this.activeItemId, this.expandedItemId);
    }

    if (key === "ArrowDown") {
      this.focusedIndex = (this.focusedIndex + 1) % count;
      this.emit();
    } else if (key === "ArrowUp") {
      this.focusedIndex = (this.focusedIndex - 1 + count) % count;
      this.emit();
    } else if (key === "Home") {
      this.focusedIndex = 0;
      this.emit();
    } else if (key === "End") {
      this.focusedIndex = count - 1;
      this.emit();
    } else if (key === "Enter" || key === " ") {
      const focused = this.report.items[this.focusedIndex];
      if (focused) return this.selectItem(focused.id);
    } else if (key === "ArrowRight") {
      const targetId = this.activeItemId ?? this.report.items[this.focusedIndex]?.id ?? null;
      if (targetId && this.expandedItemId !== targetId) {
        this.toggleDetail(targetId);
      }
    } else if (key === "ArrowLeft") {
      if (this.expandedItemId !== null) {
        this.expandedItemId = null;
        this.emit();
      }
    }

    return resolveChecklistHighlight(this.report, this.activeItemId, this.expandedItemId);
  }

  /**
   * Attempt a gated Studio operation (`run`, `verdict`, or `export_halo`).
   * - If allowed: closes popover, fires `onExecuteOperation`, and returns `{ allowed: true, gate }`.
   * - If blocked: refuses execution, opens S16 reason popover, fires `onBlockedOperation`, and returns `{ allowed: false, gate }`.
   */
  attemptOperation(operation: ChecklistOperation): ChecklistGateAttemptResult {
    const gate = this.report.gates[operation];
    if (!gate.allowed) {
      this.openPopoverOperation = operation;
      this.callbacks.onBlockedOperation?.(gate);
      this.emit();
      return { allowed: false, gate };
    }
    this.openPopoverOperation = null;
    this.callbacks.onExecuteOperation?.(operation);
    this.emit();
    return { allowed: true, gate };
  }

  closePopover(): void {
    if (this.openPopoverOperation !== null) {
      this.openPopoverOperation = null;
      this.emit();
    }
  }

  openChecklistFromPopover(): void {
    this.openPopoverOperation = null;
    this.callbacks.onOpenChecklistPanel?.();
    this.emit();
  }

  relinkMissingDefinition(missing: MissingDefinition): void {
    this.callbacks.onRelinkMissingDefinition?.(missing);
  }

  removeMissingDefinition(missing: MissingDefinition): void {
    this.callbacks.onRemoveMissingDefinition?.(missing);
  }

  private highlightKey(): string {
    const h = resolveChecklistHighlight(this.report, this.activeItemId, this.expandedItemId);
    return `${h.activeItemId ?? ""}|${h.highlightedInstanceIds.join(",")}|${h.highlightedJointIds.join(",")}`;
  }

  private emit(): void {
    const snap = this.getSnapshot();
    for (const listener of this.listeners) {
      listener(snap);
    }
  }
}

function isChecklistReport(
  value: PrecheckChecklistInput | PrecheckChecklistReport,
): value is PrecheckChecklistReport {
  return (
    typeof value === "object" &&
    value !== null &&
    "items" in value &&
    "gates" in value &&
    "headerSummary" in value
  );
}

// ---------------------------------------------------------------------------
// 10. React Components (`PrecheckChecklist`, `PrecheckGateControl`) — SC-15 S1/S6/S16
// ---------------------------------------------------------------------------

export interface PrecheckChecklistProps {
  /** Either raw checklist inputs or a pre-built `PrecheckChecklistReport`. */
  readonly input?: PrecheckChecklistInput;
  readonly report?: PrecheckChecklistReport;
  /** Optional external controller instance for shared viewport/topbar coordination. */
  readonly controller?: PrecheckChecklistController;
  /** Controlled expanded state for the checklist accordion header (default `true`, SC-15 S1). */
  readonly defaultOpen?: boolean;
  /** Viewport highlight & jump-to-part callbacks. */
  readonly onHighlightChange?: (highlight: ChecklistHighlightState) => void;
  readonly onJumpToTarget?: (target: ChecklistTarget, item: ChecklistItem) => void;
  /** Optional gated operation bar (for standalone/integrated rendering; uses SC-15 S16 aria-disabled). */
  readonly gateOperation?: ChecklistOperation;
  readonly onExecuteOperation?: (operation: ChecklistOperation) => void;
  readonly onBlockedOperation?: (gate: OperationGateState) => void;
  readonly onRelinkMissingDefinition?: (missing: MissingDefinition) => void;
  readonly onRemoveMissingDefinition?: (missing: MissingDefinition) => void;
  readonly onOpenChecklistPanel?: () => void;
}

/**
 * SC-15 S16 topbar-style gated operation button + blocking reasons popover.
 *
 * Uses focusable `aria-disabled="true"` (NEVER native `disabled`) when blocked so keyboard and
 * screen-reader users can inspect blocking reasons and missing definition IDs.
 */
export interface PrecheckGateControlProps {
  readonly gate: OperationGateState;
  readonly popoverOpen: boolean;
  readonly onAttempt: () => void;
  readonly onClosePopover?: () => void;
  readonly onOpenChecklist?: () => void;
  readonly onRelinkMissingDefinition?: (missing: MissingDefinition) => void;
  readonly onRemoveMissingDefinition?: (missing: MissingDefinition) => void;
}

export function PrecheckGateControl({
  gate,
  popoverOpen,
  onAttempt,
  onClosePopover,
  onOpenChecklist,
  onRelinkMissingDefinition,
  onRemoveMissingDefinition,
}: PrecheckGateControlProps): ReactElement {
  const baseId = useId();
  const reasonId = `${baseId}-reason`;
  const popoverId = `${baseId}-popover`;

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.key === "Escape" && popoverOpen && onClosePopover) {
      event.preventDefault();
      onClosePopover();
    }
  };

  return createElement(
    "div",
    {
      className: "kin-checklist-gate",
      "data-checklist-gate": gate.operation,
      "data-gate-allowed": String(gate.allowed),
      onKeyDown: handleKeyDown,
    },
    gate.reasonSummary
      ? createElement(
          "span",
          {
            id: reasonId,
            className: "kin-checklist-gate__reason",
            "data-checklist-gate-reason": gate.operation,
          },
          gate.reasonSummary,
        )
      : null,
    createElement(
      "button",
      {
        type: "button",
        className: "kin-checklist-gate__btn",
        "data-checklist-ctl": `gate-${gate.operation}`,
        "data-primary": "1",
        "aria-disabled": gate.ariaDisabled ? "true" : undefined,
        "aria-describedby": gate.reasonSummary ? reasonId : undefined,
        "aria-haspopup": gate.ariaDisabled ? "dialog" : undefined,
        "aria-expanded": gate.ariaDisabled ? String(popoverOpen) : undefined,
        "aria-controls": gate.ariaDisabled && popoverOpen ? popoverId : undefined,
        onClick: onAttempt,
      },
      gate.label,
    ),
    popoverOpen && !gate.allowed
      ? createElement(
          "div",
          {
            id: popoverId,
            role: "dialog",
            "aria-label": `${gate.label} 막힘 사유`,
            className: "kin-checklist-popover",
            "data-checklist-popover": gate.operation,
          },
          createElement(
            "h3",
            { className: "kin-checklist-popover__title" },
            gate.reasonSummary ?? `${gate.label} 막힘`,
          ),
          gate.blockingItems.length > 0
            ? createElement(
                "ul",
                { className: "kin-checklist-popover__list" },
                ...gate.blockingItems.map((item) =>
                  createElement(
                    "li",
                    {
                      key: item.id,
                      className: "kin-checklist-popover__item",
                      "data-popover-blocking-item": item.causeKey,
                    },
                    createElement(
                      "span",
                      { className: "kin-checklist-tags" },
                      createElement("span", { className: "kin-checklist-l0" }, item.evidenceLevel),
                      createElement(
                        "span",
                        { className: "kin-checklist-kind" },
                        `${item.severityGlyph} ${item.severityLabel}`,
                      ),
                    ),
                    createElement(
                      "span",
                      { className: "kin-checklist-popover__msg" },
                      item.targetCount > 0 ? `${item.title} · ${item.targetSummary}` : item.title,
                    ),
                  ),
                ),
              )
            : null,
          gate.missingDefinitions.length > 0
            ? createElement(
                "div",
                {
                  className: "kin-checklist-popover__missing",
                  "data-popover-missing-defs": String(gate.missingDefinitions.length),
                },
                createElement(
                  "span",
                  { className: "kin-checklist-popover__cap" },
                  `빠진 정의 ID ${gate.missingDefinitions.length}`,
                ),
                ...gate.missingDefinitions.map((m) =>
                  createElement(
                    "div",
                    {
                      key: `${m.kind}:${m.id}`,
                      className: "kin-checklist-popover__missing-row",
                      "data-missing-def-id": m.id,
                    },
                    createElement("code", { className: "kin-checklist-code" }, m.id),
                    onRelinkMissingDefinition
                      ? createElement(
                          "button",
                          {
                            type: "button",
                            className: "kin-checklist-btn kin-checklist-btn--secondary",
                            "data-checklist-ctl": `relink-${m.id}`,
                            onClick: () => onRelinkMissingDefinition(m),
                          },
                          "다시 연결",
                        )
                      : null,
                    onRemoveMissingDefinition
                      ? createElement(
                          "button",
                          {
                            type: "button",
                            className: "kin-checklist-btn kin-checklist-btn--danger",
                            "data-checklist-ctl": `remove-${m.id}`,
                            onClick: () => onRemoveMissingDefinition(m),
                          },
                          "지우기",
                        )
                      : null,
                  ),
                ),
              )
            : null,
          onOpenChecklist
            ? createElement(
                "div",
                { className: "kin-checklist-popover__foot" },
                createElement(
                  "button",
                  {
                    type: "button",
                    className: "kin-checklist-btn kin-checklist-btn--ghost",
                    "data-checklist-ctl": "open-checklist",
                    onClick: onOpenChecklist,
                  },
                  "점검 보기",
                ),
              )
            : null,
        )
      : null,
  );
}

/**
 * Integrated X-11 Precheck Checklist component (`SC-15` S1, S6, S16, S17).
 *
 * Renders the unified L0 checklist with evidence badge first, text+glyph blocking/advisory
 * distinction (never pass/fail color), row click -> viewport highlight & jump-to-part selection,
 * progressive-disclosure `자세히` detail drawer, and zero `primary` buttons inside the panel.
 */
export function PrecheckChecklist({
  input,
  report: providedReport,
  controller: externalController,
  defaultOpen = true,
  onHighlightChange,
  onJumpToTarget,
  gateOperation,
  onExecuteOperation,
  onBlockedOperation,
  onRelinkMissingDefinition,
  onRemoveMissingDefinition,
  onOpenChecklistPanel,
}: PrecheckChecklistProps): ReactElement {
  const baseId = useId();
  const regionId = `${baseId}-region`;
  const [sectionOpen, setSectionOpen] = useState(defaultOpen);
  const [evidencePopoverOpen, setEvidencePopoverOpen] = useState(false);

  const computedReport = useMemo<PrecheckChecklistReport>(() => {
    if (providedReport) return providedReport;
    return buildPrecheckChecklist(input ?? {});
  }, [input, providedReport]);

  const internalControllerRef = useRef<PrecheckChecklistController | null>(null);
  if (!externalController && !internalControllerRef.current) {
    internalControllerRef.current = new PrecheckChecklistController(computedReport, {
      onHighlightChange,
      onJumpToTarget,
      onExecuteOperation,
      onBlockedOperation,
      onRelinkMissingDefinition,
      onRemoveMissingDefinition,
      onOpenChecklistPanel,
    });
  }
  const ctrl = externalController ?? internalControllerRef.current!;

  const [snapshot, setSnapshot] = useState<PrecheckChecklistControllerSnapshot>(() =>
    ctrl.getSnapshot(),
  );

  useEffect(() => {
    const unsub = ctrl.subscribe(setSnapshot);
    return unsub;
  }, [ctrl]);

  useEffect(() => {
    if (!externalController) {
      ctrl.update(computedReport);
    }
  }, [computedReport, ctrl, externalController]);

  const { report, highlight, focusedIndex, openPopoverOperation } = snapshot;

  const handleListKeyDown = (event: KeyboardEvent<HTMLUListElement>): void => {
    const handledKeys = [
      "ArrowDown",
      "ArrowUp",
      "ArrowRight",
      "ArrowLeft",
      "Home",
      "End",
      "Escape",
    ];
    if (handledKeys.includes(event.key)) {
      event.preventDefault();
      ctrl.handleKey(event.key);
    }
  };

  const rows: ReactNode[] = report.items.map((item, idx) => {
    const isActive = highlight.activeItemId === item.id;
    const isExpanded = highlight.expandedItemId === item.id;
    const detailId = `${baseId}-detail-${item.causeKey}`;

    return createElement(
      "li",
      {
        key: item.id,
        className: "kin-checklist-row-wrap",
        "data-checklist-item": item.id,
        "data-checklist-cause": item.causeKey,
        "data-checklist-severity": item.severity,
        "data-evidence-level": item.evidenceLevel,
        "data-color-token": item.colorToken,
        "data-source-count": String(item.sourceCount),
      },
      createElement(
        "button",
        {
          type: "button",
          className: isActive ? "kin-checklist-row kin-checklist-row--active" : "kin-checklist-row",
          "data-checklist-ctl": `row-${item.causeKey}`,
          "aria-pressed": isActive ? "true" : "false",
          tabIndex: idx === focusedIndex ? 0 : -1,
          onClick: () => {
            ctrl.selectItem(item.id);
          },
        },
        createElement(
          "span",
          { className: "kin-checklist-tags" },
          createElement(
            "span",
            { className: "kin-checklist-l0", "data-row-evidence": item.evidenceLevel },
            `${item.evidenceLevel} ${item.evidenceLabel}`,
          ),
          createElement(
            "span",
            {
              className: "kin-checklist-kind",
              "data-row-severity-label": item.severityLabel,
              "data-row-severity-glyph": item.severityGlyph,
            },
            `${item.severityGlyph} ${item.severityLabel}`,
          ),
        ),
        createElement("span", { className: "kin-checklist-msg" }, item.title),
        createElement(
          "span",
          { className: "kin-checklist-tgt", "data-row-target-count": String(item.targetCount) },
          item.targetSummary,
        ),
      ),
      isActive
        ? createElement(
            "div",
            {
              role: "status",
              className: "kin-checklist-highlight-status",
              "data-checklist-highlighting": item.id,
            },
            CHECKLIST_HIGHLIGHT_STATUS_KO,
          )
        : null,
      isActive
        ? createElement(
            "div",
            { className: "kin-checklist-detail-trigger" },
            createElement(
              "button",
              {
                type: "button",
                className: "kin-checklist-btn kin-checklist-btn--ghost",
                "data-checklist-ctl": `detail-${item.causeKey}`,
                "aria-expanded": isExpanded ? "true" : "false",
                "aria-controls": detailId,
                onClick: () => {
                  ctrl.toggleDetail(item.id);
                },
              },
              "자세히",
            ),
          )
        : null,
      isActive && isExpanded
        ? createElement(
            "div",
            {
              id: detailId,
              className: "kin-checklist-detail",
              "data-checklist-detail": item.causeKey,
            },
            item.targets.length > 0
              ? createElement(
                  "div",
                  { className: "kin-checklist-detail__targets" },
                  createElement(
                    "span",
                    { className: "kin-checklist-detail__cap" },
                    `대상 ${item.targets.length}`,
                  ),
                  createElement(
                    "ul",
                    { className: "kin-checklist-detail__target-list" },
                    ...item.targets.map((target) =>
                      createElement(
                        "li",
                        { key: `${target.kind}:${target.id}` },
                        createElement(
                          "button",
                          {
                            type: "button",
                            className: "kin-checklist-target-btn",
                            "data-jump-target-id": target.id,
                            "data-jump-target-kind": target.kind,
                            onClick: () => {
                              ctrl.jumpToTarget(item.id, target.id);
                            },
                          },
                          target.label,
                        ),
                      ),
                    ),
                  ),
                )
              : null,
            createElement("p", { className: "kin-checklist-detail__text" }, item.detail),
            createElement(
              "div",
              { className: "kin-checklist-detail__guidance" },
              createElement("span", { className: "kin-checklist-detail__cap" }, "해결 안내"),
              createElement("span", null, item.guidance),
            ),
          )
        : null,
    );
  });

  return createElement(
    "section",
    {
      className: "kin-checklist-panel",
      role: "region",
      "aria-label": "실행 전 점검 목록",
      "data-precheck-checklist": "1",
      "data-evidence-level": report.evidenceLevel,
      "data-blocking-count": String(report.blockingCount),
      "data-advisory-count": String(report.advisoryCount),
      "data-can-run": String(report.canRun),
      "data-can-judge": String(report.canJudge),
      "data-can-export-halo": String(report.canExportHalo),
    },
    createElement(
      "header",
      { className: "kin-checklist-header" },
      createElement("h2", { className: "kin-checklist-title" }, "조립 보조"),
      createElement(
        "button",
        {
          type: "button",
          className: "kin-checklist-evidence-chip",
          "data-checklist-ctl": "evidence-chip",
          "data-evidence-token": CHECKLIST_EVIDENCE_TOKEN,
          "aria-haspopup": "dialog",
          "aria-expanded": evidencePopoverOpen ? "true" : "false",
          onClick: () => setEvidencePopoverOpen((prev) => !prev),
        },
        `${report.evidenceLevel} ${report.evidenceLabel}`,
      ),
    ),
    evidencePopoverOpen
      ? createElement(
          "div",
          {
            role: "dialog",
            "aria-label": "L0 해석 계산 근거",
            className: "kin-checklist-evidence-popover",
            "data-checklist-evidence-popover": "1",
          },
          CHECKLIST_EVIDENCE_POPOVER_NOTE,
        )
      : null,
    createElement(
      "div",
      {
        className: "kin-checklist-honesty",
        role: "status",
        "data-checklist-honesty": "1",
        "data-dismissible": "false",
      },
      report.honestyNote,
    ),
    createElement(
      "button",
      {
        type: "button",
        className: "kin-checklist-accordion",
        "data-checklist-ctl": "accordion-header",
        "aria-expanded": sectionOpen ? "true" : "false",
        "aria-controls": regionId,
        onClick: () => setSectionOpen((prev) => !prev),
      },
      createElement("span", { className: "kin-checklist-accordion__title" }, report.headerSummary),
      createElement("span", { className: "kin-checklist-accordion__meta" }, report.headerMeta),
    ),
    sectionOpen
      ? createElement(
          "div",
          {
            id: regionId,
            role: "region",
            "aria-label": "실행 전 점검",
            className: "kin-checklist-region",
          },
          report.advisoryOnlyNotice
            ? createElement(
                "div",
                {
                  className: "kin-checklist-advisory-notice",
                  "data-checklist-advisory-only": "1",
                },
                report.advisoryOnlyNotice,
              )
            : null,
          report.totalCount === 0
            ? createElement(
                "div",
                { className: "kin-checklist-empty", "data-checklist-empty": "1" },
                createElement("span", { className: "kin-checklist-l0" }, report.evidenceLevel),
                createElement("span", null, report.emptyMessage),
              )
            : createElement(
                "ul",
                {
                  className: "kin-checklist-list",
                  "aria-label": `점검 줄 ${report.totalCount}건, 막음이 먼저`,
                  onKeyDown: handleListKeyDown,
                },
                ...rows,
              ),
          report.totalCount > 0
            ? createElement(
                "div",
                { className: "kin-checklist-hint" },
                CHECKLIST_NO_AUTOFIX_HINT_KO,
              )
            : null,
        )
      : null,
    gateOperation
      ? createElement(PrecheckGateControl, {
          gate: report.gates[gateOperation],
          popoverOpen: openPopoverOperation === gateOperation,
          onAttempt: () => {
            ctrl.attemptOperation(gateOperation);
          },
          onClosePopover: () => {
            ctrl.closePopover();
          },
          onOpenChecklist: () => {
            setSectionOpen(true);
            ctrl.openChecklistFromPopover();
          },
          onRelinkMissingDefinition: (m) => ctrl.relinkMissingDefinition(m),
          onRemoveMissingDefinition: (m) => ctrl.removeMissingDefinition(m),
        })
      : null,
  );
}
