/**
 * Goal condition block editor contract, validation, serialization, and timeline evaluation summary
 * (`J-02b`, issue #168; mirrors `packages/judge/src/kinetra_judge/goal.py` from `J-02a` #167).
 *
 * Honesty & provenance invariants (`docs/plan/values.md` V1, V5):
 * - Five condition kinds matching `kinetra_judge.goal`:
 *   `reach`, `rotation`, `landing`, `time_limit`, `no_break`.
 * - Goal limits are user-defined (`ValueBadge` kind `"declared"`, or `"default"` before the user
 *   edits a newly-inserted block's initial values) and carry explicit units (`m`, `°`, `m/s`, `s`).
 * - Evaluation results from a single run carry `badge: "sim"`, explicit `L1` single-run honesty
 *   wording (`"1회 실행의 조건 평가이며 판정이 아닙니다"`), and never fabricate `met`/`failed`
 *   when `status === "undetermined"`.
 * - Editing any goal condition invalidates any previously computed verdict (V1: a verdict applies
 *   strictly to the goal it was judged against).
 */

import type { ValueBadgeKind } from "@kinetra/ui";
import type { L2Verdict } from "@kinetra/ui";

/** Stable identifier pattern from `kinetra_core.conventions.ID_PATTERN`. */
export const GOAL_ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;

export const CONDITION_KINDS = [
  "reach",
  "rotation",
  "landing",
  "time_limit",
  "no_break",
] as const;
export type ConditionKind = (typeof CONDITION_KINDS)[number];

export const ACHIEVEMENT_KINDS = ["reach", "rotation", "landing"] as const;
export type AchievementKind = (typeof ACHIEVEMENT_KINDS)[number];

export const BODY_AXES = ["x", "y", "z"] as const;
export type BodyAxis = (typeof BODY_AXES)[number];

export const GOAL_STATUSES = ["met", "failed", "undetermined"] as const;
export type GoalStatus = (typeof GOAL_STATUSES)[number];

export const CONDITION_KIND_LABELS: Readonly<Record<ConditionKind, string>> = {
  reach: "도달",
  rotation: "회전각",
  landing: "착지 자세·속도",
  time_limit: "시간 한도",
  no_break: "파단 없음",
};

export const CONDITION_KIND_DESCRIPTIONS: Readonly<Record<ConditionKind, string>> = {
  reach: "인스턴스가 속한 몸의 기준점이 목표 상자(월드 좌표, +Z 위) 안에 들어온다",
  rotation: "인스턴스가 속한 몸이 지정 축(몸 좌표)으로 목표 각도만큼 누적 회전한다",
  landing: "첫 착지에서 기울기와 속력이 허용 한도 안이다",
  time_limit: "모든 도달·회전각·착지 조건이 한도 시각 이하에 충족된다",
  no_break: "실행 끝까지 지정 결합(비면 모든 결합)에서 파단(break)이 일어나지 않는다",
};

export const GOAL_STATUS_LABELS: Readonly<Record<GoalStatus, string>> = {
  met: "충족",
  failed: "실패",
  undetermined: "판단 불가",
};

/** Exact single-run honesty notice matching `kinetra_judge.goal.NOT_VERDICT_LABEL` (V1). */
export const GOAL_SINGLE_RUN_HONESTY_LABEL = "1회 실행의 조건 평가이며 판정이 아닙니다" as const;

/** Notice displayed whenever editing a goal invalidates an existing verdict (V1). */
export const GOAL_VERDICT_INVALIDATION_LABEL = "목표 변경으로 기존 판정이 무효화되었습니다" as const;

export const GOAL_VERDICT_INVALIDATION_DETAIL =
  "성공 조건을 추가·수정·삭제하면 이전 판정은 더 이상 현재 목표에 적용되지 않습니다. 판정 실행으로 다시 계산하세요." as const;

/**
 * Terms that MUST NEVER appear in single-run goal evaluation UI or condition blocks (V1).
 * Single-run evaluation is L1 only, never an L2 Monte Carlo verdict.
 */
export const FORBIDDEN_GOAL_EVAL_VERDICT_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "신뢰구간",
  "현실과 동일",
] as const;

export interface GoalPoint {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface GoalBox {
  readonly min: GoalPoint;
  readonly max: GoalPoint;
}

/** Per-field V5 value provenance (`declared` once edited by the user, `default` for starter values). */
export type GoalValueProvenance = Extract<ValueBadgeKind, "declared" | "default">;

export interface ReachCondition {
  readonly kind: "reach";
  readonly id: string;
  readonly instance: string;
  readonly region: GoalBox;
}

export interface RotationCondition {
  readonly kind: "rotation";
  readonly id: string;
  readonly instance: string;
  readonly axis: BodyAxis;
  readonly angle_deg: number;
}

export interface LandingCondition {
  readonly kind: "landing";
  readonly id: string;
  readonly instance: string;
  readonly max_tilt_deg: number;
  readonly max_speed_m_s: number;
  readonly touch: readonly string[];
}

export interface TimeLimitCondition {
  readonly kind: "time_limit";
  readonly id: string;
  readonly seconds: number;
}

export interface NoBreakCondition {
  readonly kind: "no_break";
  readonly id: string;
  readonly joints: readonly string[];
}

export type GoalCondition =
  | ReachCondition
  | RotationCondition
  | LandingCondition
  | TimeLimitCondition
  | NoBreakCondition;

/** Wire format matching `kinetra_judge.goal.Goal` (`Goal.model_validate(json)`). */
export interface GoalDefinition {
  readonly conditions: readonly GoalCondition[];
}

/**
 * Editor-managed condition block pairing a wire `GoalCondition` with V5 provenance metadata.
 * `provenance` is never emitted into `GoalDefinition` JSON (which uses `extra="forbid"`).
 */
export interface GoalConditionBlock {
  readonly condition: GoalCondition;
  readonly provenance: GoalValueProvenance;
}

/** Mirrors `kinetra_judge.goal.ConditionResult`. */
export interface ConditionEvalResult {
  readonly id: string;
  readonly kind: ConditionKind;
  readonly status: GoalStatus;
  readonly tick: number | null;
  readonly time_s: number | null;
  readonly measured: Readonly<Record<string, number>>;
  readonly reason: string;
}

/** Mirrors `kinetra_judge.goal.GoalResult`. Always `badge: "sim"` (single run, not a verdict). */
export interface GoalEvalResult {
  readonly run_id: string;
  readonly badge: "sim";
  readonly status: GoalStatus;
  readonly tick: number | null;
  readonly time_s: number | null;
  readonly sample_interval_s: number;
  readonly conditions: readonly ConditionEvalResult[];
  readonly labels: readonly string[];
}

export interface GoalValidationIssue {
  /** Condition `id`, or `null` for a goal-level constraint. */
  readonly conditionId: string | null;
  readonly field: string;
  readonly message: string;
}

export interface GoalValidationReport {
  readonly valid: boolean;
  readonly issues: readonly GoalValidationIssue[];
}

export interface VerdictStatusContext {
  readonly state: "none" | "valid" | "invalid";
  readonly code?: L2Verdict | null;
  readonly invalidatedByGoalEdit?: boolean;
}

export interface GoalTimelineMarker {
  readonly conditionId: string;
  readonly kind: ConditionKind;
  readonly kindLabel: string;
  readonly status: GoalStatus;
  readonly statusLabel: string;
  readonly tick: number | null;
  readonly timeS: number | null;
  /** Position on the timeline axis in [0, 1], or `null` when `undetermined` / no time. */
  readonly normalizedPosition: number | null;
  readonly reason: string;
  readonly measuredSummary: string;
  readonly isEarliestFailure: boolean;
}

export interface GoalTimelineTrackModel {
  readonly runId: string;
  readonly overallStatus: GoalStatus;
  readonly overallStatusLabel: string;
  readonly overallTick: number | null;
  readonly overallTimeS: number | null;
  readonly durationS: number;
  readonly sampleIntervalS: number;
  readonly badge: "sim";
  readonly honestyLabel: typeof GOAL_SINGLE_RUN_HONESTY_LABEL;
  readonly markers: readonly GoalTimelineMarker[];
  readonly labels: readonly string[];
}

/** Explicit starter values for newly added condition blocks (shown with V5 `default` badge until edited). */
export interface CreateConditionOptions {
  readonly existingIds?: readonly string[];
  readonly defaultInstance?: string;
  readonly defaultJoints?: readonly string[];
  readonly provenance?: GoalValueProvenance;
}

function generateUniqueConditionId(kind: ConditionKind, existingIds: readonly string[]): string {
  const used = new Set(existingIds);
  const base = kind.replace("_", "-");
  for (let i = 1; i < 1024; i += 1) {
    const candidate = `${base}-${i}`;
    if (!used.has(candidate)) {
      return candidate;
    }
  }
  return `${base}-${Date.now()}`;
}

/**
 * Create a new condition block with well-typed starter limits.
 * Starter values carry `provenance: "default"` (V5) until the user edits them,
 * at which point the editor promotes the block to `provenance: "declared"`.
 */
export function createConditionBlock(
  kind: ConditionKind,
  options: CreateConditionOptions = {},
): GoalConditionBlock {
  const id = generateUniqueConditionId(kind, options.existingIds ?? []);
  const instance = options.defaultInstance ?? "chassis";
  const provenance: GoalValueProvenance = options.provenance ?? "default";

  switch (kind) {
    case "reach":
      return {
        provenance,
        condition: {
          kind: "reach",
          id,
          instance,
          region: {
            min: { x: 1.0, y: -0.5, z: 0.0 },
            max: { x: 1.5, y: 0.5, z: 1.0 },
          },
        },
      };
    case "rotation":
      return {
        provenance,
        condition: {
          kind: "rotation",
          id,
          instance,
          axis: "y",
          angle_deg: 360,
        },
      };
    case "landing":
      return {
        provenance,
        condition: {
          kind: "landing",
          id,
          instance,
          max_tilt_deg: 15,
          max_speed_m_s: 5,
          touch: [],
        },
      };
    case "time_limit":
      return {
        provenance,
        condition: {
          kind: "time_limit",
          id,
          seconds: 5,
        },
      };
    case "no_break":
      return {
        provenance,
        condition: {
          kind: "no_break",
          id,
          joints: options.defaultJoints ? [...options.defaultJoints] : [],
        },
      };
  }
}

export function isAchievementKind(kind: ConditionKind): kind is AchievementKind {
  return kind === "reach" || kind === "rotation" || kind === "landing";
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/**
 * Validate a list of conditions against every constraint enforced by
 * `packages/judge/src/kinetra_judge/goal.py` (`Goal`, `Box`, `ReachCondition`,
 * `RotationCondition`, `LandingCondition`, `TimeLimitCondition`, `NoBreakCondition`).
 */
export function validateGoalConditions(
  conditions: readonly GoalCondition[],
): GoalValidationReport {
  const issues: GoalValidationIssue[] = [];

  if (conditions.length === 0) {
    issues.push({
      conditionId: null,
      field: "conditions",
      message: "목표에는 최소 1개의 성공 조건이 필요합니다.",
    });
  }

  const seenIds = new Set<string>();
  let hasAchievement = false;
  let hasTimeLimit = false;

  for (const cond of conditions) {
    if (!GOAL_ID_PATTERN.test(cond.id)) {
      issues.push({
        conditionId: cond.id,
        field: "id",
        message: "조건 ID는 소문자 영어로 시작하고 소문자·숫자·`_`·`-`만 64자 이하로 쓸 수 있습니다.",
      });
    } else if (seenIds.has(cond.id)) {
      issues.push({
        conditionId: cond.id,
        field: "id",
        message: `조건 ID "${cond.id}"가 중복됩니다.`,
      });
    } else {
      seenIds.add(cond.id);
    }

    if (isAchievementKind(cond.kind)) {
      hasAchievement = true;
    }
    if (cond.kind === "time_limit") {
      hasTimeLimit = true;
    }

    switch (cond.kind) {
      case "reach": {
        if (!GOAL_ID_PATTERN.test(cond.instance)) {
          issues.push({
            conditionId: cond.id,
            field: "instance",
            message: "대상 인스턴스 ID 형식이 올바르지 않습니다.",
          });
        }
        const axes = ["x", "y", "z"] as const;
        for (const axis of axes) {
          const minVal = cond.region.min[axis];
          const maxVal = cond.region.max[axis];
          if (!isFiniteNumber(minVal)) {
            issues.push({
              conditionId: cond.id,
              field: `region.min.${axis}`,
              message: `상자 최소 ${axis.toUpperCase()} 좌표는 유한한 숫자여야 합니다.`,
            });
          }
          if (!isFiniteNumber(maxVal)) {
            issues.push({
              conditionId: cond.id,
              field: `region.max.${axis}`,
              message: `상자 최대 ${axis.toUpperCase()} 좌표는 유한한 숫자여야 합니다.`,
            });
          }
          if (isFiniteNumber(minVal) && isFiniteNumber(maxVal) && minVal > maxVal) {
            issues.push({
              conditionId: cond.id,
              field: `region.${axis}`,
              message: `상자 ${axis.toUpperCase()} 최소값(${minVal} m)은 최대값(${maxVal} m) 이하여야 합니다.`,
            });
          }
        }
        break;
      }

      case "rotation": {
        if (!GOAL_ID_PATTERN.test(cond.instance)) {
          issues.push({
            conditionId: cond.id,
            field: "instance",
            message: "대상 인스턴스 ID 형식이 올바르지 않습니다.",
          });
        }
        if (!isFiniteNumber(cond.angle_deg) || cond.angle_deg <= 0) {
          issues.push({
            conditionId: cond.id,
            field: "angle_deg",
            message: "목표 회전각은 0°보다 커야 합니다.",
          });
        }
        break;
      }

      case "landing": {
        if (!GOAL_ID_PATTERN.test(cond.instance)) {
          issues.push({
            conditionId: cond.id,
            field: "instance",
            message: "대상 인스턴스 ID 형식이 올바르지 않습니다.",
          });
        }
        if (!isFiniteNumber(cond.max_tilt_deg) || cond.max_tilt_deg < 0) {
          issues.push({
            conditionId: cond.id,
            field: "max_tilt_deg",
            message: "허용 최대 기울기는 0° 이상이어야 합니다.",
          });
        }
        if (!isFiniteNumber(cond.max_speed_m_s) || cond.max_speed_m_s < 0) {
          issues.push({
            conditionId: cond.id,
            field: "max_speed_m_s",
            message: "허용 최대 착지 속력은 0 m/s 이상이어야 합니다.",
          });
        }
        for (const touchId of cond.touch) {
          if (!GOAL_ID_PATTERN.test(touchId)) {
            issues.push({
              conditionId: cond.id,
              field: "touch",
              message: `접촉 대상 ID "${touchId}" 형식이 올바르지 않습니다.`,
            });
          }
        }
        break;
      }

      case "time_limit": {
        if (!isFiniteNumber(cond.seconds) || cond.seconds <= 0) {
          issues.push({
            conditionId: cond.id,
            field: "seconds",
            message: "시간 한도는 0 s보다 커야 합니다.",
          });
        }
        break;
      }

      case "no_break": {
        for (const jointId of cond.joints) {
          if (!GOAL_ID_PATTERN.test(jointId)) {
            issues.push({
              conditionId: cond.id,
              field: "joints",
              message: `결합 ID "${jointId}" 형식이 올바르지 않습니다.`,
            });
          }
        }
        break;
      }
    }
  }

  if (hasTimeLimit && !hasAchievement) {
    issues.push({
      conditionId: null,
      field: "time_limit",
      message: "시간 한도 조건은 도달, 회전각, 착지 중 하나 이상의 조건과 함께 써야 합니다.",
    });
  }

  return {
    valid: issues.length === 0,
    issues,
  };
}

/**
 * Strip UI-only provenance metadata and emit the exact `kinetra_judge.goal.Goal` JSON shape
 * (`extra="forbid"`). Optional empty `touch` / `joints` tuples are preserved as arrays.
 */
export function serializeGoalDefinition(blocks: readonly GoalConditionBlock[]): GoalDefinition {
  return {
    conditions: blocks.map((b) => {
      const c = b.condition;
      switch (c.kind) {
        case "reach":
          return {
            kind: "reach",
            id: c.id,
            instance: c.instance,
            region: {
              min: { x: c.region.min.x, y: c.region.min.y, z: c.region.min.z },
              max: { x: c.region.max.x, y: c.region.max.y, z: c.region.max.z },
            },
          };
        case "rotation":
          return {
            kind: "rotation",
            id: c.id,
            instance: c.instance,
            axis: c.axis,
            angle_deg: c.angle_deg,
          };
        case "landing":
          return {
            kind: "landing",
            id: c.id,
            instance: c.instance,
            max_tilt_deg: c.max_tilt_deg,
            max_speed_m_s: c.max_speed_m_s,
            touch: [...c.touch],
          };
        case "time_limit":
          return {
            kind: "time_limit",
            id: c.id,
            seconds: c.seconds,
          };
        case "no_break":
          return {
            kind: "no_break",
            id: c.id,
            joints: [...c.joints],
          };
      }
    }),
  };
}

/** Wrap a wire `GoalDefinition` into editor blocks (defaults to `"declared"` provenance). */
export function blocksFromGoalDefinition(
  goal: GoalDefinition,
  provenance: GoalValueProvenance = "declared",
): readonly GoalConditionBlock[] {
  return goal.conditions.map((condition) => ({
    condition,
    provenance,
  }));
}

export function formatGoalNumber(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return "–";
  const rounded = Math.abs(value) < 1e-9 ? 0 : value;
  return Number(rounded.toFixed(decimals)).toString();
}

export function formatMeasuredValues(measured: Readonly<Record<string, number>>): string {
  const entries = Object.entries(measured);
  if (entries.length === 0) return "";
  return entries
    .map(([key, val]) => {
      if (key.endsWith("_deg")) return `${key.slice(0, -4)} ${formatGoalNumber(val, 1)}°`;
      if (key.endsWith("_m_s")) return `${key.slice(0, -4)} ${formatGoalNumber(val, 2)} m/s`;
      if (key.endsWith("_m")) return `${key.slice(0, -2)} ${formatGoalNumber(val, 2)} m`;
      if (key.endsWith("_s")) return `${key.slice(0, -2)} ${formatGoalNumber(val, 3)} s`;
      if (key.endsWith("_n")) return `${key.slice(0, -2)} ${formatGoalNumber(val, 1)} N`;
      return `${key} ${formatGoalNumber(val, 2)}`;
    })
    .join(" · ");
}

/**
 * Derive a timeline-ready marker track from a J-02a `GoalEvalResult` and total run duration.
 * Never fabricates times for `undetermined` conditions (`normalizedPosition: null`).
 */
export function buildGoalTimelineTrack(
  evalResult: GoalEvalResult,
  runDurationS?: number,
): GoalTimelineTrackModel {
  const maxObservedTime = evalResult.conditions.reduce((acc, c) => {
    if (c.time_s !== null && Number.isFinite(c.time_s)) {
      return Math.max(acc, c.time_s);
    }
    return acc;
  }, evalResult.time_s ?? 0);

  const durationS =
    runDurationS !== undefined && Number.isFinite(runDurationS) && runDurationS > 0
      ? Math.max(runDurationS, maxObservedTime)
      : maxObservedTime > 0
        ? maxObservedTime
        : 1;

  const earliestFailedTick =
    evalResult.status === "failed" ? evalResult.tick : null;

  const markers: GoalTimelineMarker[] = evalResult.conditions.map((c) => {
    const normalizedPosition =
      c.time_s !== null && Number.isFinite(c.time_s) && durationS > 0
        ? Math.max(0, Math.min(1, c.time_s / durationS))
        : null;

    return {
      conditionId: c.id,
      kind: c.kind,
      kindLabel: CONDITION_KIND_LABELS[c.kind],
      status: c.status,
      statusLabel: GOAL_STATUS_LABELS[c.status],
      tick: c.tick,
      timeS: c.time_s,
      normalizedPosition,
      reason: c.reason,
      measuredSummary: formatMeasuredValues(c.measured),
      isEarliestFailure:
        earliestFailedTick !== null &&
        c.status === "failed" &&
        c.tick === earliestFailedTick,
    };
  });

  return {
    runId: evalResult.run_id,
    overallStatus: evalResult.status,
    overallStatusLabel: GOAL_STATUS_LABELS[evalResult.status],
    overallTick: evalResult.tick,
    overallTimeS: evalResult.time_s,
    durationS,
    sampleIntervalS: evalResult.sample_interval_s,
    badge: evalResult.badge,
    honestyLabel: GOAL_SINGLE_RUN_HONESTY_LABEL,
    markers,
    labels: [...evalResult.labels],
  };
}
