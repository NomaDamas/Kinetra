/**
 * Actuator & control schedule inspector domain contract, view-model builder & command factories
 * (`B-06d`, issue #118; approved design `SC-02` S4).
 *
 * Implements the data contract between core `Actuator` / `PartDef` / `Instance` / `Joint` /
 * `ControlSchedule` (`kinetra_core.designspec`, `kinetra_core.commands`) and the SC-02 S4
 * `ActuatorInspector` panel UI.
 *
 * Core invariants (V1, V5, SC-02 §0 & S4, `studio-plan.md` 4.4 & 4.6, `parts-thruster.md`):
 * - Every displayed number carries an explicit SI unit (`N·m`, `rad/s`, `A`, `V`, `N`, `kg/s`,
 *   `s`, `kg`, `J`, `%`, `–`) and a V5 provenance badge (`sim`, `cite`, `default`, `declared`,
 *   `estimate`).
 * - Motor metrics (`stall_torque`, `no_load_speed`, `continuous_torque_limit`, `stall_current`,
 *   `no_load_current`, `rated_voltage`, `gear_ratio`) and the `torque_speed` curve are read
 *   verbatim from `PartDef.specs` / `PartDef.curves` with original V5 provenance — never fabricated.
 * - Thruster catalog range is read from `packages/engine/src/kinetra_engine/parts/thruster_catalog.json`
 *   (cited cold-gas datasheets, Moog & VACCO, 0.01 N – 8.896443230521 N). Any thruster whose rated
 *   thrust lies outside the catalog range carries the V5 badge modifier `"카탈로그 밖"`
 *   (rendered `카탈로그 밖 · 사용자 선언`) alongside an explicit honesty note.
 * - Curve edits (motor `torque_speed` or thruster `thrust`) validate the exact `kinetra_core.partdef`
 *   rules and emit protocol `ReplacePartDef` with `declared` provenance.
 * - Control schedule edits (`[start, end)` in seconds, `command` in `[-1, 1]` for motors or `[0, 1]`
 *   for thrusters, non-overlapping per actuator) emit `AddControlEntry`, `ReplaceControlEntry`, or
 *   `RemoveControlEntry` with V5 `declared` provenance.
 * - Agent-drafted schedule entries are shown with dashed borders and `estimate` (`추정`) badges,
 *   are NOT applied to the project until explicitly accepted by the user (`AddControlEntry` /
 *   `ReplaceControlEntry`), and can be edited before acceptance or rejected cleanly.
 */

import type {
  ActuateEntry,
  Actuator,
  ActuatorKind,
  AddControlEntry,
  Badge,
  Curve,
  CurvePoint,
  EditCommand,
  Instance,
  Joint,
  NamedCurve,
  PartDef,
  Project,
  RemoveControlEntry,
  ReplaceControlEntry,
  ReplacePartDef,
  SeparateEntry,
  SetParameter,
  Source,
  SpecDef,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import { FORBIDDEN_INSPECTOR_TERMS, formatRigidNumber } from "./contract.ts";

/** SI kilo prefix divisor (N → kN). */
const KILO_NEWTON_N = 1e3;

/**
 * Cited cold-gas thruster catalog range from
 * `packages/engine/src/kinetra_engine/parts/thruster_catalog.json` (B-03c).
 * Minimum: Moog 058E143/145/146 (10 mN = 0.01 N).
 * Maximum: VACCO 48003040 (2.0 lbf = 8.896443230521 N).
 */
export const THRUSTER_CATALOG_RANGE_N = {
  minN: 0.01,
  maxN: 8.896443230521,
  maxCitationSource: {
    ref: "VACCO Industries, 2 LBF COLD GAS THRUSTER 48003040 datasheet (07 July 2004)",
    locator: "Operating parameters: Thrust @ 250 psia GN2 inlet 2.0 lbf (x 4.4482216152605 N/lbf)",
    url: "https://www.vacco.com/images/uploads/pdfs/cold_gas_thrusters.pdf",
  } satisfies Source,
} as const;

/** V5 modifier prepended to badges when a thruster exceeds the cited catalog range. */
export const OUT_OF_CATALOG_MODIFIER = "카탈로그 밖";

/** Note shown below declared thrust when outside the cited catalog range (SC-02 S4). */
export const OUT_OF_CATALOG_THRUST_NOTE = "선언값이 카탈로그 사양을 넘습니다 (카탈로그 밖)";

/** Honesty disclaimer for thruster model limits (`parts-thruster.md`). */
export const THRUSTER_MODEL_NOTE =
  "연소·노즐 유동·입구 압력 변화·밸브 닫힘 과도는 모델링하지 않습니다.";

/** Honesty disclaimer for motor DC linear curve model (`parts-motor.md`). */
export const MOTOR_MODEL_NOTE =
  "정격 전압에서의 DC 모터 토크-속도 곡선입니다. 발열·전압 강하는 모델링하지 않습니다.";

/** Honesty note on agent-drafted control schedule entries (SC-02 S4 (d)). */
export const DRAFT_SCHEDULE_NOTE =
  "수락하기 전에는 모델에 반영되지 않습니다. 칸을 고친 뒤 수락해도 됩니다.";

/** Re-export forbidden honesty terms so actuator tests & UI share the same V1 guard. */
export const FORBIDDEN_ACTUATOR_INSPECTOR_TERMS = [
  ...FORBIDDEN_INSPECTOR_TERMS,
  "자동 확정",
  "최적 보장",
] as const;

/** Display labels for actuator kinds. */
export const ACTUATOR_KIND_LABELS: Readonly<Record<ActuatorKind, string>> = {
  motor: "모터",
  thruster: "냉가스 추력기",
};

/** Schedule entry id pattern matching `kinetra_core.conventions.ID_PATTERN`. */
export const SCHEDULE_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** Provenance metadata surfaced when clicking any ValueBadge in the actuator inspector (V5). */
export interface ActuatorValueEvidence {
  readonly fieldKey: string;
  readonly fieldLabel: string;
  readonly badge: ValueBadgeKind;
  readonly modifier?: string;
  readonly source: Source;
  readonly modelNote?: string | null;
}

/** One scalar actuator specification metric read from `PartDef.specs` with V5 provenance. */
export interface ActuatorSpecMetricViewModel {
  readonly name: string;
  readonly label: string;
  readonly value: number;
  readonly unit: string;
  readonly displayUnit: string;
  readonly badge: ValueBadgeKind;
  readonly modifier?: string;
  readonly source: Source;
}

/** Normalized curve view model (`torque_speed` for motor, `thrust` for thruster). */
export interface ActuatorCurveViewModel {
  readonly name: "torque_speed" | "thrust";
  readonly title: string;
  readonly subtitle: string;
  readonly xLabel: string;
  readonly yLabel: string;
  readonly xUnit: string;
  readonly yUnit: string;
  readonly points: readonly CurvePoint[];
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly editable: boolean;
}

/** Supply (battery for motor, propellant tank for thruster) summary view model. */
export interface ActuatorSupplyViewModel {
  readonly instanceId: string;
  readonly partId: string | null;
  readonly partName: string;
  readonly role: "battery" | "tank" | null;
  /** Energy capacity [J] for battery, or propellant density parameter for tank. */
  readonly primaryMetric: ActuatorSpecMetricViewModel | null;
  readonly secondaryMetric: ActuatorSpecMetricViewModel | null;
  /** Tank `initial_fill` or battery `initial_charge` fraction in [0, 1] when available. */
  readonly initialFraction: {
    readonly paramName: "initial_fill" | "initial_charge";
    readonly label: string;
    readonly value: number;
    readonly min: number;
    readonly max: number;
    readonly badge: ValueBadgeKind;
    readonly source: Source;
    readonly editable: boolean;
  } | null;
}

/** One control schedule interval row belonging to the selected actuator. */
export interface ScheduleEntryViewModel {
  readonly id: string;
  readonly actuatorId: string;
  readonly start: number;
  readonly end: number;
  readonly duration: number;
  /** Core command value: [-1, 1] for motor, [0, 1] for thruster. */
  readonly command: number;
  /** Command as percentage (-100..100 for motor, 0..100 for thruster). */
  readonly commandPercent: number;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  /** True when the entry is an unaccepted agent draft (`estimate` + dashed styling). */
  readonly isDraft: boolean;
}

/** Attached rigid body summary (`Actuator.instance` and, for motors, driven `Joint`). */
export interface ActuatorAttachmentViewModel {
  readonly instanceId: string;
  readonly partId: string | null;
  readonly partName: string;
  readonly jointId: string | null;
  readonly jointKind: Joint["kind"] | null;
  readonly jointPartnerInstanceId: string | null;
}

/** Unaccepted agent-drafted schedule proposal passed optionally into `ActuatorInspector`. */
export interface AgentScheduleDraft {
  readonly entries: readonly ActuateEntry[];
  readonly note?: string;
}

/** Complete normalized view model for one actuator in `ActuatorInspector`. */
export interface ActuatorViewModel {
  readonly id: string;
  readonly displayName: string;
  readonly kind: ActuatorKind;
  readonly kindLabel: string;
  readonly kindBadge: ValueBadgeKind;
  readonly kindSource: Source;
  readonly attachment: ActuatorAttachmentViewModel;
  /** Motor specs (populated when `kind === "motor"`). */
  readonly motorSpecs: {
    readonly stallTorque: ActuatorSpecMetricViewModel | null;
    readonly noLoadSpeed: ActuatorSpecMetricViewModel | null;
    readonly continuousTorqueLimit: ActuatorSpecMetricViewModel | null;
    readonly stallCurrent: ActuatorSpecMetricViewModel | null;
    readonly noLoadCurrent: ActuatorSpecMetricViewModel | null;
    readonly ratedVoltage: ActuatorSpecMetricViewModel | null;
    readonly gearRatio: ActuatorSpecMetricViewModel | null;
  } | null;
  /** Thruster specs (populated when `kind === "thruster"`). */
  readonly thrusterSpecs: {
    readonly ratedThrust: ActuatorSpecMetricViewModel | null;
    readonly propellantFlow: ActuatorSpecMetricViewModel | null;
    readonly openingResponse: ActuatorSpecMetricViewModel | null;
    readonly closingResponse: ActuatorSpecMetricViewModel | null;
    readonly catalogMaxThrustN: number;
    readonly catalogMaxSource: Source;
    readonly isOutOfCatalog: boolean;
    /** Effective exhaust velocity [m/s] = rated_thrust / propellant_flow (analytical L0). */
    readonly effectiveExhaustVelocityMS: number | null;
  } | null;
  readonly curve: ActuatorCurveViewModel | null;
  readonly supply: ActuatorSupplyViewModel | null;
  /** Committed project schedule entries for this actuator, sorted by `start` ascending. */
  readonly scheduleEntries: readonly ScheduleEntryViewModel[];
  /** Pending agent draft entries for this actuator (not yet committed to project). */
  readonly draftEntries: readonly ScheduleEntryViewModel[];
  readonly hasDraftSchedule: boolean;
  /** Total active scheduled duration [s] across committed entries. */
  readonly totalScheduledDurationS: number;
  /** Estimated propellant mass consumed [kg] over committed schedule (thrusters with flow spec). */
  readonly scheduledPropellantKg: number | null;
  readonly modelNote: string;
}

/** Input bundle for `buildActuatorViewModel`. */
export interface BuildActuatorViewModelInput {
  readonly actuator: Actuator;
  readonly instances?: readonly Instance[];
  readonly parts?: readonly PartDef[];
  readonly joints?: readonly Joint[];
  readonly scheduleEntries?: readonly (ActuateEntry | SeparateEntry)[];
  readonly agentDraft?: AgentScheduleDraft | null;
}

/** Validation result for one control schedule interval edit. */
export interface ScheduleEntryValidationResult {
  readonly valid: boolean;
  readonly start: number | null;
  readonly end: number | null;
  readonly command: number | null;
  readonly error: string | null;
}

/** Validation result for declared thruster rated thrust edit. */
export interface RatedThrustValidationResult {
  readonly valid: boolean;
  readonly thrustN: number | null;
  readonly isOutOfCatalog: boolean;
  readonly error: string | null;
}

/** Validation result for editing curve points (`torque_speed` or `thrust`). */
export interface CurveEditValidationResult {
  readonly valid: boolean;
  readonly points: readonly CurvePoint[] | null;
  readonly error: string | null;
}

/** Validation result for supply initial fraction (`initial_fill` / `initial_charge`). */
export interface SupplyFractionValidationResult {
  readonly valid: boolean;
  readonly fraction: number | null;
  readonly error: string | null;
}

const DISPLAY_UNIT_MAP: Readonly<Record<string, string>> = {
  "N*m": "N·m",
  "rad/s": "rad/s",
  "kg/s": "kg/s",
  "kg/m^3": "kg/m³",
  "1": "–",
};

export function formatActuatorUnit(unit: string): string {
  return DISPLAY_UNIT_MAP[unit] ?? unit;
}

export function formatActuatorNumber(value: number, maxFractionDigits = 3): string {
  return formatRigidNumber(value, maxFractionDigits);
}

/** Format a thrust [N] for compact display, using kN when >= 1 kN. */
export function formatThrustDisplay(thrustN: number): {
  readonly valueText: string;
  readonly unit: "N" | "kN";
  readonly numericValue: number;
} {
  if (Math.abs(thrustN) >= KILO_NEWTON_N) {
    const kn = thrustN / KILO_NEWTON_N;
    return {
      valueText: formatActuatorNumber(kn, 3),
      unit: "kN",
      numericValue: kn,
    };
  }
  return {
    valueText: formatActuatorNumber(thrustN, 3),
    unit: "N",
    numericValue: thrustN,
  };
}

/** Check whether a thruster's rated thrust [N] falls outside the cited cold-gas catalog range. */
export function isThrustOutOfCatalog(thrustN: number): boolean {
  if (!Number.isFinite(thrustN)) return true;
  return (
    thrustN < THRUSTER_CATALOG_RANGE_N.minN - 1e-12 ||
    thrustN > THRUSTER_CATALOG_RANGE_N.maxN + 1e-12
  );
}

/** Format a schedule command fraction as a percentage (`-100`..`100`). */
export function commandFractionToPercent(command: number): number {
  return Math.round(command * 1e4) / 100;
}

/** Convert percentage input (`-100`..`100`) to normalized command fraction (`-1`..`1`). */
export function percentToCommandFraction(percent: number): number {
  return percent / 100;
}

function findSpec(part: PartDef | undefined, name: string): SpecDef | null {
  return part?.specs?.find((s) => s.name === name) ?? null;
}

function toMetricViewModel(
  spec: SpecDef | null,
  label: string,
  modifier?: string,
): ActuatorSpecMetricViewModel | null {
  if (!spec) return null;
  return {
    name: spec.name,
    label,
    value: spec.value,
    unit: spec.unit,
    displayUnit: formatActuatorUnit(spec.unit),
    badge: spec.badge,
    modifier,
    source: spec.source,
  };
}

function fallbackMotorCurveMetric(
  curve: Curve | undefined,
  kind: "stall_torque" | "no_load_speed",
): ActuatorSpecMetricViewModel | null {
  if (!curve || curve.points.length < 2) return null;
  if (kind === "stall_torque") {
    const first = curve.points[0]!;
    return {
      name: "stall_torque",
      label: "정지 토크",
      value: first.y,
      unit: curve.y_unit,
      displayUnit: formatActuatorUnit(curve.y_unit),
      badge: curve.badge,
      source: curve.source,
    };
  }
  const last = curve.points[curve.points.length - 1]!;
  return {
    name: "no_load_speed",
    label: "무부하 속도",
    value: last.x,
    unit: curve.x_unit,
    displayUnit: formatActuatorUnit(curve.x_unit),
    badge: curve.badge,
    source: curve.source,
  };
}

/**
 * Evaluate a piecewise-linear curve `y(x)` clamped to `[x_0, x_n]` for thruster steady burn
 * or within motor `[0, omega_no_load]`.
 */
export function evaluateCurveAt(curve: readonly CurvePoint[], x: number): number {
  if (curve.length === 0) return 0;
  if (x <= curve[0]!.x) return curve[0]!.y;
  const last = curve[curve.length - 1]!;
  if (x >= last.x) return last.y;
  for (let i = 0; i < curve.length - 1; i += 1) {
    const a = curve[i]!;
    const b = curve[i + 1]!;
    if (x <= b.x) {
      const span = b.x - a.x;
      if (span <= 0) return b.y;
      const t = (x - a.x) / span;
      return a.y + (b.y - a.y) * t;
    }
  }
  return last.y;
}

/**
 * Integrate a thruster's propellant mass consumed [kg] over one schedule interval `[start, end)`
 * at `command` in `[0, 1]`, matching `kinetra_engine.parts.thruster`:
 * `mdot(t) = command * thrust(t) * (propellant_flow / rated_thrust)`.
 */
export function estimateIntervalPropellantKg(
  points: readonly CurvePoint[],
  ratedThrustN: number,
  propellantFlowKgPerS: number,
  durationS: number,
  command: number,
): number {
  if (
    durationS <= 0 ||
    command <= 0 ||
    ratedThrustN <= 0 ||
    propellantFlowKgPerS <= 0 ||
    points.length < 2
  ) {
    return 0;
  }
  let impulseFull = 0;
  let elapsed = 0;
  for (let i = 0; i < points.length - 1 && elapsed < durationS; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    const segEnd = Math.min(b.x, durationS);
    if (segEnd > a.x) {
      const dt = segEnd - a.x;
      const yEnd = evaluateCurveAt(points, segEnd);
      impulseFull += 0.5 * (a.y + yEnd) * dt;
      elapsed = segEnd;
    }
  }
  const last = points[points.length - 1]!;
  if (durationS > last.x) {
    impulseFull += last.y * (durationS - last.x);
  }
  return (command * impulseFull * propellantFlowKgPerS) / ratedThrustN;
}

function buildSupplyViewModel(
  actuator: Actuator,
  instancesById: ReadonlyMap<string, Instance>,
  partsById: ReadonlyMap<string, PartDef>,
): ActuatorSupplyViewModel | null {
  if (!actuator.supply) return null;
  const supplyInst = instancesById.get(actuator.supply);
  const supplyPart = supplyInst ? partsById.get(supplyInst.part) : undefined;
  const role =
    supplyPart?.role === "battery" || supplyPart?.role === "tank" ? supplyPart.role : null;

  let primaryMetric: ActuatorSpecMetricViewModel | null = null;
  let secondaryMetric: ActuatorSpecMetricViewModel | null = null;
  let initialFraction: ActuatorSupplyViewModel["initialFraction"] = null;

  if (role === "battery" && supplyPart) {
    primaryMetric = toMetricViewModel(findSpec(supplyPart, "energy_capacity"), "에너지 용량");
    secondaryMetric = toMetricViewModel(findSpec(supplyPart, "nominal_voltage"), "공칭 전압");
    const chargeDef = supplyPart.parameters?.find((p) => p.name === "initial_charge") ?? null;
    const chargeVal = supplyInst?.parameters?.find((p) => p.name === "initial_charge") ?? null;
    if (chargeDef) {
      const active = chargeVal ?? chargeDef.default;
      initialFraction = {
        paramName: "initial_charge",
        label: "초기 충전률",
        value: active.value,
        min: chargeDef.min.value,
        max: chargeDef.max.value,
        badge: active.badge,
        source: active.source,
        editable: chargeDef.min.value < chargeDef.max.value,
      };
    }
  } else if (role === "tank" && supplyPart) {
    const densityDef = supplyPart.parameters?.find((p) => p.name === "propellant_density") ?? null;
    const densityVal = supplyInst?.parameters?.find((p) => p.name === "propellant_density") ?? null;
    if (densityDef) {
      const active = densityVal ?? densityDef.default;
      primaryMetric = {
        name: "propellant_density",
        label: "추진제 밀도",
        value: active.value,
        unit: active.unit,
        displayUnit: formatActuatorUnit(active.unit),
        badge: active.badge,
        source: active.source,
      };
    }
    const fillDef = supplyPart.parameters?.find((p) => p.name === "initial_fill") ?? null;
    const fillVal = supplyInst?.parameters?.find((p) => p.name === "initial_fill") ?? null;
    if (fillDef) {
      const active = fillVal ?? fillDef.default;
      initialFraction = {
        paramName: "initial_fill",
        label: "초기 충전 비율",
        value: active.value,
        min: fillDef.min.value,
        max: fillDef.max.value,
        badge: active.badge,
        source: active.source,
        editable: fillDef.min.value < fillDef.max.value,
      };
    }
  }

  return {
    instanceId: actuator.supply,
    partId: supplyInst?.part ?? null,
    partName: supplyPart?.name ?? supplyInst?.part ?? actuator.supply,
    role,
    primaryMetric,
    secondaryMetric,
    initialFraction,
  };
}

function toScheduleEntryViewModel(
  entry: ActuateEntry,
  isDraft: boolean,
): ScheduleEntryViewModel {
  return {
    id: entry.id,
    actuatorId: entry.actuator,
    start: entry.start,
    end: entry.end,
    duration: Math.max(0, entry.end - entry.start),
    command: entry.command,
    commandPercent: commandFractionToPercent(entry.command),
    badge: isDraft ? "estimate" : entry.badge,
    source: entry.source,
    isDraft,
  };
}

/**
 * Build a complete `ActuatorViewModel` for `ActuatorInspector` from raw schema records.
 */
export function buildActuatorViewModel(input: BuildActuatorViewModelInput): ActuatorViewModel {
  const { actuator } = input;
  const instancesById = new Map<string, Instance>();
  for (const inst of input.instances ?? []) {
    instancesById.set(inst.id, inst);
  }
  const partsById = new Map<string, PartDef>();
  for (const part of input.parts ?? []) {
    partsById.set(part.id, part);
  }
  const jointsById = new Map<string, Joint>();
  for (const joint of input.joints ?? []) {
    jointsById.set(joint.id, joint);
  }

  const inst = instancesById.get(actuator.instance);
  const part = inst ? partsById.get(inst.part) : undefined;
  const joint = actuator.joint ? jointsById.get(actuator.joint) : undefined;
  const jointPartnerInstanceId = joint
    ? joint.a.instance === actuator.instance
      ? joint.b.instance
      : joint.a.instance
    : null;

  const attachment: ActuatorAttachmentViewModel = {
    instanceId: actuator.instance,
    partId: inst?.part ?? null,
    partName: part?.name ?? inst?.part ?? actuator.instance,
    jointId: actuator.joint ?? null,
    jointKind: joint?.kind ?? null,
    jointPartnerInstanceId,
  };

  let motorSpecs: ActuatorViewModel["motorSpecs"] = null;
  let thrusterSpecs: ActuatorViewModel["thrusterSpecs"] = null;
  let curve: ActuatorCurveViewModel | null = null;
  let kindBadge: ValueBadgeKind = "default";
  let kindSource: Source = {
    ref: `액추에이터 ${actuator.id} (${actuator.kind}) 정의`,
  };

  if (actuator.kind === "motor") {
    const namedCurve = part?.curves?.find((c) => c.name === "torque_speed") ?? null;
    const stallTorque =
      toMetricViewModel(findSpec(part, "stall_torque"), "정지 토크") ??
      fallbackMotorCurveMetric(namedCurve?.curve, "stall_torque");
    const noLoadSpeed =
      toMetricViewModel(findSpec(part, "no_load_speed"), "무부하 속도") ??
      fallbackMotorCurveMetric(namedCurve?.curve, "no_load_speed");
    const continuousTorqueLimit = toMetricViewModel(
      findSpec(part, "continuous_torque_limit"),
      "연속 토크 상한",
    );
    const stallCurrent = toMetricViewModel(findSpec(part, "stall_current"), "정지 전류");
    const noLoadCurrent = toMetricViewModel(findSpec(part, "no_load_current"), "무부하 전류");
    const ratedVoltage = toMetricViewModel(findSpec(part, "rated_voltage"), "정격 전압");
    const gearRatio = toMetricViewModel(findSpec(part, "gear_ratio"), "기어비");

    motorSpecs = {
      stallTorque,
      noLoadSpeed,
      continuousTorqueLimit,
      stallCurrent,
      noLoadCurrent,
      ratedVoltage,
      gearRatio,
    };

    if (ratedVoltage) {
      kindBadge = ratedVoltage.badge;
      kindSource = ratedVoltage.source;
    } else if (namedCurve) {
      kindBadge = namedCurve.curve.badge;
      kindSource = namedCurve.curve.source;
    }

    if (namedCurve) {
      curve = {
        name: "torque_speed",
        title: "토크-속도 곡선",
        subtitle: "축 속도–출력 토크 (전부하 명령)",
        xLabel: "속도",
        yLabel: "토크",
        xUnit: formatActuatorUnit(namedCurve.curve.x_unit),
        yUnit: formatActuatorUnit(namedCurve.curve.y_unit),
        points: namedCurve.curve.points.map((p) => ({ x: p.x, y: p.y })),
        badge: namedCurve.curve.badge,
        source: namedCurve.curve.source,
        editable: part != null,
      };
    }
  } else {
    const namedCurve = part?.curves?.find((c) => c.name === "thrust") ?? null;
    const ratedThrustSpec = findSpec(part, "rated_thrust");
    const isOutOfCatalog = ratedThrustSpec
      ? isThrustOutOfCatalog(ratedThrustSpec.value)
      : false;
    const ratedThrust = toMetricViewModel(
      ratedThrustSpec,
      "선언 노즐당 추력",
      isOutOfCatalog ? OUT_OF_CATALOG_MODIFIER : undefined,
    );
    const propellantFlow = toMetricViewModel(findSpec(part, "propellant_flow"), "추진제 유량");
    const openingResponse = toMetricViewModel(findSpec(part, "opening_response"), "밸브 열림 응답");
    const closingResponse = toMetricViewModel(findSpec(part, "closing_response"), "밸브 닫힘 응답");
    const effectiveExhaustVelocityMS =
      ratedThrust && propellantFlow && propellantFlow.value > 0
        ? ratedThrust.value / propellantFlow.value
        : null;

    thrusterSpecs = {
      ratedThrust,
      propellantFlow,
      openingResponse,
      closingResponse,
      catalogMaxThrustN: THRUSTER_CATALOG_RANGE_N.maxN,
      catalogMaxSource: THRUSTER_CATALOG_RANGE_N.maxCitationSource,
      isOutOfCatalog,
      effectiveExhaustVelocityMS,
    };

    if (ratedThrust) {
      kindBadge = ratedThrust.badge;
      kindSource = ratedThrust.source;
    } else if (namedCurve) {
      kindBadge = namedCurve.curve.badge;
      kindSource = namedCurve.curve.source;
    }

    if (namedCurve) {
      curve = {
        name: "thrust",
        title: "추력 곡선",
        subtitle: "노즐당 · 시간–추력",
        xLabel: "시간",
        yLabel: "추력",
        xUnit: formatActuatorUnit(namedCurve.curve.x_unit),
        yUnit: formatActuatorUnit(namedCurve.curve.y_unit),
        points: namedCurve.curve.points.map((p) => ({ x: p.x, y: p.y })),
        badge: namedCurve.curve.badge,
        source: namedCurve.curve.source,
        editable: part != null,
      };
    }
  }

  const supply = buildSupplyViewModel(actuator, instancesById, partsById);

  const committedRaw: ActuateEntry[] = [];
  for (const entry of input.scheduleEntries ?? []) {
    if (entry.type === "actuate" && entry.actuator === actuator.id) {
      committedRaw.push(entry);
    }
  }
  committedRaw.sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
  const scheduleEntries = committedRaw.map((e) => toScheduleEntryViewModel(e, false));

  const draftRaw: ActuateEntry[] = [];
  for (const entry of input.agentDraft?.entries ?? []) {
    if (entry.type === "actuate" && entry.actuator === actuator.id) {
      draftRaw.push(entry);
    }
  }
  draftRaw.sort((a, b) => a.start - b.start || a.end - b.end || a.id.localeCompare(b.id));
  const draftEntries = draftRaw.map((e) => toScheduleEntryViewModel(e, true));

  const totalScheduledDurationS = scheduleEntries.reduce((sum, e) => sum + e.duration, 0);

  let scheduledPropellantKg: number | null = null;
  if (
    actuator.kind === "thruster" &&
    thrusterSpecs?.ratedThrust &&
    thrusterSpecs.propellantFlow &&
    curve
  ) {
    let totalKg = 0;
    for (const entry of scheduleEntries) {
      totalKg += estimateIntervalPropellantKg(
        curve.points,
        thrusterSpecs.ratedThrust.value,
        thrusterSpecs.propellantFlow.value,
        entry.duration,
        entry.command,
      );
    }
    scheduledPropellantKg = totalKg;
  }

  return {
    id: actuator.id,
    displayName: actuator.id,
    kind: actuator.kind,
    kindLabel: ACTUATOR_KIND_LABELS[actuator.kind],
    kindBadge,
    kindSource,
    attachment,
    motorSpecs,
    thrusterSpecs,
    curve,
    supply,
    scheduleEntries,
    draftEntries,
    hasDraftSchedule: draftEntries.length > 0,
    totalScheduledDurationS,
    scheduledPropellantKg,
    modelNote: actuator.kind === "motor" ? MOTOR_MODEL_NOTE : THRUSTER_MODEL_NOTE,
  };
}

/**
 * Convenience helper resolving `actuatorId` directly out of a core `Project`.
 */
export function buildActuatorViewModelFromProject(
  project: Project,
  actuatorId: string,
  agentDraft?: AgentScheduleDraft | null,
): ActuatorViewModel | null {
  const actuator = project.design?.actuators?.find((a) => a.id === actuatorId);
  if (!actuator) return null;
  return buildActuatorViewModel({
    actuator,
    instances: project.design?.instances,
    parts: project.design?.parts,
    joints: project.design?.joints,
    scheduleEntries: project.design?.schedule?.entries,
    agentDraft,
  });
}

// ---------------------------------------------------------------------------
// Validators (strictly mirroring kinetra_core.designspec & partdef rules)
// ---------------------------------------------------------------------------

/**
 * Validate a control schedule interval `[start, end)` [s] and command value against
 * `kinetra_core.designspec.ActuateEntry` and per-actuator non-overlap rules.
 *
 * @param startText Raw text for interval start [s].
 * @param endText Raw text for interval end [s].
 * @param commandText Raw text for command (either fraction or percentage when `inputMode === "percent"`).
 * @param actuatorKind `"motor"` allows `[-1, 1]`; `"thruster"` restricts to `[0, 1]`.
 * @param existingEntries Other schedule entries on the same actuator (overlap check).
 * @param editingEntryId Entry id being replaced (excluded from overlap check).
 * @param inputMode `"fraction"` (default) or `"percent"` (`-100..100` / `0..100`).
 */
export function validateScheduleEntryInput(
  startText: string,
  endText: string,
  commandText: string,
  actuatorKind: ActuatorKind,
  existingEntries: readonly Pick<ActuateEntry, "id" | "start" | "end">[] = [],
  editingEntryId?: string | null,
  inputMode: "fraction" | "percent" = "fraction",
): ScheduleEntryValidationResult {
  const sTrim = startText.trim();
  const eTrim = endText.trim();
  const cTrim = commandText.trim();

  if (sTrim.length === 0 || eTrim.length === 0 || cTrim.length === 0) {
    return {
      valid: false,
      start: null,
      end: null,
      command: null,
      error: "시작 시간, 종료 시간, 명령 값을 모두 입력해야 합니다. 값을 저장하지 않았습니다.",
    };
  }

  const start = Number(sTrim);
  const end = Number(eTrim);
  const rawCommand = Number(cTrim);

  if (!Number.isFinite(start) || !Number.isFinite(end) || !Number.isFinite(rawCommand)) {
    return {
      valid: false,
      start: null,
      end: null,
      command: null,
      error: "유한한 숫자를 입력해야 합니다. 값을 저장하지 않았습니다.",
    };
  }

  if (start < 0) {
    return {
      valid: false,
      start: null,
      end: null,
      command: null,
      error: "시작 시간은 0 s 이상이어야 합니다. 값을 저장하지 않았습니다.",
    };
  }

  if (!(start < end)) {
    return {
      valid: false,
      start: null,
      end: null,
      command: null,
      error: "종료 시간은 시작 시간보다 커야 합니다 (시작 < 종료). 값을 저장하지 않았습니다.",
    };
  }

  const command = inputMode === "percent" ? percentToCommandFraction(rawCommand) : rawCommand;
  const minCmd = actuatorKind === "thruster" ? 0 : -1;
  const maxCmd = 1;

  if (command < minCmd - 1e-12 || command > maxCmd + 1e-12) {
    const rangeLabel =
      actuatorKind === "thruster"
        ? inputMode === "percent"
          ? "0 ~ 100%"
          : "0 ~ 1"
        : inputMode === "percent"
          ? "-100 ~ 100%"
          : "-1 ~ 1";
    return {
      valid: false,
      start: null,
      end: null,
      command: null,
      error: `${ACTUATOR_KIND_LABELS[actuatorKind]} 명령은 ${rangeLabel} 범위여야 합니다. 값을 저장하지 않았습니다.`,
    };
  }

  const clampedCommand = Math.max(minCmd, Math.min(maxCmd, command));

  for (const other of existingEntries) {
    if (editingEntryId != null && other.id === editingEntryId) continue;
    // Half-open intervals [start, end) overlap iff start < other.end && other.start < end
    if (start < other.end && other.start < end) {
      return {
        valid: false,
        start: null,
        end: null,
        command: null,
        error: `기존 구간 [${formatActuatorNumber(other.start, 3)}, ${formatActuatorNumber(other.end, 3)}) s (${other.id})와 겹칩니다. 값을 저장하지 않았습니다.`,
      };
    }
  }

  return {
    valid: true,
    start,
    end,
    command: clampedCommand,
    error: null,
  };
}

/**
 * Validate a user-declared thruster rated thrust input (`unit`: `"N"` or `"kN"`).
 */
export function validateRatedThrustInput(
  rawText: string,
  unit: "N" | "kN" = "N",
): RatedThrustValidationResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      thrustN: null,
      isOutOfCatalog: false,
      error: "추력 값을 입력해야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      valid: false,
      thrustN: null,
      isOutOfCatalog: false,
      error: "추력은 0보다 큰 유한한 수여야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  const thrustN = unit === "kN" ? parsed * KILO_NEWTON_N : parsed;
  return {
    valid: true,
    thrustN,
    isOutOfCatalog: isThrustOutOfCatalog(thrustN),
    error: null,
  };
}

/**
 * Validate edited curve points against `kinetra_core.curve.Curve` and `PartDef._check_motor` /
 * `PartDef._check_thruster` invariants.
 */
export function validateCurvePointsInput(
  rawRows: readonly { readonly xText: string; readonly yText: string }[],
  curveName: "torque_speed" | "thrust",
): CurveEditValidationResult {
  if (rawRows.length < 2) {
    return {
      valid: false,
      points: null,
      error: "곡선은 최소 2개의 점이 필요합니다. 값을 저장하지 않았습니다.",
    };
  }
  const points: CurvePoint[] = [];
  for (let i = 0; i < rawRows.length; i += 1) {
    const row = rawRows[i]!;
    const x = Number(row.xText.trim());
    const y = Number(row.yText.trim());
    if (
      row.xText.trim().length === 0 ||
      row.yText.trim().length === 0 ||
      !Number.isFinite(x) ||
      !Number.isFinite(y)
    ) {
      return {
        valid: false,
        points: null,
        error: `${i + 1}행의 좌표는 유한한 숫자여야 합니다. 값을 저장하지 않았습니다.`,
      };
    }
    points.push({ x, y });
  }

  for (let i = 0; i < points.length - 1; i += 1) {
    if (!(points[i + 1]!.x > points[i]!.x)) {
      return {
        valid: false,
        points: null,
        error: `가로축 값은 엄격히 증가해야 합니다 (${i + 1}행 → ${i + 2}행). 값을 저장하지 않았습니다.`,
      };
    }
  }

  if (curveName === "torque_speed") {
    if (points[0]!.x !== 0) {
      return {
        valid: false,
        points: null,
        error: "토크-속도 곡선은 속도 0 rad/s(정지 토크)에서 시작해야 합니다. 값을 저장하지 않았습니다.",
      };
    }
    if (!(points[0]!.y > 0)) {
      return {
        valid: false,
        points: null,
        error: "정지 토크(속도 0)는 0보다 커야 합니다. 값을 저장하지 않았습니다.",
      };
    }
    if (points[points.length - 1]!.y !== 0) {
      return {
        valid: false,
        points: null,
        error: "토크-속도 곡선은 무부하 속도(토크 0 N·m)로 끝나야 합니다. 값을 저장하지 않았습니다.",
      };
    }
    for (let i = 0; i < points.length - 1; i += 1) {
      if (points[i + 1]!.y > points[i]!.y) {
        return {
          valid: false,
          points: null,
          error: "DC 모터 토크는 속도가 올라갈수록 증가할 수 없습니다. 값을 저장하지 않았습니다.",
        };
      }
    }
  } else {
    if (points[0]!.x !== 0) {
      return {
        valid: false,
        points: null,
        error: "추력 곡선은 시간 0 s에서 시작해야 합니다. 값을 저장하지 않았습니다.",
      };
    }
    if (points.some((p) => p.y < 0)) {
      return {
        valid: false,
        points: null,
        error: "추력은 음수가 될 수 없습니다. 값을 저장하지 않았습니다.",
      };
    }
    if (!(points[points.length - 1]!.y > 0)) {
      return {
        valid: false,
        points: null,
        error: "추력 곡선의 마지막 값(정상 추력)은 0보다 커야 합니다. 값을 저장하지 않았습니다.",
      };
    }
  }

  return {
    valid: true,
    points,
    error: null,
  };
}

/**
 * Validate supply initial fraction (`initial_fill` for tank, `initial_charge` for battery) in `[min, max]`.
 */
export function validateSupplyFractionInput(
  rawText: string,
  min = 0,
  max = 1,
): SupplyFractionValidationResult {
  const trimmed = rawText.trim();
  if (trimmed.length === 0) {
    return {
      valid: false,
      fraction: null,
      error: "초기 비율 값을 입력해야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) {
    return {
      valid: false,
      fraction: null,
      error: `비율은 ${min} ~ ${max} 범위의 유한한 수여야 합니다. 값을 저장하지 않았습니다.`,
    };
  }
  return {
    valid: true,
    fraction: parsed,
    error: null,
  };
}

// ---------------------------------------------------------------------------
// Protocol command factories (`AddControlEntry`, `ReplaceControlEntry`,
// `RemoveControlEntry`, `ReplacePartDef`, `SetParameter`)
// ---------------------------------------------------------------------------

/** Generate a stable, schema-valid schedule entry id that does not collide with `existingIds`. */
export function generateScheduleEntryId(
  actuatorId: string,
  existingIds: ReadonlySet<string>,
): string {
  const rawPrefix = `${actuatorId}-seg`
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "s");
  const prefix = (rawPrefix.length > 0 ? rawPrefix : "seg").slice(0, 52);
  let seq = 1;
  while (existingIds.has(`${prefix}-${seq}`)) {
    seq += 1;
  }
  return `${prefix}-${seq}`;
}

/** Build a protocol `AddControlEntry` command for one actuator interval with V5 `declared` provenance. */
export function createAddScheduleEntryCommand(params: {
  readonly id: string;
  readonly actuatorId: string;
  readonly start: number;
  readonly end: number;
  readonly command: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly sourceRef?: string;
}): AddControlEntry {
  const entry: ActuateEntry = {
    type: "actuate",
    id: params.id,
    actuator: params.actuatorId,
    start: params.start,
    end: params.end,
    command: params.command,
    badge: "declared",
    source: {
      ref:
        params.sourceRef ??
        `제어 스케줄 구간 ${params.id} 사용자 선언 (${params.actuatorId}: [${formatActuatorNumber(params.start, 3)}, ${formatActuatorNumber(params.end, 3)}) s, 명령 ${formatActuatorNumber(params.command, 3)})`,
      declared_by: params.declaredBy,
      declared_at: params.declaredAt,
    },
  };
  return {
    type: "add_control_entry",
    entry,
  };
}

/** Build a protocol `ReplaceControlEntry` command updating an existing interval in place. */
export function createReplaceScheduleEntryCommand(params: {
  readonly id: string;
  readonly actuatorId: string;
  readonly start: number;
  readonly end: number;
  readonly command: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
  readonly sourceRef?: string;
}): ReplaceControlEntry {
  const entry: ActuateEntry = {
    type: "actuate",
    id: params.id,
    actuator: params.actuatorId,
    start: params.start,
    end: params.end,
    command: params.command,
    badge: "declared",
    source: {
      ref:
        params.sourceRef ??
        `제어 스케줄 구간 ${params.id} 수정 사용자 선언 (${params.actuatorId}: [${formatActuatorNumber(params.start, 3)}, ${formatActuatorNumber(params.end, 3)}) s, 명령 ${formatActuatorNumber(params.command, 3)})`,
      declared_by: params.declaredBy,
      declared_at: params.declaredAt,
    },
  };
  return {
    type: "replace_control_entry",
    entry,
  };
}

/** Build a protocol `RemoveControlEntry` command removing one schedule entry by id. */
export function createRemoveScheduleEntryCommand(entryId: string): RemoveControlEntry {
  return {
    type: "remove_control_entry",
    id: entryId,
  };
}

/**
 * Build protocol commands to accept an agent's draft schedule for one actuator.
 * Removes existing committed entries on the actuator first (so intermediate batch states never
 * overlap, matching `kinetra_core.commands.CommandBatch`), then adds each accepted entry with
 * V5 `declared` provenance recording user acceptance.
 */
export function createAcceptDraftScheduleCommands(params: {
  readonly actuatorId: string;
  readonly existingEntries: readonly Pick<ActuateEntry, "id">[];
  readonly acceptedDraftEntries: readonly {
    readonly id: string;
    readonly start: number;
    readonly end: number;
    readonly command: number;
  }[];
  readonly declaredBy: string;
  readonly declaredAt: string;
}): readonly EditCommand[] {
  const cmds: EditCommand[] = [];
  for (const existing of params.existingEntries) {
    cmds.push(createRemoveScheduleEntryCommand(existing.id));
  }
  const usedIds = new Set<string>();
  const sorted = [...params.acceptedDraftEntries].sort((a, b) => a.start - b.start);
  for (const draft of sorted) {
    const id =
      SCHEDULE_ID_PATTERN.test(draft.id) && !usedIds.has(draft.id)
        ? draft.id
        : generateScheduleEntryId(params.actuatorId, usedIds);
    usedIds.add(id);
    cmds.push(
      createAddScheduleEntryCommand({
        id,
        actuatorId: params.actuatorId,
        start: draft.start,
        end: draft.end,
        command: draft.command,
        declaredBy: params.declaredBy,
        declaredAt: params.declaredAt,
        sourceRef: `에이전트 초안 수락 · 사용자 선언 (${params.actuatorId}: [${formatActuatorNumber(draft.start, 3)}, ${formatActuatorNumber(draft.end, 3)}) s, 명령 ${formatActuatorNumber(draft.command, 3)})`,
      }),
    );
  }
  return cmds;
}

/**
 * Build a protocol `ReplacePartDef` command updating a thruster part's declared `rated_thrust` [N],
 * scaling its `thrust` curve to end at `nextThrustN` (and scaling `propellant_flow` at constant
 * effective exhaust velocity to keep `PartDef._check_thruster` invariants satisfied).
 */
export function createSetThrusterRatedThrustCommand(params: {
  readonly part: PartDef;
  readonly nextThrustN: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
}): ReplacePartDef {
  const nextPart = structuredClone(params.part);
  const prevRated =
    nextPart.specs?.find((s) => s.name === "rated_thrust")?.value ?? params.nextThrustN;
  const scale = prevRated > 0 ? params.nextThrustN / prevRated : 1;
  const outOfCatalog = isThrustOutOfCatalog(params.nextThrustN);
  const thrustDisplay = formatThrustDisplay(params.nextThrustN);
  const source: Source = {
    ref: `추력기 ${nextPart.id} 선언 노즐당 추력 ${thrustDisplay.valueText} ${thrustDisplay.unit}${outOfCatalog ? " (카탈로그 밖 · 사용자 선언)" : " (사용자 선언)"}`,
    declared_by: params.declaredBy,
    declared_at: params.declaredAt,
  };

  const specs = [...(nextPart.specs ?? [])];
  let updatedRated = false;
  for (let i = 0; i < specs.length; i += 1) {
    const spec = specs[i]!;
    if (spec.name === "rated_thrust") {
      specs[i] = {
        ...spec,
        value: params.nextThrustN,
        unit: "N",
        badge: "declared",
        source,
      };
      updatedRated = true;
    } else if (spec.name === "propellant_flow") {
      specs[i] = {
        ...spec,
        value: spec.value * scale,
        unit: "kg/s",
        badge: "declared",
        source: {
          ...source,
          ref: `추력기 ${nextPart.id} 추진제 유량 (기존 유효 배기속도 기준 추력 비례 선언)`,
        },
      };
    }
  }
  if (!updatedRated) {
    specs.push({
      name: "rated_thrust",
      value: params.nextThrustN,
      unit: "N",
      badge: "declared",
      source,
    });
  }
  nextPart.specs = specs;

  const curves = [...(nextPart.curves ?? [])];
  const thrustIdx = curves.findIndex((c) => c.name === "thrust");
  if (thrustIdx >= 0) {
    const prevCurve = curves[thrustIdx]!.curve;
    const nextPoints = prevCurve.points.map((pt, idx) =>
      idx === prevCurve.points.length - 1
        ? { x: pt.x, y: params.nextThrustN }
        : { x: pt.x, y: pt.y * scale },
    );
    curves[thrustIdx] = {
      name: "thrust",
      curve: {
        ...prevCurve,
        badge: "declared",
        source,
        points: nextPoints,
      },
    };
  }
  nextPart.curves = curves;

  return {
    type: "replace_part_def",
    part: nextPart,
  };
}

/**
 * Build a protocol `ReplacePartDef` command updating the actuator part's curve (`torque_speed`
 * or `thrust`) and syncing dependent specs (`stall_torque`, `no_load_speed`, `rated_thrust`,
 * `opening_response`) so `kinetra_core.PartDef` validation always succeeds.
 */
export function createUpdateActuatorCurveCommand(params: {
  readonly part: PartDef;
  readonly curveName: "torque_speed" | "thrust";
  readonly points: readonly CurvePoint[];
  readonly declaredBy: string;
  readonly declaredAt: string;
}): ReplacePartDef {
  const nextPart = structuredClone(params.part);
  const source: Source = {
    ref: `부품 ${nextPart.id} ${params.curveName === "torque_speed" ? "토크-속도" : "추력"} 곡선 사용자 선언 (${params.points.length}개 점)`,
    declared_by: params.declaredBy,
    declared_at: params.declaredAt,
  };

  const curves = [...(nextPart.curves ?? [])];
  const idx = curves.findIndex((c) => c.name === params.curveName);
  const xUnit = params.curveName === "torque_speed" ? "rad/s" : "s";
  const yUnit = params.curveName === "torque_speed" ? "N*m" : "N";
  const nextNamed: NamedCurve = {
    name: params.curveName,
    curve: {
      badge: "declared",
      source,
      x_unit: xUnit,
      y_unit: yUnit,
      points: params.points.map((p) => ({ x: p.x, y: p.y })),
    },
  };
  if (idx >= 0) {
    curves[idx] = nextNamed;
  } else {
    curves.push(nextNamed);
  }
  nextPart.curves = curves;

  const specs = [...(nextPart.specs ?? [])];
  if (params.curveName === "torque_speed" && params.points.length >= 2) {
    const stallTorqueVal = params.points[0]!.y;
    const noLoadSpeedVal = params.points[params.points.length - 1]!.x;
    for (let i = 0; i < specs.length; i += 1) {
      const s = specs[i]!;
      if (s.name === "stall_torque") {
        specs[i] = { ...s, value: stallTorqueVal, badge: "declared", source };
      } else if (s.name === "no_load_speed") {
        specs[i] = { ...s, value: noLoadSpeedVal, badge: "declared", source };
      }
    }
  } else if (params.curveName === "thrust" && params.points.length >= 2) {
    const ratedVal = params.points[params.points.length - 1]!.y;
    const risePoint = params.points.find(
      (p) => Math.abs(p.y - ratedVal) <= 1e-9 * Math.abs(ratedVal),
    );
    const riseTime = risePoint?.x ?? 0;
    const filteredSpecs: SpecDef[] = [];
    for (const s of specs) {
      if (s.name === "rated_thrust") {
        filteredSpecs.push({ ...s, value: ratedVal, unit: "N", badge: "declared", source });
      } else if (s.name === "opening_response") {
        // Core requires opening_response > 0 and equal to first point reaching rated thrust.
        if (riseTime > 0) {
          filteredSpecs.push({ ...s, value: riseTime, unit: "s", badge: "declared", source });
        }
      } else {
        filteredSpecs.push(s);
      }
    }
    nextPart.specs = filteredSpecs;
    return {
      type: "replace_part_def",
      part: nextPart,
    };
  }
  nextPart.specs = specs;

  return {
    type: "replace_part_def",
    part: nextPart,
  };
}

/**
 * Build a protocol `SetParameter` command updating a supply instance's `initial_fill` (tank) or
 * `initial_charge` (battery) with V5 `declared` provenance.
 */
export function createSetSupplyFractionCommand(params: {
  readonly supplyInstanceId: string;
  readonly paramName: "initial_fill" | "initial_charge";
  readonly fraction: number;
  readonly declaredBy: string;
  readonly declaredAt: string;
}): SetParameter {
  return {
    type: "set_parameter",
    instance: params.supplyInstanceId,
    parameter: {
      name: params.paramName,
      value: params.fraction,
      unit: "1",
      badge: "declared" satisfies Badge,
      source: {
        ref: `공급원 ${params.supplyInstanceId} ${params.paramName === "initial_fill" ? "초기 추진제 충전 비율" : "초기 배터리 충전률"} 사용자 선언 (${formatActuatorNumber(params.fraction, 3)})`,
        declared_by: params.declaredBy,
        declared_at: params.declaredAt,
      },
    },
  };
}
