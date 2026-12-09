/**
 * Whole-assembly mass & centre-of-mass (CoM) overlay contract, aggregator, viewport projector,
 * and observable controller (`B-06e`, issue #119; parent `B-06`, depends on `B-06a` #115).
 *
 * Bridges:
 * - Server-authoritative per-instance `MassProperties` (`kinetra_engine.parts.mass_properties`,
 *   B-01a / B-02) and `Instance.pose` (`kinetra_core.designspec`).
 * - Server `mass_summary` JSON (`kinetra_engine.agent.query_tools.mass_summary`, G-02b / X-01a / X-01c).
 * - Right-handed +Z up workbench camera projection (`apps/studio/src/viewport/camera.ts`, B-05a).
 *
 * Core invariants (V1, V5, `docs/architecture/client-adapter.md` D1 / D4 / D7):
 * - Pure read-only derivation: NEVER mutates `Project` or `Instance` state (D1).
 * - Server-authoritative rigid-body inputs: per-instance mass and local CoM come strictly from
 *   server `MassProperties` or server `mass_summary` — never fabricated client-side (D4).
 * - Deterministic compensated summation: instances are summed in canonical `instanceId` order
 *   using Kahan compensated summation so total mass and world CoM match `bodytree.py` /
 *   `tipover.py` / `query_tools.py` regardless of input array order.
 * - V5 provenance honesty: every per-instance entry preserves its mass badge (`sim` for computed
 *   parts, parameter badge for `mass_parameter` parts) and full `input_badges`; the whole-assembly
 *   badge is the weakest input badge in `BADGE_STRENGTH_ORDER` (`sim` > `cite` > `default` >
 *   `declared` > `estimate`), matching `kinetra_engine.statics.twr.weakest`.
 * - V1 honesty: explicitly marked `L0 해석 계산` ("부품 질량 특성의 정적 합산") — never claims
 *   a simulation verdict or uses forbidden verdict terminology.
 * - Local UI overlay state (`visible`, `massUnit`, `mode`, `selectedInstanceId`, etc.) stays
 *   strictly client-side (D7).
 */

import type {
  Badge,
  Derivation,
  Instance,
  MassProperties,
  Material,
  PartDef,
  Project,
  Source,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "../viewport/camera.ts";
import { distance3, transformPoint, type Vec3 } from "../viewport/math.ts";
import {
  convertMassFromKg,
  findInstanceParamValue,
  findParamDef,
  FORBIDDEN_INSPECTOR_TERMS,
  formatCoordMeters,
  formatRigidNumber,
  type MassDisplayUnit,
  type MassOriginKind,
} from "./contract.ts";

// ---------------------------------------------------------------------------
// 1. Constants & V1/V5 Honesty Metadata
// ---------------------------------------------------------------------------

export const ASSEMBLY_OVERLAY_EVIDENCE_LEVEL = "L0" as const;
export const ASSEMBLY_OVERLAY_EVIDENCE_LABEL = "해석 계산" as const;
export const ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL =
  "월드 좌표계 기준 (+Z 위, 오른손, 지면 z = 0)" as const;
export const ASSEMBLY_OVERLAY_HONESTY_NOTE =
  "부품 질량 특성의 정적 합산(L0 해석 계산)입니다. 시뮬레이션 판정이 아닙니다." as const;

export const ASSEMBLY_OVERLAY_DEFAULT_ASSUMPTIONS: readonly string[] = Object.freeze([
  "가정: 모든 부품은 저장된 자세(좌표 0)에 고정된 정적 상태에서 합산합니다.",
  "가정: 부품별 질량과 로컬 무게중심은 서버 MassProperties(B-01a/B-02) 계산값을 그대로 사용합니다.",
  "가정: 지면 투영은 평지 z = 0 기준이며, 전복 판정이나 시뮬레이션 판정이 아닙니다.",
]);

/**
 * Terms that must NEVER appear in assembly overlay labels or notes (V1).
 * Extends `FORBIDDEN_INSPECTOR_TERMS` with L2 Monte Carlo verdict tokens.
 */
export const FORBIDDEN_ASSEMBLY_OVERLAY_TERMS = [
  ...FORBIDDEN_INSPECTOR_TERMS,
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
  "판정 통과",
] as const;

/**
 * V5 badge strength ordering (strongest first), mirroring `kinetra_engine.statics.twr.BADGE_STRENGTH`.
 */
export const BADGE_STRENGTH_ORDER: readonly ValueBadgeKind[] = Object.freeze([
  "sim",
  "cite",
  "default",
  "declared",
  "estimate",
]);

/** Threshold [kg] above which auto mass-unit selection displays tonnes (`t`). */
export const AUTO_TONNE_THRESHOLD_KG = 1000;

/** Default screen-space CoM reticle radius [px]. */
export const DEFAULT_COM_MARKER_RADIUS_PX = 10;

// ---------------------------------------------------------------------------
// 2. Domain & View-Model Types
// ---------------------------------------------------------------------------

/** Whether overlay aggregates dry structural mass only or includes tank propellant (`with_propellant`). */
export type AssemblyMassMode = "dry" | "wet";

/** Per-instance authoritative input for `computeAssemblyOverlay`. */
export interface AssemblyInstanceMassInput {
  readonly instance: Instance;
  readonly part?: PartDef | null;
  readonly material?: Material | null;
  /** Authoritative server `MassProperties` (`kinetra_engine.parts.mass_properties`). */
  readonly massProperties: MassProperties;
  /** Optional tank propellant mass [kg] loaded at start of run (`Supply.remaining`). */
  readonly propellantMassKg?: number;
  /** Optional propellant centroid in the instance's local frame [m]; defaults to `massProperties.center_of_mass`. */
  readonly propellantLocalCentroidM?: Vec3 | null;
  /** Optional V5 input badges for the propellant quantity (`Supply.input_badges`). */
  readonly propellantBadges?: readonly ValueBadgeKind[];
  /** Optional source for the propellant quantity. */
  readonly propellantSource?: Source | null;
}

/**
 * Raw JSON payload from `kinetra_engine.agent.query_tools.mass_summary()` (G-02b).
 * Accepted directly so the studio viewport can render server summaries verbatim (D4).
 */
export interface RawServerMassSummary {
  readonly badge: ValueBadgeKind;
  readonly computed_by: string;
  readonly instances: readonly {
    readonly instance: string;
    readonly part: string;
    readonly material: string | null;
    readonly body?: string;
    readonly mass_kg: number;
    readonly center_of_mass_m: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
    };
    readonly input_badges: readonly ValueBadgeKind[];
  }[];
  readonly dry: {
    readonly mass_kg: number;
    readonly center_of_mass_m: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
    };
  };
  readonly propellant?: readonly {
    readonly tank: string;
    readonly body?: string;
    readonly mass_kg: number;
    readonly capacity_kg: number;
    readonly input_badges: readonly ValueBadgeKind[];
  }[];
  readonly with_propellant?: {
    readonly mass_kg: number;
    readonly center_of_mass_m: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
    };
  };
  readonly input_badges: readonly ValueBadgeKind[];
}

/** Options controlling mass display units, dry/wet mode, and offline staleness. */
export interface AssemblyOverlayOptions {
  /** Display unit for total mass (`"kg"` or `"t"`). Defaults to `"kg"`. */
  readonly massUnit?: MassDisplayUnit;
  /** When true and `massUnit` is omitted, switches to `"t"` when total mass >= `AUTO_TONNE_THRESHOLD_KG`. */
  readonly autoUnit?: boolean;
  /** Whether to display dry mass or wet mass (dry + tank propellant). Defaults to `"dry"`. */
  readonly mode?: AssemblyMassMode;
  /** When false, marks derived values stale (`시뮬 · 오래됨`) matching SC-02 S8. Defaults to `true`. */
  readonly engineOnline?: boolean;
  /** Optional timestamp of the latest server mass calculation. */
  readonly lastComputedAt?: string | null;
  /** Optional instance IDs known to exist in the project but missing server `MassProperties`. */
  readonly missingInstanceIds?: readonly string[];
  /** Optional total instance count in the project (defaults to `inputs.length + missingInstanceIds.length`). */
  readonly totalProjectInstanceCount?: number;
}

/** One instance's contribution to total assembly mass and world CoM. */
export interface AssemblyInstanceMassEntry {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly role: PartDef["role"] | null;
  readonly materialId: string | null;
  readonly materialName: string | null;
  readonly massOriginKind: MassOriginKind;
  /** Dry rigid-body mass [kg] from server `MassProperties`. */
  readonly dryMassKg: number;
  /** Loaded propellant mass [kg] on this instance (0 for non-tank instances). */
  readonly propellantMassKg: number;
  /** Effective mass [kg] counted in the active `mode` (`dryMassKg` or `dryMassKg + propellantMassKg`). */
  readonly massKg: number;
  /** Share of assembly total mass in `[0, 1]`. */
  readonly massFraction: number;
  /** Share of assembly total mass in `[0, 100]`. */
  readonly massPercent: number;
  /** Formatted mass string in the active display unit (e.g. `"2.45 kg"`). */
  readonly formattedMass: string;
  /** Local-frame CoM [m] (`MassProperties.center_of_mass`, or `null` when built from world-only summary). */
  readonly localCenterOfMassM: Vec3 | null;
  /** World-frame CoM [m] (`transformPoint(localCom, pose.position, pose.orientation)`). */
  readonly worldCenterOfMassM: Vec3;
  /** Effective world CoM [m] for this instance in the active `mode` (combines propellant if wet). */
  readonly effectiveWorldCenterOfMassM: Vec3;
  /** Euclidean distance [m] from this instance's effective world CoM to the assembly CoM. */
  readonly distanceFromAssemblyComM: number;
  /** First mass moment `m_i * r_i` [kg·m] in world frame. */
  readonly momentContributionKgM: Vec3;
  /** Primary V5 badge for this instance's mass (`"sim"` for computed, param badge for declared). */
  readonly massBadge: ValueBadgeKind;
  /** Weakest V5 input badge across shape, density/mass parameter, pose, and active propellant. */
  readonly weakestInputBadge: ValueBadgeKind;
  /** Distinct V5 input badges for this instance (strongest-first). */
  readonly inputBadges: readonly ValueBadgeKind[];
  /** Provenance source surfaced in V5 badge evidence popovers. */
  readonly source: Source;
  /** Full server `Derivation` when built from `MassProperties`. */
  readonly derivation: Derivation | null;
}

/** Mass share grouped by weakest V5 input badge for assembly-level provenance auditing. */
export interface AssemblyBadgeMassShare {
  readonly badge: ValueBadgeKind;
  readonly label: string;
  readonly instanceCount: number;
  readonly massKg: number;
  readonly massFraction: number;
  readonly massPercent: number;
}

/** Ground projection of the 3D CoM onto the flat world ground plane (`z = 0`). */
export interface AssemblyGroundProjection {
  readonly x: number;
  readonly y: number;
  readonly z: 0;
}

/** Complete normalized snapshot of the whole-assembly mass & CoM overlay. */
export interface AssemblyOverlaySnapshot {
  readonly evidenceLevel: typeof ASSEMBLY_OVERLAY_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof ASSEMBLY_OVERLAY_EVIDENCE_LABEL;
  readonly honestyNote: typeof ASSEMBLY_OVERLAY_HONESTY_NOTE;
  readonly frameLabel: typeof ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL;
  readonly mode: AssemblyMassMode;
  readonly massUnit: MassDisplayUnit;
  readonly instanceCount: number;
  readonly includedInstanceCount: number;
  readonly missingInstanceIds: readonly string[];
  readonly isPartial: boolean;
  readonly isEmpty: boolean;
  /** Active total mass [kg] (`dryTotalMassKg` in `"dry"` mode, `wetTotalMassKg` in `"wet"` mode). */
  readonly totalMassKg: number;
  readonly formattedTotalMass: string;
  /** Active world-frame CoM [m] (`null` when assembly has no positive-mass instances). */
  readonly centerOfMassM: Vec3 | null;
  readonly comGroundProjectionM: AssemblyGroundProjection | null;
  readonly comHeightM: number | null;
  readonly formattedCenterOfMass: {
    readonly x: string;
    readonly y: string;
    readonly z: string;
  } | null;
  /** Dry structural total mass [kg] (always computed for dry/wet comparison). */
  readonly dryTotalMassKg: number;
  readonly dryCenterOfMassM: Vec3 | null;
  /** Total propellant mass [kg] across tanks. */
  readonly propellantTotalMassKg: number;
  /** Wet total mass [kg] (`dryTotalMassKg + propellantTotalMassKg`). */
  readonly wetTotalMassKg: number;
  readonly wetCenterOfMassM: Vec3 | null;
  /**
   * Honest V5 badge for the assembly aggregate: the weakest input badge across all included
   * instances in `BADGE_STRENGTH_ORDER` (never hides `declared`/`estimate` inputs behind `sim`).
   */
  readonly badge: ValueBadgeKind;
  /** Calculation-step provenance badge (`"sim"`), always paired with `badge` & `inputBadges`. */
  readonly computedBadge: "sim";
  /** Distinct input badges across all included instances (strongest-first). */
  readonly inputBadges: readonly ValueBadgeKind[];
  /** Per-badge breakdown of instance counts and mass fractions (strongest-first). */
  readonly badgeBreakdown: readonly AssemblyBadgeMassShare[];
  /** Total mass [kg] whose weakest input badge is `"declared"` or `"estimate"`. */
  readonly declaredOrEstimateMassKg: number;
  /** Fraction `[0, 1]` of total mass backed by `"declared"` or `"estimate"` inputs. */
  readonly declaredOrEstimateFraction: number;
  /** Provenance source for the assembly-level V5 evidence popover. */
  readonly source: Source;
  readonly assumptions: readonly string[];
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
  /** Per-instance mass distribution sorted by descending mass, tie-broken by `instanceId`. */
  readonly distribution: readonly AssemblyInstanceMassEntry[];
  /** Quick lookup map by `instanceId`. */
  readonly byInstanceId: Readonly<Record<string, AssemblyInstanceMassEntry>>;
}

/** Evidence payload surfaced when inspecting a V5 badge on the overlay or a distribution row. */
export interface AssemblyOverlayEvidence {
  readonly target: "assembly" | string;
  readonly title: string;
  readonly badge: ValueBadgeKind;
  readonly badgeLabel: string;
  readonly inputBadges: readonly ValueBadgeKind[];
  readonly source: Source;
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
  readonly assumptions: readonly string[];
  readonly derivation: Derivation | null;
}

// ---------------------------------------------------------------------------
// 3. Viewport 3D -> 2D Overlay Projection Types
// ---------------------------------------------------------------------------

export interface ScreenLineSegment {
  readonly x1: number;
  readonly y1: number;
  readonly x2: number;
  readonly y2: number;
}

export interface ProjectedComMarker {
  readonly worldM: Vec3;
  readonly screen: ProjectedPoint;
  readonly radiusPx: number;
  /** Four crosshair segments extending outside the CoM reticle circle. */
  readonly crosshairSegments: readonly ScreenLineSegment[];
}

export interface ProjectedGroundProjection {
  readonly worldM: AssemblyGroundProjection;
  readonly screen: ProjectedPoint;
  readonly plumbLine: {
    readonly x1: number;
    readonly y1: number;
    readonly x2: number;
    readonly y2: number;
    readonly visible: boolean;
    readonly heightM: number;
  };
}

export interface ProjectedMassCallout {
  readonly x: number;
  readonly y: number;
  readonly totalMassText: string;
  readonly comCoordsText: string;
  readonly badge: ValueBadgeKind;
  readonly badgeLabel: string;
  readonly stale: boolean;
  readonly isPartial: boolean;
  readonly mode: AssemblyMassMode;
}

export interface ProjectedInstanceMassMarker {
  readonly instanceId: string;
  readonly partName: string;
  readonly worldM: Vec3;
  readonly screen: ProjectedPoint;
  readonly radiusPx: number;
  readonly massKg: number;
  readonly massFraction: number;
  readonly formattedMass: string;
  readonly badge: ValueBadgeKind;
  readonly selected: boolean;
  readonly hovered: boolean;
}

export interface AssemblyOverlayProjection {
  readonly visible: boolean;
  readonly isEmpty: boolean;
  readonly comMarker: ProjectedComMarker | null;
  readonly groundProjection: ProjectedGroundProjection | null;
  readonly massCallout: ProjectedMassCallout | null;
  readonly instanceMarkers: readonly ProjectedInstanceMassMarker[];
}

export interface ProjectAssemblyOverlayOptions {
  readonly visible?: boolean;
  readonly showGroundPlumbLine?: boolean;
  readonly showInstanceMarkers?: boolean;
  readonly markerRadiusPx?: number;
  readonly selectedInstanceId?: string | null;
  readonly hoveredInstanceId?: string | null;
}

export interface AssemblyOverlayDisplayFlags {
  readonly visible: boolean;
  readonly showInstanceMarkers: boolean;
  readonly showGroundPlumbLine: boolean;
  readonly showMassDistribution: boolean;
}

export interface AssemblyOverlayState extends AssemblyOverlayDisplayFlags {
  readonly massUnit: MassDisplayUnit;
  readonly mode: AssemblyMassMode;
  readonly engineOnline: boolean;
  readonly lastComputedAt: string | null;
  readonly selectedInstanceId: string | null;
  readonly hoveredInstanceId: string | null;
  readonly snapshot: AssemblyOverlaySnapshot;
}

export interface AssemblyOverlayControllerOptions
  extends Partial<AssemblyOverlayDisplayFlags>,
    AssemblyOverlayOptions {
  readonly initialSelectedInstanceId?: string | null;
}

export type AssemblyOverlayListener = (state: AssemblyOverlayState) => void;

export interface AssemblyParityCheckResult {
  readonly matches: boolean;
  readonly massDiffKg: number;
  readonly massRelError: number;
  readonly comDiffM: number;
  readonly reasons: readonly string[];
}

// ---------------------------------------------------------------------------
// 4. V5 Badge Helpers & Compensated Summation
// ---------------------------------------------------------------------------

/**
 * Deduplicate and sort V5 badges strongest-first (`sim` > `cite` > `default` > `declared` > `estimate`).
 */
export function rankBadgesByStrength(
  badges: Iterable<ValueBadgeKind | Badge>,
): readonly ValueBadgeKind[] {
  const seen = new Set<ValueBadgeKind>();
  for (const b of badges) {
    if (BADGE_STRENGTH_ORDER.includes(b as ValueBadgeKind)) {
      seen.add(b as ValueBadgeKind);
    }
  }
  return BADGE_STRENGTH_ORDER.filter((b) => seen.has(b));
}

/**
 * Return the weakest badge in `BADGE_STRENGTH_ORDER` (mirrors `kinetra_engine.statics.twr.weakest`).
 * Returns `"estimate"` if `badges` is empty.
 */
export function weakestOverlayBadge(badges: Iterable<ValueBadgeKind | Badge>): ValueBadgeKind {
  const ranked = rankBadgesByStrength(badges);
  return ranked.length > 0 ? ranked[ranked.length - 1]! : "estimate";
}

/**
 * Kahan-Babuška-Neumaier compensated summation for accurate, low-drift floating-point totals.
 */
export function compensatedSum(values: Iterable<number>): number {
  let sum = 0;
  let compensation = 0;
  for (const value of values) {
    const t = sum + value;
    if (Math.abs(sum) >= Math.abs(value)) {
      compensation += sum - t + value;
    } else {
      compensation += value - t + sum;
    }
    sum = t;
  }
  return sum + compensation;
}

function isFiniteVec3(v: Vec3 | null | undefined): v is Vec3 {
  return (
    v != null &&
    Number.isFinite(v.x) &&
    Number.isFinite(v.y) &&
    Number.isFinite(v.z)
  );
}

/**
 * Format an assembly mass value [kg] in the chosen display unit (`kg` or `t`).
 */
export function formatAssemblyMass(
  valueKg: number,
  unit: MassDisplayUnit = "kg",
  maxFractionDigits = 3,
): string {
  if (!Number.isFinite(valueKg)) return `– ${unit}`;
  const converted = convertMassFromKg(valueKg, unit);
  return `${formatRigidNumber(converted, maxFractionDigits)} ${unit}`;
}

/**
 * Resolve display unit: explicit `massUnit` wins; otherwise uses `autoUnit` rule or `"kg"`.
 */
export function resolveAssemblyMassUnit(
  totalMassKg: number,
  options?: Pick<AssemblyOverlayOptions, "massUnit" | "autoUnit">,
): MassDisplayUnit {
  if (options?.massUnit) return options.massUnit;
  if (options?.autoUnit && totalMassKg >= AUTO_TONNE_THRESHOLD_KG) {
    return "t";
  }
  return "kg";
}

function resolveInstanceMassProvenance(
  instance: Instance,
  part: PartDef | null | undefined,
  massProperties: MassProperties,
): {
  readonly originKind: MassOriginKind;
  readonly massBadge: ValueBadgeKind;
  readonly source: Source;
} {
  const derivation = massProperties.derivation;
  const massParamName = part?.mass_parameter ?? null;
  if (massParamName) {
    const paramOverride = findInstanceParamValue(instance, massParamName);
    const derivedParam =
      derivation.parameters.find((p) => p.name === massParamName) ?? null;
    const paramDef = part ? findParamDef(part, massParamName) : null;
    if (paramOverride) {
      return {
        originKind: "declared",
        massBadge: paramOverride.badge,
        source: paramOverride.source,
      };
    }
    if (derivedParam) {
      return {
        originKind: "declared",
        massBadge: derivedParam.value.badge,
        source: derivedParam.value.source,
      };
    }
    if (paramDef) {
      return {
        originKind: "declared",
        massBadge: paramDef.default.badge,
        source: paramDef.default.source,
      };
    }
    return {
      originKind: "declared",
      massBadge: derivation.density.badge,
      source: derivation.density.source,
    };
  }
  return {
    originKind: "computed",
    massBadge: massProperties.mass.badge,
    source: massProperties.mass.source,
  };
}

function buildEmptySnapshot(
  options: AssemblyOverlayOptions = {},
  missingIds: readonly string[] = [],
  totalProjectInstanceCount = missingIds.length,
): AssemblyOverlaySnapshot {
  const mode: AssemblyMassMode = options.mode ?? "dry";
  const massUnit = options.massUnit ?? "kg";
  const stale = options.engineOnline === false;
  const sortedMissing = [...new Set(missingIds)].sort();
  return {
    evidenceLevel: ASSEMBLY_OVERLAY_EVIDENCE_LEVEL,
    evidenceLabel: ASSEMBLY_OVERLAY_EVIDENCE_LABEL,
    honestyNote: ASSEMBLY_OVERLAY_HONESTY_NOTE,
    frameLabel: ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL,
    mode,
    massUnit,
    instanceCount: Math.max(totalProjectInstanceCount, sortedMissing.length),
    includedInstanceCount: 0,
    missingInstanceIds: sortedMissing,
    isPartial: sortedMissing.length > 0,
    isEmpty: true,
    totalMassKg: 0,
    formattedTotalMass: formatAssemblyMass(0, massUnit),
    centerOfMassM: null,
    comGroundProjectionM: null,
    comHeightM: null,
    formattedCenterOfMass: null,
    dryTotalMassKg: 0,
    dryCenterOfMassM: null,
    propellantTotalMassKg: 0,
    wetTotalMassKg: 0,
    wetCenterOfMassM: null,
    badge: "default",
    computedBadge: "sim",
    inputBadges: [],
    badgeBreakdown: [],
    declaredOrEstimateMassKg: 0,
    declaredOrEstimateFraction: 0,
    source: {
      ref:
        sortedMissing.length > 0
          ? `조립체 질량·무게중심 합산 대기 중 (서버 MassProperties 없음: ${sortedMissing.length}개 인스턴스)`
          : "조립체에 배치된 부품이 없습니다.",
    },
    assumptions: ASSEMBLY_OVERLAY_DEFAULT_ASSUMPTIONS,
    stale,
    lastComputedAt: options.lastComputedAt ?? null,
    distribution: [],
    byInstanceId: {},
  };
}

interface WeightedPoint {
  readonly massKg: number;
  readonly pos: Vec3;
}

function aggregateWeightedCom(points: readonly WeightedPoint[]): {
  readonly totalMassKg: number;
  readonly comM: Vec3 | null;
} {
  const totalMassKg = compensatedSum(points.map((p) => p.massKg));
  if (!(totalMassKg > 0) || !Number.isFinite(totalMassKg)) {
    return { totalMassKg: 0, comM: null };
  }
  const mx = compensatedSum(points.map((p) => p.massKg * p.pos.x));
  const my = compensatedSum(points.map((p) => p.massKg * p.pos.y));
  const mz = compensatedSum(points.map((p) => p.massKg * p.pos.z));
  return {
    totalMassKg,
    comM: {
      x: mx / totalMassKg,
      y: my / totalMassKg,
      z: mz / totalMassKg,
    },
  };
}

function buildBadgeBreakdown(
  entries: readonly AssemblyInstanceMassEntry[],
  totalMassKg: number,
): {
  readonly breakdown: readonly AssemblyBadgeMassShare[];
  readonly declaredOrEstimateMassKg: number;
  readonly declaredOrEstimateFraction: number;
} {
  const buckets = new Map<ValueBadgeKind, { count: number; masses: number[] }>();
  for (const entry of entries) {
    const current = buckets.get(entry.weakestInputBadge);
    if (current) {
      current.count += 1;
      current.masses.push(entry.massKg);
    } else {
      buckets.set(entry.weakestInputBadge, { count: 1, masses: [entry.massKg] });
    }
  }

  const breakdown: AssemblyBadgeMassShare[] = [];
  for (const kind of BADGE_STRENGTH_ORDER) {
    const bucket = buckets.get(kind);
    if (!bucket) continue;
    const massKg = compensatedSum(bucket.masses);
    const massFraction = totalMassKg > 0 ? massKg / totalMassKg : 0;
    breakdown.push({
      badge: kind,
      label: VALUE_BADGE_LABELS[kind],
      instanceCount: bucket.count,
      massKg,
      massFraction,
      massPercent: massFraction * 100,
    });
  }

  const declaredOrEstimateMassKg = compensatedSum(
    entries
      .filter((e) => e.weakestInputBadge === "declared" || e.weakestInputBadge === "estimate")
      .map((e) => e.massKg),
  );
  const declaredOrEstimateFraction = totalMassKg > 0 ? declaredOrEstimateMassKg / totalMassKg : 0;

  return {
    breakdown,
    declaredOrEstimateMassKg,
    declaredOrEstimateFraction,
  };
}

// ---------------------------------------------------------------------------
// 5. Core Aggregators (Server MassProperties -> Whole-Assembly Overlay)
// ---------------------------------------------------------------------------

/**
 * Compute the whole-assembly mass & world CoM overlay from per-instance server `MassProperties`.
 *
 * Instances are summed in canonical `instance.id` order using compensated summation so results
 * are deterministic and match `kinetra_engine.compiler.bodytree` / `statics.tipover` /
 * `agent.query_tools.mass_summary` to machine precision.
 */
export function computeAssemblyOverlay(
  inputs: readonly AssemblyInstanceMassInput[],
  options: AssemblyOverlayOptions = {},
): AssemblyOverlaySnapshot {
  const mode: AssemblyMassMode = options.mode ?? "dry";
  const stale = options.engineOnline === false;
  const missingSet = new Set<string>(options.missingInstanceIds ?? []);

  // Sort canonically by instance.id before summing (matches kinetra_core.canonical_order).
  const sortedInputs = [...inputs].sort((a, b) =>
    a.instance.id < b.instance.id ? -1 : a.instance.id > b.instance.id ? 1 : 0,
  );

  interface RawPrepared {
    readonly instance: Instance;
    readonly part: PartDef | null;
    readonly material: Material | null;
    readonly massProperties: MassProperties;
    readonly originKind: MassOriginKind;
    readonly massBadge: ValueBadgeKind;
    readonly source: Source;
    readonly dryMassKg: number;
    readonly propellantMassKg: number;
    readonly activeMassKg: number;
    readonly localComM: Vec3;
    readonly worldComM: Vec3;
    readonly propellantWorldComM: Vec3;
    readonly effectiveWorldComM: Vec3;
    readonly inputBadges: readonly ValueBadgeKind[];
    readonly weakestInputBadge: ValueBadgeKind;
  }

  const prepared: RawPrepared[] = [];
  const dryWeighted: WeightedPoint[] = [];
  const wetWeighted: WeightedPoint[] = [];

  for (const item of sortedInputs) {
    const { instance, part = null, material = null, massProperties } = item;
    const dryMassKg = massProperties.mass.value;
    const localComM: Vec3 = {
      x: massProperties.center_of_mass.x,
      y: massProperties.center_of_mass.y,
      z: massProperties.center_of_mass.z,
    };
    const posePos = instance.pose?.position;
    const poseOri = instance.pose?.orientation;

    if (
      !Number.isFinite(dryMassKg) ||
      dryMassKg <= 0 ||
      !isFiniteVec3(localComM) ||
      !isFiniteVec3(posePos) ||
      !poseOri
    ) {
      missingSet.add(instance.id);
      continue;
    }

    const worldComM = transformPoint(localComM, posePos, poseOri);
    if (!isFiniteVec3(worldComM)) {
      missingSet.add(instance.id);
      continue;
    }

    const rawProp = item.propellantMassKg ?? 0;
    const propellantMassKg = Number.isFinite(rawProp) && rawProp > 0 ? rawProp : 0;
    const propLocal =
      item.propellantLocalCentroidM && isFiniteVec3(item.propellantLocalCentroidM)
        ? item.propellantLocalCentroidM
        : localComM;
    const propellantWorldComM = transformPoint(propLocal, posePos, poseOri);

    dryWeighted.push({ massKg: dryMassKg, pos: worldComM });
    wetWeighted.push({ massKg: dryMassKg, pos: worldComM });
    if (propellantMassKg > 0) {
      wetWeighted.push({ massKg: propellantMassKg, pos: propellantWorldComM });
    }

    const activeMassKg = mode === "wet" ? dryMassKg + propellantMassKg : dryMassKg;
    const effectiveWorldComM: Vec3 =
      mode === "wet" && propellantMassKg > 0
        ? {
            x: (dryMassKg * worldComM.x + propellantMassKg * propellantWorldComM.x) / activeMassKg,
            y: (dryMassKg * worldComM.y + propellantMassKg * propellantWorldComM.y) / activeMassKg,
            z: (dryMassKg * worldComM.z + propellantMassKg * propellantWorldComM.z) / activeMassKg,
          }
        : worldComM;

    const { originKind, massBadge, source } = resolveInstanceMassProvenance(
      instance,
      part,
      massProperties,
    );

    const badgePool: ValueBadgeKind[] = [
      ...massProperties.derivation.input_badges,
      instance.pose.badge,
    ];
    if (mode === "wet" && propellantMassKg > 0 && item.propellantBadges) {
      badgePool.push(...item.propellantBadges);
    }
    if (badgePool.length === 0) {
      badgePool.push(massBadge);
    }
    const inputBadges = rankBadgesByStrength(badgePool);
    const weakestInputBadge = weakestOverlayBadge(inputBadges);

    prepared.push({
      instance,
      part,
      material,
      massProperties,
      originKind,
      massBadge,
      source,
      dryMassKg,
      propellantMassKg,
      activeMassKg,
      localComM,
      worldComM,
      propellantWorldComM,
      effectiveWorldComM,
      inputBadges,
      weakestInputBadge,
    });
  }

  const missingInstanceIds = [...missingSet].sort();
  const totalProjectInstanceCount =
    options.totalProjectInstanceCount ?? prepared.length + missingInstanceIds.length;

  if (prepared.length === 0) {
    return buildEmptySnapshot(options, missingInstanceIds, totalProjectInstanceCount);
  }

  const dryAgg = aggregateWeightedCom(dryWeighted);
  const wetAgg = aggregateWeightedCom(wetWeighted);
  const propellantTotalMassKg = compensatedSum(prepared.map((p) => p.propellantMassKg));

  const totalMassKg = mode === "wet" ? wetAgg.totalMassKg : dryAgg.totalMassKg;
  const centerOfMassM = mode === "wet" ? wetAgg.comM : dryAgg.comM;
  const massUnit = resolveAssemblyMassUnit(totalMassKg, options);

  const entries: AssemblyInstanceMassEntry[] = prepared.map((p) => {
    const massFraction = totalMassKg > 0 ? p.activeMassKg / totalMassKg : 0;
    const materialId = p.massProperties.derivation.material_id ?? p.instance.material ?? null;
    const materialName =
      materialId != null && p.material && p.material.id === materialId
        ? p.material.name
        : materialId;
    const dist = centerOfMassM ? distance3(p.effectiveWorldComM, centerOfMassM) : 0;
    return {
      instanceId: p.instance.id,
      partId: p.part?.id ?? p.instance.part,
      partName: p.part?.name ?? p.instance.part,
      role: p.part?.role ?? null,
      materialId,
      materialName,
      massOriginKind: p.originKind,
      dryMassKg: p.dryMassKg,
      propellantMassKg: p.propellantMassKg,
      massKg: p.activeMassKg,
      massFraction,
      massPercent: massFraction * 100,
      formattedMass: formatAssemblyMass(p.activeMassKg, massUnit),
      localCenterOfMassM: p.localComM,
      worldCenterOfMassM: p.worldComM,
      effectiveWorldCenterOfMassM: p.effectiveWorldComM,
      distanceFromAssemblyComM: dist,
      momentContributionKgM: {
        x: p.activeMassKg * p.effectiveWorldComM.x,
        y: p.activeMassKg * p.effectiveWorldComM.y,
        z: p.activeMassKg * p.effectiveWorldComM.z,
      },
      massBadge: p.massBadge,
      weakestInputBadge: p.weakestInputBadge,
      inputBadges: p.inputBadges,
      source: p.source,
      derivation: p.massProperties.derivation,
    };
  });

  // Sort distribution heaviest-first, tie-breaking deterministically by instanceId.
  const distribution = [...entries].sort((a, b) => {
    if (b.massKg !== a.massKg) return b.massKg - a.massKg;
    return a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0;
  });

  const byInstanceId: Record<string, AssemblyInstanceMassEntry> = {};
  for (const entry of distribution) {
    byInstanceId[entry.instanceId] = entry;
  }

  const allInputBadges = rankBadgesByStrength(distribution.flatMap((e) => e.inputBadges));
  const assemblyBadge = weakestOverlayBadge(allInputBadges);
  const { breakdown, declaredOrEstimateMassKg, declaredOrEstimateFraction } = buildBadgeBreakdown(
    distribution,
    totalMassKg,
  );

  const comGroundProjectionM: AssemblyGroundProjection | null = centerOfMassM
    ? { x: centerOfMassM.x, y: centerOfMassM.y, z: 0 }
    : null;

  const formattedCenterOfMass = centerOfMassM
    ? {
        x: formatCoordMeters(centerOfMassM.x),
        y: formatCoordMeters(centerOfMassM.y),
        z: formatCoordMeters(centerOfMassM.z),
      }
    : null;

  const modeLabel = mode === "wet" ? "추진제 포함" : "건조 질량";
  const source: Source = {
    ref: `전체 조립체 질량·무게중심 정적 합산 (${modeLabel}, ${distribution.length}개 부품, 서버 MassProperties 기반; 가장 약한 입력 배지: ${VALUE_BADGE_LABELS[assemblyBadge]})`,
    locator: "apps/studio/src/inspector/assembly-overlay.ts#computeAssemblyOverlay",
  };

  return {
    evidenceLevel: ASSEMBLY_OVERLAY_EVIDENCE_LEVEL,
    evidenceLabel: ASSEMBLY_OVERLAY_EVIDENCE_LABEL,
    honestyNote: ASSEMBLY_OVERLAY_HONESTY_NOTE,
    frameLabel: ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL,
    mode,
    massUnit,
    instanceCount: Math.max(totalProjectInstanceCount, distribution.length + missingInstanceIds.length),
    includedInstanceCount: distribution.length,
    missingInstanceIds,
    isPartial: missingInstanceIds.length > 0,
    isEmpty: false,
    totalMassKg,
    formattedTotalMass: formatAssemblyMass(totalMassKg, massUnit),
    centerOfMassM,
    comGroundProjectionM,
    comHeightM: centerOfMassM ? centerOfMassM.z : null,
    formattedCenterOfMass,
    dryTotalMassKg: dryAgg.totalMassKg,
    dryCenterOfMassM: dryAgg.comM,
    propellantTotalMassKg,
    wetTotalMassKg: wetAgg.totalMassKg,
    wetCenterOfMassM: wetAgg.comM,
    badge: assemblyBadge,
    computedBadge: "sim",
    inputBadges: allInputBadges,
    badgeBreakdown: breakdown,
    declaredOrEstimateMassKg,
    declaredOrEstimateFraction,
    source,
    assumptions: ASSEMBLY_OVERLAY_DEFAULT_ASSUMPTIONS,
    stale,
    lastComputedAt: options.lastComputedAt ?? null,
    distribution,
    byInstanceId,
  };
}

function lookupMassProperties(
  source: ReadonlyMap<string, MassProperties> | Readonly<Record<string, MassProperties>>,
  instanceId: string,
): MassProperties | undefined {
  if (source instanceof Map) {
    return source.get(instanceId);
  }
  return (source as Readonly<Record<string, MassProperties>>)[instanceId];
}

/**
 * Build an `AssemblyOverlaySnapshot` from a `Project` snapshot and a per-instance map/record of
 * server-computed `MassProperties`. Instances missing from `massPropertiesByInstance` are honestly
 * recorded in `missingInstanceIds` (`isPartial: true`) rather than guessed.
 */
export function buildAssemblyOverlayFromProject(
  project: Project,
  massPropertiesByInstance:
    | ReadonlyMap<string, MassProperties>
    | Readonly<Record<string, MassProperties>>,
  options: AssemblyOverlayOptions & {
    readonly propellantByInstance?: Readonly<
      Record<
        string,
        {
          readonly massKg: number;
          readonly localCentroidM?: Vec3 | null;
          readonly badges?: readonly ValueBadgeKind[];
          readonly source?: Source | null;
        }
      >
    >;
  } = {},
): AssemblyOverlaySnapshot {
  const design = project.design;
  const instances = design?.instances ?? [];
  const partById = new Map((design?.parts ?? []).map((p) => [p.id, p]));
  const materialById = new Map((design?.materials ?? []).map((m) => [m.id, m]));

  const inputs: AssemblyInstanceMassInput[] = [];
  const missingIds: string[] = [...(options.missingInstanceIds ?? [])];

  for (const instance of instances) {
    const mp = lookupMassProperties(massPropertiesByInstance, instance.id);
    if (!mp) {
      missingIds.push(instance.id);
      continue;
    }
    const part = partById.get(instance.part) ?? null;
    const material = instance.material ? (materialById.get(instance.material) ?? null) : null;
    const prop = options.propellantByInstance?.[instance.id];
    inputs.push({
      instance,
      part,
      material,
      massProperties: mp,
      propellantMassKg: prop?.massKg,
      propellantLocalCentroidM: prop?.localCentroidM ?? null,
      propellantBadges: prop?.badges,
      propellantSource: prop?.source ?? null,
    });
  }

  return computeAssemblyOverlay(inputs, {
    ...options,
    missingInstanceIds: missingIds,
    totalProjectInstanceCount: instances.length,
  });
}

/**
 * Build an `AssemblyOverlaySnapshot` directly from `kinetra_engine.agent.query_tools.mass_summary`
 * JSON, preserving the server's exact `dry` and `with_propellant` mass & world CoM values verbatim.
 */
export function buildAssemblyOverlayFromServerSummary(
  summary: RawServerMassSummary,
  project: Project | null = null,
  options: AssemblyOverlayOptions = {},
): AssemblyOverlaySnapshot {
  const mode: AssemblyMassMode = options.mode ?? "dry";
  const stale = options.engineOnline === false;

  const design = project?.design;
  const instanceById = new Map((design?.instances ?? []).map((i) => [i.id, i]));
  const partById = new Map((design?.parts ?? []).map((p) => [p.id, p]));
  const materialById = new Map((design?.materials ?? []).map((m) => [m.id, m]));

  const propByTank = new Map<
    string,
    { readonly massKg: number; readonly inputBadges: readonly ValueBadgeKind[] }
  >();
  for (const store of summary.propellant ?? []) {
    const existing = propByTank.get(store.tank);
    if (existing) {
      propByTank.set(store.tank, {
        massKg: existing.massKg + store.mass_kg,
        inputBadges: rankBadgesByStrength([...existing.inputBadges, ...store.input_badges]),
      });
    } else {
      propByTank.set(store.tank, {
        massKg: store.mass_kg,
        inputBadges: rankBadgesByStrength(store.input_badges),
      });
    }
  }

  const includedIds = new Set(summary.instances.map((r) => r.instance));
  const missingIds = [
    ...(options.missingInstanceIds ?? []),
    ...(design?.instances ?? [])
      .map((i) => i.id)
      .filter((id) => !includedIds.has(id)),
  ];

  const totalProjectInstanceCount =
    options.totalProjectInstanceCount ??
    (design?.instances ? design.instances.length : summary.instances.length + missingIds.length);

  if (summary.instances.length === 0) {
    return buildEmptySnapshot(options, missingIds, totalProjectInstanceCount);
  }

  const dryTotalMassKg = summary.dry.mass_kg;
  const dryCenterOfMassM: Vec3 = {
    x: summary.dry.center_of_mass_m.x,
    y: summary.dry.center_of_mass_m.y,
    z: summary.dry.center_of_mass_m.z,
  };
  const propellantTotalMassKg = compensatedSum((summary.propellant ?? []).map((s) => s.mass_kg));
  const wetTotalMassKg = summary.with_propellant?.mass_kg ?? dryTotalMassKg + propellantTotalMassKg;
  const wetCenterOfMassM: Vec3 = summary.with_propellant
    ? {
        x: summary.with_propellant.center_of_mass_m.x,
        y: summary.with_propellant.center_of_mass_m.y,
        z: summary.with_propellant.center_of_mass_m.z,
      }
    : dryCenterOfMassM;

  const totalMassKg = mode === "wet" ? wetTotalMassKg : dryTotalMassKg;
  const centerOfMassM =
    totalMassKg > 0 ? (mode === "wet" ? wetCenterOfMassM : dryCenterOfMassM) : null;
  const massUnit = resolveAssemblyMassUnit(totalMassKg, options);

  const entries: AssemblyInstanceMassEntry[] = summary.instances.map((row) => {
    const inst = instanceById.get(row.instance) ?? null;
    const part = partById.get(row.part) ?? null;
    const mat = row.material ? (materialById.get(row.material) ?? null) : null;
    const prop = propByTank.get(row.instance);
    const propMassKg = prop?.massKg ?? 0;
    const activeMassKg = mode === "wet" ? row.mass_kg + propMassKg : row.mass_kg;
    const massFraction = totalMassKg > 0 ? activeMassKg / totalMassKg : 0;
    const worldComM: Vec3 = {
      x: row.center_of_mass_m.x,
      y: row.center_of_mass_m.y,
      z: row.center_of_mass_m.z,
    };

    const badgePool: ValueBadgeKind[] = [...row.input_badges];
    if (inst?.pose?.badge) {
      badgePool.push(inst.pose.badge);
    }
    if (mode === "wet" && prop) {
      badgePool.push(...prop.inputBadges);
    }
    const inputBadges = rankBadgesByStrength(badgePool.length > 0 ? badgePool : [summary.badge]);
    const weakestInputBadge = weakestOverlayBadge(inputBadges);

    const isDeclaredMass = Boolean(part?.mass_parameter);
    let massBadge: ValueBadgeKind = summary.badge;
    if (isDeclaredMass && part?.mass_parameter) {
      const override = inst ? findInstanceParamValue(inst, part.mass_parameter) : null;
      const def = findParamDef(part, part.mass_parameter);
      massBadge = override?.badge ?? def?.default.badge ?? weakestInputBadge;
    }

    return {
      instanceId: row.instance,
      partId: row.part,
      partName: part?.name ?? row.part,
      role: part?.role ?? null,
      materialId: row.material,
      materialName: mat?.name ?? row.material,
      massOriginKind: isDeclaredMass ? "declared" : "computed",
      dryMassKg: row.mass_kg,
      propellantMassKg: propMassKg,
      massKg: activeMassKg,
      massFraction,
      massPercent: massFraction * 100,
      formattedMass: formatAssemblyMass(activeMassKg, massUnit),
      localCenterOfMassM: null,
      worldCenterOfMassM: worldComM,
      effectiveWorldCenterOfMassM: worldComM,
      distanceFromAssemblyComM: centerOfMassM ? distance3(worldComM, centerOfMassM) : 0,
      momentContributionKgM: {
        x: activeMassKg * worldComM.x,
        y: activeMassKg * worldComM.y,
        z: activeMassKg * worldComM.z,
      },
      massBadge,
      weakestInputBadge,
      inputBadges,
      source: {
        ref: summary.computed_by,
        locator: `mass_summary.instances[${row.instance}]`,
      },
      derivation: null,
    };
  });

  const distribution = [...entries].sort((a, b) => {
    if (b.massKg !== a.massKg) return b.massKg - a.massKg;
    return a.instanceId < b.instanceId ? -1 : a.instanceId > b.instanceId ? 1 : 0;
  });

  const byInstanceId: Record<string, AssemblyInstanceMassEntry> = {};
  for (const entry of distribution) {
    byInstanceId[entry.instanceId] = entry;
  }

  const allInputBadges = rankBadgesByStrength([
    ...summary.input_badges,
    ...distribution.flatMap((e) => e.inputBadges),
  ]);
  const assemblyBadge = weakestOverlayBadge(allInputBadges);
  const { breakdown, declaredOrEstimateMassKg, declaredOrEstimateFraction } = buildBadgeBreakdown(
    distribution,
    totalMassKg,
  );

  const sortedMissing = [...new Set(missingIds)].sort();
  return {
    evidenceLevel: ASSEMBLY_OVERLAY_EVIDENCE_LEVEL,
    evidenceLabel: ASSEMBLY_OVERLAY_EVIDENCE_LABEL,
    honestyNote: ASSEMBLY_OVERLAY_HONESTY_NOTE,
    frameLabel: ASSEMBLY_OVERLAY_WORLD_FRAME_LABEL,
    mode,
    massUnit,
    instanceCount: Math.max(totalProjectInstanceCount, distribution.length + sortedMissing.length),
    includedInstanceCount: distribution.length,
    missingInstanceIds: sortedMissing,
    isPartial: sortedMissing.length > 0,
    isEmpty: totalMassKg <= 0,
    totalMassKg,
    formattedTotalMass: formatAssemblyMass(totalMassKg, massUnit),
    centerOfMassM,
    comGroundProjectionM: centerOfMassM ? { x: centerOfMassM.x, y: centerOfMassM.y, z: 0 } : null,
    comHeightM: centerOfMassM ? centerOfMassM.z : null,
    formattedCenterOfMass: centerOfMassM
      ? {
          x: formatCoordMeters(centerOfMassM.x),
          y: formatCoordMeters(centerOfMassM.y),
          z: formatCoordMeters(centerOfMassM.z),
        }
      : null,
    dryTotalMassKg,
    dryCenterOfMassM,
    propellantTotalMassKg,
    wetTotalMassKg,
    wetCenterOfMassM,
    badge: assemblyBadge,
    computedBadge: "sim",
    inputBadges: allInputBadges,
    badgeBreakdown: breakdown,
    declaredOrEstimateMassKg,
    declaredOrEstimateFraction,
    source: {
      ref: summary.computed_by,
      locator: "kinetra_engine.agent.query_tools.mass_summary",
    },
    assumptions: ASSEMBLY_OVERLAY_DEFAULT_ASSUMPTIONS,
    stale,
    lastComputedAt: options.lastComputedAt ?? null,
    distribution,
    byInstanceId,
  };
}

// ---------------------------------------------------------------------------
// 6. Viewport 3D -> 2D CoM & Mass Overlay Projector
// ---------------------------------------------------------------------------

function clampPx(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/**
 * Project an `AssemblyOverlaySnapshot` onto viewport screen coordinates using the workbench
 * right-handed +Z up perspective camera (`projectWorldToScreen`).
 */
export function projectAssemblyOverlay(
  snapshot: AssemblyOverlaySnapshot,
  camera: CameraState,
  viewport: ViewportSize,
  options: ProjectAssemblyOverlayOptions = {},
): AssemblyOverlayProjection {
  const visible = options.visible ?? true;
  if (!visible || snapshot.isEmpty || !snapshot.centerOfMassM) {
    return {
      visible,
      isEmpty: snapshot.isEmpty,
      comMarker: null,
      groundProjection: null,
      massCallout: null,
      instanceMarkers: [],
    };
  }

  const radiusPx = clampPx(options.markerRadiusPx ?? DEFAULT_COM_MARKER_RADIUS_PX, 6, 24);
  const comWorld = snapshot.centerOfMassM;
  const comScreen = projectWorldToScreen(comWorld, camera, viewport);

  const armInner = radiusPx + 2;
  const armOuter = radiusPx + 8;
  const comMarker: ProjectedComMarker = {
    worldM: comWorld,
    screen: comScreen,
    radiusPx,
    crosshairSegments: [
      { x1: comScreen.x - armOuter, y1: comScreen.y, x2: comScreen.x - armInner, y2: comScreen.y },
      { x1: comScreen.x + armInner, y1: comScreen.y, x2: comScreen.x + armOuter, y2: comScreen.y },
      { x1: comScreen.x, y1: comScreen.y - armOuter, x2: comScreen.x, y2: comScreen.y - armInner },
      { x1: comScreen.x, y1: comScreen.y + armInner, x2: comScreen.x, y2: comScreen.y + armOuter },
    ],
  };

  let groundProjection: ProjectedGroundProjection | null = null;
  if ((options.showGroundPlumbLine ?? true) && snapshot.comGroundProjectionM) {
    const gpWorld = snapshot.comGroundProjectionM;
    const gpScreen = projectWorldToScreen(gpWorld, camera, viewport);
    groundProjection = {
      worldM: gpWorld,
      screen: gpScreen,
      plumbLine: {
        x1: comScreen.x,
        y1: comScreen.y,
        x2: gpScreen.x,
        y2: gpScreen.y,
        visible: comScreen.visible && gpScreen.visible,
        heightM: comWorld.z,
      },
    };
  }

  const coords = snapshot.formattedCenterOfMass;
  const calloutPadX = 16;
  const calloutPadY = 16;
  const massCallout: ProjectedMassCallout = {
    x: clampPx(comScreen.x + radiusPx + 12, calloutPadX, Math.max(calloutPadX, viewport.width - 180)),
    y: clampPx(comScreen.y - radiusPx - 6, calloutPadY, Math.max(calloutPadY, viewport.height - 48)),
    totalMassText: snapshot.formattedTotalMass,
    comCoordsText: coords ? `(${coords.x}, ${coords.y}, ${coords.z}) m` : "–",
    badge: snapshot.badge,
    badgeLabel: VALUE_BADGE_LABELS[snapshot.badge],
    stale: snapshot.stale,
    isPartial: snapshot.isPartial,
    mode: snapshot.mode,
  };

  const instanceMarkers: ProjectedInstanceMassMarker[] = [];
  if (options.showInstanceMarkers ?? true) {
    const selectedId = options.selectedInstanceId ?? null;
    const hoveredId = options.hoveredInstanceId ?? null;
    for (const entry of snapshot.distribution) {
      const screen = projectWorldToScreen(entry.effectiveWorldCenterOfMassM, camera, viewport);
      // Scale marker radius monotonically with sqrt(massFraction) in [3.5, 9] px.
      const instRadius = Number((3.5 + 5.5 * Math.sqrt(Math.max(0, entry.massFraction))).toFixed(2));
      instanceMarkers.push({
        instanceId: entry.instanceId,
        partName: entry.partName,
        worldM: entry.effectiveWorldCenterOfMassM,
        screen,
        radiusPx: instRadius,
        massKg: entry.massKg,
        massFraction: entry.massFraction,
        formattedMass: entry.formattedMass,
        badge: entry.weakestInputBadge,
        selected: entry.instanceId === selectedId,
        hovered: entry.instanceId === hoveredId,
      });
    }
  }

  return {
    visible,
    isEmpty: false,
    comMarker,
    groundProjection,
    massCallout,
    instanceMarkers,
  };
}

// ---------------------------------------------------------------------------
// 7. Parity Verification Helper
// ---------------------------------------------------------------------------

/**
 * Compare an `AssemblyOverlaySnapshot` against an expected hand-calculated or server reference
 * total mass [kg] and world CoM [m]. Useful for deterministic regression & server-parity checks.
 */
export function verifyAssemblyMassParity(
  snapshot: AssemblyOverlaySnapshot,
  expected: { readonly totalMassKg: number; readonly centerOfMassM: Vec3 },
  tolerances: { readonly relTol?: number; readonly absTol?: number } = {},
): AssemblyParityCheckResult {
  const relTol = tolerances.relTol ?? 1e-9;
  const absTol = tolerances.absTol ?? 1e-12;
  const reasons: string[] = [];

  const massDiffKg = Math.abs(snapshot.totalMassKg - expected.totalMassKg);
  const denom = Math.max(Math.abs(expected.totalMassKg), absTol);
  const massRelError = massDiffKg / denom;

  if (massDiffKg > Math.max(absTol, relTol * Math.abs(expected.totalMassKg))) {
    reasons.push(
      `총질량 불일치: 계산=${snapshot.totalMassKg} kg, 기준=${expected.totalMassKg} kg (차이=${massDiffKg} kg)`,
    );
  }

  let comDiffM = Number.POSITIVE_INFINITY;
  if (!snapshot.centerOfMassM) {
    reasons.push("무게중심이 비어 있습니다(null).");
  } else {
    comDiffM = distance3(snapshot.centerOfMassM, expected.centerOfMassM);
    const refNorm = Math.hypot(
      expected.centerOfMassM.x,
      expected.centerOfMassM.y,
      expected.centerOfMassM.z,
    );
    if (comDiffM > Math.max(absTol, relTol * refNorm)) {
      reasons.push(
        `무게중심 불일치: 거리 오차=${comDiffM} m`,
      );
    }
  }

  return {
    matches: reasons.length === 0,
    massDiffKg,
    massRelError,
    comDiffM,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// 8. Observable Controller (`AssemblyOverlay`)
// ---------------------------------------------------------------------------

type CachedSource =
  | { readonly kind: "empty" }
  | {
      readonly kind: "inputs";
      readonly inputs: readonly AssemblyInstanceMassInput[];
      readonly extraOptions: AssemblyOverlayOptions;
    }
  | {
      readonly kind: "server_summary";
      readonly summary: RawServerMassSummary;
      readonly project: Project | null;
      readonly extraOptions: AssemblyOverlayOptions;
    };

/**
 * Stateful, framework-agnostic controller for the whole-assembly mass & CoM viewport overlay
 * (`B-06e`, issue #119).
 *
 * Manages local display state (visibility, dry/wet mode, kg/t unit, selected/hovered instance,
 * offline staleness), recomputes `AssemblyOverlaySnapshot` strictly from server `MassProperties`
 * or server `mass_summary`, projects markers for any workbench `CameraState`, and notifies
 * subscribed UI / viewport renderers.
 */
export class AssemblyOverlay {
  private visible: boolean;
  private showInstanceMarkers: boolean;
  private showGroundPlumbLine: boolean;
  private showMassDistribution: boolean;
  private massUnit: MassDisplayUnit;
  private autoUnit: boolean;
  private mode: AssemblyMassMode;
  private engineOnline: boolean;
  private lastComputedAt: string | null;
  private selectedInstanceId: string | null;
  private hoveredInstanceId: string | null;
  private cachedSource: CachedSource = { kind: "empty" };
  private snapshot: AssemblyOverlaySnapshot;
  private readonly listeners = new Set<AssemblyOverlayListener>();

  constructor(options: AssemblyOverlayControllerOptions = {}) {
    this.visible = options.visible ?? true;
    this.showInstanceMarkers = options.showInstanceMarkers ?? true;
    this.showGroundPlumbLine = options.showGroundPlumbLine ?? true;
    this.showMassDistribution = options.showMassDistribution ?? true;
    this.massUnit = options.massUnit ?? "kg";
    this.autoUnit = options.autoUnit ?? false;
    this.mode = options.mode ?? "dry";
    this.engineOnline = options.engineOnline ?? true;
    this.lastComputedAt = options.lastComputedAt ?? null;
    this.selectedInstanceId = options.initialSelectedInstanceId ?? null;
    this.hoveredInstanceId = null;
    this.snapshot = buildEmptySnapshot(this.buildOptions());
  }

  private buildOptions(overrides: AssemblyOverlayOptions = {}): AssemblyOverlayOptions {
    return {
      ...overrides,
      massUnit: overrides.massUnit ?? (this.autoUnit ? undefined : this.massUnit),
      autoUnit: overrides.autoUnit ?? this.autoUnit,
      mode: overrides.mode ?? this.mode,
      engineOnline: overrides.engineOnline ?? this.engineOnline,
      lastComputedAt:
        overrides.lastComputedAt !== undefined ? overrides.lastComputedAt : this.lastComputedAt,
    };
  }

  private recompute(): AssemblyOverlaySnapshot {
    if (this.cachedSource.kind === "inputs") {
      this.snapshot = computeAssemblyOverlay(
        this.cachedSource.inputs,
        this.buildOptions(this.cachedSource.extraOptions),
      );
    } else if (this.cachedSource.kind === "server_summary") {
      this.snapshot = buildAssemblyOverlayFromServerSummary(
        this.cachedSource.summary,
        this.cachedSource.project,
        this.buildOptions(this.cachedSource.extraOptions),
      );
    } else {
      this.snapshot = buildEmptySnapshot(this.buildOptions());
    }
    this.massUnit = this.snapshot.massUnit;
    return this.snapshot;
  }

  private notify(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  /** Update overlay from explicit per-instance server `MassProperties` entries. */
  public update(
    inputs: readonly AssemblyInstanceMassInput[],
    overrides: AssemblyOverlayOptions = {},
  ): AssemblyOverlaySnapshot {
    if (overrides.massUnit !== undefined) {
      this.massUnit = overrides.massUnit;
      this.autoUnit = false;
    }
    if (overrides.autoUnit !== undefined) this.autoUnit = overrides.autoUnit;
    if (overrides.mode !== undefined) this.mode = overrides.mode;
    if (overrides.engineOnline !== undefined) this.engineOnline = overrides.engineOnline;
    if (overrides.lastComputedAt !== undefined) this.lastComputedAt = overrides.lastComputedAt;

    this.cachedSource = { kind: "inputs", inputs: [...inputs], extraOptions: overrides };
    this.recompute();
    this.notify();
    return this.snapshot;
  }

  /** Update overlay from a `Project` snapshot and per-instance server `MassProperties` map/record. */
  public updateFromProject(
    project: Project,
    massPropertiesByInstance:
      | ReadonlyMap<string, MassProperties>
      | Readonly<Record<string, MassProperties>>,
    overrides: AssemblyOverlayOptions & {
      readonly propellantByInstance?: Readonly<
        Record<
          string,
          {
            readonly massKg: number;
            readonly localCentroidM?: Vec3 | null;
            readonly badges?: readonly ValueBadgeKind[];
            readonly source?: Source | null;
          }
        >
      >;
    } = {},
  ): AssemblyOverlaySnapshot {
    const design = project.design;
    const instances = design?.instances ?? [];
    const partById = new Map((design?.parts ?? []).map((p) => [p.id, p]));
    const materialById = new Map((design?.materials ?? []).map((m) => [m.id, m]));

    const inputs: AssemblyInstanceMassInput[] = [];
    const missingIds: string[] = [...(overrides.missingInstanceIds ?? [])];

    for (const instance of instances) {
      const mp = lookupMassProperties(massPropertiesByInstance, instance.id);
      if (!mp) {
        missingIds.push(instance.id);
        continue;
      }
      const part = partById.get(instance.part) ?? null;
      const material = instance.material ? (materialById.get(instance.material) ?? null) : null;
      const prop = overrides.propellantByInstance?.[instance.id];
      inputs.push({
        instance,
        part,
        material,
        massProperties: mp,
        propellantMassKg: prop?.massKg,
        propellantLocalCentroidM: prop?.localCentroidM ?? null,
        propellantBadges: prop?.badges,
        propellantSource: prop?.source ?? null,
      });
    }

    return this.update(inputs, {
      ...overrides,
      missingInstanceIds: missingIds,
      totalProjectInstanceCount: instances.length,
    });
  }

  /** Update overlay directly from a server `query_tools.mass_summary` JSON response. */
  public updateFromServerSummary(
    summary: RawServerMassSummary,
    project: Project | null = null,
    overrides: AssemblyOverlayOptions = {},
  ): AssemblyOverlaySnapshot {
    if (overrides.massUnit !== undefined) {
      this.massUnit = overrides.massUnit;
      this.autoUnit = false;
    }
    if (overrides.autoUnit !== undefined) this.autoUnit = overrides.autoUnit;
    if (overrides.mode !== undefined) this.mode = overrides.mode;
    if (overrides.engineOnline !== undefined) this.engineOnline = overrides.engineOnline;
    if (overrides.lastComputedAt !== undefined) this.lastComputedAt = overrides.lastComputedAt;

    this.cachedSource = {
      kind: "server_summary",
      summary,
      project,
      extraOptions: overrides,
    };
    this.recompute();
    this.notify();
    return this.snapshot;
  }

  /** Clear all cached assembly mass data and reset to an empty snapshot. */
  public clear(): AssemblyOverlaySnapshot {
    this.cachedSource = { kind: "empty" };
    this.selectedInstanceId = null;
    this.hoveredInstanceId = null;
    this.recompute();
    this.notify();
    return this.snapshot;
  }

  public getSnapshot(): AssemblyOverlaySnapshot {
    return this.snapshot;
  }

  public getState(): AssemblyOverlayState {
    return {
      visible: this.visible,
      showInstanceMarkers: this.showInstanceMarkers,
      showGroundPlumbLine: this.showGroundPlumbLine,
      showMassDistribution: this.showMassDistribution,
      massUnit: this.massUnit,
      mode: this.mode,
      engineOnline: this.engineOnline,
      lastComputedAt: this.lastComputedAt,
      selectedInstanceId: this.selectedInstanceId,
      hoveredInstanceId: this.hoveredInstanceId,
      snapshot: this.snapshot,
    };
  }

  public setVisible(visible: boolean): AssemblyOverlayState {
    if (this.visible !== visible) {
      this.visible = visible;
      this.notify();
    }
    return this.getState();
  }

  public toggleVisible(): AssemblyOverlayState {
    return this.setVisible(!this.visible);
  }

  public setDisplayFlags(flags: Partial<AssemblyOverlayDisplayFlags>): AssemblyOverlayState {
    let changed = false;
    if (flags.visible !== undefined && flags.visible !== this.visible) {
      this.visible = flags.visible;
      changed = true;
    }
    if (
      flags.showInstanceMarkers !== undefined &&
      flags.showInstanceMarkers !== this.showInstanceMarkers
    ) {
      this.showInstanceMarkers = flags.showInstanceMarkers;
      changed = true;
    }
    if (
      flags.showGroundPlumbLine !== undefined &&
      flags.showGroundPlumbLine !== this.showGroundPlumbLine
    ) {
      this.showGroundPlumbLine = flags.showGroundPlumbLine;
      changed = true;
    }
    if (
      flags.showMassDistribution !== undefined &&
      flags.showMassDistribution !== this.showMassDistribution
    ) {
      this.showMassDistribution = flags.showMassDistribution;
      changed = true;
    }
    if (changed) {
      this.notify();
    }
    return this.getState();
  }

  public setMassUnit(unit: MassDisplayUnit): AssemblyOverlayState {
    this.autoUnit = false;
    if (this.massUnit !== unit) {
      this.massUnit = unit;
      this.recompute();
      this.notify();
    }
    return this.getState();
  }

  public setMode(mode: AssemblyMassMode): AssemblyOverlayState {
    if (this.mode !== mode) {
      this.mode = mode;
      this.recompute();
      this.notify();
    }
    return this.getState();
  }

  public setEngineOnline(
    online: boolean,
    lastComputedAt?: string | null,
  ): AssemblyOverlayState {
    const nextTimestamp = lastComputedAt !== undefined ? lastComputedAt : this.lastComputedAt;
    if (this.engineOnline !== online || this.lastComputedAt !== nextTimestamp) {
      this.engineOnline = online;
      this.lastComputedAt = nextTimestamp;
      this.recompute();
      this.notify();
    }
    return this.getState();
  }

  public setSelectedInstance(instanceId: string | null): AssemblyOverlayState {
    if (this.selectedInstanceId !== instanceId) {
      this.selectedInstanceId = instanceId;
      this.notify();
    }
    return this.getState();
  }

  public setHoveredInstance(instanceId: string | null): AssemblyOverlayState {
    if (this.hoveredInstanceId !== instanceId) {
      this.hoveredInstanceId = instanceId;
      this.notify();
    }
    return this.getState();
  }

  /** Project the current overlay snapshot onto the given camera & viewport. */
  public project(
    camera: CameraState,
    viewport: ViewportSize,
    overrides: Partial<ProjectAssemblyOverlayOptions> = {},
  ): AssemblyOverlayProjection {
    return projectAssemblyOverlay(this.snapshot, camera, viewport, {
      visible: overrides.visible ?? this.visible,
      showGroundPlumbLine: overrides.showGroundPlumbLine ?? this.showGroundPlumbLine,
      showInstanceMarkers: overrides.showInstanceMarkers ?? this.showInstanceMarkers,
      markerRadiusPx: overrides.markerRadiusPx,
      selectedInstanceId:
        overrides.selectedInstanceId !== undefined
          ? overrides.selectedInstanceId
          : this.selectedInstanceId,
      hoveredInstanceId:
        overrides.hoveredInstanceId !== undefined
          ? overrides.hoveredInstanceId
          : this.hoveredInstanceId,
    });
  }

  /**
   * Build a V5 evidence payload for the whole assembly (`target === "assembly"`) or a specific
   * instance (`target === instanceId`), never blocked even when offline or in read-only mode (V1).
   */
  public getEvidence(target: "assembly" | string = "assembly"): AssemblyOverlayEvidence | null {
    if (target === "assembly") {
      return {
        target: "assembly",
        title: "전체 조립체 질량 · 무게중심",
        badge: this.snapshot.badge,
        badgeLabel: VALUE_BADGE_LABELS[this.snapshot.badge],
        inputBadges: this.snapshot.inputBadges,
        source: this.snapshot.source,
        stale: this.snapshot.stale,
        lastComputedAt: this.snapshot.lastComputedAt,
        assumptions: this.snapshot.assumptions,
        derivation: null,
      };
    }
    const entry = this.snapshot.byInstanceId[target];
    if (!entry) return null;
    return {
      target: entry.instanceId,
      title: `${entry.partName} (${entry.instanceId})`,
      badge: entry.weakestInputBadge,
      badgeLabel: VALUE_BADGE_LABELS[entry.weakestInputBadge],
      inputBadges: entry.inputBadges,
      source: entry.source,
      stale: this.snapshot.stale,
      lastComputedAt: this.snapshot.lastComputedAt,
      assumptions: entry.derivation?.assumptions ?? this.snapshot.assumptions,
      derivation: entry.derivation,
    };
  }

  /** Subscribe to overlay state updates. Returns an unsubscribe callback. */
  public subscribe(listener: AssemblyOverlayListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}
