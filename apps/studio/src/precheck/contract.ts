/**
 * Pre-run static check contract and warning derivation (`X-03c`, issue #135).
 *
 * Bridges the core engine's L0 analytic statics outputs (`kinetra_engine.statics`):
 * - `Tipover` (`X-03a`, support polygon, CoM projection, margin, tip-over angle, edges)
 * - `StaticLoads` (`X-03b`, hanging joint loads vs break threshold, indeterminate intervals,
 *   unsupported state, caveats)
 *
 * Honesty & non-blocking invariants (`docs/plan/values.md` V1, `docs/architecture/client-adapter.md` D4):
 * - Every warning is explicitly marked L0 "해석 계산" ("실행 전 정적 경고. 판정이 아닙니다").
 * - Warnings NEVER block running a preview (`canRunPreview` is always `true`).
 * - Indeterminate joints expose conservative bounds (`load_interval`, `axis_load_interval`)
 *   and never invent a nominal value, margin, utilization, or break verdict.
 * - No verdict language (`FEASIBLE_FOUND`, `INFEASIBLE_NECESSARY_CONDITION`, `p_success`, etc.)
 *   appears in any derived warning or UI label.
 */

import type { ValueBadgeKind } from "@kinetra/ui";
import type { PlanetId } from "../state.ts";

export const PRECHECK_EVIDENCE_LEVEL = "L0" as const;
export const PRECHECK_EVIDENCE_LABEL = "해석 계산" as const;
export const PRECHECK_HONESTY_NOTE = "실행 전 정적 경고. 판정이 아닙니다" as const;

/**
 * Terms that belong strictly to L2 Monte Carlo verdicts or unsafe claims and MUST NEVER
 * appear in L0 pre-run static warnings (`docs/plan/values.md` V1).
 */
export const FORBIDDEN_PRECHECK_VERDICT_TERMS = [
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "신뢰구간",
  "판정 통과",
  "실행 차단",
  "현실과 동일",
] as const;

export interface Vec3Tuple {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface Point2D {
  readonly x: number;
  readonly y: number;
}

export interface SupportPointData {
  readonly instance: string;
  readonly geom: string;
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface SupportEdgeData {
  readonly a: SupportPointData;
  readonly b: SupportPointData;
  /** Signed horizontal distance from CoM projection to this edge [m] (positive inside). */
  readonly distanceM: number;
  /** Tip-over angle about this edge [rad] = atan2(distanceM, comHeightM). */
  readonly angleRad: number;
  /** Tip-over angle about this edge [deg]. */
  readonly angleDeg: number;
}

export type SupportKind = "none" | "point" | "segment" | "polygon";

export interface InputBadgeRow {
  readonly input: string;
  readonly badges: readonly ValueBadgeKind[];
}

/**
 * Core-computed X-03a `tipover` result (matches `kinetra_engine.statics.tipover.Tipover`
 * and `query_tools.statics_check`).
 */
export interface TipoverData {
  readonly massKg: number;
  readonly centerOfMassM: Vec3Tuple;
  readonly comProjectionM: Point2D;
  readonly comHeightM: number;
  readonly supportKind: SupportKind;
  readonly supportPointCount: number;
  readonly polygon: readonly SupportPointData[];
  readonly edges: readonly SupportEdgeData[];
  /** Signed horizontal margin [m]; `null` when nothing touches z = 0 (`supportKind === "none"`). */
  readonly marginM: number | null;
  /** Tip-over angle [rad]; `null` when `marginM === null`. */
  readonly tipoverAngleRad: number | null;
  /** Tip-over angle [deg]; `null` when `marginM === null`. */
  readonly tipoverAngleDeg: number | null;
  /** `marginM !== null && marginM > 0`. */
  readonly stable: boolean;
  readonly approximations: readonly string[];
  readonly assumptions: readonly string[];
  /** Weakest input value badge (V5); defaults to `"sim"` when omitted by a minimal payload. */
  readonly badge?: ValueBadgeKind;
  readonly inputs?: readonly InputBadgeRow[];
}

/** Inclusive scalar lower/upper bound from X-03b (`LoadInterval`). Never a nominal value or PDF. */
export interface LoadIntervalData {
  readonly lower: number;
  readonly upper: number;
}

export type JointKind = "fixed" | "hinge" | "slider";
export type LoadStatus = "hanging" | "indeterminate" | "unsupported";

/**
 * Core-computed X-03b `JointLoad` entry (matches `kinetra_engine.statics.static_load.JointLoad`).
 */
export interface JointLoadData {
  readonly joint: string;
  readonly kind: JointKind;
  readonly status: LoadStatus;
  readonly reason: string | null;
  readonly pointM: Vec3Tuple;
  readonly axis: Vec3Tuple | null;
  readonly freeSide: "a" | "b" | null;
  readonly freeInstances: readonly string[];
  readonly freeMassKg: number | null;
  /** Force vector [N] on the joint (HANGING only). */
  readonly forceN: Vec3Tuple | null;
  /** Moment vector [N·m] about `pointM` (HANGING only). */
  readonly momentNm: Vec3Tuple | null;
  /** Force magnitude |F| [N] (HANGING only). */
  readonly loadN: number | null;
  /** Hinge moment [N·m] or slider force [N] along free axis (HANGING only; `null` for fixed). */
  readonly axisLoad: number | null;
  /** `Joint.break_threshold` [N], or `null` when unbreakable. */
  readonly thresholdN: number | null;
  /** `thresholdN - loadN` [N] (HANGING + threshold only). */
  readonly marginN: number | null;
  /** `loadN / thresholdN` (HANGING + threshold only). */
  readonly utilization: number | null;
  /** `loadN > thresholdN` (HANGING + threshold only; never `true` for INDETERMINATE). */
  readonly exceeds: boolean;
  /** Conservative world x/y/z force bounds [N] (INDETERMINATE only). */
  readonly forceIntervalN?: readonly [LoadIntervalData, LoadIntervalData, LoadIntervalData] | null;
  /** Conservative moment bounds [N·m] about `pointM` (INDETERMINATE only). */
  readonly momentIntervalNm?: readonly [LoadIntervalData, LoadIntervalData, LoadIntervalData] | null;
  /** Conservative |F| interval [N] (INDETERMINATE only; never a unique load). */
  readonly loadIntervalN?: LoadIntervalData | null;
  /** Conservative hinge/slider free-axis interval (INDETERMINATE only). */
  readonly axisLoadInterval?: LoadIntervalData | null;
  /** Optional value badge of the joint's threshold or load derivation. */
  readonly badge?: ValueBadgeKind;
}

/**
 * Core-computed X-03b `StaticLoads` result (matches `kinetra_engine.statics.static_load.StaticLoads`).
 */
export interface StaticLoadsData {
  readonly planet: PlanetId;
  /** Planet gravity [m/s^2] read from `data/bodies` by the core (never hardcoded in client). */
  readonly gravityMps2: number;
  readonly joints: readonly JointLoadData[];
  readonly tipover: TipoverData;
  /** Numerical ground-contact distance tolerance [m], not a force tolerance. */
  readonly toleranceM: number;
  readonly caveats: readonly string[];
  readonly assumptions: readonly string[];
}

/**
 * Optional ground-overlap error when `tipover` / `static_loads` raises `TipoverError`
 * because a collision geom reaches below `z = -tolerance`.
 */
export interface GroundOverlapData {
  readonly message: string;
  readonly instances: readonly string[];
}

/** Combined pre-run static check snapshot supplied by the core. */
export interface PrecheckInput {
  readonly tipover?: TipoverData | null;
  readonly staticLoads?: StaticLoadsData | null;
  readonly groundOverlap?: GroundOverlapData | null;
}

export type PrecheckWarningCategory =
  | "ground_overlap"
  | "tipover_unstable"
  | "tipover_low_margin"
  | "support_degenerate"
  | "support_none"
  | "joint_exceeds_threshold"
  | "joint_near_threshold"
  | "joint_free_axis_load"
  | "joint_indeterminate_interval"
  | "joint_unsupported";

export type PrecheckWarningTone = "warning" | "info";

export interface PrecheckMetric {
  readonly label: string;
  readonly value: string;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
}

/**
 * One L0 pre-run static warning card item.
 * Always carries `evidenceLevel: "L0"` and `evidenceLabel: "해석 계산"`,
 * and never represents a simulation verdict or blocks preview execution.
 */
export interface PrecheckWarning {
  readonly id: string;
  readonly category: PrecheckWarningCategory;
  readonly tone: PrecheckWarningTone;
  readonly evidenceLevel: typeof PRECHECK_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof PRECHECK_EVIDENCE_LABEL;
  readonly title: string;
  readonly detail: string;
  /** Relevant instance or joint IDs (Project stable IDs, G3). */
  readonly targetIds: readonly string[];
  readonly metrics: readonly PrecheckMetric[];
  readonly note?: string;
}

export interface PrecheckDerivationOptions {
  /**
   * Low tip-over angle threshold [deg] for raising an advisory warning even when `stable === true`.
   * Default `10` deg (UI advisory threshold, value badge `default`).
   */
  readonly lowTipoverAngleDeg?: number;
  /**
   * Static utilization ratio threshold (0..1) above which a hanging joint raises a near-threshold warning.
   * Default `0.8` (80%, UI advisory threshold, value badge `default`).
   */
  readonly highUtilizationRatio?: number;
  /**
   * Absolute free-axis load threshold below which hinge/slider axis load counts as zero [N·m or N].
   * Default `1e-6`.
   */
  readonly freeAxisEpsilon?: number;
}

export const DEFAULT_LOW_TIPOVER_ANGLE_DEG = 10;
export const DEFAULT_HIGH_UTILIZATION_RATIO = 0.8;
export const DEFAULT_FREE_AXIS_EPSILON = 1e-6;

export interface PrecheckReport {
  readonly evidenceLevel: typeof PRECHECK_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof PRECHECK_EVIDENCE_LABEL;
  readonly honestyNote: typeof PRECHECK_HONESTY_NOTE;
  /** Pre-run static warnings NEVER block running a preview (V1). */
  readonly canRunPreview: true;
  readonly tipover: TipoverData | null;
  readonly staticLoads: StaticLoadsData | null;
  readonly groundOverlap: GroundOverlapData | null;
  readonly warnings: readonly PrecheckWarning[];
  readonly caveats: readonly string[];
  readonly approximations: readonly string[];
  readonly assumptions: readonly string[];
  readonly warningCount: number;
  readonly advisoryCount: number;
}

/** Raw JSON shape emitted by `kinetra_engine.agent.query_tools` (`statics_check`). */
export interface RawStaticsCheckJson {
  readonly mass_kg: number;
  readonly center_of_mass_m: { readonly x: number; readonly y: number; readonly z: number };
  readonly com_projection_m: { readonly x: number; readonly y: number };
  readonly com_height_m: number;
  readonly support: SupportKind;
  readonly support_points: number;
  readonly polygon: readonly {
    readonly instance: string;
    readonly geom: string;
    readonly x: number;
    readonly y: number;
    readonly z: number;
  }[];
  readonly edges: readonly {
    readonly a: { readonly instance: string; readonly geom: string; readonly x: number; readonly y: number; readonly z: number };
    readonly b: { readonly instance: string; readonly geom: string; readonly x: number; readonly y: number; readonly z: number };
    readonly distance_m: number;
    readonly angle_rad: number;
    readonly angle_deg: number;
  }[];
  readonly margin_m: number | null;
  readonly tipover_angle_rad: number | null;
  readonly tipover_angle_deg: number | null;
  readonly stable: boolean;
  readonly approximations: readonly string[];
  readonly assumptions: readonly string[];
  readonly badge?: ValueBadgeKind;
  readonly inputs?: readonly InputBadgeRow[];
}

export function tipoverFromStaticsCheckJson(raw: RawStaticsCheckJson): TipoverData {
  return {
    massKg: raw.mass_kg,
    centerOfMassM: { ...raw.center_of_mass_m },
    comProjectionM: { ...raw.com_projection_m },
    comHeightM: raw.com_height_m,
    supportKind: raw.support,
    supportPointCount: raw.support_points,
    polygon: raw.polygon.map((p) => ({ ...p })),
    edges: raw.edges.map((e) => ({
      a: { ...e.a },
      b: { ...e.b },
      distanceM: e.distance_m,
      angleRad: e.angle_rad,
      angleDeg: e.angle_deg,
    })),
    marginM: raw.margin_m,
    tipoverAngleRad: raw.tipover_angle_rad,
    tipoverAngleDeg: raw.tipover_angle_deg,
    stable: raw.stable,
    approximations: [...raw.approximations],
    assumptions: [...raw.assumptions],
    badge: raw.badge,
    inputs: raw.inputs ? raw.inputs.map((r) => ({ input: r.input, badges: [...r.badges] })) : undefined,
  };
}

export function formatAngleDeg(deg: number): string {
  if (!Number.isFinite(deg)) return "–";
  const rounded = Math.abs(deg) < 0.005 ? 0 : deg;
  return rounded.toFixed(2);
}

export function formatMeters(m: number): string {
  if (!Number.isFinite(m)) return "–";
  const rounded = Math.abs(m) < 0.0005 ? 0 : m;
  return rounded.toFixed(3);
}

export function formatForceOrMoment(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const abs = Math.abs(value);
  if (abs === 0) return "0";
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 1) return value.toFixed(2);
  return value.toFixed(3);
}

export function formatInterval(interval: LoadIntervalData): string {
  return `[${formatForceOrMoment(interval.lower)}, ${formatForceOrMoment(interval.upper)}]`;
}

export function formatPercent(ratio: number): string {
  if (!Number.isFinite(ratio)) return "–";
  return `${(ratio * 100).toFixed(1)}%`;
}

function dedupeStrings(lists: readonly (readonly string[])[]): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const item of list) {
      if (item && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out;
}

function resolveTipoverAngleDeg(tip: TipoverData): number | null {
  if (tip.tipoverAngleDeg !== null && Number.isFinite(tip.tipoverAngleDeg)) {
    return tip.tipoverAngleDeg;
  }
  if (tip.tipoverAngleRad !== null && Number.isFinite(tip.tipoverAngleRad)) {
    return (tip.tipoverAngleRad * 180) / Math.PI;
  }
  return null;
}

function jointKindLabel(kind: JointKind): string {
  switch (kind) {
    case "fixed":
      return "고정 결합";
    case "hinge":
      return "힌지";
    case "slider":
      return "슬라이더";
  }
}

/**
 * Derive structured L0 pre-run warnings from core-computed `Tipover` (X-03a) and
 * `StaticLoads` (X-03b). Pure function: never invents physics numbers and never
 * blocks preview execution.
 */
export function buildPrecheckReport(
  input: PrecheckInput,
  options: PrecheckDerivationOptions = {},
): PrecheckReport {
  const lowTipoverAngleDeg = options.lowTipoverAngleDeg ?? DEFAULT_LOW_TIPOVER_ANGLE_DEG;
  const highUtilizationRatio = options.highUtilizationRatio ?? DEFAULT_HIGH_UTILIZATION_RATIO;
  const freeAxisEpsilon = options.freeAxisEpsilon ?? DEFAULT_FREE_AXIS_EPSILON;

  const staticLoads = input.staticLoads ?? null;
  const tip = input.tipover ?? staticLoads?.tipover ?? null;
  const groundOverlap = input.groundOverlap ?? null;

  const warnings: PrecheckWarning[] = [];

  // 1. Ground penetration error (TipoverError)
  if (groundOverlap) {
    warnings.push({
      id: "ground-overlap",
      category: "ground_overlap",
      tone: "warning",
      evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
      evidenceLabel: PRECHECK_EVIDENCE_LABEL,
      title: "지면 아래로 파고든 부품이 있습니다",
      detail: groundOverlap.message,
      targetIds: [...groundOverlap.instances],
      metrics: [],
      note: "지면(z = 0) 아래로 겹친 상태에서는 지지 다각형을 계산할 수 없습니다. 미리보기 실행 자체는 막지 않습니다.",
    });
  }

  // 2. X-03a Tip-over & support polygon warnings
  if (tip) {
    const tipBadge: ValueBadgeKind = tip.badge ?? "sim";
    const angleDeg = resolveTipoverAngleDeg(tip);
    const supportInstances = dedupeStrings([tip.polygon.map((p) => p.instance)]);

    if (tip.supportKind === "none") {
      warnings.push({
        id: "support-none",
        category: "support_none",
        tone: "info",
        evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
        evidenceLabel: PRECHECK_EVIDENCE_LABEL,
        title: "지면(z = 0)에 닿은 받침점이 없습니다",
        detail:
          "설계가 공중에 떠 있거나 지형 소품에만 얹혀 있어 지지 다각형과 전복각을 계산할 수 없습니다.",
        targetIds: [],
        metrics: [
          {
            label: "무게중심 높이",
            value: formatMeters(tip.comHeightM),
            unit: "m",
            badge: tipBadge,
          },
          {
            label: "총질량",
            value: formatForceOrMoment(tip.massKg),
            unit: "kg",
            badge: tipBadge,
          },
        ],
        note: "정역학 검사는 평지 z = 0만 받침으로 셉니다.",
      });
    } else if (!tip.stable) {
      const degenerate = tip.supportKind === "point" || tip.supportKind === "segment";
      const supportDesc =
        tip.supportKind === "point"
          ? "점 접촉(받침점 1곳)"
          : tip.supportKind === "segment"
            ? "선 접촉(받침선 1개)"
            : "무게중심 투영이 지지 다각형 경계 위 또는 밖";
      warnings.push({
        id: degenerate ? `support-${tip.supportKind}` : "tipover-unstable",
        category: degenerate ? "support_degenerate" : "tipover_unstable",
        tone: "warning",
        evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
        evidenceLabel: PRECHECK_EVIDENCE_LABEL,
        title: degenerate
          ? `지지 영역이 넓이가 없어 정지할 수 없습니다 (${supportDesc})`
          : "저장된 자세에서 넘어질 수 있습니다 (지지 여유 ≤ 0)",
        detail:
          tip.marginM !== null && angleDeg !== null
            ? `${supportDesc}입니다. 지지 여유 ${formatMeters(tip.marginM)} m, 전복각 ${formatAngleDeg(angleDeg)}°로 정적 안정 조건(여유 > 0)을 만족하지 않습니다.`
            : `${supportDesc}이라 정적 안정 조건을 만족하지 않습니다.`,
        targetIds: supportInstances,
        metrics: [
          ...(angleDeg !== null
            ? [
                {
                  label: "전복각",
                  value: formatAngleDeg(angleDeg),
                  unit: "°",
                  badge: tipBadge,
                },
              ]
            : []),
          ...(tip.marginM !== null
            ? [
                {
                  label: "지지 여유",
                  value: formatMeters(tip.marginM),
                  unit: "m",
                  badge: tipBadge,
                },
              ]
            : []),
          {
            label: "무게중심 높이",
            value: formatMeters(tip.comHeightM),
            unit: "m",
            badge: tipBadge,
          },
        ],
        note: "저장된 자세의 강체 해석 계산이며, 실제 거동은 실행에서 확인합니다.",
      });
    } else if (angleDeg !== null && angleDeg < lowTipoverAngleDeg) {
      warnings.push({
        id: "tipover-low-margin",
        category: "tipover_low_margin",
        tone: "warning",
        evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
        evidenceLabel: PRECHECK_EVIDENCE_LABEL,
        title: `전복각이 작습니다 (${formatAngleDeg(angleDeg)}° < ${lowTipoverAngleDeg}°)`,
        detail: `무게중심 투영은 지지 다각형 안에 있으나 가장 가까운 변까지의 여유가 ${
          tip.marginM !== null ? `${formatMeters(tip.marginM)} m` : "–"
        }로 작아 작은 기울기나 외력에도 넘어질 수 있습니다.`,
        targetIds: supportInstances,
        metrics: [
          {
            label: "전복각",
            value: formatAngleDeg(angleDeg),
            unit: "°",
            badge: tipBadge,
          },
          ...(tip.marginM !== null
            ? [
                {
                  label: "지지 여유",
                  value: formatMeters(tip.marginM),
                  unit: "m",
                  badge: tipBadge,
                },
              ]
            : []),
          {
            label: "경고 기준각",
            value: `${lowTipoverAngleDeg}`,
            unit: "°",
            badge: "default",
          },
        ],
      });
    }
  }

  // 3. X-03b Static joint load warnings
  if (staticLoads) {
    for (const jl of staticLoads.joints) {
      const jointBadge: ValueBadgeKind = jl.badge ?? "sim";
      const kindKo = jointKindLabel(jl.kind);

      if (jl.status === "hanging") {
        if (jl.exceeds && jl.loadN !== null && jl.thresholdN !== null) {
          warnings.push({
            id: `joint-exceeds-${jl.joint}`,
            category: "joint_exceeds_threshold",
            tone: "warning",
            evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
            evidenceLabel: PRECHECK_EVIDENCE_LABEL,
            title: `결합 ${jl.joint} 정적 하중이 파단 임계를 넘습니다`,
            detail: `${kindKo} ${jl.joint}의 매달린 쪽(${jl.freeSide ?? "-"}) 정적 힘 크기 ${formatForceOrMoment(jl.loadN)} N이 파단 임계 ${formatForceOrMoment(jl.thresholdN)} N을 넘습니다.`,
            targetIds: [jl.joint, ...jl.freeInstances],
            metrics: [
              {
                label: "정적 하중 |F|",
                value: formatForceOrMoment(jl.loadN),
                unit: "N",
                badge: jointBadge,
              },
              {
                label: "파단 임계",
                value: formatForceOrMoment(jl.thresholdN),
                unit: "N",
                badge: jointBadge,
              },
              ...(jl.marginN !== null
                ? [
                    {
                      label: "여유",
                      value: formatForceOrMoment(jl.marginN),
                      unit: "N",
                      badge: jointBadge,
                    },
                  ]
                : []),
              ...(jl.utilization !== null
                ? [
                    {
                      label: "임계 대비",
                      value: formatPercent(jl.utilization),
                      unit: "–",
                      badge: jointBadge,
                    },
                  ]
                : []),
            ],
            note: "힘 크기만 비교한 정역학 계산이며 굽힘 모멘트와 동적 충격은 포함하지 않습니다.",
          });
        } else if (
          jl.loadN !== null &&
          jl.thresholdN !== null &&
          jl.utilization !== null &&
          jl.utilization >= highUtilizationRatio
        ) {
          warnings.push({
            id: `joint-near-${jl.joint}`,
            category: "joint_near_threshold",
            tone: "warning",
            evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
            evidenceLabel: PRECHECK_EVIDENCE_LABEL,
            title: `결합 ${jl.joint} 정적 하중이 파단 임계에 가깝습니다 (${formatPercent(jl.utilization)})`,
            detail: `${kindKo} ${jl.joint}의 정적 하중 ${formatForceOrMoment(jl.loadN)} N이 파단 임계 ${formatForceOrMoment(jl.thresholdN)} N의 ${formatPercent(jl.utilization)}입니다.`,
            targetIds: [jl.joint, ...jl.freeInstances],
            metrics: [
              {
                label: "정적 하중 |F|",
                value: formatForceOrMoment(jl.loadN),
                unit: "N",
                badge: jointBadge,
              },
              {
                label: "파단 임계",
                value: formatForceOrMoment(jl.thresholdN),
                unit: "N",
                badge: jointBadge,
              },
              ...(jl.marginN !== null
                ? [
                    {
                      label: "여유",
                      value: formatForceOrMoment(jl.marginN),
                      unit: "N",
                      badge: jointBadge,
                    },
                  ]
                : []),
            ],
          });
        }

        // Free-axis load on hinge or slider (moves unless held by motor/limit/spring)
        if (
          jl.kind !== "fixed" &&
          jl.axisLoad !== null &&
          Math.abs(jl.axisLoad) > freeAxisEpsilon
        ) {
          const axisUnit = jl.kind === "hinge" ? "N·m" : "N";
          const axisLabel = jl.kind === "hinge" ? "자유축 토크" : "자유축 힘";
          warnings.push({
            id: `joint-free-axis-${jl.joint}`,
            category: "joint_free_axis_load",
            tone: "info",
            evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
            evidenceLabel: PRECHECK_EVIDENCE_LABEL,
            title: `${kindKo} ${jl.joint} 자유축에 정적 하중이 걸립니다`,
            detail: `저장된 자세를 유지하려면 모터·한계·스프링이 ${axisLabel} ${formatForceOrMoment(jl.axisLoad)} ${axisUnit}을 버텨야 합니다.`,
            targetIds: [jl.joint, ...jl.freeInstances],
            metrics: [
              {
                label: axisLabel,
                value: formatForceOrMoment(jl.axisLoad),
                unit: axisUnit,
                badge: jointBadge,
              },
            ],
          });
        }
      } else if (jl.status === "indeterminate") {
        const metrics: PrecheckMetric[] = [];
        if (jl.loadIntervalN) {
          metrics.push({
            label: "하중 크기 구간 |F|",
            value: formatInterval(jl.loadIntervalN),
            unit: "N",
            badge: jointBadge,
          });
        }
        if (jl.thresholdN !== null) {
          metrics.push({
            label: "파단 임계",
            value: formatForceOrMoment(jl.thresholdN),
            unit: "N",
            badge: jointBadge,
          });
        }
        if (jl.axisLoadInterval && jl.kind !== "fixed") {
          metrics.push({
            label: jl.kind === "hinge" ? "자유축 토크 구간" : "자유축 힘 구간",
            value: formatInterval(jl.axisLoadInterval),
            unit: jl.kind === "hinge" ? "N·m" : "N",
            badge: jointBadge,
          });
        }
        const upperExceedsThreshold =
          jl.loadIntervalN !== null &&
          jl.loadIntervalN !== undefined &&
          jl.thresholdN !== null &&
          jl.loadIntervalN.upper > jl.thresholdN;

        warnings.push({
          id: `joint-indeterminate-${jl.joint}`,
          category: "joint_indeterminate_interval",
          tone: upperExceedsThreshold ? "warning" : "info",
          evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
          evidenceLabel: PRECHECK_EVIDENCE_LABEL,
          title: `결합 ${jl.joint} 정적 하중은 부정정 구간으로만 알 수 있습니다`,
          detail: upperExceedsThreshold
            ? `양쪽이 모두 지면에 닿아 유일한 하중을 정할 수 없습니다. 보수적 상한(${formatForceOrMoment(jl.loadIntervalN!.upper)} N)이 파단 임계(${formatForceOrMoment(jl.thresholdN!)} N)를 넘을 수 있으나, 파단 여부를 뜻하지는 않습니다.`
            : (jl.reason ??
              "양쪽이 모두 지면에 닿아 유일한 하중 분배는 정해지지 않습니다. 구간은 접촉 강성·침투를 고르지 않고 정적 평형만으로 구한 보수적 상·하한입니다."),
          targetIds: [jl.joint],
          metrics,
          note: "부정정 구간의 중간값이나 끝값은 유일한 하중이 아니며 파단 판정이 아닙니다.",
        });
      } else if (jl.status === "unsupported") {
        warnings.push({
          id: `joint-unsupported-${jl.joint}`,
          category: "joint_unsupported",
          tone: "info",
          evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
          evidenceLabel: PRECHECK_EVIDENCE_LABEL,
          title: `결합 ${jl.joint} 정적 하중을 계산할 받침이 없습니다`,
          detail:
            jl.reason ??
            "설계가 지면(z = 0)에 닿지 않아 정지 하중이 없습니다(떠 있거나 지형 소품에만 얹힘).",
          targetIds: [jl.joint],
          metrics: [],
        });
      }
    }
  }

  const caveats = dedupeStrings([staticLoads?.caveats ?? []]);
  const approximations = dedupeStrings([tip?.approximations ?? []]);
  const assumptions = dedupeStrings([tip?.assumptions ?? [], staticLoads?.assumptions ?? []]);

  const warningCount = warnings.filter((w) => w.tone === "warning").length;
  const advisoryCount = warnings.filter((w) => w.tone === "info").length;

  return {
    evidenceLevel: PRECHECK_EVIDENCE_LEVEL,
    evidenceLabel: PRECHECK_EVIDENCE_LABEL,
    honestyNote: PRECHECK_HONESTY_NOTE,
    canRunPreview: true,
    tipover: tip,
    staticLoads,
    groundOverlap,
    warnings,
    caveats,
    approximations,
    assumptions,
    warningCount,
    advisoryCount,
  };
}
