/**
 * Per-planet thrust-to-weight ratio (TWR) and burn-time display (`B-14`, issue #446; SC-15 S4/S5).
 *
 * Mirrors the authoritative L0 analytic computation of `packages/engine/src/kinetra_engine/statics/twr.py`
 * (X-07, `docs/architecture/thrust-to-weight.md`) and integrates cleanly with the whole-assembly
 * mass & CoM overlay (`apps/studio/src/inspector/assembly-overlay.ts`, B-06e) and authoritative
 * planet data (`data/bodies/{earth,mars,moon}.json`, W-01).
 *
 * Core invariants (V1, V5, SC-15 §0 / §4 / S4 / S5, W-01, W-06):
 * - **Zero hardcoded gravity or liquid-density literals**: planet gravities are read exclusively
 *   from `data/bodies/{earth,mars,moon}.json` (or injected `Body` records).
 * - **L0 analytic honesty (V1)**: explicitly labelled `L0 해석 계산` ("L0 해석 계산 · 판정이 아닙니다").
 *   NEVER claims "뜬다" / "못 뜬다" / "이륙 가능" / "통과" / "실패" regardless of whether TWR > 1 or < 1.
 *   Visual styling and tone are strictly neutral and identical for every numeric value (color NEVER
 *   encodes pass/fail or value magnitude).
 * - **Three planets simultaneously in fixed order (`earth` -> `mars` -> `moon`)**: current active
 *   planet is marked with the neutral text tag `현재` (never colour alone).
 * - **Wet & dry TWR**:
 *   - Primary X-07 TWR (`wet`): `totalMaxThrustN / (wetMassKg * g_p)` where `wetMassKg = dryMassKg + fullPropellantMassKg`,
 *     matching `kinetra_engine.statics.twr.thrust_to_weight` verbatim to machine precision.
 *   - Dry (burnout / empty-tank) TWR (`dry`): `totalMaxThrustN / (dryMassKg * g_p)` computed alongside
 *     wet TWR so the user can inspect start-of-burn (wet) vs. end-of-burn (dry) thrust-to-weight ratios.
 * - **Burn time [s] (`propellant_mass / mass_flow_rate`)**:
 *   - Per thruster actuator drawing on a tank (`Actuator.supply`): full tank capacity [kg] divided by
 *     the combined max-thrust mass flow [kg/s] of all thruster actuators sharing that tank.
 *   - Thrusters sharing a tank receive the same burn time and list each other in `sharedWith`.
 *   - A thruster without a tank (`supply == null`) gets `burnTime = null` and `reason = "no_propellant"`
 *     ("추진제 질량이 없습니다") — never 0 or a fake placeholder.
 * - **Hidden / absent when there are no thrusters**:
 *   - When the design has no thruster actuators (`reason === "no_thruster"`), `visible` is `false`
 *     (`ratios` and `burns` are empty, `thrust` is `null`, zero fake numbers are emitted), and the
 *     SC-15 S5(c) collapsed notice `"추력기 없음"` is surfaced without an expandable header.
 * - **Weakest-input V5 badge propagation**:
 *   - Every analytic value tracks per-input provenance (`InputBadgesRow`: `gravity`, `mass`,
 *     `dry_mass`, `propellant`, `thrust`, `propellant_flow`).
 *   - The displayed value badge is strictly the weakest badge among its inputs in `BADGE_STRENGTH_ORDER`
 *     (`sim` > `cite` > `default` > `declared` > `estimate`), matching `kinetra_engine.statics.twr.weakest`.
 *   - Out-of-catalog declared thrusters (`> 8.896443230521 N`, B-03c) carry the V5 modifier
 *     `"카탈로그 밖"` (rendered `카탈로그 밖 · 사용자 선언`).
 * - **Full assumption & caveat disclosure (V1 / W-06 / SC-15 S5a)**:
 *   - Full propellant (`initial_fill` ignored), max thrust (command = 1, schedule ignored),
 *     vacuum / sea-level / no atmospheric thrust variation, uniform gravity on flat ground
 *     (`근사: 균일 중력(행성별 g 하나)`), and collinear thrust aligned against gravity (no direction / CoT torque).
 * - **Pure read-only derivation**: NEVER mutates `Project`, `Body`, or `AssemblyOverlaySnapshot`.
 */

import {
  createElement,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactElement,
} from "react";
import type {
  Actuator,
  AxisExpr,
  Badge,
  Body,
  Gravity,
  Instance,
  MassProperties,
  PartDef,
  Project,
  ShapeComponent,
  Source,
  Unit,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, ValueBadge, type ValueBadgeKind } from "@kinetra/ui";
import earthBodyJson from "../../../../data/bodies/earth.json" with { type: "json" };
import marsBodyJson from "../../../../data/bodies/mars.json" with { type: "json" };
import moonBodyJson from "../../../../data/bodies/moon.json" with { type: "json" };
import {
  OUT_OF_CATALOG_MODIFIER,
  THRUSTER_CATALOG_RANGE_N,
} from "./actuator-contract.ts";
import {
  BADGE_STRENGTH_ORDER,
  compensatedSum,
  formatAssemblyMass,
  rankBadgesByStrength,
  resolveAssemblyMassUnit,
  weakestOverlayBadge,
  type AssemblyInstanceMassInput,
  type AssemblyOverlaySnapshot,
} from "./assembly-overlay.ts";
import {
  FORBIDDEN_INSPECTOR_TERMS,
  formatRigidNumber,
  type MassDisplayUnit,
} from "./contract.ts";
import {
  UNIFORM_GRAVITY_MODEL_LABEL,
  type S1PlanetId,
} from "../verdict/model-labels.ts";

// ---------------------------------------------------------------------------
// 1. Canonical Constants, Planet Data & V1/V5 Honesty Metadata
// ---------------------------------------------------------------------------

/** Canonical S1 planet order matching `kinetra_core.bodies.BODY_IDS` and SC-15 S4. */
export const TWR_PLANET_ORDER: readonly S1PlanetId[] = Object.freeze([
  "earth",
  "mars",
  "moon",
]);

/** Korean display labels for the three S1 planets (SC-15 S4). */
export const TWR_PLANET_LABELS_KO: Readonly<Record<S1PlanetId, string>> = Object.freeze({
  earth: "지구",
  mars: "화성",
  moon: "달",
});

/** Evidence grade & labels matching `kinetra_engine.statics.twr.GRADE` / `GRADE_LABEL`. */
export const TWR_EVIDENCE_GRADE = "L0" as const;
export const TWR_EVIDENCE_GRADE_LABEL = "해석 계산" as const;
export const TWR_HONESTY_BANNER_KO = "L0 해석 계산 · 판정이 아닙니다" as const;
export const TWR_PANEL_HONESTY_NOTE_KO =
  "이 패널의 값은 모두 L0 해석 계산입니다. 판정이 아닙니다." as const;

/** SC-15 S4/S5 fixed section & state copy. */
export const TWR_SECTION_TITLE_KO = "추력 대 중량비" as const;
export const TWR_SECTION_HEADER_KO = "추력 대 중량비 · 세 행성" as const;
export const TWR_CURRENT_PLANET_TAG_KO = "현재" as const;
export const TWR_WEAKEST_BADGE_CAPTION_KO = "가장 약한 입력의 배지" as const;
export const TWR_NO_THRUSTER_TITLE_KO = "추력기 없음" as const;
export const TWR_NO_THRUSTER_HINT_KO = "추력기를 놓으면 세 행성 값을 계산합니다" as const;
export const TWR_NO_PROPELLANT_REASON_KO = "추진제 질량이 없습니다" as const;
export const TWR_NO_PROPELLANT_HINT_KO =
  "값을 계산하지 않았습니다. 추진제 탱크를 결합하거나 질량을 입력하면 계산합니다" as const;

/** SI display units (closed vocabulary; dimensionless uses en-dash `–` per SC-15 §4.1). */
export const TWR_DIMENSIONLESS_UNIT = "–" as const;
export const TWR_BURN_TIME_UNIT = "s" as const;
export const TWR_GRAVITY_UNIT = "m/s²" as const;
export const TWR_THRUST_UNIT = "N" as const;
export const TWR_MASS_FLOW_UNIT = "kg/s" as const;

/**
 * Canonical X-07 assumptions (`kinetra_engine.statics.twr.ASSUMPTIONS`) plus W-06 uniform-g label
 * and vacuum/sea-level atmospheric caveat. Never hidden or omitted (V1).
 */
export const TWR_CORE_ASSUMPTIONS: readonly string[] = Object.freeze([
  "가정: 추진제 가득(모든 탱크 인스턴스가 용량만큼 찼다. 시작 채움 initial_fill은 읽지 않는다)",
  "가정: 최대 추력(모든 추력기가 명령 1에서 추력 곡선의 최댓값을 낸다)",
  "가정: 대기에 따른 추력 변화 없음(진공·해면 대기압 차이와 노즐 팽창 손실을 반영하지 않는다)",
  `가정: 평지의 균일 중력(${UNIFORM_GRAVITY_MODEL_LABEL}, 행성마다 data/bodies의 g 하나)`,
  "가정: 모든 추력이 중력 반대쪽 한 선 위에 있다(크기를 더한다. 방향과 추력중심은 보지 않는다)",
]);

/** Concise SC-15 S5(a) assumption summary bullets shown inside the collapsible `가정` subheader. */
export const TWR_SC15_ASSUMPTION_BULLETS: readonly string[] = Object.freeze([
  "추진제 가득 (initial_fill 미반영)",
  "최대 추력 (명령 1 기준, 제어 스케줄 미반영)",
  "대기에 따른 추력 변화 없음 (진공·해면 대기압 차이 미반영)",
  UNIFORM_GRAVITY_MODEL_LABEL,
  "모든 추력이 중력 반대쪽 한 선 위에 있음 (방향·추력중심 토크 미반영)",
]);

/**
 * Terms that MUST NEVER appear in any B-14 TWR or burn-time copy (V1, SC-15 §4.2 / §6).
 * Includes lift-off claims ("뜬다", "못 뜬다", "이륙 가능") and verdict terms.
 */
export const FORBIDDEN_TWR_TERMS = [
  ...FORBIDDEN_INSPECTOR_TERMS,
  "뜬다",
  "못 뜬다",
  "이륙 가능",
  "이륙 불가",
  "이륙 성공",
  "이륙 실패",
  "성공",
  "실패",
  "통과",
  "FEASIBLE_FOUND",
  "INFEASIBLE_NECESSARY_CONDITION",
  "NOT_FOUND_IN_BUDGET",
  "p_success",
] as const;

/**
 * Authoritative planet body records imported directly from `data/bodies/*.json` (W-01).
 * Never duplicates or hardcodes surface gravity numbers in source code.
 */
export const AUTHORITATIVE_PLANET_BODIES: Readonly<Record<S1PlanetId, Body>> = Object.freeze({
  earth: earthBodyJson as unknown as Body,
  mars: marsBodyJson as unknown as Body,
  moon: moonBodyJson as unknown as Body,
});

/** Ordered authoritative planet bodies `[earth, mars, moon]`. */
export const AUTHORITATIVE_PLANET_BODY_LIST: readonly Body[] = Object.freeze(
  TWR_PLANET_ORDER.map((id) => AUTHORITATIVE_PLANET_BODIES[id]),
);

const THRUSTER_CURVE_NAME = "thrust";
const THRUSTER_RATED_THRUST_SPEC = "rated_thrust";
const THRUSTER_PROPELLANT_FLOW_SPEC = "propellant_flow";
const TANK_PROPELLANT_DENSITY_PARAM = "propellant_density";

// ---------------------------------------------------------------------------
// 2. Domain Types (Mirroring X-07 `ThrustToWeight` + Wet/Dry & SC-15 View Model)
// ---------------------------------------------------------------------------

/** Why a TWR or burn-time value is omitted (never replaced with 0 or a stand-in). */
export type TwrNoValueReason = "no_thruster" | "no_propellant";

export const TWR_REASON_KO: Readonly<Record<TwrNoValueReason, string>> = Object.freeze({
  no_thruster: "추력기 액추에이터가 없다",
  no_propellant: "추력기에 연결된 탱크가 없다(추진제 없음)",
});

/** Input provenance categories matching `kinetra_engine.statics.twr.InputBadges`. */
export type TwrInputKind =
  | "gravity"
  | "mass"
  | "dry_mass"
  | "propellant"
  | "thrust"
  | "propellant_flow";

export const TWR_INPUT_LABELS_KO: Readonly<Record<TwrInputKind, string>> = Object.freeze({
  gravity: "행성 중력",
  mass: "전체 질량",
  dry_mass: "건조 질량",
  propellant: "추진제 질량",
  thrust: "추력",
  propellant_flow: "추진제 소모율",
});

/** Distinct V5 badges of one input category (strongest-first). */
export interface TwrInputBadgesRow {
  readonly input: TwrInputKind;
  readonly labelKo: string;
  readonly badges: readonly ValueBadgeKind[];
  readonly weakestBadge: ValueBadgeKind;
  readonly summaryKo?: string;
}

/**
 * L0 analytic scalar mirroring `kinetra_engine.statics.twr.AnalyticValue`.
 * `badge` is strictly the weakest badge across all `inputs` (never hides weaker inputs behind `sim`).
 */
export interface TwrAnalyticValue {
  readonly value: number;
  readonly unit: Unit;
  readonly displayUnit: string;
  readonly formatted: string;
  readonly badge: ValueBadgeKind;
  readonly badgeLabelKo: string;
  readonly modifier?: string;
  readonly inputs: readonly TwrInputBadgesRow[];
  readonly grade: typeof TWR_EVIDENCE_GRADE;
}

/**
 * Per-planet thrust-to-weight ratio row (`earth`, `mars`, `moon`), carrying both:
 * - `wetRatio`: X-07 canonical TWR using full propellant mass (`totalMaxThrust / (wetMass * g_p)`)
 * - `dryRatio`: end-of-burn / dry-mass TWR (`totalMaxThrust / (dryMass * g_p)`), `null` if dryMass <= 0
 * plus the authoritative `Gravity` quantity directly from `data/bodies/<planet>.json`.
 */
export interface PlanetTwrRow {
  readonly planet: S1PlanetId;
  readonly planetLabelKo: string;
  readonly isCurrentPlanet: boolean;
  readonly gravity: Gravity;
  readonly gravityFormatted: string;
  /** Canonical X-07 TWR (`wet`, full propellant). Always matches `kinetra_engine.statics.twr`. */
  readonly ratio: TwrAnalyticValue;
  /** Alias for `ratio` (explicitly wet / start-of-burn TWR). */
  readonly wetRatio: TwrAnalyticValue;
  /** Burnout / dry-mass TWR (`thrust / (dry_mass * g_p)`). Equals `wetRatio` when propellant == 0. */
  readonly dryRatio: TwrAnalyticValue;
  /** True when the design carries propellant so dry TWR strictly differs from wet TWR. */
  readonly hasPropellantDelta: boolean;
}

/** Per-thruster burn-time calculation matching `kinetra_engine.statics.twr.ThrusterBurn`. */
export interface ThrusterBurnRow {
  readonly actuatorId: string;
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly maxThrust: TwrAnalyticValue;
  readonly massFlow: TwrAnalyticValue;
  readonly tankInstanceId: string | null;
  readonly tankCapacityKg: number | null;
  readonly sharedWith: readonly string[];
  readonly burnTime: TwrAnalyticValue | null;
  readonly reason: TwrNoValueReason | null;
  readonly reasonKo: string | null;
  readonly outOfCatalog: boolean;
}

/** Input provenance summary surfaced inside SC-15 S5(a) (`입력 3`) and V5 evidence popovers. */
export interface TwrInputProvenanceSummary {
  readonly gravity: {
    readonly badge: ValueBadgeKind;
    readonly badgeLabelKo: string;
    readonly sourcePath: string;
    readonly perPlanet: readonly {
      readonly planet: S1PlanetId;
      readonly planetLabelKo: string;
      readonly value: number;
      readonly formatted: string;
      readonly badge: ValueBadgeKind;
      readonly source: Source;
    }[];
  };
  readonly mass: {
    readonly wetMassKg: number;
    readonly dryMassKg: number;
    readonly propellantMassKg: number;
    readonly formattedWetMass: string;
    readonly formattedDryMass: string;
    readonly formattedPropellantMass: string;
    readonly massUnit: MassDisplayUnit;
    readonly originKind: "computed" | "declared" | "mixed";
    readonly originLabelKo: string;
    readonly badge: ValueBadgeKind;
    readonly badgeLabelKo: string;
    readonly inputBadges: readonly ValueBadgeKind[];
  };
  readonly thrust: {
    readonly totalMaxThrustN: number;
    readonly formattedTotalMaxThrust: string;
    readonly thrusterCount: number;
    readonly originLabelKo: string;
    readonly badge: ValueBadgeKind;
    readonly badgeLabelKo: string;
    readonly modifier?: string;
    readonly outOfCatalog: boolean;
    readonly inputBadges: readonly ValueBadgeKind[];
  } | null;
}

/** Pre-computed tank supply input (from server `Supply` or client tank evaluation). */
export interface TankSupplyInput {
  readonly instanceId: string;
  readonly capacityKg: number;
  readonly inputBadges: readonly ValueBadgeKind[];
  readonly source?: Source | null;
}

/**
 * Raw JSON-compatible payload shape mirroring Python `kinetra_engine.statics.twr.ThrustToWeight`
 * so the studio can also ingest server-computed X-07 payloads directly without drift.
 */
export interface ServerTwrAnalyticValue {
  readonly value: number;
  readonly unit: Unit;
  readonly badge: Badge;
  readonly inputs: readonly {
    readonly input: TwrInputKind;
    readonly badges: readonly Badge[];
  }[];
  readonly grade?: string;
}

export interface ServerThrustToWeightPayload {
  readonly mass: ServerTwrAnalyticValue;
  readonly dry_mass?: ServerTwrAnalyticValue | null;
  readonly thrust: ServerTwrAnalyticValue | null;
  readonly ratios: readonly {
    readonly planet: string;
    readonly gravity: Gravity;
    readonly ratio: ServerTwrAnalyticValue;
  }[];
  readonly burns: readonly {
    readonly actuator: string;
    readonly instance: string;
    readonly max_thrust: ServerTwrAnalyticValue;
    readonly mass_flow: ServerTwrAnalyticValue;
    readonly tank: string | null;
    readonly shared_with: readonly string[];
    readonly burn_time: ServerTwrAnalyticValue | null;
    readonly reason: TwrNoValueReason | null;
  }[];
  readonly reason: TwrNoValueReason | null;
  readonly assumptions?: readonly string[];
  readonly grade?: string;
  readonly grade_label?: string;
}

/** Complete B-14 TWR & burn-time view model for SC-15 S4 / S5 rendering & inspection. */
export interface TwrBurnTimeSnapshot {
  readonly grade: typeof TWR_EVIDENCE_GRADE;
  readonly gradeLabel: typeof TWR_EVIDENCE_GRADE_LABEL;
  readonly honestyBannerKo: typeof TWR_HONESTY_BANNER_KO;
  readonly panelHonestyNoteKo: typeof TWR_PANEL_HONESTY_NOTE_KO;
  /** False when `reason === "no_thruster"`: TWR/burn-time numbers are hidden (SC-15 S5c). */
  readonly visible: boolean;
  readonly reason: TwrNoValueReason | null;
  readonly reasonKo: string | null;
  readonly currentPlanet: S1PlanetId;
  /** Total wet mass [kg] (`dry + full propellant`) matching X-07 `ThrustToWeight.mass`. */
  readonly mass: TwrAnalyticValue;
  /** Dry structural mass [kg] (`assembly_mass`). */
  readonly dryMass: TwrAnalyticValue;
  /** Full propellant capacity across all tank instances [kg]. */
  readonly propellantMass: TwrAnalyticValue | null;
  /** Combined maximum thrust across thruster actuators [N], or `null` when no thrusters exist. */
  readonly thrust: TwrAnalyticValue | null;
  /** Always `[earth, mars, moon]` when visible, empty `[]` when `no_thruster`. */
  readonly ratios: readonly PlanetTwrRow[];
  /** Per-thruster burn times (empty when `no_thruster`). */
  readonly burns: readonly ThrusterBurnRow[];
  /** Primary burn-time summary row for single-line SC-15 S4 display (or `null` when no thrusters). */
  readonly primaryBurn: ThrusterBurnRow | null;
  /** Shared weakest badge across the three planet ratios (SC-15 S4 header badge), or `null` when hidden. */
  readonly weakestRatioBadge: ValueBadgeKind | null;
  readonly weakestRatioBadgeLabelKo: string | null;
  readonly weakestRatioBadgeModifier?: string;
  /** Shared weakest badge across burn times (or `null` when no burn time is computable). */
  readonly weakestBurnBadge: ValueBadgeKind | null;
  readonly weakestBurnBadgeLabelKo: string | null;
  /** Provenance breakdown for SC-15 S5(a) (`입력 3`) and badge evidence popovers. */
  readonly inputSummary: TwrInputProvenanceSummary;
  /** Full X-07 honesty assumptions (always present, never suppressed). */
  readonly assumptions: readonly string[];
  /** Concise SC-15 S5(a) bullets. */
  readonly assumptionBullets: readonly string[];
  /** Offline staleness marker (`시뮬 · 오래됨`) when engine link is lost. */
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
}

/** Evidence popover payload opened when clicking the TWR or burn-time V5 badge (SC-15 S4). */
export interface TwrEvidencePopover {
  readonly target: "twr" | "burn_time" | "l0_grade";
  readonly titleKo: string;
  readonly badge: ValueBadgeKind | null;
  readonly badgeLabelKo: string | null;
  readonly modifier?: string;
  readonly inputs: readonly TwrInputBadgesRow[];
  readonly assumptions: readonly string[];
  readonly planetGravitySources: readonly {
    readonly planet: S1PlanetId;
    readonly planetLabelKo: string;
    readonly value: number;
    readonly unit: string;
    readonly badge: ValueBadgeKind;
    readonly source: Source;
  }[];
  readonly noteKo: string;
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
}

export interface ComputeTwrOptions {
  /** Override planet bodies (for testing data-driven gravity without hardcoding). Defaults to `AUTHORITATIVE_PLANET_BODIES`. */
  readonly bodies?: Readonly<Partial<Record<S1PlanetId, Body>>> | readonly Body[];
  /** Active project planet ID (marks that row with text tag `현재`). Defaults to `project.world.planet` or `"earth"`. */
  readonly currentPlanet?: S1PlanetId;
  /** Optional mass display unit for the input provenance summary (`"kg"` or `"t"`). */
  readonly massUnit?: MassDisplayUnit;
  /** Auto-switch summary mass unit to `"t"` at >= 1000 kg. Defaults to `true`. */
  readonly autoMassUnit?: boolean;
  /** Optional explicit per-tank supplies (when already provided by server `mass_summary` / `tank_supply`). */
  readonly tankSupplies?: readonly TankSupplyInput[];
  /** Engine online status for offline staleness marking. Defaults to `true`. */
  readonly engineOnline?: boolean;
  readonly lastComputedAt?: string | null;
}

export interface ComputeTwrFromAssemblyInput {
  readonly project: Project;
  /** Authoritative server `MassProperties` keyed by `instance.id` (preferred), OR an `AssemblyOverlaySnapshot`. */
  readonly massPropertiesByInstance?:
    | Readonly<Record<string, MassProperties>>
    | ReadonlyMap<string, MassProperties>;
  /** Optional pre-built B-06e `AssemblyOverlaySnapshot` (used if `massPropertiesByInstance` is omitted). */
  readonly assemblyOverlay?: AssemblyOverlaySnapshot | null;
  /** Optional per-instance assembly inputs (same format as `computeAssemblyOverlay`). */
  readonly instanceInputs?: readonly AssemblyInstanceMassInput[];
  readonly options?: ComputeTwrOptions;
}

// ---------------------------------------------------------------------------
// 3. Formatting, Body Resolution & Analytic Helpers
// ---------------------------------------------------------------------------

function isS1PlanetId(value: string | null | undefined): value is S1PlanetId {
  return value === "earth" || value === "mars" || value === "moon";
}

/**
 * Resolve the three planet `Body` records in canonical order (`earth`, `mars`, `moon`).
 * All gravity values come strictly from the resolved `Body.gravity` (`data/bodies/*.json` by default).
 */
export function resolvePlanetBodies(
  override?: Readonly<Partial<Record<S1PlanetId, Body>>> | readonly Body[],
): readonly Body[] {
  const map: Record<S1PlanetId, Body> = {
    earth: AUTHORITATIVE_PLANET_BODIES.earth,
    mars: AUTHORITATIVE_PLANET_BODIES.mars,
    moon: AUTHORITATIVE_PLANET_BODIES.moon,
  };
  if (Array.isArray(override)) {
    for (const body of override as readonly Body[]) {
      if (isS1PlanetId(body.id)) {
        map[body.id] = body;
      }
    }
  } else if (override) {
    const partial = override as Readonly<Partial<Record<S1PlanetId, Body>>>;
    for (const id of TWR_PLANET_ORDER) {
      const candidate = partial[id];
      if (candidate) {
        map[id] = candidate;
      }
    }
  }
  return TWR_PLANET_ORDER.map((id) => {
    const body = map[id];
    const g = body?.gravity?.value;
    if (!Number.isFinite(g) || g <= 0) {
      throw new Error(`Invalid planet gravity for '${id}': expected finite positive m/s^2 from body data`);
    }
    return body;
  });
}

/** Format a dimensionless TWR number (`1.25`, `0.38`, `7.60`). */
export function formatTwrRatio(value: number, fractionDigits = 2): string {
  if (!Number.isFinite(value)) return "–";
  if (Math.abs(value) >= 100) return value.toFixed(1);
  if (Math.abs(value) > 0 && Math.abs(value) < 0.01) return value.toFixed(4);
  return value.toFixed(fractionDigits);
}

/** Format a burn time [s] cleanly with SI seconds. */
export function formatBurnTimeSeconds(valueSec: number): string {
  if (!Number.isFinite(valueSec)) return "–";
  if (valueSec >= 100) return valueSec.toFixed(1);
  if (valueSec >= 10) return valueSec.toFixed(1);
  return valueSec.toFixed(2);
}

/** Format a thrust [N] (switches display to `kN` at >= 1000 N while keeping SI base unit). */
export function formatThrustSi(valueN: number): {
  readonly text: string;
  readonly unit: "N" | "kN";
  readonly full: string;
} {
  if (!Number.isFinite(valueN)) return { text: "–", unit: "N", full: "– N" };
  if (Math.abs(valueN) >= 1000) {
    const kn = valueN / 1000;
    const text = formatRigidNumber(kn, 3);
    return { text, unit: "kN", full: `${text} kN` };
  }
  const text = formatRigidNumber(valueN, 2);
  return { text, unit: "N", full: `${text} N` };
}

/** Format surface gravity [m/s^2] read from planet body data. */
export function formatGravitySi(valueMps2: number): string {
  if (!Number.isFinite(valueMps2)) return `– ${TWR_GRAVITY_UNIT}`;
  return `${formatRigidNumber(valueMps2, 2)} ${TWR_GRAVITY_UNIT}`;
}

function unitToDisplaySymbol(unit: Unit): string {
  switch (unit) {
    case "1":
      return TWR_DIMENSIONLESS_UNIT;
    case "m/s^2":
      return TWR_GRAVITY_UNIT;
    case "kg/m^3":
      return "kg/m³";
    case "kg*m^2":
      return "kg·m²";
    case "N*m":
      return "N·m";
    case "N*s":
      return "N·s";
    default:
      return unit;
  }
}

function formatAnalyticScalar(value: number, unit: Unit): string {
  if (!Number.isFinite(value)) return "–";
  if (unit === "1") return formatTwrRatio(value);
  if (unit === "s") return formatBurnTimeSeconds(value);
  if (unit === "N") return formatRigidNumber(value, 3);
  if (unit === "kg") return formatRigidNumber(value, 3);
  if (unit === "kg/s") return formatRigidNumber(value, 5);
  return formatRigidNumber(value, 3);
}

/**
 * Build an `AnalyticValue` matching `kinetra_engine.statics.twr._value`:
 * merges duplicate input keys preserving first-seen order, sorts each input's badges strongest-first,
 * and sets the value's `badge` to the weakest badge across all inputs.
 */
export function buildAnalyticValue(
  value: number,
  unit: Unit,
  rawInputs: readonly (readonly [TwrInputKind, Iterable<ValueBadgeKind | Badge>])[],
  modifier?: string,
): TwrAnalyticValue {
  const merged = new Map<TwrInputKind, Set<ValueBadgeKind>>();
  for (const [key, badges] of rawInputs) {
    let bucket = merged.get(key);
    if (!bucket) {
      bucket = new Set<ValueBadgeKind>();
      merged.set(key, bucket);
    }
    for (const b of badges) {
      if (BADGE_STRENGTH_ORDER.includes(b as ValueBadgeKind)) {
        bucket.add(b as ValueBadgeKind);
      }
    }
  }

  const rows: TwrInputBadgesRow[] = [];
  const allBadges: ValueBadgeKind[] = [];
  for (const [input, set] of merged.entries()) {
    const ranked = rankBadgesByStrength(set);
    if (ranked.length === 0) continue;
    allBadges.push(...ranked);
    rows.push({
      input,
      labelKo: TWR_INPUT_LABELS_KO[input],
      badges: ranked,
      weakestBadge: weakestOverlayBadge(ranked),
    });
  }

  const badge = allBadges.length > 0 ? weakestOverlayBadge(allBadges) : "estimate";
  return {
    value,
    unit,
    displayUnit: unitToDisplaySymbol(unit),
    formatted: formatAnalyticScalar(value, unit),
    badge,
    badgeLabelKo: VALUE_BADGE_LABELS[badge],
    modifier,
    inputs: rows,
    grade: TWR_EVIDENCE_GRADE,
  };
}

// ---------------------------------------------------------------------------
// 4. Tank Propellant Capacity & Thruster Curve Evaluators (Exact X-07 Parity)
// ---------------------------------------------------------------------------

function evaluateAxisExpr(expr: AxisExpr, values: Readonly<Record<string, number>>): number {
  let acc = expr.offset;
  for (const term of expr.terms ?? []) {
    const paramVal = values[term.param];
    if (paramVal === undefined || !Number.isFinite(paramVal)) {
      throw new Error(`Missing parameter '${term.param}' while evaluating shape expression`);
    }
    acc += term.factor * paramVal;
  }
  return acc;
}

function evaluateComponentVolumeM3(
  comp: ShapeComponent,
  values: Readonly<Record<string, number>>,
): number {
  const p = comp.primitive;
  if (p.kind === "box") {
    const sx = evaluateAxisExpr(p.size_x, values);
    const sy = evaluateAxisExpr(p.size_y, values);
    const sz = evaluateAxisExpr(p.size_z, values);
    return sx * sy * sz;
  }
  if (p.kind === "cylinder") {
    const r = evaluateAxisExpr(p.radius, values);
    const l = evaluateAxisExpr(p.length, values);
    return Math.PI * r * r * l;
  }
  const r = evaluateAxisExpr(p.radius, values);
  return (4 / 3) * Math.PI * r * r * r;
}

function collectUsedParamsInComponent(comp: ShapeComponent, used: Set<string>): void {
  const addExpr = (e: AxisExpr | undefined): void => {
    if (!e) return;
    for (const term of e.terms ?? []) {
      used.add(term.param);
    }
  };
  const p = comp.primitive;
  if (p.kind === "box") {
    addExpr(p.size_x);
    addExpr(p.size_y);
    addExpr(p.size_z);
  } else if (p.kind === "cylinder") {
    addExpr(p.radius);
    addExpr(p.length);
  } else {
    addExpr(p.radius);
  }
  addExpr(comp.position.x);
  addExpr(comp.position.y);
  addExpr(comp.position.z);
}

/**
 * Evaluate full tank propellant capacity [kg] and V5 input badges for a `role === "tank"` instance,
 * mirroring `kinetra_engine.parts.supply.tank_supply`:
 *   `capacity = propellant_density * sum(subtract component volumes)`
 *   `input_badges = { part.shape.badge, rho.badge, ...used_parameter_badges }`
 * Note: `initial_fill` is intentionally NOT applied (X-07 assumption 1: full propellant).
 */
export function evaluateTankFullCapacity(
  part: PartDef,
  instance: Instance,
): TankSupplyInput | null {
  if (part.role !== "tank" || !part.shape) return null;

  const overrides = new Map<string, { readonly value: number; readonly badge: ValueBadgeKind }>();
  for (const pv of instance.parameters ?? []) {
    overrides.set(pv.name, { value: pv.value, badge: pv.badge });
  }

  const resolvedValues: Record<string, number> = {};
  const resolvedBadges: Record<string, ValueBadgeKind> = {};
  for (const pd of part.parameters ?? []) {
    const ov = overrides.get(pd.name);
    resolvedValues[pd.name] = ov ? ov.value : pd.default.value;
    resolvedBadges[pd.name] = ov ? ov.badge : pd.default.badge;
  }

  const rhoValue = resolvedValues[TANK_PROPELLANT_DENSITY_PARAM];
  const rhoBadge = resolvedBadges[TANK_PROPELLANT_DENSITY_PARAM];
  if (rhoValue === undefined || !Number.isFinite(rhoValue) || rhoValue <= 0 || !rhoBadge) {
    return null;
  }

  const usedParams = new Set<string>();
  const subtractVolumes: number[] = [];
  for (const comp of part.shape.components) {
    collectUsedParamsInComponent(comp, usedParams);
    if (comp.operation === "subtract") {
      const vol = evaluateComponentVolumeM3(comp, resolvedValues);
      if (Number.isFinite(vol) && vol > 0) {
        subtractVolumes.push(vol);
      }
    }
  }

  const insideVolumeM3 = compensatedSum(subtractVolumes);
  if (!(insideVolumeM3 > 0)) return null;

  const capacityKg = rhoValue * insideVolumeM3;
  const badgePool: ValueBadgeKind[] = [part.shape.badge, rhoBadge];
  for (const name of usedParams) {
    const b = resolvedBadges[name];
    if (b) badgePool.push(b);
  }

  return {
    instanceId: instance.id,
    capacityKg,
    inputBadges: rankBadgesByStrength(badgePool),
    source: {
      ref: `computed: capacity = propellant_density (${rhoValue} kg/m^3; ${rhoBadge}) x inside volume (${insideVolumeM3} m^3) of part ${part.id}`,
    },
  };
}

interface ResolvedThrusterPeak {
  readonly peakThrustN: number;
  readonly peakBadges: readonly ValueBadgeKind[];
  readonly ratedThrustN: number;
  readonly ratedBadge: ValueBadgeKind;
  readonly propellantFlowKgPerS: number;
  readonly propellantFlowBadge: ValueBadgeKind;
  readonly massFlowAtPeak: TwrAnalyticValue;
  readonly outOfCatalog: boolean;
}

/**
 * Resolve a thruster part's maximum thrust at command 1 and mass flow at peak thrust,
 * mirroring `kinetra_engine.statics.twr._max_thrust` and `thrust_to_weight`:
 * - If peak <= last curve point (steady rated thrust): `peak = rated_thrust`, badge = `rated_thrust.badge`,
 *   `massFlow = propellant_flow` (badge `propellant_flow.badge`).
 * - If curve overshoots steady rated thrust: `peak = max(curve.points.y)`, badge = `curve.badge`,
 *   `massFlow = peak * propellant_flow / rated_thrust` with inputs `thrust: (curve.badge, rated.badge)`
 *   and `propellant_flow: (flow.badge)`.
 */
function resolveThrusterPeak(part: PartDef): ResolvedThrusterPeak {
  const specs = part.specs ?? [];
  const rated = specs.find((s) => s.name === THRUSTER_RATED_THRUST_SPEC) ?? null;
  const flow = specs.find((s) => s.name === THRUSTER_PROPELLANT_FLOW_SPEC) ?? null;
  const curve = (part.curves ?? []).find((c) => c.name === THRUSTER_CURVE_NAME)?.curve ?? null;

  if (!rated || !(rated.value > 0) || !Number.isFinite(rated.value)) {
    throw new Error(`Thruster part '${part.id}' is missing a positive '${THRUSTER_RATED_THRUST_SPEC}' spec`);
  }
  if (!flow || !(flow.value > 0) || !Number.isFinite(flow.value)) {
    throw new Error(`Thruster part '${part.id}' is missing a positive '${THRUSTER_PROPELLANT_FLOW_SPEC}' spec`);
  }

  let peakThrustN = rated.value;
  let peakBadges: readonly ValueBadgeKind[] = [rated.badge];

  if (curve && curve.points.length > 0) {
    let curvePeak = -Infinity;
    for (const pt of curve.points) {
      if (pt.y > curvePeak) curvePeak = pt.y;
    }
    const steadyEnd = curve.points[curve.points.length - 1]!.y;
    if (curvePeak > steadyEnd) {
      peakThrustN = curvePeak;
      peakBadges = [curve.badge];
    } else {
      peakThrustN = rated.value;
      peakBadges = [rated.badge];
    }
  }

  const outOfCatalog =
    peakThrustN > THRUSTER_CATALOG_RANGE_N.maxN || peakThrustN < THRUSTER_CATALOG_RANGE_N.minN;

  const massFlowAtPeak =
    peakThrustN === rated.value
      ? buildAnalyticValue(flow.value, "kg/s", [["propellant_flow", [flow.badge]]])
      : buildAnalyticValue(
          (peakThrustN * flow.value) / rated.value,
          "kg/s",
          [
            ["thrust", [...peakBadges, rated.badge]],
            ["propellant_flow", [flow.badge]],
          ],
        );

  return {
    peakThrustN,
    peakBadges,
    ratedThrustN: rated.value,
    ratedBadge: rated.badge,
    propellantFlowKgPerS: flow.value,
    propellantFlowBadge: flow.badge,
    massFlowAtPeak,
    outOfCatalog,
  };
}

// ---------------------------------------------------------------------------
// 5. Core Computation (Exact Parity with X-07 `thrust_to_weight` + Dry TWR)
// ---------------------------------------------------------------------------

function lookupMassProperties(
  instanceId: string,
  map?: Readonly<Record<string, MassProperties>> | ReadonlyMap<string, MassProperties>,
): MassProperties | null {
  if (!map) return null;
  if (map instanceof Map) return map.get(instanceId) ?? null;
  return (map as Readonly<Record<string, MassProperties>>)[instanceId] ?? null;
}

function summarizeMassOrigin(
  parts: readonly PartDef[],
  instances: readonly Instance[],
): {
  readonly originKind: "computed" | "declared" | "mixed";
  readonly originLabelKo: string;
} {
  const partById = new Map(parts.map((p) => [p.id, p]));
  let hasComputed = false;
  let hasDeclared = false;
  for (const inst of instances) {
    const part = partById.get(inst.part);
    if (part?.mass_parameter) {
      hasDeclared = true;
    } else {
      hasComputed = true;
    }
  }
  if (hasComputed && hasDeclared) {
    return { originKind: "mixed", originLabelKo: "계산값 + 사용자 선언 혼합" };
  }
  if (hasDeclared) {
    return { originKind: "declared", originLabelKo: "사용자 선언 질량" };
  }
  return { originKind: "computed", originLabelKo: "부품 형상·밀도 계산값" };
}

function summarizeThrustOrigin(badges: readonly ValueBadgeKind[], outOfCatalog: boolean): string {
  const weak = weakestOverlayBadge(badges);
  if (outOfCatalog && weak === "declared") {
    return `${OUT_OF_CATALOG_MODIFIER} · 사용자 선언 추력`;
  }
  if (weak === "cite") return "인용 사양 추력";
  if (weak === "declared") return "사용자 선언 추력";
  if (weak === "default") return "기본값 사양 추력";
  if (weak === "estimate") return "추정 곡선·사양 추력";
  return "계산 추력";
}

/**
 * Compute per-planet wet & dry TWR and per-thruster burn time directly from a `Project`
 * and authoritative server `MassProperties` (or a B-06e `AssemblyOverlaySnapshot`).
 *
 * Matches `packages/engine/src/kinetra_engine/statics/twr.py::thrust_to_weight` to machine precision:
 * - Reads planet gravities exclusively from `data/bodies/*.json` (or `options.bodies`).
 * - Sums all instances' dry masses + all tank instances' full capacities (`initial_fill` ignored).
 * - Counts only `Actuator` entries with `kind === "thruster"`.
 * - Propagates weakest input V5 badges across every value.
 * - Returns `visible: false` with `reason: "no_thruster"` when no thruster actuator exists.
 */
export function computeTwrAndBurnTime(input: ComputeTwrFromAssemblyInput): TwrBurnTimeSnapshot {
  const { project, massPropertiesByInstance, assemblyOverlay, instanceInputs, options = {} } = input;
  const design = project.design;
  const designParts = design?.parts ?? [];
  const designInstances = design?.instances ?? [];
  const partsById = new Map<string, PartDef>(designParts.map((p) => [p.id, p]));
  const instancesById = new Map<string, Instance>(designInstances.map((i) => [i.id, i]));
  const bodies = resolvePlanetBodies(options.bodies);

  const worldPlanet = project.world?.planet;
  const currentPlanet: S1PlanetId =
    options.currentPlanet ?? (isS1PlanetId(worldPlanet) ? worldPlanet : "earth");
  const stale = options.engineOnline === false;
  const lastComputedAt = options.lastComputedAt ?? assemblyOverlay?.lastComputedAt ?? null;

  // 1. Resolve dry mass and its V5 input badges (matching `assembly_mass`, B-02).
  const dryMassValues: number[] = [];
  const dryInputBadges: ValueBadgeKind[] = [];

  if (massPropertiesByInstance) {
    const sortedInstances = [...designInstances].sort((a, b) =>
      a.id < b.id ? -1 : a.id > b.id ? 1 : 0,
    );
    for (const inst of sortedInstances) {
      const mp = lookupMassProperties(inst.id, massPropertiesByInstance);
      if (!mp) {
        throw new Error(`Missing MassProperties for instance '${inst.id}'`);
      }
      dryMassValues.push(mp.mass.value);
      const derivBadges = mp.derivation?.input_badges ?? [];
      if (derivBadges.length > 0) {
        dryInputBadges.push(...derivBadges);
      } else {
        dryInputBadges.push(mp.mass.badge);
      }
    }
  } else if (instanceInputs && instanceInputs.length > 0) {
    const sorted = [...instanceInputs].sort((a, b) =>
      a.instance.id < b.instance.id ? -1 : a.instance.id > b.instance.id ? 1 : 0,
    );
    for (const item of sorted) {
      dryMassValues.push(item.massProperties.mass.value);
      const derivBadges = item.massProperties.derivation?.input_badges ?? [];
      if (derivBadges.length > 0) {
        dryInputBadges.push(...derivBadges);
      } else {
        dryInputBadges.push(item.massProperties.mass.badge);
      }
    }
  } else if (assemblyOverlay) {
    dryMassValues.push(assemblyOverlay.dryTotalMassKg);
    for (const entry of assemblyOverlay.distribution) {
      const derivBadges = entry.derivation?.input_badges;
      if (derivBadges && derivBadges.length > 0) {
        dryInputBadges.push(...derivBadges);
      } else {
        dryInputBadges.push(...entry.inputBadges);
      }
    }
    if (dryInputBadges.length === 0 && assemblyOverlay.inputBadges.length > 0) {
      dryInputBadges.push(...assemblyOverlay.inputBadges);
    }
  }

  const dryTotalMassKg = compensatedSum(dryMassValues);
  const dryMassAnalytic = buildAnalyticValue(dryTotalMassKg, "kg", [
    ["dry_mass", dryInputBadges.length > 0 ? dryInputBadges : ["estimate"]],
  ]);

  // 2. Resolve full tank capacities (all tank instances, drawn on or not — X-07 / thrust.md rule 2).
  const tankSuppliesById = new Map<string, TankSupplyInput>();
  for (const supplied of options.tankSupplies ?? []) {
    tankSuppliesById.set(supplied.instanceId, supplied);
  }
  if (instanceInputs) {
    for (const item of instanceInputs) {
      if (
        !tankSuppliesById.has(item.instance.id) &&
        typeof item.propellantMassKg === "number" &&
        item.propellantMassKg > 0
      ) {
        tankSuppliesById.set(item.instance.id, {
          instanceId: item.instance.id,
          capacityKg: item.propellantMassKg,
          inputBadges: item.propellantBadges ?? ["default"],
          source: item.propellantSource ?? null,
        });
      }
    }
  }
  for (const inst of designInstances) {
    if (tankSuppliesById.has(inst.id)) continue;
    const part = partsById.get(inst.part);
    if (part?.role === "tank") {
      const evaluated = evaluateTankFullCapacity(part, inst);
      if (evaluated) {
        tankSuppliesById.set(inst.id, evaluated);
      }
    }
  }
  if (tankSuppliesById.size === 0 && assemblyOverlay && assemblyOverlay.propellantTotalMassKg > 0) {
    for (const entry of assemblyOverlay.distribution) {
      if (entry.propellantMassKg > 0) {
        tankSuppliesById.set(entry.instanceId, {
          instanceId: entry.instanceId,
          capacityKg: entry.propellantMassKg,
          inputBadges: entry.inputBadges,
        });
      }
    }
  }

  const tankSupplies = [...tankSuppliesById.values()];
  const propellantTotalMassKg = compensatedSum(tankSupplies.map((t) => t.capacityKg));
  const propellantAllBadges = tankSupplies.flatMap((t) => [...t.inputBadges]);

  const propellantMassAnalytic =
    tankSupplies.length > 0
      ? buildAnalyticValue(propellantTotalMassKg, "kg", [["propellant", propellantAllBadges]])
      : null;

  const wetMassInputs: (readonly [TwrInputKind, readonly ValueBadgeKind[]])[] = [
    ["dry_mass", dryMassAnalytic.inputs[0]?.badges ?? ["estimate"]],
  ];
  if (tankSupplies.length > 0) {
    wetMassInputs.push(["propellant", rankBadgesByStrength(propellantAllBadges)]);
  }
  const wetTotalMassKg = compensatedSum([dryTotalMassKg, ...tankSupplies.map((t) => t.capacityKg)]);
  const wetMassAnalytic = buildAnalyticValue(wetTotalMassKg, "kg", wetMassInputs);

  const massUnit = resolveAssemblyMassUnit(wetTotalMassKg, {
    massUnit: options.massUnit,
    autoUnit: options.autoMassUnit ?? true,
  });
  const massOrigin = summarizeMassOrigin(designParts, designInstances);

  // 3. Identify thruster actuators (Actuator.kind === "thruster").
  const thrusters: readonly Actuator[] = (design?.actuators ?? []).filter(
    (a) => a.kind === "thruster",
  );

  const gravityPerPlanet = bodies.map((body) => {
    const planet = body.id as S1PlanetId;
    return {
      planet,
      planetLabelKo: TWR_PLANET_LABELS_KO[planet],
      value: body.gravity.value,
      formatted: formatGravitySi(body.gravity.value),
      badge: body.gravity.badge as ValueBadgeKind,
      source: body.gravity.source,
    };
  });
  const gravityWeakest = weakestOverlayBadge(gravityPerPlanet.map((g) => g.badge));

  const baseInputSummary: Omit<TwrInputProvenanceSummary, "thrust"> = {
    gravity: {
      badge: gravityWeakest,
      badgeLabelKo: VALUE_BADGE_LABELS[gravityWeakest],
      sourcePath: "data/bodies",
      perPlanet: gravityPerPlanet,
    },
    mass: {
      wetMassKg: wetTotalMassKg,
      dryMassKg: dryTotalMassKg,
      propellantMassKg: propellantTotalMassKg,
      formattedWetMass: formatAssemblyMass(wetTotalMassKg, massUnit),
      formattedDryMass: formatAssemblyMass(dryTotalMassKg, massUnit),
      formattedPropellantMass: formatAssemblyMass(propellantTotalMassKg, massUnit),
      massUnit,
      originKind: massOrigin.originKind,
      originLabelKo: massOrigin.originLabelKo,
      badge: wetMassAnalytic.badge,
      badgeLabelKo: wetMassAnalytic.badgeLabelKo,
      inputBadges: rankBadgesByStrength(wetMassAnalytic.inputs.flatMap((r) => [...r.badges])),
    },
  };

  // No thruster actuator -> hide TWR & burn time (never fabricate 0 or placeholder numbers).
  if (thrusters.length === 0) {
    return {
      grade: TWR_EVIDENCE_GRADE,
      gradeLabel: TWR_EVIDENCE_GRADE_LABEL,
      honestyBannerKo: TWR_HONESTY_BANNER_KO,
      panelHonestyNoteKo: TWR_PANEL_HONESTY_NOTE_KO,
      visible: false,
      reason: "no_thruster",
      reasonKo: TWR_REASON_KO.no_thruster,
      currentPlanet,
      mass: wetMassAnalytic,
      dryMass: dryMassAnalytic,
      propellantMass: propellantMassAnalytic,
      thrust: null,
      ratios: [],
      burns: [],
      primaryBurn: null,
      weakestRatioBadge: null,
      weakestRatioBadgeLabelKo: null,
      weakestBurnBadge: null,
      weakestBurnBadgeLabelKo: null,
      inputSummary: {
        ...baseInputSummary,
        thrust: null,
      },
      assumptions: TWR_CORE_ASSUMPTIONS,
      assumptionBullets: TWR_SC15_ASSUMPTION_BULLETS,
      stale,
      lastComputedAt,
    };
  }

  // 4. Resolve each thruster's peak thrust & mass flow.
  const peaksByActuator = new Map<string, ResolvedThrusterPeak>();
  const partByActuator = new Map<string, PartDef>();
  for (const a of thrusters) {
    const inst = instancesById.get(a.instance);
    if (!inst) {
      throw new Error(`Thruster actuator '${a.id}' references unknown instance '${a.instance}'`);
    }
    const part = partsById.get(inst.part);
    if (!part) {
      throw new Error(`Instance '${inst.id}' references unknown part '${inst.part}'`);
    }
    partByActuator.set(a.id, part);
    peaksByActuator.set(a.id, resolveThrusterPeak(part));
  }

  // 5. Compute per-thruster burn times (tanks shared by multiple thrusters sum flows).
  const burns: ThrusterBurnRow[] = [];
  for (const a of thrusters) {
    const peak = peaksByActuator.get(a.id)!;
    const part = partByActuator.get(a.id)!;
    const supplyId = a.supply ?? null;
    const tank = supplyId ? (tankSuppliesById.get(supplyId) ?? null) : null;
    const onTank = supplyId ? thrusters.filter((b) => b.supply === supplyId) : [];

    let burnTime: TwrAnalyticValue | null = null;
    if (supplyId && tank && tank.capacityKg > 0) {
      const flowTotal = compensatedSum(
        onTank.map((b) => peaksByActuator.get(b.id)!.massFlowAtPeak.value),
      );
      const burnInputs: (readonly [TwrInputKind, readonly ValueBadgeKind[]])[] = [
        ["propellant", tank.inputBadges],
        ...onTank.flatMap((b) =>
          peaksByActuator
            .get(b.id)!
            .massFlowAtPeak.inputs.map(
              (row) => [row.input, row.badges] as const,
            ),
        ),
      ];
      burnTime = buildAnalyticValue(tank.capacityKg / flowTotal, "s", burnInputs);
    }

    const reason: TwrNoValueReason | null = burnTime !== null ? null : "no_propellant";
    burns.push({
      actuatorId: a.id,
      instanceId: a.instance,
      partId: part.id,
      partName: part.name,
      maxThrust: buildAnalyticValue(
        peak.peakThrustN,
        "N",
        [["thrust", peak.peakBadges]],
        peak.outOfCatalog && weakestOverlayBadge(peak.peakBadges) === "declared"
          ? OUT_OF_CATALOG_MODIFIER
          : undefined,
      ),
      massFlow: peak.massFlowAtPeak,
      tankInstanceId: supplyId,
      tankCapacityKg: tank?.capacityKg ?? null,
      sharedWith: onTank.filter((b) => b.id !== a.id).map((b) => b.id),
      burnTime,
      reason,
      reasonKo: reason ? TWR_NO_PROPELLANT_REASON_KO : null,
      outOfCatalog: peak.outOfCatalog,
    });
  }

  // 6. Combined thrust & per-planet wet + dry TWR (in canonical earth -> mars -> moon order).
  const totalMaxThrustN = compensatedSum(
    thrusters.map((a) => peaksByActuator.get(a.id)!.peakThrustN),
  );
  const allThrustBadges = thrusters.flatMap((a) => [...peaksByActuator.get(a.id)!.peakBadges]);
  const anyOutOfCatalog = thrusters.some((a) => peaksByActuator.get(a.id)!.outOfCatalog);
  const thrustModifier =
    anyOutOfCatalog && weakestOverlayBadge(allThrustBadges) === "declared"
      ? OUT_OF_CATALOG_MODIFIER
      : undefined;

  const thrustAnalytic = buildAnalyticValue(
    totalMaxThrustN,
    "N",
    [["thrust", allThrustBadges]],
    thrustModifier,
  );

  const wetMassBadges = rankBadgesByStrength(wetMassAnalytic.inputs.flatMap((r) => [...r.badges]));
  const dryMassBadges = rankBadgesByStrength(dryMassAnalytic.inputs.flatMap((r) => [...r.badges]));
  const thrustBadgesRanked = thrustAnalytic.inputs[0]?.badges ?? ["estimate"];

  if (!(wetTotalMassKg > 0)) {
    throw new Error("Cannot compute TWR: assembly total mass must be positive");
  }

  const ratios: PlanetTwrRow[] = bodies.map((body) => {
    const planet = body.id as S1PlanetId;
    const g = body.gravity;
    const wetValue = totalMaxThrustN / (wetTotalMassKg * g.value);
    const wetRatio = buildAnalyticValue(
      wetValue,
      "1",
      [
        ["gravity", [g.badge]],
        ["mass", wetMassBadges],
        ["thrust", thrustBadgesRanked],
      ],
      anyOutOfCatalog &&
        weakestOverlayBadge([g.badge, ...wetMassBadges, ...thrustBadgesRanked]) === "declared"
        ? OUT_OF_CATALOG_MODIFIER
        : undefined,
    );

    const effectiveDryMassKg = dryTotalMassKg > 0 ? dryTotalMassKg : wetTotalMassKg;
    const dryValue = totalMaxThrustN / (effectiveDryMassKg * g.value);
    const dryRatio = buildAnalyticValue(
      dryValue,
      "1",
      [
        ["gravity", [g.badge]],
        ["dry_mass", dryMassBadges],
        ["thrust", thrustBadgesRanked],
      ],
      anyOutOfCatalog &&
        weakestOverlayBadge([g.badge, ...dryMassBadges, ...thrustBadgesRanked]) === "declared"
        ? OUT_OF_CATALOG_MODIFIER
        : undefined,
    );

    return {
      planet,
      planetLabelKo: TWR_PLANET_LABELS_KO[planet],
      isCurrentPlanet: planet === currentPlanet,
      gravity: g,
      gravityFormatted: formatGravitySi(g.value),
      ratio: wetRatio,
      wetRatio,
      dryRatio,
      hasPropellantDelta: propellantTotalMassKg > 0 && dryTotalMassKg > 0,
    };
  });

  const weakestRatioBadge = weakestOverlayBadge(ratios.map((r) => r.wetRatio.badge));
  const weakestRatioBadgeModifier =
    anyOutOfCatalog && weakestRatioBadge === "declared" ? OUT_OF_CATALOG_MODIFIER : undefined;

  const validBurns = burns.filter((b) => b.burnTime !== null);
  const weakestBurnBadge =
    validBurns.length > 0
      ? weakestOverlayBadge(validBurns.map((b) => b.burnTime!.badge))
      : null;

  return {
    grade: TWR_EVIDENCE_GRADE,
    gradeLabel: TWR_EVIDENCE_GRADE_LABEL,
    honestyBannerKo: TWR_HONESTY_BANNER_KO,
    panelHonestyNoteKo: TWR_PANEL_HONESTY_NOTE_KO,
    visible: true,
    reason: null,
    reasonKo: null,
    currentPlanet,
    mass: wetMassAnalytic,
    dryMass: dryMassAnalytic,
    propellantMass: propellantMassAnalytic,
    thrust: thrustAnalytic,
    ratios,
    burns,
    primaryBurn: burns[0] ?? null,
    weakestRatioBadge,
    weakestRatioBadgeLabelKo: VALUE_BADGE_LABELS[weakestRatioBadge],
    weakestRatioBadgeModifier,
    weakestBurnBadge,
    weakestBurnBadgeLabelKo: weakestBurnBadge ? VALUE_BADGE_LABELS[weakestBurnBadge] : null,
    inputSummary: {
      ...baseInputSummary,
      thrust: {
        totalMaxThrustN,
        formattedTotalMaxThrust: formatThrustSi(totalMaxThrustN).full,
        thrusterCount: thrusters.length,
        originLabelKo: summarizeThrustOrigin(thrustBadgesRanked, anyOutOfCatalog),
        badge: thrustAnalytic.badge,
        badgeLabelKo: thrustAnalytic.badgeLabelKo,
        modifier: thrustAnalytic.modifier,
        outOfCatalog: anyOutOfCatalog,
        inputBadges: thrustBadgesRanked,
      },
    },
    assumptions: TWR_CORE_ASSUMPTIONS,
    assumptionBullets: TWR_SC15_ASSUMPTION_BULLETS,
    stale,
    lastComputedAt,
  };
}

// ---------------------------------------------------------------------------
// 6. Server X-07 Payload Adapter (Direct Server-to-Studio View Model)
// ---------------------------------------------------------------------------

function normalizeServerAnalyticValue(
  raw: ServerTwrAnalyticValue,
  modifier?: string,
): TwrAnalyticValue {
  return buildAnalyticValue(
    raw.value,
    raw.unit,
    raw.inputs.map((row) => [row.input, row.badges] as const),
    modifier,
  );
}

/**
 * Adapt a serialized server X-07 `ThrustToWeight` payload directly into a `TwrBurnTimeSnapshot`
 * without recomputing any numbers client-side (D4 server-authoritative path).
 */
export function buildTwrSnapshotFromServerPayload(
  payload: ServerThrustToWeightPayload,
  context: {
    readonly project?: Project | null;
    readonly currentPlanet?: S1PlanetId;
    readonly massUnit?: MassDisplayUnit;
    readonly autoMassUnit?: boolean;
    readonly engineOnline?: boolean;
    readonly lastComputedAt?: string | null;
  } = {},
): TwrBurnTimeSnapshot {
  const project = context.project ?? null;
  const worldPlanet = project?.world?.planet;
  const currentPlanet: S1PlanetId =
    context.currentPlanet ?? (isS1PlanetId(worldPlanet) ? worldPlanet : "earth");
  const stale = context.engineOnline === false;
  const lastComputedAt = context.lastComputedAt ?? null;

  const wetMass = normalizeServerAnalyticValue(payload.mass);
  const dryMass = payload.dry_mass ? normalizeServerAnalyticValue(payload.dry_mass) : wetMass;
  const propellantKg = Math.max(0, wetMass.value - dryMass.value);

  const projectParts = project?.design?.parts ?? [];
  const projectInstances = project?.design?.instances ?? [];
  const partById = new Map(projectParts.map((p) => [p.id, p]));
  const instanceById = new Map(projectInstances.map((i) => [i.id, i]));

  const massUnit = resolveAssemblyMassUnit(wetMass.value, {
    massUnit: context.massUnit,
    autoUnit: context.autoMassUnit ?? true,
  });
  const massOrigin = project
    ? summarizeMassOrigin(projectParts, projectInstances)
    : {
        originKind: (wetMass.badge === "declared" ? "declared" : "computed") as
          | "computed"
          | "declared"
          | "mixed",
        originLabelKo:
          wetMass.badge === "declared" ? "사용자 선언 질량" : "부품 형상·밀도 계산값",
      };

  const ratioMap = new Map(payload.ratios.map((r) => [r.planet, r]));
  const orderedBodies = resolvePlanetBodies();
  const gravityPerPlanet = TWR_PLANET_ORDER.map((planet) => {
    const serverRow = ratioMap.get(planet);
    const gravity = serverRow?.gravity ?? orderedBodies.find((b) => b.id === planet)!.gravity;
    return {
      planet,
      planetLabelKo: TWR_PLANET_LABELS_KO[planet],
      value: gravity.value,
      formatted: formatGravitySi(gravity.value),
      badge: gravity.badge as ValueBadgeKind,
      source: gravity.source,
    };
  });
  const gravityWeakest = weakestOverlayBadge(gravityPerPlanet.map((g) => g.badge));

  const assumptions =
    payload.assumptions && payload.assumptions.length > 0
      ? payload.assumptions
      : TWR_CORE_ASSUMPTIONS;

  if (payload.reason === "no_thruster" || payload.thrust === null || payload.ratios.length === 0) {
    return {
      grade: TWR_EVIDENCE_GRADE,
      gradeLabel: TWR_EVIDENCE_GRADE_LABEL,
      honestyBannerKo: TWR_HONESTY_BANNER_KO,
      panelHonestyNoteKo: TWR_PANEL_HONESTY_NOTE_KO,
      visible: false,
      reason: "no_thruster",
      reasonKo: TWR_REASON_KO.no_thruster,
      currentPlanet,
      mass: wetMass,
      dryMass,
      propellantMass:
        propellantKg > 0
          ? buildAnalyticValue(propellantKg, "kg", [["propellant", [wetMass.badge]]])
          : null,
      thrust: null,
      ratios: [],
      burns: [],
      primaryBurn: null,
      weakestRatioBadge: null,
      weakestRatioBadgeLabelKo: null,
      weakestBurnBadge: null,
      weakestBurnBadgeLabelKo: null,
      inputSummary: {
        gravity: {
          badge: gravityWeakest,
          badgeLabelKo: VALUE_BADGE_LABELS[gravityWeakest],
          sourcePath: "data/bodies",
          perPlanet: gravityPerPlanet,
        },
        mass: {
          wetMassKg: wetMass.value,
          dryMassKg: dryMass.value,
          propellantMassKg: propellantKg,
          formattedWetMass: formatAssemblyMass(wetMass.value, massUnit),
          formattedDryMass: formatAssemblyMass(dryMass.value, massUnit),
          formattedPropellantMass: formatAssemblyMass(propellantKg, massUnit),
          massUnit,
          originKind: massOrigin.originKind,
          originLabelKo: massOrigin.originLabelKo,
          badge: wetMass.badge,
          badgeLabelKo: wetMass.badgeLabelKo,
          inputBadges: rankBadgesByStrength(wetMass.inputs.flatMap((r) => [...r.badges])),
        },
        thrust: null,
      },
      assumptions,
      assumptionBullets: TWR_SC15_ASSUMPTION_BULLETS,
      stale,
      lastComputedAt,
    };
  }

  const burns: ThrusterBurnRow[] = payload.burns.map((b) => {
    const inst = instanceById.get(b.instance);
    const part = inst ? partById.get(inst.part) : undefined;
    const outOfCatalog =
      b.max_thrust.value > THRUSTER_CATALOG_RANGE_N.maxN ||
      b.max_thrust.value < THRUSTER_CATALOG_RANGE_N.minN;
    const maxThrust = normalizeServerAnalyticValue(
      b.max_thrust,
      outOfCatalog && b.max_thrust.badge === "declared" ? OUT_OF_CATALOG_MODIFIER : undefined,
    );
    const massFlow = normalizeServerAnalyticValue(b.mass_flow);
    const burnTime = b.burn_time ? normalizeServerAnalyticValue(b.burn_time) : null;
    const reason = b.reason ?? (burnTime === null ? "no_propellant" : null);
    return {
      actuatorId: b.actuator,
      instanceId: b.instance,
      partId: part?.id ?? b.instance,
      partName: part?.name ?? b.instance,
      maxThrust,
      massFlow,
      tankInstanceId: b.tank,
      tankCapacityKg: burnTime ? burnTime.value * massFlow.value : null,
      sharedWith: [...b.shared_with],
      burnTime,
      reason,
      reasonKo: reason ? TWR_NO_PROPELLANT_REASON_KO : null,
      outOfCatalog,
    };
  });

  const anyOutOfCatalog = burns.some((b) => b.outOfCatalog);
  const thrust = normalizeServerAnalyticValue(
    payload.thrust,
    anyOutOfCatalog && payload.thrust.badge === "declared" ? OUT_OF_CATALOG_MODIFIER : undefined,
  );

  const ratios: PlanetTwrRow[] = TWR_PLANET_ORDER.map((planet) => {
    const serverRow = ratioMap.get(planet);
    if (!serverRow) {
      throw new Error(`Server X-07 payload missing required planet '${planet}'`);
    }
    const wetRatio = normalizeServerAnalyticValue(
      serverRow.ratio,
      anyOutOfCatalog && serverRow.ratio.badge === "declared" ? OUT_OF_CATALOG_MODIFIER : undefined,
    );
    const dryRatio =
      payload.dry_mass && dryMass.value > 0
        ? buildAnalyticValue(
            thrust.value / (dryMass.value * serverRow.gravity.value),
            "1",
            [
              ["gravity", [serverRow.gravity.badge]],
              ["dry_mass", rankBadgesByStrength(dryMass.inputs.flatMap((r) => [...r.badges]))],
              ["thrust", rankBadgesByStrength(thrust.inputs.flatMap((r) => [...r.badges]))],
            ],
            anyOutOfCatalog && wetRatio.badge === "declared" ? OUT_OF_CATALOG_MODIFIER : undefined,
          )
        : wetRatio;

    return {
      planet,
      planetLabelKo: TWR_PLANET_LABELS_KO[planet],
      isCurrentPlanet: planet === currentPlanet,
      gravity: serverRow.gravity,
      gravityFormatted: formatGravitySi(serverRow.gravity.value),
      ratio: wetRatio,
      wetRatio,
      dryRatio,
      hasPropellantDelta: Boolean(payload.dry_mass && propellantKg > 0 && dryMass.value > 0),
    };
  });

  const weakestRatioBadge = weakestOverlayBadge(ratios.map((r) => r.wetRatio.badge));
  const weakestRatioBadgeModifier =
    anyOutOfCatalog && weakestRatioBadge === "declared" ? OUT_OF_CATALOG_MODIFIER : undefined;
  const validBurns = burns.filter((b) => b.burnTime !== null);
  const weakestBurnBadge =
    validBurns.length > 0 ? weakestOverlayBadge(validBurns.map((b) => b.burnTime!.badge)) : null;
  const thrustInputBadges = rankBadgesByStrength(thrust.inputs.flatMap((r) => [...r.badges]));

  return {
    grade: TWR_EVIDENCE_GRADE,
    gradeLabel: TWR_EVIDENCE_GRADE_LABEL,
    honestyBannerKo: TWR_HONESTY_BANNER_KO,
    panelHonestyNoteKo: TWR_PANEL_HONESTY_NOTE_KO,
    visible: true,
    reason: null,
    reasonKo: null,
    currentPlanet,
    mass: wetMass,
    dryMass,
    propellantMass:
      propellantKg > 0
        ? buildAnalyticValue(propellantKg, "kg", [["propellant", [wetMass.badge]]])
        : null,
    thrust,
    ratios,
    burns,
    primaryBurn: burns[0] ?? null,
    weakestRatioBadge,
    weakestRatioBadgeLabelKo: VALUE_BADGE_LABELS[weakestRatioBadge],
    weakestRatioBadgeModifier,
    weakestBurnBadge,
    weakestBurnBadgeLabelKo: weakestBurnBadge ? VALUE_BADGE_LABELS[weakestBurnBadge] : null,
    inputSummary: {
      gravity: {
        badge: gravityWeakest,
        badgeLabelKo: VALUE_BADGE_LABELS[gravityWeakest],
        sourcePath: "data/bodies",
        perPlanet: gravityPerPlanet,
      },
      mass: {
        wetMassKg: wetMass.value,
        dryMassKg: dryMass.value,
        propellantMassKg: propellantKg,
        formattedWetMass: formatAssemblyMass(wetMass.value, massUnit),
        formattedDryMass: formatAssemblyMass(dryMass.value, massUnit),
        formattedPropellantMass: formatAssemblyMass(propellantKg, massUnit),
        massUnit,
        originKind: massOrigin.originKind,
        originLabelKo: massOrigin.originLabelKo,
        badge: wetMass.badge,
        badgeLabelKo: wetMass.badgeLabelKo,
        inputBadges: rankBadgesByStrength(wetMass.inputs.flatMap((r) => [...r.badges])),
      },
      thrust: {
        totalMaxThrustN: thrust.value,
        formattedTotalMaxThrust: formatThrustSi(thrust.value).full,
        thrusterCount: burns.length,
        originLabelKo: summarizeThrustOrigin(thrustInputBadges, anyOutOfCatalog),
        badge: thrust.badge,
        badgeLabelKo: thrust.badgeLabelKo,
        modifier: thrust.modifier,
        outOfCatalog: anyOutOfCatalog,
        inputBadges: thrustInputBadges,
      },
    },
    assumptions,
    assumptionBullets: TWR_SC15_ASSUMPTION_BULLETS,
    stale,
    lastComputedAt,
  };
}

// ---------------------------------------------------------------------------
// 7. V5 Evidence Popover Builder
// ---------------------------------------------------------------------------

/**
 * Build the V5 evidence popover payload when the user clicks the TWR badge, burn-time badge,
 * or L0 evidence chip (SC-15 S4 / §4.1). Never blocked, even offline or read-only.
 */
export function buildTwrEvidencePopover(
  snapshot: TwrBurnTimeSnapshot,
  target: "twr" | "burn_time" | "l0_grade",
  actuatorId?: string,
): TwrEvidencePopover {
  const planetGravitySources = snapshot.inputSummary.gravity.perPlanet.map((p) => ({
    planet: p.planet,
    planetLabelKo: p.planetLabelKo,
    value: p.value,
    unit: TWR_GRAVITY_UNIT,
    badge: p.badge,
    source: p.source,
  }));

  if (target === "l0_grade") {
    return {
      target,
      titleKo: "L0 해석 계산 근거",
      badge: null,
      badgeLabelKo: null,
      inputs: [],
      assumptions: snapshot.assumptions,
      planetGravitySources,
      noteKo:
        "L0 조립: 행성별 추력 대 중량비와 연소 시간 · 해석 계산 · 판정이 아닙니다. 값이 1보다 커도 이륙 여부는 시뮬레이션과 몬테카를로로만 확인합니다.",
      stale: snapshot.stale,
      lastComputedAt: snapshot.lastComputedAt,
    };
  }

  if (target === "burn_time") {
    const burn =
      (actuatorId ? snapshot.burns.find((b) => b.actuatorId === actuatorId) : undefined) ??
      snapshot.primaryBurn;
    return {
      target,
      titleKo: burn ? `연소 시간 근거 (${burn.partName})` : "연소 시간 근거",
      badge: burn?.burnTime?.badge ?? snapshot.weakestBurnBadge,
      badgeLabelKo: burn?.burnTime?.badgeLabelKo ?? snapshot.weakestBurnBadgeLabelKo,
      inputs: burn?.burnTime?.inputs ?? [],
      assumptions: snapshot.assumptions,
      planetGravitySources,
      noteKo:
        burn?.burnTime !== null && burn
          ? `추진제 용량 ÷ 최대 추력 소모율(${burn.massFlow.formatted} ${TWR_MASS_FLOW_UNIT}) · 행성과 무관`
          : TWR_NO_PROPELLANT_HINT_KO,
      stale: snapshot.stale,
      lastComputedAt: snapshot.lastComputedAt,
    };
  }

  const refRatio = snapshot.ratios[0]?.wetRatio ?? null;
  return {
    target: "twr",
    titleKo: "추력 대 중량비 입력별 배지",
    badge: snapshot.weakestRatioBadge,
    badgeLabelKo: snapshot.weakestRatioBadgeLabelKo,
    modifier: snapshot.weakestRatioBadgeModifier,
    inputs: refRatio?.inputs ?? [],
    assumptions: snapshot.assumptions,
    planetGravitySources,
    noteKo:
      "가장 약한 입력의 배지가 추력 대 중량비의 배지가 됩니다. 행성마다 바뀌는 입력은 중력뿐입니다.",
    stale: snapshot.stale,
    lastComputedAt: snapshot.lastComputedAt,
  };
}

// ---------------------------------------------------------------------------
// 8. SC-15 S4 / S5 React Component (Pure Neutral Styling, Zero Primary Buttons)
// ---------------------------------------------------------------------------

export interface TwrBurnTimeSectionProps {
  readonly snapshot: TwrBurnTimeSnapshot;
  /** Controlled accordion open state (SC-15 S4). Defaults to `true` when uncontrolled. */
  readonly expanded?: boolean;
  readonly onToggleExpanded?: (nextExpanded: boolean) => void;
  /** Controlled `가정` subheader open state (SC-15 S5a). Defaults to `false`. */
  readonly assumptionsExpanded?: boolean;
  readonly onToggleAssumptions?: (nextExpanded: boolean) => void;
  /** Whether to also show dry (burnout) TWR alongside wet (full-propellant) TWR when propellant > 0. Defaults to `true`. */
  readonly showDryComparison?: boolean;
  /** Optional callback when a V5 badge is clicked to inspect provenance. */
  readonly onInspectEvidence?: (popover: TwrEvidencePopover) => void;
}

function renderChevronSvg(): ReactElement {
  return createElement(
    "svg",
    {
      className: "kin-twr__chev",
      width: 12,
      height: 12,
      viewBox: "0 0 12 12",
      fill: "none",
      stroke: "currentColor",
      strokeWidth: 1.5,
      strokeLinecap: "round",
      strokeLinejoin: "round",
      "aria-hidden": "true",
    },
    createElement("path", { d: "M4.5 2.5L8 6l-3.5 3.5" }),
  );
}

/**
 * SC-15 S4 / S5 compliant `추력 대 중량비` section inside the `조립 보조` right panel.
 *
 * Strictly adheres to SC-15 constraints:
 * - Zero `primary` buttons.
 * - No thruster (`!snapshot.visible`) -> renders SC-15 S5(c) non-header notice `"추력기 없음"` with zero fake numbers.
 * - Fixed planet order: `지구`, `화성`, `달`; active planet marked by text tag `현재` (not colour).
 * - Uniform neutral formatting regardless of whether TWR > 1 or < 1 (no pass/fail colour or copy).
 * - Interactive `ValueBadge` buttons open inline or callback evidence popovers (never disabled).
 * - Keyboard accessible (`Enter`/`Space` toggles headers, `Esc` closes open evidence popover).
 */
export function TwrBurnTimeSection(props: TwrBurnTimeSectionProps): ReactElement {
  const {
    snapshot,
    expanded: controlledExpanded,
    onToggleExpanded,
    assumptionsExpanded: controlledAssumptions,
    onToggleAssumptions,
    showDryComparison = true,
    onInspectEvidence,
  } = props;

  const [uncontrolledExpanded, setUncontrolledExpanded] = useState(true);
  const [uncontrolledAssumptions, setUncontrolledAssumptions] = useState(false);
  const [openPopover, setOpenPopover] = useState<TwrEvidencePopover | null>(null);

  const isExpanded = controlledExpanded ?? uncontrolledExpanded;
  const isAssumptionsOpen = controlledAssumptions ?? uncontrolledAssumptions;

  // SC-15 S5(c): when no thruster exists, do not render an expandable header or any fake numbers.
  if (!snapshot.visible) {
    return createElement(
      "section",
      {
        className: "kin-twr kin-twr--empty",
        "data-testid": "twr-section-empty",
        "data-visible": "false",
        "aria-label": TWR_SECTION_TITLE_KO,
      },
      createElement("span", { className: "kin-twr__empty-title" }, TWR_SECTION_TITLE_KO),
      createElement(
        "span",
        { className: "kin-twr__empty-reason", "data-testid": "twr-no-thruster" },
        TWR_NO_THRUSTER_TITLE_KO,
      ),
      createElement("span", { className: "kin-twr__empty-hint" }, TWR_NO_THRUSTER_HINT_KO),
    );
  }

  const handleToggleSection = (): void => {
    const next = !isExpanded;
    if (controlledExpanded === undefined) {
      setUncontrolledExpanded(next);
    }
    onToggleExpanded?.(next);
  };

  const handleToggleAssumptions = (): void => {
    const next = !isAssumptionsOpen;
    if (controlledAssumptions === undefined) {
      setUncontrolledAssumptions(next);
    }
    onToggleAssumptions?.(next);
  };

  const handleOpenEvidence = (
    target: "twr" | "burn_time" | "l0_grade",
    actuatorId?: string,
  ): void => {
    const popover = buildTwrEvidencePopover(snapshot, target, actuatorId);
    setOpenPopover((prev) =>
      prev && prev.target === popover.target && prev.titleKo === popover.titleKo ? null : popover,
    );
    onInspectEvidence?.(popover);
  };

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLElement>): void => {
    if (e.key === "Escape" && openPopover) {
      e.preventDefault();
      setOpenPopover(null);
    }
  };

  const regionId = "kin-twr-region";
  const assumptionsRegionId = "kin-twr-assumptions";
  const hasAnyPropellantDelta = snapshot.ratios.some((r) => r.hasPropellantDelta);
  const ratioBadgeKind = snapshot.weakestRatioBadge ?? "estimate";
  const ratioBadgeProps =
    ratioBadgeKind === "sim"
      ? {
          kind: "sim" as const,
          stale: snapshot.stale,
          modifier: snapshot.weakestRatioBadgeModifier,
        }
      : {
          kind: ratioBadgeKind,
          modifier: snapshot.weakestRatioBadgeModifier,
        };

  const primaryBurn = snapshot.primaryBurn;
  const burnHelpText = (() => {
    if (snapshot.burns.length === 1 && primaryBurn) {
      return `${primaryBurn.partName} 1개 기준 · 행성과 무관`;
    }
    if (snapshot.burns.length > 1) {
      return `추력기 ${snapshot.burns.length}개 · 행성과 무관`;
    }
    return "행성과 무관";
  })();

  const children: (ReactElement | null)[] = [
    // Accordion header (SC-15 S4)
    createElement(
      "button",
      {
        key: "head",
        type: "button",
        className: "kin-twr__head",
        "data-ctl": `${TWR_SECTION_HEADER_KO} 머리`,
        "data-testid": "twr-section-header",
        "aria-expanded": isExpanded,
        "aria-controls": regionId,
        onClick: handleToggleSection,
      },
      renderChevronSvg(),
      TWR_SECTION_HEADER_KO,
    ),
  ];

  if (isExpanded) {
    const bodyChildren: (ReactElement | null)[] = [
      // Weakest input badge header row (SC-15 S4)
      createElement(
        "div",
        {
          key: "weakest-row",
          className: "kin-twr__weakest-row",
          "data-testid": "twr-weakest-badge-row",
        },
        createElement("span", { className: "kin-twr__weakest-caption" }, TWR_WEAKEST_BADGE_CAPTION_KO),
        createElement(ValueBadge, {
          ...ratioBadgeProps,
          "aria-haspopup": "dialog",
          "aria-expanded": openPopover?.target === "twr",
          "aria-label": `값 배지 ${snapshot.weakestRatioBadgeLabelKo}, 가장 약한 입력의 배지. 누르면 입력별 배지를 엽니다`,
          onClick: () => handleOpenEvidence("twr"),
          ...({
            "data-ctl": "추력 대 중량비 배지",
            "data-testid": "twr-ratio-badge",
          } as Record<string, string>),
        }),
      ),

      // Three planet TWR rows in fixed earth -> mars -> moon order (SC-15 S4)
      ...snapshot.ratios.map((row) =>
        createElement(
          "div",
          {
            key: `planet-${row.planet}`,
            className: "kin-twr__planet-row",
            "data-testid": `twr-planet-${row.planet}`,
            "data-planet": row.planet,
            "data-current-planet": row.isCurrentPlanet ? "true" : "false",
          },
          createElement("span", { className: "kin-twr__planet-label" }, row.planetLabelKo),
          createElement(
            "span",
            {
              className: "kin-twr__value",
              "data-testid": `twr-wet-${row.planet}`,
            },
            row.wetRatio.formatted,
          ),
          createElement("span", { className: "kin-twr__unit" }, TWR_DIMENSIONLESS_UNIT),
          showDryComparison && hasAnyPropellantDelta
            ? createElement(
                "span",
                {
                  className: "kin-twr__dry-value",
                  "data-testid": `twr-dry-${row.planet}`,
                  title: "연소 종료(건조 질량) 기준 추력 대 중량비",
                },
                `건조 ${row.dryRatio.formatted} ${TWR_DIMENSIONLESS_UNIT}`,
              )
            : null,
          row.isCurrentPlanet
            ? createElement(
                "span",
                {
                  className: "kin-twr__current-tag",
                  "data-testid": `twr-current-${row.planet}`,
                },
                TWR_CURRENT_PLANET_TAG_KO,
              )
            : createElement("span", { className: "kin-twr__current-spacer" }),
        ),
      ),

      createElement(
        "div",
        { key: "ratio-help", className: "kin-twr__help" },
        "합력, 질량, 행성별 중력으로 계산 · 입력별 배지는 위 배지에",
      ),

      createElement("div", { key: "sep-burn", className: "kin-twr__sep" }),

      // Burn time row(s) — once when single thruster, or one row per thruster (SC-15 S4 / S5b)
      ...snapshot.burns.map((burn, index) => {
        const label =
          snapshot.burns.length === 1 ? "연소 시간" : `연소 시간 (${burn.actuatorId})`;
        if (burn.burnTime === null) {
          return createElement(
            "div",
            {
              key: `burn-${burn.actuatorId}`,
              className: "kin-twr__burn-row kin-twr__burn-row--missing",
              "data-testid": index === 0 ? "twr-burn-time-row" : `twr-burn-time-${burn.actuatorId}`,
              "data-reason": burn.reason ?? "no_propellant",
            },
            createElement("span", { className: "kin-twr__lab" }, label),
            createElement(
              "span",
              {
                className: "kin-twr__burn-reason",
                "data-testid":
                  index === 0 ? "twr-burn-no-propellant" : `twr-burn-no-propellant-${burn.actuatorId}`,
              },
              TWR_NO_PROPELLANT_REASON_KO,
            ),
          );
        }

        const burnBadgeKind = burn.burnTime.badge;
        const burnBadgeProps =
          burnBadgeKind === "sim"
            ? { kind: "sim" as const, stale: snapshot.stale }
            : { kind: burnBadgeKind };

        return createElement(
          "div",
          {
            key: `burn-${burn.actuatorId}`,
            className: "kin-twr__burn-row",
            "data-testid": index === 0 ? "twr-burn-time-row" : `twr-burn-time-${burn.actuatorId}`,
          },
          createElement("span", { className: "kin-twr__lab" }, label),
          createElement(
            "span",
            {
              className: "kin-twr__value",
              "data-testid": index === 0 ? "twr-burn-time-value" : `twr-burn-value-${burn.actuatorId}`,
            },
            burn.burnTime.formatted,
          ),
          createElement("span", { className: "kin-twr__unit" }, TWR_BURN_TIME_UNIT),
          createElement(ValueBadge, {
            ...burnBadgeProps,
            "aria-haspopup": "dialog",
            "aria-expanded": openPopover?.target === "burn_time",
            "aria-label": `값 배지 ${burn.burnTime.badgeLabelKo}. 누르면 연소 시간 근거를 엽니다`,
            onClick: () => handleOpenEvidence("burn_time", burn.actuatorId),
            ...({
              "data-ctl": "연소 시간 배지",
              "data-testid": index === 0 ? "twr-burn-badge" : `twr-burn-badge-${burn.actuatorId}`,
            } as Record<string, string>),
          }),
        );
      }),

      createElement(
        "div",
        { key: "burn-help", className: "kin-twr__help" },
        snapshot.burns.every((b) => b.burnTime === null) ? TWR_NO_PROPELLANT_HINT_KO : burnHelpText,
      ),

      // Mandatory non-dismissible L0 honesty banner (SC-15 §4.1 / S4)
      createElement(
        "div",
        {
          key: "honesty-banner",
          className: "kin-twr__honesty",
          "data-testid": "twr-honesty-banner",
        },
        snapshot.honestyBannerKo,
      ),

      createElement("div", { key: "sep-assumptions", className: "kin-twr__sep" }),

      // Collapsible `가정` subheader (SC-15 S4 / S5a)
      createElement(
        "button",
        {
          key: "assumptions-head",
          type: "button",
          className: "kin-twr__subhead",
          "data-ctl": `가정 · ${snapshot.assumptionBullets.length}개 소머리`,
          "data-testid": "twr-assumptions-header",
          "aria-expanded": isAssumptionsOpen,
          "aria-controls": assumptionsRegionId,
          onClick: handleToggleAssumptions,
        },
        renderChevronSvg(),
        `가정 · ${snapshot.assumptionBullets.length}개`,
        !isAssumptionsOpen
          ? createElement("span", { className: "kin-twr__meta" }, "추진제 가득 · 최대 추력 · …")
          : null,
      ),
    ];

    if (isAssumptionsOpen) {
      const { gravity, mass, thrust } = snapshot.inputSummary;
      bodyChildren.push(
        createElement(
          "div",
          {
            key: "assumptions-detail",
            id: assumptionsRegionId,
            className: "kin-twr__assumptions-detail",
            role: "region",
            "aria-label": `가정 ${snapshot.assumptionBullets.length}개와 입력`,
            "data-testid": "twr-assumptions-region",
          },
          createElement("span", { className: "kin-twr__cap" }, "입력 3"),
          createElement(
            "div",
            { className: "kin-twr__input-group", "data-testid": "twr-input-gravity" },
            createElement("span", { className: "kin-twr__lab" }, "중력 g"),
            ...gravity.perPlanet.map((p) =>
              createElement(
                "span",
                {
                  key: `g-${p.planet}`,
                  className: "kin-twr__input-val",
                  "data-testid": `twr-input-g-${p.planet}`,
                },
                `${p.planetLabelKo} ${p.formatted}`,
              ),
            ),
            createElement(
              "span",
              { className: "kin-twr__input-meta" },
              `${gravity.badgeLabelKo} · 출처 ${gravity.sourcePath}`,
            ),
          ),
          createElement(
            "div",
            { className: "kin-twr__input-group", "data-testid": "twr-input-mass" },
            createElement("span", { className: "kin-twr__lab" }, "질량"),
            createElement("span", { className: "kin-twr__input-val" }, mass.formattedWetMass),
            mass.propellantMassKg > 0
              ? createElement(
                  "span",
                  { className: "kin-twr__input-meta" },
                  `건조 ${mass.formattedDryMass} + 추진제 ${mass.formattedPropellantMass}`,
                )
              : null,
            createElement(
              "span",
              { className: "kin-twr__input-meta" },
              `${mass.badgeLabelKo} · ${mass.originLabelKo}`,
            ),
          ),
          thrust
            ? createElement(
                "div",
                { className: "kin-twr__input-group", "data-testid": "twr-input-thrust" },
                createElement("span", { className: "kin-twr__lab" }, "추력"),
                createElement(
                  "span",
                  { className: "kin-twr__input-val" },
                  thrust.formattedTotalMaxThrust,
                ),
                createElement(
                  "span",
                  { className: "kin-twr__input-meta" },
                  `${thrust.modifier ? `${thrust.modifier} · ` : ""}${thrust.badgeLabelKo} · ${thrust.originLabelKo}`,
                ),
              )
            : null,
          createElement(
            "span",
            { className: "kin-twr__cap" },
            `가정 ${snapshot.assumptionBullets.length}`,
          ),
          createElement(
            "ol",
            { className: "kin-twr__assumption-list", "data-testid": "twr-assumption-list" },
            ...snapshot.assumptionBullets.map((bullet, idx) =>
              createElement("li", { key: `as-${idx}` }, bullet),
            ),
          ),
        ),
      );
    }

    if (openPopover) {
      bodyChildren.push(
        createElement(
          "div",
          {
            key: "evidence-popover",
            role: "dialog",
            "aria-label": openPopover.titleKo,
            className: "kin-twr__popover",
            "data-testid": "twr-evidence-popover",
          },
          createElement("div", { className: "kin-twr__popover-title" }, openPopover.titleKo),
          createElement("p", { className: "kin-twr__popover-note" }, openPopover.noteKo),
          openPopover.inputs.length > 0
            ? createElement(
                "ul",
                { className: "kin-twr__popover-inputs" },
                ...openPopover.inputs.map((row) =>
                  createElement(
                    "li",
                    { key: `ev-${row.input}` },
                    `${row.labelKo}: ${row.badges.map((b) => VALUE_BADGE_LABELS[b]).join(", ")}`,
                  ),
                ),
              )
            : null,
          createElement(
            "button",
            {
              type: "button",
              className: "kin-twr__popover-close",
              "data-testid": "twr-evidence-close",
              onClick: () => setOpenPopover(null),
            },
            "닫기",
          ),
        ),
      );
    }

    children.push(
      createElement(
        "div",
        {
          key: "region",
          id: regionId,
          className: "kin-twr__region",
          role: "region",
          "aria-label": TWR_SECTION_TITLE_KO,
          "data-testid": "twr-section-region",
        },
        ...bodyChildren,
      ),
    );
  }

  return createElement(
    "section",
    {
      className: "kin-twr",
      "data-testid": "twr-section",
      "data-visible": "true",
      "data-grade": snapshot.grade,
      "data-stale": snapshot.stale ? "true" : "false",
      onKeyDown: handleKeyDown,
    },
    ...children,
  );
}
