/**
 * Joint inspector domain contract, view-model builder & command factories (`B-06c`, issue #117).
 *
 * Implements the data contract between core `Joint` / `Actuator` / `PartDef` / `Instance`
 * (`kinetra_core.designspec`, `kinetra_core.commands.ReplaceJoint`) and the SC-02 S3
 * `JointInspector` panel UI.
 *
 * Core invariants (V1, V5, SC-02 §0 & S3, `studio-plan.md` 4.4 & 4.6, `joints-actuators.md`):
 * - Every displayed number carries an explicit SI unit (`rad` or `°` for hinge, `m` for slider,
 *   `N` for break threshold, `N·m` / `rad/s` / `V` for motor actuator specs) and a V5 provenance
 *   badge (`sim`, `cite`, `default`, `declared`, `estimate`).
 * - Break threshold ALWAYS surfaces the explicit `"단순화 모델"` label and honesty disclaimer
 *   ("결합부 임계값입니다. 정밀 해석이 아닙니다.") — never described as FEM or exact stress analysis.
 * - Joint limits follow `kinetra_core.designspec.JointLimits`:
 *   - Hinge limits are stored in SI `rad` (UI optionally edits/views in degrees `°` or `rad`),
 *     slider limits are stored in SI `m`, and fixed joints cannot carry limits or an axis.
 *   - `lower < upper` and `lower <= 0 <= upper` (saved pose is coordinate 0).
 * - Joint axis is a unit vector in the `a` snap-point frame (default `+Z = (0, 0, 1)` when `axis == null`),
 *   validated to `|‖v‖ - 1| <= 1e-6` or normalized on commit while rejecting zero vectors.
 * - Actuator torque/speed limits (motor `stall_torque`, `no_load_speed`, `continuous_torque_limit`,
 *   `rated_voltage`, and `torque_speed` curve endpoints) are read verbatim from the driving part's
 *   `PartDef.specs` / `PartDef.curves` with original V5 provenance — never fabricated client-side.
 * - Every edit emits a protocol `ReplaceJoint` command (`type: "replace_joint"`) carrying `declared`
 *   provenance (`declared_by`, `declared_at`, `ref`) on modified quantities, preserving untouched
 *   fields and their original provenance.
 */

import type {
  Actuator,
  BreakThreshold,
  Curve,
  Instance,
  Joint,
  JointAxis,
  JointKind,
  JointLimits,
  PartDef,
  Project,
  Quantity,
  ReplaceJoint,
  Source,
} from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import { FORBIDDEN_INSPECTOR_TERMS, formatRigidNumber } from "./contract.ts";

/** Axis unit-length tolerance matching `kinetra_core.conventions.AXIS_NORM_TOLERANCE`. */
export const JOINT_AXIS_NORM_TOLERANCE = 1e-6;

/** Default joint axis when `joint.axis == null`: +Z of `a` snap frame (`DEFAULT_JOINT_AXIS`). */
export const DEFAULT_JOINT_AXIS_VECTOR: readonly [number, number, number] = [0, 0, 1];

/** Mandatory simplified-model label for joint break thresholds (B-06c DoD, X-04a, plan 4.6). */
export const BREAK_THRESHOLD_MODEL_LABEL = "단순화 모델";

/** Mandatory honesty disclaimer for joint break thresholds (SC-02 S3, plan 4.6). */
export const BREAK_THRESHOLD_DISCLAIMER =
  "결합부 임계값입니다. 정밀 해석(FEM)이 아닙니다.";

/** Frame reference label for joint axis (SC-02 S3 & rev 2). */
export const JOINT_AXIS_FRAME_PREFIX = "부모 바디 좌표계 기준";

/** Display unit for hinge joint limits (`deg` = `°` per SC-02 S3, or SI `rad`). */
export type AngleDisplayUnit = "deg" | "rad";

/** Supported joint kinds in core `JointKind` (`kinetra_core.designspec.JointKind`). */
export const JOINT_KIND_OPTIONS: ReadonlyArray<{
  readonly kind: JointKind;
  readonly label: string;
  readonly dofSummary: string;
}> = [
  { kind: "hinge", label: "힌지", dofSummary: "회전 1 자유도" },
  { kind: "slider", label: "슬라이더", dofSummary: "병진 1 자유도" },
  { kind: "fixed", label: "고정", dofSummary: "0 자유도" },
];

export const JOINT_KIND_LABELS: Readonly<Record<JointKind, string>> = {
  hinge: "힌지",
  slider: "슬라이더",
  fixed: "고정",
};

/** Re-export forbidden honesty terms so joint tests & UI share the same V1 guard. */
export const FORBIDDEN_JOINT_INSPECTOR_TERMS = [
  ...FORBIDDEN_INSPECTOR_TERMS,
  "정밀 FEM",
  "유한요소 검증",
] as const;

/** Provenance metadata surfaced when clicking any ValueBadge in the joint inspector (V5). */
export interface JointValueEvidence {
  readonly fieldKey:
    | "kind"
    | "axis"
    | "limits"
    | "limit_lower"
    | "limit_upper"
    | "break_threshold"
    | `actuator:${string}:stall_torque`
    | `actuator:${string}:no_load_speed`
    | `actuator:${string}:continuous_torque_limit`
    | `actuator:${string}:rated_voltage`
    | `actuator:${string}:torque_speed`;
  readonly fieldLabel: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly modelNote?: string | null;
  readonly canClear?: boolean;
}

/** Normalized axis view model (`Joint.axis`, or implicit `+Z` default for hinge/slider). */
export interface JointAxisViewModel {
  readonly applicable: boolean;
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly isDefault: boolean;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly frameLabel: string;
  readonly unitLabel: "–";
}

/** Normalized travel-limits view model (`Joint.limits`). */
export interface JointLimitsViewModel {
  readonly applicable: boolean;
  readonly enabled: boolean;
  readonly storageUnit: "rad" | "m" | null;
  readonly lowerValue: number | null;
  readonly upperValue: number | null;
  readonly lowerBadge: ValueBadgeKind;
  readonly lowerSource: Source;
  readonly upperBadge: ValueBadgeKind;
  readonly upperSource: Source;
  /** Summary badge shown on the collapsed limits row (`declared` > `estimate` > `cite` > `default` > `sim`). */
  readonly summaryBadge: ValueBadgeKind;
  readonly summarySource: Source;
}

/** Normalized break-threshold view model (`Joint.break_threshold`). */
export interface JointBreakThresholdViewModel {
  readonly enabled: boolean;
  readonly valueN: number | null;
  readonly unit: "N";
  readonly badge: ValueBadgeKind;
  readonly source: Source;
  readonly modelLabel: typeof BREAK_THRESHOLD_MODEL_LABEL;
  readonly disclaimer: typeof BREAK_THRESHOLD_DISCLAIMER;
}

/** Connected rigid body summary (`a` = parent, `b` = child). */
export interface JointBodyEndpointViewModel {
  readonly role: "parent" | "child";
  readonly roleLabel: "부모 바디" | "자식 바디";
  readonly instanceId: string;
  readonly snapPoint: string;
  readonly partId: string | null;
  readonly partName: string;
}

/** Scalar metric from an attached actuator's `PartDef` specs/curves with V5 provenance. */
export interface ActuatorMetricViewModel {
  readonly value: number;
  readonly unit: string;
  readonly badge: ValueBadgeKind;
  readonly source: Source;
}

/** Motor actuator torque/speed limits bound to this joint (`X-01b`, `B-03b`). */
export interface JointActuatorLimitsViewModel {
  readonly actuatorId: string;
  readonly kind: Actuator["kind"];
  readonly instanceId: string;
  readonly partId: string | null;
  readonly partName: string;
  readonly supplyInstanceId: string | null;
  readonly stallTorque: ActuatorMetricViewModel | null;
  readonly noLoadSpeed: ActuatorMetricViewModel | null;
  readonly continuousTorqueLimit: ActuatorMetricViewModel | null;
  readonly ratedVoltage: ActuatorMetricViewModel | null;
  readonly torqueSpeedCurve: {
    readonly curve: Curve;
    readonly badge: ValueBadgeKind;
    readonly source: Source;
    readonly pointCount: number;
  } | null;
  readonly isCompatibleWithJointKind: boolean;
  readonly compatibilityNote: string | null;
}

/** Complete normalized view model for one joint in `JointInspector`. */
export interface JointViewModel {
  readonly id: string;
  readonly displayName: string;
  readonly kind: JointKind;
  readonly kindLabel: string;
  readonly dofSummary: string;
  readonly kindBadge: ValueBadgeKind;
  readonly kindSource: Source;
  readonly parent: JointBodyEndpointViewModel;
  readonly child: JointBodyEndpointViewModel;
  readonly axis: JointAxisViewModel;
  readonly limits: JointLimitsViewModel;
  readonly breakThreshold: JointBreakThresholdViewModel;
  readonly actuators: readonly JointActuatorLimitsViewModel[];
  /** True when any motor actuator drives this joint (blocks switching kind to `fixed` per core validator). */
  readonly hasMotorActuator: boolean;
  /** True when either endpoint is a `separator` part (core requires fixed joint on separators). */
  readonly hasSeparatorEndpoint: boolean;
}

/** Input bundle for `buildJointViewModel`. */
export interface BuildJointViewModelInput {
  readonly joint: Joint;
  readonly instances?: readonly Instance[];
  readonly parts?: readonly PartDef[];
  readonly actuators?: readonly Actuator[];
}

/** Validation result for joint limit pair edits. */
export interface JointLimitsValidationResult {
  readonly valid: boolean;
  readonly lowerSi: number | null;
  readonly upperSi: number | null;
  readonly error: string | null;
}

/** Validation result for joint break-threshold edits [N]. */
export interface BreakThresholdValidationResult {
  readonly valid: boolean;
  readonly valueN: number | null;
  readonly error: string | null;
}

/** Validation result for joint axis vector edits. */
export interface JointAxisValidationResult {
  readonly valid: boolean;
  readonly x: number | null;
  readonly y: number | null;
  readonly z: number | null;
  readonly normalized: boolean;
  readonly error: string | null;
}

/** Validation result for changing joint kind. */
export interface JointKindChangeValidationResult {
  readonly valid: boolean;
  readonly error: string | null;
}

const DEG_PER_RAD = 180 / Math.PI;
const RAD_PER_DEG = Math.PI / 180;

export function radToDeg(rad: number): number {
  return rad * DEG_PER_RAD;
}

export function degToRad(deg: number): number {
  return deg * RAD_PER_DEG;
}

/** Format a joint numeric value cleanly without `-0` or floating-point noise. */
export function formatJointNumber(value: number, maxFractionDigits = 4): string {
  return formatRigidNumber(value, maxFractionDigits);
}

/** Format a joint limit value for display in the requested angle unit (hinge) or `m` (slider). */
export function formatJointLimitValue(
  valueSi: number,
  storageUnit: "rad" | "m",
  angleUnit: AngleDisplayUnit,
): string {
  if (storageUnit === "rad" && angleUnit === "deg") {
    return formatJointNumber(radToDeg(valueSi), 2);
  }
  return formatJointNumber(valueSi, 4);
}

/** Display unit symbol for joint limits. */
export function jointLimitDisplayUnit(
  storageUnit: "rad" | "m" | null,
  angleUnit: AngleDisplayUnit,
): string {
  if (storageUnit === "rad") return angleUnit === "deg" ? "°" : "rad";
  if (storageUnit === "m") return "m";
  return "–";
}

/** Format a compact range string (e.g. `-90 ~ 90` or `무제한`). */
export function formatJointLimitsRange(
  limits: JointLimitsViewModel,
  angleUnit: AngleDisplayUnit,
): string {
  if (!limits.applicable) return "해당 없음";
  if (!limits.enabled || limits.lowerValue === null || limits.upperValue === null || !limits.storageUnit) {
    return "무제한";
  }
  const lo = formatJointLimitValue(limits.lowerValue, limits.storageUnit, angleUnit);
  const hi = formatJointLimitValue(limits.upperValue, limits.storageUnit, angleUnit);
  return `${lo} ~ ${hi}`;
}

/** Format angular speed in SI `rad/s` with optional RPM parenthetical for readability. */
export function formatAngularSpeedRadPerS(radPerS: number): string {
  return formatJointNumber(radPerS, 2);
}

function defaultAxisSource(joint: Joint): Source {
  return {
    ref: `Kinetra 기본 관절 축 (+Z, ${joint.a.instance}/${joint.a.snap_point} 스냅 좌표계, designspec DEFAULT_JOINT_AXIS)`,
  };
}

function defaultUnlimitedLimitsSource(joint: Joint): Source {
  return {
    ref:
      joint.kind === "fixed"
        ? "고정 관절은 자유도가 없어 이동 한계를 두지 않습니다 (kinetra_core.designspec.Joint)."
        : "한계 미설정(무제한 이동/회전) — kinetra_core.designspec.Joint 기본값.",
  };
}

function defaultUnbreakableSource(): Source {
  return {
    ref: "파단 임계 미설정(파단하지 않음) — kinetra_core.designspec.Joint 기본값 (단순화 모델).",
  };
}

function defaultKindSource(joint: Joint): Source {
  return {
    ref: `관절 ${joint.id} 종류(${JOINT_KIND_LABELS[joint.kind]}) — DesignSpec.joints 정의`,
  };
}

function pickSummaryBadge(a: ValueBadgeKind, b: ValueBadgeKind): ValueBadgeKind {
  const rank: Readonly<Record<ValueBadgeKind, number>> = {
    declared: 5,
    estimate: 4,
    cite: 3,
    default: 2,
    sim: 1,
  };
  return rank[a] >= rank[b] ? a : b;
}

function resolveEndpoint(
  role: "parent" | "child",
  ref: Joint["a"],
  instances: readonly Instance[],
  parts: readonly PartDef[],
): JointBodyEndpointViewModel {
  const inst = instances.find((item) => item.id === ref.instance) ?? null;
  const part = inst ? parts.find((p) => p.id === inst.part) ?? null : null;
  return {
    role,
    roleLabel: role === "parent" ? "부모 바디" : "자식 바디",
    instanceId: ref.instance,
    snapPoint: ref.snap_point,
    partId: inst?.part ?? null,
    partName: part?.name ?? inst?.part ?? ref.instance,
  };
}

function extractActuatorLimits(
  actuator: Actuator,
  joint: Joint,
  instances: readonly Instance[],
  parts: readonly PartDef[],
): JointActuatorLimitsViewModel {
  const inst = instances.find((i) => i.id === actuator.instance) ?? null;
  const part = inst ? parts.find((p) => p.id === inst.part) ?? null : null;

  const findSpec = (name: string): ActuatorMetricViewModel | null => {
    const spec = part?.specs?.find((s) => s.name === name);
    if (!spec) return null;
    const displayUnit = spec.unit === "N*m" ? "N·m" : spec.unit;
    return {
      value: spec.value,
      unit: displayUnit,
      badge: spec.badge,
      source: spec.source,
    };
  };

  const namedCurve = part?.curves?.find((c) => c.name === "torque_speed") ?? null;
  const curve = namedCurve?.curve ?? null;

  // Prefer explicit datasheet specs; fall back to the authoritative `torque_speed` curve endpoints
  // (matching `kinetra_engine.parts.curves.motor_characteristics`: points[0].y = stall_torque, points[-1].x = no_load_speed).
  const firstPoint = curve && curve.points.length > 0 ? curve.points[0] : undefined;
  const lastPoint = curve && curve.points.length > 0 ? curve.points[curve.points.length - 1] : undefined;

  const stallTorque: ActuatorMetricViewModel | null =
    findSpec("stall_torque") ??
    (curve && firstPoint
      ? {
          value: firstPoint.y,
          unit: curve.y_unit === "N*m" ? "N·m" : curve.y_unit,
          badge: curve.badge,
          source: curve.source,
        }
      : null);

  const noLoadSpeed: ActuatorMetricViewModel | null =
    findSpec("no_load_speed") ??
    (curve && lastPoint
      ? {
          value: lastPoint.x,
          unit: curve.x_unit,
          badge: curve.badge,
          source: curve.source,
        }
      : null);

  const continuousTorqueLimit = findSpec("continuous_torque_limit");
  const ratedVoltage = findSpec("rated_voltage");

  let isCompatibleWithJointKind = true;
  let compatibilityNote: string | null = null;
  if (actuator.kind === "motor") {
    if (joint.kind === "fixed") {
      isCompatibleWithJointKind = false;
      compatibilityNote = "고정 관절은 모터로 구동할 수 없습니다.";
    } else if (joint.kind === "slider") {
      isCompatibleWithJointKind = false;
      compatibilityNote = "모터 토크-속도 곡선(N·m 대 rad/s)은 힌지 관절만 구동할 수 있습니다.";
    }
  }

  return {
    actuatorId: actuator.id,
    kind: actuator.kind,
    instanceId: actuator.instance,
    partId: inst?.part ?? null,
    partName: part?.name ?? inst?.part ?? actuator.instance,
    supplyInstanceId: actuator.supply ?? null,
    stallTorque,
    noLoadSpeed,
    continuousTorqueLimit,
    ratedVoltage,
    torqueSpeedCurve: curve
      ? {
          curve,
          badge: curve.badge,
          source: curve.source,
          pointCount: curve.points.length,
        }
      : null,
    isCompatibleWithJointKind,
    compatibilityNote,
  };
}

/**
 * Build the normalized `JointViewModel` from a `Joint` and its surrounding project entities.
 */
export function buildJointViewModel(input: BuildJointViewModelInput): JointViewModel {
  const { joint, instances = [], parts = [], actuators = [] } = input;

  const parent = resolveEndpoint("parent", joint.a, instances, parts);
  const child = resolveEndpoint("child", joint.b, instances, parts);

  const kindMeta = JOINT_KIND_OPTIONS.find((o) => o.kind === joint.kind) ?? JOINT_KIND_OPTIONS[0]!;
  const isFixed = joint.kind === "fixed";

  const axisApplicable = !isFixed;
  const rawAxis = joint.axis ?? null;
  const axis: JointAxisViewModel = {
    applicable: axisApplicable,
    x: rawAxis ? rawAxis.x : DEFAULT_JOINT_AXIS_VECTOR[0],
    y: rawAxis ? rawAxis.y : DEFAULT_JOINT_AXIS_VECTOR[1],
    z: rawAxis ? rawAxis.z : DEFAULT_JOINT_AXIS_VECTOR[2],
    isDefault: rawAxis === null,
    badge: rawAxis ? rawAxis.badge : "default",
    source: rawAxis ? rawAxis.source : defaultAxisSource(joint),
    frameLabel: `${JOINT_AXIS_FRAME_PREFIX} · ${parent.partName} (${parent.snapPoint})`,
    unitLabel: "–",
  };

  const storageUnit: "rad" | "m" | null =
    joint.kind === "hinge" ? "rad" : joint.kind === "slider" ? "m" : null;
  const rawLimits = !isFixed ? (joint.limits ?? null) : null;
  const fallbackLimitSource = defaultUnlimitedLimitsSource(joint);
  const limits: JointLimitsViewModel = rawLimits
    ? {
        applicable: !isFixed,
        enabled: true,
        storageUnit,
        lowerValue: rawLimits.lower.value,
        upperValue: rawLimits.upper.value,
        lowerBadge: rawLimits.lower.badge,
        lowerSource: rawLimits.lower.source,
        upperBadge: rawLimits.upper.badge,
        upperSource: rawLimits.upper.source,
        summaryBadge: pickSummaryBadge(rawLimits.lower.badge, rawLimits.upper.badge),
        summarySource:
          pickSummaryBadge(rawLimits.lower.badge, rawLimits.upper.badge) === rawLimits.lower.badge
            ? rawLimits.lower.source
            : rawLimits.upper.source,
      }
    : {
        applicable: !isFixed,
        enabled: false,
        storageUnit,
        lowerValue: null,
        upperValue: null,
        lowerBadge: "default",
        lowerSource: fallbackLimitSource,
        upperBadge: "default",
        upperSource: fallbackLimitSource,
        summaryBadge: "default",
        summarySource: fallbackLimitSource,
      };

  const rawBreak = joint.break_threshold ?? null;
  const breakThreshold: JointBreakThresholdViewModel = rawBreak
    ? {
        enabled: true,
        valueN: rawBreak.value,
        unit: "N",
        badge: rawBreak.badge,
        source: rawBreak.source,
        modelLabel: BREAK_THRESHOLD_MODEL_LABEL,
        disclaimer: BREAK_THRESHOLD_DISCLAIMER,
      }
    : {
        enabled: false,
        valueN: null,
        unit: "N",
        badge: "default",
        source: defaultUnbreakableSource(),
        modelLabel: BREAK_THRESHOLD_MODEL_LABEL,
        disclaimer: BREAK_THRESHOLD_DISCLAIMER,
      };

  const boundActuators = actuators
    .filter((a) => a.joint === joint.id)
    .map((a) => extractActuatorLimits(a, joint, instances, parts));

  const parentPart = parent.partId ? parts.find((p) => p.id === parent.partId) ?? null : null;
  const childPart = child.partId ? parts.find((p) => p.id === child.partId) ?? null : null;
  const hasSeparatorEndpoint =
    parentPart?.role === "separator" || childPart?.role === "separator";

  return {
    id: joint.id,
    displayName: joint.id,
    kind: joint.kind,
    kindLabel: kindMeta.label,
    dofSummary: kindMeta.dofSummary,
    kindBadge: "default",
    kindSource: defaultKindSource(joint),
    parent,
    child,
    axis,
    limits,
    breakThreshold,
    actuators: boundActuators,
    hasMotorActuator: boundActuators.some((a) => a.kind === "motor"),
    hasSeparatorEndpoint,
  };
}

/**
 * Look up a joint and its related instances, part definitions, and actuators from a `Project`.
 */
export function buildJointViewModelFromProject(
  project: Project,
  jointId: string,
): JointViewModel | null {
  const design = project.design;
  if (!design) return null;
  const joint = design.joints?.find((j) => j.id === jointId);
  if (!joint) return null;
  return buildJointViewModel({
    joint,
    instances: design.instances ?? [],
    parts: design.parts ?? [],
    actuators: design.actuators ?? [],
  });
}

/**
 * Validate a joint kind transition against core `DesignSpec` invariants.
 */
export function validateJointKindChange(
  nextKind: JointKind,
  context: {
    readonly hasMotorActuator: boolean;
    readonly hasSeparatorEndpoint: boolean;
  },
): JointKindChangeValidationResult {
  if (context.hasSeparatorEndpoint && nextKind !== "fixed") {
    return {
      valid: false,
      error: "분리기 부품에 연결된 관절은 고정(fixed)만 허용됩니다. 값을 저장하지 않았습니다.",
    };
  }
  if (context.hasMotorActuator && nextKind === "fixed") {
    return {
      valid: false,
      error: "모터 액추에이터가 연결된 관절은 고정(fixed)으로 바꿀 수 없습니다. 값을 저장하지 않았습니다.",
    };
  }
  return { valid: true, error: null };
}

/**
 * Validate joint axis components `(x, y, z)` and normalize to unit length.
 * Rejects non-finite values and the zero vector (`‖v‖ < 1e-12`).
 */
export function validateJointAxisInput(
  rawX: string,
  rawY: string,
  rawZ: string,
): JointAxisValidationResult {
  const tx = rawX.trim();
  const ty = rawY.trim();
  const tz = rawZ.trim();
  if (tx === "" || ty === "" || tz === "") {
    return {
      valid: false,
      x: null,
      y: null,
      z: null,
      normalized: false,
      error: "축 벡터 x, y, z 값을 모두 입력하세요. 값을 저장하지 않았습니다.",
    };
  }
  const x = Number(tx);
  const y = Number(ty);
  const z = Number(tz);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) {
    return {
      valid: false,
      x: null,
      y: null,
      z: null,
      normalized: false,
      error: "축 성분은 유한한 수여야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  const norm = Math.hypot(x, y, z);
  if (!Number.isFinite(norm) || norm < 1e-12) {
    return {
      valid: false,
      x: null,
      y: null,
      z: null,
      normalized: false,
      error: "축 벡터 길이는 0일 수 없습니다. 값을 저장하지 않았습니다.",
    };
  }
  const needsNormalization = Math.abs(norm - 1) > JOINT_AXIS_NORM_TOLERANCE;
  const ux = needsNormalization ? x / norm : x;
  const uy = needsNormalization ? y / norm : y;
  const uz = needsNormalization ? z / norm : z;
  return {
    valid: true,
    x: ux,
    y: uy,
    z: uz,
    normalized: needsNormalization,
    error: null,
  };
}

/**
 * Validate lower & upper joint travel limits against `kinetra_core.designspec.JointLimits`:
 * - both must be finite numbers
 * - `lower < upper`
 * - `lower <= 0 <= upper` (saved pose is coordinate 0)
 */
export function validateJointLimitsInput(
  rawLower: string,
  rawUpper: string,
  kind: JointKind,
  angleUnit: AngleDisplayUnit,
): JointLimitsValidationResult {
  if (kind === "fixed") {
    return {
      valid: false,
      lowerSi: null,
      upperSi: null,
      error: "고정 관절에는 한계를 설정할 수 없습니다. 값을 저장하지 않았습니다.",
    };
  }
  const tLower = rawLower.trim();
  const tUpper = rawUpper.trim();
  if (tLower === "" || tUpper === "") {
    return {
      valid: false,
      lowerSi: null,
      upperSi: null,
      error: "최소·최대 한계 값을 모두 입력하세요. 값을 저장하지 않았습니다.",
    };
  }
  const parsedLower = Number(tLower);
  const parsedUpper = Number(tUpper);
  if (!Number.isFinite(parsedLower) || !Number.isFinite(parsedUpper)) {
    return {
      valid: false,
      lowerSi: null,
      upperSi: null,
      error: "한계 값은 유한한 수여야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  const lowerSi = kind === "hinge" && angleUnit === "deg" ? degToRad(parsedLower) : parsedLower;
  const upperSi = kind === "hinge" && angleUnit === "deg" ? degToRad(parsedUpper) : parsedUpper;

  if (!(lowerSi < upperSi)) {
    return {
      valid: false,
      lowerSi: null,
      upperSi: null,
      error: "최소 한계는 최대 한계보다 작아야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  if (!(lowerSi <= 0 && 0 <= upperSi)) {
    return {
      valid: false,
      lowerSi: null,
      upperSi: null,
      error: "저장된 자세(0)가 범위 안에 있어야 합니다(최소 ≤ 0 ≤ 최대). 값을 저장하지 않았습니다.",
    };
  }
  return {
    valid: true,
    lowerSi,
    upperSi,
    error: null,
  };
}

/**
 * Validate a positive finite joint break threshold [N] (`kinetra_core.designspec.BreakThreshold`).
 */
export function validateBreakThresholdInputN(rawText: string): BreakThresholdValidationResult {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    return {
      valid: false,
      valueN: null,
      error: "파단 임계값(N)을 입력하세요. 값을 저장하지 않았습니다.",
    };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return {
      valid: false,
      valueN: null,
      error: "파단 임계값은 0보다 큰 유한한 수(N)여야 합니다. 값을 저장하지 않았습니다.",
    };
  }
  return {
    valid: true,
    valueN: parsed,
    error: null,
  };
}

function cloneSource(source: Source): Source {
  return { ...source };
}

function cloneQuantity(q: Quantity): Quantity {
  return {
    badge: q.badge,
    source: cloneSource(q.source),
    value: q.value,
    unit: q.unit,
  };
}

function cloneJointBase(joint: Joint): Joint {
  return {
    id: joint.id,
    kind: joint.kind,
    a: { instance: joint.a.instance, snap_point: joint.a.snap_point },
    b: { instance: joint.b.instance, snap_point: joint.b.snap_point },
    axis: joint.axis
      ? {
          badge: joint.axis.badge,
          source: cloneSource(joint.axis.source),
          x: joint.axis.x,
          y: joint.axis.y,
          z: joint.axis.z,
        }
      : null,
    limits: joint.limits
      ? {
          lower: cloneQuantity(joint.limits.lower),
          upper: cloneQuantity(joint.limits.upper),
        }
      : null,
    break_threshold: joint.break_threshold
      ? {
          badge: joint.break_threshold.badge,
          source: cloneSource(joint.break_threshold.source),
          value: joint.break_threshold.value,
          unit: "N",
        }
      : null,
  };
}

/**
 * Build a protocol `ReplaceJoint` command changing the joint's `kind`.
 *
 * Enforces `kinetra_core.designspec.Joint` structural consistency:
 * - Switching to `"fixed"` clears `axis` and `limits` (core forbids them on fixed joints).
 * - Switching between `"hinge"` and `"slider"` drops incompatible-unit `limits` (rad vs. m) while
 *   keeping `axis` and `break_threshold` intact.
 */
export function createSetJointKindCommand(joint: Joint, nextKind: JointKind): ReplaceJoint {
  const next = cloneJointBase(joint);
  next.kind = nextKind;
  if (nextKind === "fixed") {
    next.axis = null;
    next.limits = null;
  } else if (next.limits) {
    const requiredUnit = nextKind === "hinge" ? "rad" : "m";
    if (next.limits.lower.unit !== requiredUnit || next.limits.upper.unit !== requiredUnit) {
      next.limits = null;
    }
  }
  return {
    type: "replace_joint",
    joint: next,
  };
}

/**
 * Build a protocol `ReplaceJoint` command updating `joint.axis` with V5 `declared` provenance.
 */
export function createSetJointAxisCommand(
  joint: Joint,
  axis: { readonly x: number; readonly y: number; readonly z: number },
  declaredBy: string,
  declaredAt: string,
): ReplaceJoint {
  const next = cloneJointBase(joint);
  const nextAxis: JointAxis = {
    badge: "declared",
    source: {
      ref: `관절 ${joint.id} 축 방향 사용자 선언 (${formatJointNumber(axis.x, 4)}, ${formatJointNumber(axis.y, 4)}, ${formatJointNumber(axis.z, 4)}; ${joint.a.instance}/${joint.a.snap_point} 좌표계)`,
      declared_by: declaredBy,
      declared_at: declaredAt,
    },
    x: axis.x,
    y: axis.y,
    z: axis.z,
  };
  next.axis = nextAxis;
  return {
    type: "replace_joint",
    joint: next,
  };
}

/**
 * Build a protocol `ReplaceJoint` command clearing `joint.axis` back to the core `+Z` default.
 */
export function createResetJointAxisCommand(joint: Joint): ReplaceJoint {
  const next = cloneJointBase(joint);
  next.axis = null;
  return {
    type: "replace_joint",
    joint: next,
  };
}

/**
 * Build a protocol `ReplaceJoint` command updating `joint.limits` (`lower`, `upper`) in SI units
 * (`rad` for hinge, `m` for slider) with V5 `declared` provenance.
 */
export function createSetJointLimitsCommand(
  joint: Joint,
  lowerSi: number,
  upperSi: number,
  declaredBy: string,
  declaredAt: string,
): ReplaceJoint {
  const unit: "rad" | "m" = joint.kind === "slider" ? "m" : "rad";
  const next = cloneJointBase(joint);
  const nextLimits: JointLimits = {
    lower: {
      badge: "declared",
      source: {
        ref: `관절 ${joint.id} 최소 한계 사용자 선언 (${formatJointNumber(lowerSi, 4)} ${unit})`,
        declared_by: declaredBy,
        declared_at: declaredAt,
      },
      value: lowerSi,
      unit,
    },
    upper: {
      badge: "declared",
      source: {
        ref: `관절 ${joint.id} 최대 한계 사용자 선언 (${formatJointNumber(upperSi, 4)} ${unit})`,
        declared_by: declaredBy,
        declared_at: declaredAt,
      },
      value: upperSi,
      unit,
    },
  };
  next.limits = nextLimits;
  return {
    type: "replace_joint",
    joint: next,
  };
}

/**
 * Build a protocol `ReplaceJoint` command clearing `joint.limits` (unlimited travel).
 */
export function createClearJointLimitsCommand(joint: Joint): ReplaceJoint {
  const next = cloneJointBase(joint);
  next.limits = null;
  return {
    type: "replace_joint",
    joint: next,
  };
}

/**
 * Build a protocol `ReplaceJoint` command setting `joint.break_threshold` [N] with V5 `declared`
 * provenance and explicit `"단순화 모델"` attribution.
 */
export function createSetBreakThresholdCommand(
  joint: Joint,
  valueN: number,
  declaredBy: string,
  declaredAt: string,
): ReplaceJoint {
  const next = cloneJointBase(joint);
  const threshold: BreakThreshold = {
    badge: "declared",
    source: {
      ref: `관절 ${joint.id} 파단 임계 사용자 선언 (${formatJointNumber(valueN, 3)} N · ${BREAK_THRESHOLD_MODEL_LABEL}, FEM 아님)`,
      declared_by: declaredBy,
      declared_at: declaredAt,
    },
    value: valueN,
    unit: "N",
  };
  next.break_threshold = threshold;
  return {
    type: "replace_joint",
    joint: next,
  };
}

/**
 * Build a protocol `ReplaceJoint` command clearing `joint.break_threshold` (never breaks).
 */
export function createClearBreakThresholdCommand(joint: Joint): ReplaceJoint {
  const next = cloneJointBase(joint);
  next.break_threshold = null;
  return {
    type: "replace_joint",
    joint: next,
  };
}
