/**
 * Center-of-thrust (CoT), resultant thrust line, CoT-to-CoM lever arm & offset moment overlay
 * contract, X-06 mirror evaluator / server-result adapter, dry-vs-wet CoM comparison, viewport
 * 3D -> 2D projector, SC-15 S2/S3 panel view-model builder, and observable controller
 * (`B-13`, issue #445; approved design `SC-15` S2/S3, depends on `X-06` #449 and `B-06e` #119).
 *
 * Bridges:
 * - Server-authoritative `kinetra_engine.statics.thrust_center` (`ThrustCenter` / `ThrusterForce`,
 *   X-06) JSON payloads (preferred D4 path).
 * - Pure deterministic evaluator matching `thrust_center.py` for offline / local preview from a
 *   `Project` + server-computed per-instance `MassProperties` (B-01a / B-02) + optional tank
 *   propellant stores (X-01c).
 * - Whole-assembly mass & CoM overlay (`apps/studio/src/inspector/assembly-overlay.ts`, B-06e)
 *   for dry vs. wet CoM comparison and canonical V5 badge propagation.
 * - Right-handed +Z up workbench camera projection (`apps/studio/src/viewport/camera.ts`, B-05a).
 *
 * Core invariants (V1, V2, V5, `docs/architecture/client-adapter.md` D1 / D4 / D7, SC-15 S2/S3):
 * - Pure read-only derivation: NEVER mutates `Project`, `Instance`, `Actuator`, or `ControlSchedule`.
 * - X-06 exact wrench algebra:
 *   - Only thrusters ON at time `t` (`start <= t < end`, touching entries merged into one valve
 *     opening, command-0 entries OFF) contribute when a thruster schedule exists.
 *   - A schedule whose thruster entries all command `0` is STILL a `"schedule"` basis (resultant 0),
 *     NEVER silently promoted to `"max_thrust"`.
 *   - Only when NO thruster actuator has ANY schedule entry does `basis` become `"max_thrust"` with
 *     exact SC-15 / X-06 note `"스케줄 없음: 모든 추력기 최대 추력 기준"` and propellant note
 *     `"추진제 가득 기준: 탱크마다 설계의 시작 채움량, 소모 반영 없음"`.
 *   - Resultant `F = sum f_i`, torque about CoM `c`: `tau = sum (p_i - c) x f_i`.
 *   - When `|F| > ZERO_FORCE_RATIO * sum |f_i|`:
 *     - unit direction `u = F / |F|`,
 *     - nearest point of the thrust line to CoM `center = c + (F x tau) / |F|^2`,
 *     - perpendicular lever arm `moment_arm = |center - c|`,
 *     - axial couple along the line `axial_torque = ((tau . F) / |F|^2) * F`,
 *     - transverse (offset) torque `offset_torque = tau - axial_torque` (`|offset_torque| = moment_arm * |F|`).
 *   - When `|F| <= ZERO_FORCE_RATIO * sum |f_i|`: pure couple (or zero thrust), `coupleOnly = true`,
 *     `center = direction = momentArmM = axialTorqueNm = null`, only `torqueNm` stands.
 * - Dry vs. wet CoM comparison:
 *   - Computes both the dry assembly CoM and the active/wet CoM (with tank propellant remaining at
 *     `t` or full start fill when unscheduled), exposing CoM shift vector & distance, lever arm &
 *     offset torque about BOTH wet CoM (active) and dry CoM so fuel burn CoM travel is immediately
 *     visible.
 * - V5 provenance honesty:
 *   - Every counted thruster keeps its exact X-06 badge (`rated_thrust` spec badge on the steady
 *     region or max-thrust basis; `thrust` curve badge on the opening ramp) plus out-of-catalog
 *     modifier `"카탈로그 밖"` when `rated_thrust` exceeds the cited cold-gas catalog (`B-03c`).
 *   - Calculation outputs carry `computedBadge = "sim"` alongside `inputBadges` (strongest-first)
 *     and `weakestInputBadge` — never hiding `declared` (`사용자 선언`) or `estimate` (`추정`).
 * - V1 honesty:
 *   - Explicitly marked `L0` `"해석 계산"` (`"L0 해석 계산 · 판정이 아닙니다"`). NEVER calls the
 *     overlay a verdict and NEVER includes forbidden terms.
 * - Zero hardcoded gravity or liquid density literals anywhere in this module.
 */

import type {
  ActuateEntry,
  Actuator,
  Curve,
  Instance,
  MassProperties,
  PartDef,
  Position,
  Project,
  Quaternion,
  Source,
  SpecDef,
} from "@kinetra/schemas";
import { VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import {
  projectWorldToScreen,
  type CameraState,
  type ProjectedPoint,
  type ViewportSize,
} from "../viewport/camera.ts";
import {
  add3,
  cross3,
  distance3,
  dot3,
  length3,
  normalize3,
  rotateVec3ByQuat,
  scale3,
  sub3,
  transformPoint,
  ZERO_VEC3,
  type Vec3,
} from "../viewport/math.ts";
import {
  OUT_OF_CATALOG_MODIFIER,
  THRUSTER_CATALOG_RANGE_N,
} from "./actuator-contract.ts";
import {
  ASSEMBLY_OVERLAY_EVIDENCE_LABEL,
  ASSEMBLY_OVERLAY_EVIDENCE_LEVEL,
  BADGE_STRENGTH_ORDER,
  compensatedSum,
  computeAssemblyOverlay,
  FORBIDDEN_ASSEMBLY_OVERLAY_TERMS,
  rankBadgesByStrength,
  weakestOverlayBadge,
  type AssemblyInstanceMassInput,
  type AssemblyOverlaySnapshot,
  type ScreenLineSegment,
} from "./assembly-overlay.ts";
import {
  findInstanceParamValue,
  findParamDef,
  formatCoordMeters,
  formatRigidNumber,
} from "./contract.ts";

// ---------------------------------------------------------------------------
// 1. Constants & V1 / V5 / SC-15 S2-S3 Honesty Metadata
// ---------------------------------------------------------------------------

export const THRUST_OVERLAY_EVIDENCE_LEVEL = ASSEMBLY_OVERLAY_EVIDENCE_LEVEL;
export const THRUST_OVERLAY_EVIDENCE_LABEL = ASSEMBLY_OVERLAY_EVIDENCE_LABEL;

/** SC-15 S2/S3 verbatim honesty footer. */
export const THRUST_OVERLAY_HONESTY_BANNER = "L0 해석 계산 · 판정이 아닙니다" as const;

/** SC-15 S2/S3 coordinate frame label. */
export const THRUST_OVERLAY_FRAME_LABEL = "무게중심 기준 · 조립체 원점 기준" as const;

/** Verbatim X-06 / SC-15 S3(a) basis note when no thruster schedule entries exist. */
export const THRUST_MAX_THRUST_BASIS_NOTE = "스케줄 없음: 모든 추력기 최대 추력 기준" as const;

/** Verbatim X-06 / SC-15 S3(a) propellant note when unscheduled (start fill). */
export const THRUST_PROPELLANT_FULL_NOTE =
  "추진제 가득 기준: 탱크마다 설계의 시작 채움량, 소모 반영 없음" as const;

/** Verbatim X-06 short propellant label shown in SC-15 S3(a). */
export const THRUST_PROPELLANT_FULL_SHORT_LABEL = "추진제 가득 기준" as const;

/** Verbatim X-06 propellant note when a schedule is active. */
export const THRUST_PROPELLANT_DRAWN_NOTE =
  "추진제: 시작 채움에서 t까지 스케줄대로 소모한 양(X-01c 방식: 탱크 안쪽에 고르게 퍼짐)" as const;

/** Verbatim SC-15 S3(b) couple-only notice when resultant force is zero. */
export const THRUST_COUPLE_ONLY_NOTE = "합력 0 · 추력중심 없음. 토크만 있습니다" as const;

/** Verbatim SC-15 S3(c) empty-thruster labels. */
export const THRUST_NO_THRUSTERS_LABEL = "추력기 없음" as const;
export const THRUST_NO_THRUSTERS_SWITCH_REASON = "추력기가 없어 켤 수 없습니다" as const;

/** Notice when a schedule exists and zero thrusters are active at the selected time `t`. */
export const THRUST_ALL_OFF_AT_TIME_NOTE = "선택한 시점에 켜진 추력기가 없습니다 (합력 0)" as const;

/** X-06 assumptions (verbatim from `kinetra_engine.statics.thrust_center.ASSUMPTIONS`). */
export const THRUST_OVERLAY_DEFAULT_ASSUMPTIONS: readonly string[] = Object.freeze([
  "가정: 모든 결합은 저장된 자세(좌표 0)에 고정되고 추력 방향과 작용점도 그 자세의 값이다",
  "가정: 추진제는 탱크 안쪽에 고르게 퍼져 있고 탱크 안에서 움직이지 않는다(X-01c)",
  "가정: 추력은 탱크 압력과 주변 압력에 따라 줄지 않는다(B-03c)",
  "가정: 추력만 더한다. 중력, 접촉, 모터 토크, 항력은 들어 있지 않다",
]);

/**
 * Terms that must NEVER appear in thrust overlay labels, notes, or evidence (V1 / SC-15 4.2).
 */
export const FORBIDDEN_THRUST_OVERLAY_TERMS = [
  ...FORBIDDEN_ASSEMBLY_OVERLAY_TERMS,
  "뜬다",
  "못 뜬다",
  "성공 확인",
  "판정했",
  "확정했",
  "정밀 해석",
  "Kerbal",
  "KSP",
  "VAB",
  "SPH",
  "Staging",
  "Action Group",
  "Engineer's Report",
] as const;

/**
 * Numerical ratio matching `kinetra_engine.statics.thrust_center.ZERO_FORCE_RATIO`:
 * when `|F| <= ZERO_FORCE_RATIO * sum |f_i|`, the resultant is treated as 0 (pure couple).
 */
export const THRUST_ZERO_FORCE_RATIO = 1e-12;

/** Threshold [N] above which auto force formatting switches from `N` to `kN`. */
export const AUTO_KILONEWTON_THRESHOLD_N = 1000;

/** Default screen-space CoT reticle radius [px]. */
export const DEFAULT_COT_MARKER_RADIUS_PX = 9;

/** Default thrust line half-length in metres when projecting into 3D viewport. */
export const DEFAULT_THRUST_LINE_LENGTH_M = 0.8;

/** Threshold [m] above which a CoT-to-CoM lever arm is considered non-negligible offset. */
export const OFFSET_TORQUE_ARM_EPSILON_M = 1e-6;

/** Threshold [N·m] above which a torque magnitude is considered non-zero. */
export const TORQUE_EPSILON_NM = 1e-9;

// ---------------------------------------------------------------------------
// 2. Domain & View-Model Types
// ---------------------------------------------------------------------------

/** Basis of the thrust calculation (`X-06`). */
export type ThrustCalculationBasis = "schedule" | "max_thrust";

/** High-level overlay status matching SC-15 S2 / S3(a)(b)(c). */
export type ThrustOverlayStatus =
  | "no_thrusters"
  | "active"
  | "couple_only"
  | "all_off_at_time";

/** Display unit for force magnitude (`N` or `kN`). */
export type ForceDisplayUnit = "N" | "kN";

/** One valve opening interval (`X-01c` / `X-06` `Opening`). */
export interface ThrusterOpeningInterval {
  readonly entryId: string;
  readonly start: number;
  readonly end: number;
  readonly command: number;
  /** Time when the valve opened (may equal an earlier touching entry's `start`). */
  readonly openedAt: number;
}

/**
 * Raw JSON payload serialized from `kinetra_engine.statics.thrust_center.ThrusterForce` (X-06).
 */
export interface RawServerThrusterForce {
  readonly actuator: string;
  readonly instance: string;
  readonly command: number;
  readonly thrust: number;
  readonly point: readonly [number, number, number] | Vec3;
  readonly direction: readonly [number, number, number] | Vec3;
  readonly badge: ValueBadgeKind;
  readonly badge_ko?: string;
  readonly tank_empty: boolean;
  /** Optional rated thrust [N] for out-of-catalog badge decoration. */
  readonly rated_thrust_n?: number;
}

/**
 * Raw JSON payload serialized from `kinetra_engine.statics.thrust_center.ThrustCenter` (X-06).
 * Accepted directly so the studio viewport renders authoritative server calculations verbatim (D4).
 */
export interface RawServerThrustCenter {
  readonly time: number | null;
  readonly basis: ThrustCalculationBasis;
  readonly thrusters: readonly RawServerThrusterForce[];
  readonly mass: number;
  readonly center_of_mass: readonly [number, number, number] | Vec3;
  readonly propellant: Readonly<Record<string, number>>;
  readonly force: readonly [number, number, number] | Vec3;
  readonly torque: readonly [number, number, number] | Vec3;
  readonly center: readonly [number, number, number] | Vec3 | null;
  readonly direction: readonly [number, number, number] | Vec3 | null;
  readonly moment_arm: number | null;
  readonly axial_torque: readonly [number, number, number] | Vec3 | null;
  readonly input_badges: readonly ValueBadgeKind[];
  readonly basis_note: string;
  readonly propellant_note: string;
  readonly grade?: string;
  readonly grade_label?: string;
  readonly assumptions?: readonly string[];
}

/** Authoritative tank propellant metadata for local dry/wet CoM comparison and schedule burn. */
export interface TankPropellantStoreInput {
  readonly instanceId: string;
  /** Start propellant mass [kg] at `t = 0` (`Supply.remaining`). */
  readonly initialMassKg: number;
  /** Maximum tank propellant capacity [kg] (`Supply.capacity.value`). */
  readonly capacityKg?: number;
  /** Centroid of the tank's internal cavity in the instance's local frame [m]. */
  readonly localCentroidM?: Vec3 | null;
  /** V5 input badges for the propellant quantity (`Supply.input_badges`). */
  readonly inputBadges?: readonly ValueBadgeKind[];
  readonly source?: Source | null;
}

/** Per-thruster authoritative contribution included in the snapshot. */
export interface ThrustOverlayThrusterEntry {
  readonly actuatorId: string;
  readonly instanceId: string;
  readonly partId: string | null;
  readonly partName: string;
  readonly supplyInstanceId: string | null;
  readonly command: number;
  /** Instantaneous thrust [N] (0 when tank empty). */
  readonly thrustN: number;
  /** Formatted thrust string in the active force unit. */
  readonly formattedThrust: string;
  /** Rated steady thrust [N] when known from `PartDef` or server payload. */
  readonly ratedThrustN: number | null;
  /** Nozzle application point in world frame [m]. */
  readonly nozzlePointM: Vec3;
  /** Unit force direction on the body in world frame (opposite of exhaust). */
  readonly direction: Vec3;
  /** Force vector `thrustN * direction` [N] in world frame. */
  readonly forceVectorN: Vec3;
  /** Moment `(nozzlePointM - activeComM) x forceVectorN` [N·m] about active CoM. */
  readonly torqueAboutComNm: Vec3;
  /** Whether the thruster is in the steady region or opening ramp (`null` when unknown). */
  readonly region: "steady" | "ramp" | null;
  /** True when the thruster's supply tank is depleted at `t`. */
  readonly tankEmpty: boolean;
  /** V5 provenance badge of the thrust value (rated spec badge on steady, curve badge on ramp). */
  readonly badge: ValueBadgeKind;
  readonly badgeLabel: string;
  /** True when `ratedThrustN` exceeds the cited cold-gas thruster catalog (`B-03c`). */
  readonly outOfCatalog: boolean;
  /** Display badge label including `"카탈로그 밖 · "` when out of catalog. */
  readonly displayBadgeLabel: string;
  readonly source: Source;
}

/**
 * CoT-to-CoM lever arm and offset moment disclosure computed against a reference CoM
 * (used for both the active/wet CoM and the dry structural CoM comparison).
 */
export interface OffsetMomentDisclosure {
  /** Reference centre of mass [m] in world frame. */
  readonly referenceComM: Vec3;
  /** Total torque about `referenceComM`: `tau = sum (p_i - c) x f_i` [N·m]. */
  readonly torqueNm: Vec3;
  /** Magnitude `|tau|` [N·m]. */
  readonly torqueMagnitudeNm: number;
  /** Nearest point of the thrust line to `referenceComM`: `c + (F x tau) / |F|^2` [m], or `null` for pure couple. */
  readonly nearestPointOnThrustLineM: Vec3 | null;
  /** Vector from `referenceComM` to `nearestPointOnThrustLineM` [m], or `null` for pure couple. */
  readonly leverArmVectorM: Vec3 | null;
  /** Perpendicular distance from `referenceComM` to the thrust line [m], or `null` for pure couple. */
  readonly leverArmM: number | null;
  /** Axial torque component parallel to `F`: `((tau . F) / |F|^2) * F` [N·m], or `null` for pure couple. */
  readonly axialTorqueNm: Vec3 | null;
  /** Magnitude of axial torque [N·m], or `null` for pure couple. */
  readonly axialTorqueMagnitudeNm: number | null;
  /** Transverse offset torque `tau - axialTorque` [N·m] (causes pitching/yawing), or `null` for pure couple. */
  readonly offsetTorqueNm: Vec3 | null;
  /** Magnitude of transverse offset torque [N·m] (`= leverArmM * |F|`), or `null` for pure couple. */
  readonly offsetTorqueMagnitudeNm: number | null;
  /** True when the thrust line misses `referenceComM` beyond `OFFSET_TORQUE_ARM_EPSILON_M` or pure couple exists. */
  readonly hasOffsetTorque: boolean;
  /** Dominant principal rotation axis of `torqueNm` (`"x" | "y" | "z" | null`). */
  readonly dominantTorqueAxis: "x" | "y" | "z" | null;
  /** Human-readable Korean disclosure sentence (never a verdict). */
  readonly disclosureNote: string;
}

/**
 * Dry structural CoM vs. wet (with propellant) CoM comparison and resulting lever-arm / torque delta.
 */
export interface DryWetComComparison {
  /** True when the assembly carries propellant mass (or dry/wet masses differ). */
  readonly hasPropellant: boolean;
  readonly dryMassKg: number;
  readonly wetMassKg: number;
  readonly propellantRemainingKg: number;
  readonly dryComM: Vec3 | null;
  readonly wetComM: Vec3 | null;
  /** `wetComM - dryComM` [m] (`null` if either CoM is unavailable). */
  readonly comShiftM: Vec3 | null;
  /** Euclidean CoM shift distance `|wetComM - dryComM|` [m]. */
  readonly comShiftDistanceM: number | null;
  /** Offset moment analysis about dry CoM (`null` if dry CoM is unavailable). */
  readonly dryOffset: OffsetMomentDisclosure | null;
  /** Offset moment analysis about wet/active CoM (`null` if wet CoM is unavailable). */
  readonly wetOffset: OffsetMomentDisclosure | null;
  /** Change in lever arm `wetArm - dryArm` [m] (`null` when either arm is `null`). */
  readonly leverArmDeltaM: number | null;
  /** Change in total torque magnitude `|tau_wet| - |tau_dry|` [N·m]. */
  readonly torqueMagnitudeDeltaNm: number | null;
  /** Concise Korean summary of how propellant affects CoM and offset moment. */
  readonly summaryNote: string;
}

/** One selectable time sample derived from the thruster control schedule (SC-15 S2). */
export interface ScheduleTimePreset {
  readonly timeS: number;
  readonly label: string;
  readonly activeActuatorIds: readonly string[];
  readonly kind: "entry_start" | "steady_after_ramp" | "midpoint" | "entry_end";
}

/** Formatted vector components for SC-15 S2/S3 readouts. */
export interface FormattedVec3 {
  readonly x: string;
  readonly y: string;
  readonly z: string;
}

/** Input-thrust provenance summary line shown beneath the `sim` readout block in SC-15 S2/S3. */
export interface InputThrustBadgeSummary {
  /** Distinct input badges across counted thrusters (strongest-first). */
  readonly inputBadges: readonly ValueBadgeKind[];
  /** Weakest input badge across counted thrusters. */
  readonly weakestBadge: ValueBadgeKind;
  readonly weakestBadgeLabel: string;
  /** True if any counted thruster exceeds the cited catalog range. */
  readonly anyOutOfCatalog: boolean;
  /** Formatted badge text (e.g. `"카탈로그 밖 · 사용자 선언"` or `"인용"`). */
  readonly displayBadgeLabel: string;
  /** Short Korean description (e.g. `"입력 추력: 노즐당 8 kN"` or per-thruster summary). */
  readonly summaryText: string;
}

/** Complete normalized snapshot of the center-of-thrust & thrust-line overlay (`B-13` / `X-06`). */
export interface ThrustOverlaySnapshot {
  readonly evidenceLevel: typeof THRUST_OVERLAY_EVIDENCE_LEVEL;
  readonly evidenceLabel: typeof THRUST_OVERLAY_EVIDENCE_LABEL;
  readonly honestyBanner: typeof THRUST_OVERLAY_HONESTY_BANNER;
  readonly frameLabel: typeof THRUST_OVERLAY_FRAME_LABEL;
  readonly status: ThrustOverlayStatus;
  readonly basis: ThrustCalculationBasis;
  /** Schedule time [s] when `basis === "schedule"`, or `null` on `"max_thrust"` / no thrusters. */
  readonly timeS: number | null;
  readonly hasSchedule: boolean;
  /** Total number of thruster actuators defined in the design. */
  readonly totalThrusterCount: number;
  /** Number of thrusters counted at this evaluation (including tank-empty ones on the schedule). */
  readonly countedThrusterCount: number;
  /** Number of thrusters producing strictly positive thrust (`thrustN > 0`). */
  readonly firingThrusterCount: number;
  readonly coupleOnly: boolean;
  readonly forceUnit: ForceDisplayUnit;
  /** Authoritative active assembly mass [kg] (dry + remaining propellant at `t`). */
  readonly massKg: number;
  /** Active world-frame CoM [m] (`null` when empty). */
  readonly centerOfMassM: Vec3 | null;
  /** Remaining propellant mass [kg] per tank instance ID. */
  readonly propellantRemainingByTank: Readonly<Record<string, number>>;
  /** Resultant force vector `F = sum f_i` [N] in world frame. */
  readonly forceN: Vec3;
  /** Resultant force magnitude `|F|` [N]. */
  readonly forceMagnitudeN: number;
  readonly formattedForceMagnitude: string;
  /** Unit direction of resultant thrust `F / |F|` (`null` when pure couple or zero thrust). */
  readonly direction: Vec3 | null;
  readonly formattedDirection: FormattedVec3 | null;
  /** Center of thrust (nearest point of thrust line to active CoM) [m], or `null` for pure couple/zero. */
  readonly centerOfThrustM: Vec3 | null;
  readonly formattedCenterOfThrust: FormattedVec3 | null;
  /** Total torque about active CoM `tau = sum (p_i - c) x f_i` [N·m]. */
  readonly torqueNm: Vec3;
  readonly torqueMagnitudeNm: number;
  readonly formattedTorque: FormattedVec3;
  /** Perpendicular lever arm from active CoM to thrust line [m] (`null` when pure couple/zero). */
  readonly momentArmM: number | null;
  readonly formattedMomentArm: string | null;
  /** Axial torque component parallel to the thrust line [N·m] (`null` when pure couple/zero). */
  readonly axialTorqueNm: Vec3 | null;
  /** Offset moment disclosure about active CoM. */
  readonly offsetMoment: OffsetMomentDisclosure | null;
  /** Dry vs. wet CoM comparison and lever-arm / torque delta. */
  readonly dryWetComparison: DryWetComComparison;
  /** Per-thruster contributions in canonical actuator ID order. */
  readonly thrusters: readonly ThrustOverlayThrusterEntry[];
  readonly byActuatorId: Readonly<Record<string, ThrustOverlayThrusterEntry>>;
  /** Calculation-step V5 badge (`"sim"`), matching SC-15 S2/S3 readout group. */
  readonly computedBadge: "sim";
  /** Honest weakest V5 input badge propagated across counted thrusters (never hides `declared`/`estimate`). */
  readonly badge: ValueBadgeKind;
  /** Distinct V5 input badges across counted thrusters (strongest-first). */
  readonly inputBadges: readonly ValueBadgeKind[];
  /** SC-15 S2/S3 input-thrust badge line summary (`null` when no thrusters counted). */
  readonly inputThrustSummary: InputThrustBadgeSummary | null;
  /** Verbatim X-06 basis note (`"스케줄 없음: 모든 추력기 최대 추력 기준"` or schedule time note). */
  readonly basisNote: string;
  /** Verbatim X-06 propellant note. */
  readonly propellantNote: string;
  /** Status-specific notice (e.g. couple-only or no-thrusters text for SC-15 S3). */
  readonly statusNote: string | null;
  readonly assumptions: readonly string[];
  readonly source: Source;
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
  /** Selectable schedule time presets (empty when unscheduled). */
  readonly scheduleTimePresets: readonly ScheduleTimePreset[];
}

/** Evidence payload surfaced when inspecting V5 badges on the thrust overlay (V1 / V5). */
export interface ThrustOverlayEvidence {
  readonly target: "readout" | "input_thrust" | string;
  readonly title: string;
  readonly badge: ValueBadgeKind;
  readonly badgeLabel: string;
  readonly displayBadgeLabel: string;
  readonly modifier: string | null;
  readonly inputBadges: readonly ValueBadgeKind[];
  readonly source: Source;
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
  readonly assumptions: readonly string[];
}

/** Options controlling display formatting, staleness, and dry/wet reference CoM. */
export interface ThrustOverlayOptions {
  /** Schedule evaluation time [s]. Required when the design has a thruster schedule (defaults to first preset or `0` in controller helpers). */
  readonly timeS?: number | null;
  /** Display unit for force (`"N"` or `"kN"`). Defaults to auto-switching at 1000 N. */
  readonly forceUnit?: ForceDisplayUnit;
  /** When true (default) and `forceUnit` is omitted, formats >= 1000 N as `kN`. */
  readonly autoForceUnit?: boolean;
  /** When false, marks derived values stale (`시뮬 · 오래됨`) matching SC-15 S7. Defaults to `true`. */
  readonly engineOnline?: boolean;
  /** Optional ISO timestamp of the latest engine computation. */
  readonly lastComputedAt?: string | null;
  /** Optional authoritative dry mass [kg] and dry CoM [m] for dry-vs-wet comparison when building from server `ThrustCenter`. */
  readonly dryReference?: {
    readonly totalMassKg: number;
    readonly centerOfMassM: Vec3 | null;
  } | null;
}

// ---------------------------------------------------------------------------
// 3. Viewport 3D -> 2D Thrust Overlay Projection Types
// ---------------------------------------------------------------------------

export interface ProjectedCotMarker {
  readonly worldM: Vec3;
  readonly screen: ProjectedPoint;
  readonly radiusPx: number;
  /** Diamond / reticle boundary segments (distinct from CoM circle+crosshair; original Kinetra glyph). */
  readonly diamondSegments: readonly ScreenLineSegment[];
}

export interface ProjectedThrustLine {
  readonly originWorldM: Vec3;
  readonly startWorldM: Vec3;
  readonly endWorldM: Vec3;
  readonly startScreen: ProjectedPoint;
  readonly endScreen: ProjectedPoint;
  readonly arrowHeadSegments: readonly ScreenLineSegment[];
  readonly direction: Vec3;
  readonly forceMagnitudeN: number;
  readonly formattedForce: string;
  readonly visible: boolean;
}

export interface ProjectedLeverArmLine {
  readonly comWorldM: Vec3;
  readonly cotWorldM: Vec3;
  readonly comScreen: ProjectedPoint;
  readonly cotScreen: ProjectedPoint;
  readonly segment: ScreenLineSegment;
  readonly leverArmM: number;
  readonly formattedLeverArm: string;
  readonly offsetTorqueMagnitudeNm: number;
  readonly formattedOffsetTorque: string;
  readonly visible: boolean;
}

export interface ProjectedDryWetShiftLine {
  readonly dryComWorldM: Vec3;
  readonly wetComWorldM: Vec3;
  readonly dryScreen: ProjectedPoint;
  readonly wetScreen: ProjectedPoint;
  readonly segment: ScreenLineSegment;
  readonly shiftDistanceM: number;
  readonly formattedShiftDistance: string;
  readonly visible: boolean;
}

export interface ProjectedThrusterVector {
  readonly actuatorId: string;
  readonly instanceId: string;
  readonly partName: string;
  readonly nozzleWorldM: Vec3;
  readonly tipWorldM: Vec3;
  readonly nozzleScreen: ProjectedPoint;
  readonly tipScreen: ProjectedPoint;
  readonly thrustN: number;
  readonly formattedThrust: string;
  readonly command: number;
  readonly tankEmpty: boolean;
  readonly badge: ValueBadgeKind;
  readonly displayBadgeLabel: string;
  readonly selected: boolean;
  readonly visible: boolean;
}

export interface ProjectedTorqueCallout {
  readonly x: number;
  readonly y: number;
  readonly forceText: string;
  readonly torqueText: string;
  readonly leverArmText: string | null;
  readonly coupleOnly: boolean;
  readonly computedBadge: "sim";
  readonly inputBadge: ValueBadgeKind;
  readonly inputBadgeLabel: string;
  readonly basisNote: string;
  readonly stale: boolean;
}

export interface ThrustOverlayProjection {
  readonly visible: boolean;
  readonly status: ThrustOverlayStatus;
  readonly cotMarker: ProjectedCotMarker | null;
  readonly thrustLine: ProjectedThrustLine | null;
  readonly leverArmLine: ProjectedLeverArmLine | null;
  readonly dryWetShiftLine: ProjectedDryWetShiftLine | null;
  readonly thrusterVectors: readonly ProjectedThrusterVector[];
  readonly callout: ProjectedTorqueCallout | null;
}

export interface ProjectThrustOverlayOptions {
  readonly visible?: boolean;
  readonly showThrustLine?: boolean;
  readonly showLeverArm?: boolean;
  readonly showThrusterVectors?: boolean;
  readonly showDryWetShift?: boolean;
  readonly markerRadiusPx?: number;
  readonly thrustLineLengthM?: number;
  readonly thrusterVectorLengthM?: number;
  readonly selectedActuatorId?: string | null;
}

export interface ThrustOverlayDisplayFlags {
  readonly visible: boolean;
  readonly showThrustLine: boolean;
  readonly showLeverArm: boolean;
  readonly showThrusterVectors: boolean;
  readonly showDryWetShift: boolean;
}

/** SC-15 S2/S3 panel view model derived directly from controller state + snapshot. */
export interface ThrustPanelViewModel {
  readonly headerTitle: string;
  readonly switchChecked: boolean;
  readonly switchDisabled: boolean;
  readonly switchDisabledReason: string | null;
  readonly timeSelectorDisabled: boolean;
  readonly selectedTimeS: number | null;
  readonly timePresets: readonly ScheduleTimePreset[];
  readonly basisNote: string;
  readonly propellantShortNote: string | null;
  readonly propellantNote: string;
  readonly status: ThrustOverlayStatus;
  readonly statusBanner: string | null;
  readonly showReadouts: boolean;
  readonly readoutHeading: string;
  readonly forceText: string;
  readonly forceUnit: ForceDisplayUnit;
  readonly directionText: FormattedVec3 | null;
  readonly centerOfThrustText: FormattedVec3 | null;
  readonly torqueText: FormattedVec3;
  readonly leverArmText: string | null;
  readonly frameLabel: string;
  readonly computedBadge: "sim";
  readonly inputThrustSummary: InputThrustBadgeSummary | null;
  readonly dryWetSummary: string;
  readonly honestyBanner: typeof THRUST_OVERLAY_HONESTY_BANNER;
  readonly stale: boolean;
  readonly lastComputedAt: string | null;
}

export interface ThrustOverlayState extends ThrustOverlayDisplayFlags {
  readonly timeS: number | null;
  readonly forceUnit: ForceDisplayUnit;
  readonly autoForceUnit: boolean;
  readonly engineOnline: boolean;
  readonly lastComputedAt: string | null;
  readonly selectedActuatorId: string | null;
  readonly snapshot: ThrustOverlaySnapshot;
  readonly panel: ThrustPanelViewModel;
}

export interface ThrustOverlayControllerOptions
  extends Partial<ThrustOverlayDisplayFlags>,
    ThrustOverlayOptions {
  readonly initialSelectedActuatorId?: string | null;
}

export type ThrustOverlayListener = (state: ThrustOverlayState) => void;

export interface ThrustParityCheckResult {
  readonly matches: boolean;
  readonly forceDiffN: number;
  readonly torqueDiffNm: number;
  readonly centerDiffM: number | null;
  readonly momentArmDiffM: number | null;
  readonly reasons: readonly string[];
}

// ---------------------------------------------------------------------------
// 4. Formatting, Vector & Badge Helpers
// ---------------------------------------------------------------------------

function toVec3(v: readonly [number, number, number] | Vec3): Vec3 {
  if (Array.isArray(v)) {
    return { x: Number(v[0]), y: Number(v[1]), z: Number(v[2]) };
  }
  const obj = v as Vec3;
  return { x: obj.x, y: obj.y, z: obj.z };
}

function cleanZero(value: number, eps = 1e-15): number {
  if (!Number.isFinite(value)) return 0;
  return Math.abs(value) < eps ? 0 : value;
}

function clampPx(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  if (value < min) return min;
  if (value > max) return max;
  return value;
}

/** Resolve force display unit (`"N"` or `"kN"`). */
export function resolveForceDisplayUnit(
  forceMagnitudeN: number,
  options?: Pick<ThrustOverlayOptions, "forceUnit" | "autoForceUnit">,
): ForceDisplayUnit {
  if (options?.forceUnit) return options.forceUnit;
  const auto = options?.autoForceUnit ?? true;
  if (auto && Math.abs(forceMagnitudeN) >= AUTO_KILONEWTON_THRESHOLD_N) {
    return "kN";
  }
  return "N";
}

/** Format a force magnitude [N] in the chosen unit (`N` or `kN`). */
export function formatThrustForce(
  valueN: number,
  unit: ForceDisplayUnit = "N",
  maxFractionDigits = 3,
): string {
  if (!Number.isFinite(valueN)) return `– ${unit}`;
  const scaled = unit === "kN" ? valueN / AUTO_KILONEWTON_THRESHOLD_N : valueN;
  return `${formatRigidNumber(scaled, maxFractionDigits)} ${unit}`;
}

/** Format a scalar torque [N·m]. */
export function formatTorqueNm(valueNm: number, maxFractionDigits = 3): string {
  if (!Number.isFinite(valueNm)) return "– N·m";
  return `${formatRigidNumber(cleanZero(valueNm), maxFractionDigits)} N·m`;
}

/** Format a dimensionless unit vector component (e.g. thrust direction). */
export function formatDirectionComponent(value: number): string {
  if (!Number.isFinite(value)) return "–";
  const cleaned = cleanZero(value, 1e-12);
  return cleaned.toFixed(2);
}

/** Format a 3D direction vector. */
export function formatDirectionVec3(v: Vec3): FormattedVec3 {
  return {
    x: formatDirectionComponent(v.x),
    y: formatDirectionComponent(v.y),
    z: formatDirectionComponent(v.z),
  };
}

/** Format a 3D coordinate vector in metres [m]. */
export function formatPointVec3(v: Vec3): FormattedVec3 {
  return {
    x: formatCoordMeters(v.x),
    y: formatCoordMeters(v.y),
    z: formatCoordMeters(v.z),
  };
}

/** Format a 3D torque vector in N·m. */
export function formatTorqueVec3(v: Vec3): FormattedVec3 {
  return {
    x: formatRigidNumber(cleanZero(v.x), 3),
    y: formatRigidNumber(cleanZero(v.y), 3),
    z: formatRigidNumber(cleanZero(v.z), 3),
  };
}

/** Format a schedule time value in seconds [s]. */
export function formatScheduleTimeS(timeS: number): string {
  if (!Number.isFinite(timeS)) return "– s";
  const cleaned = cleanZero(timeS, 1e-12);
  const abs = Math.abs(cleaned);
  if (abs > 0 && abs < 0.01) {
    return `${Number(cleaned.toFixed(4))} s`;
  }
  return `${cleaned.toFixed(2)} s`;
}

/** Check whether a thruster's rated thrust exceeds the cited cold-gas catalog (`B-03c`). */
export function isThrusterOutOfCatalog(ratedThrustN: number | null | undefined): boolean {
  if (ratedThrustN == null || !Number.isFinite(ratedThrustN)) return false;
  return ratedThrustN > THRUSTER_CATALOG_RANGE_N.maxN;
}

/** Format a V5 badge label with optional `"카탈로그 밖 · "` prefix. */
export function formatThrustBadgeLabel(
  badge: ValueBadgeKind,
  outOfCatalog: boolean,
): string {
  const base = VALUE_BADGE_LABELS[badge];
  return outOfCatalog ? `${OUT_OF_CATALOG_MODIFIER} · ${base}` : base;
}

/** Build the X-06 schedule basis note verbatim (`SCHEDULE_NOTE` / `MAX_THRUST_NOTE`). */
export function formatThrustBasisNote(
  basis: ThrustCalculationBasis,
  timeS: number | null,
): string {
  if (basis === "max_thrust") {
    return THRUST_MAX_THRUST_BASIS_NOTE;
  }
  const t = timeS ?? 0;
  // Mirrors Python `{t:g}` cleanly (no trailing decimals on integers, compact precision).
  const formattedT = Number(t.toPrecision(6)).toString();
  return `기준: 제어 스케줄 t = ${formattedT} s에 켜진 추력기만`;
}

// ---------------------------------------------------------------------------
// 5. X-01c / B-03c / X-06 Curve, Opening & Nozzle Geometry Helpers
// ---------------------------------------------------------------------------

/** Evaluate a linear parameter expression (`Position` component). */
function evalAxisExpr(
  expr: { readonly offset: number; readonly terms?: readonly { readonly param: string; readonly factor: number }[] },
  params: ReadonlyMap<string, number>,
): number {
  let value = expr.offset;
  for (const term of expr.terms ?? []) {
    value += term.factor * (params.get(term.param) ?? 0);
  }
  return value;
}

function evalPartPosition(position: Position, params: ReadonlyMap<string, number>): Vec3 {
  return {
    x: evalAxisExpr(position.x, params),
    y: evalAxisExpr(position.y, params),
    z: evalAxisExpr(position.z, params),
  };
}

function resolveInstanceParams(part: PartDef, instance: Instance): ReadonlyMap<string, number> {
  const map = new Map<string, number>();
  for (const def of part.parameters ?? []) {
    map.set(def.name, def.default.value);
  }
  for (const ov of instance.parameters ?? []) {
    map.set(ov.name, ov.value);
  }
  return map;
}

function findSpec(part: PartDef, name: string): SpecDef | null {
  return part.specs?.find((s) => s.name === name) ?? null;
}

function findThrustCurve(part: PartDef): Curve | null {
  return part.curves?.find((c) => c.name === "thrust")?.curve ?? null;
}

/**
 * Evaluate piecewise-linear thruster curve `thrust(t)` at time `t >= 0` since valve opening,
 * matching `kinetra_engine.parts.thruster.Thruster._at`:
 * - `t < 0`: 0
 * - `t >= last.x`: holds `last.y` (steady rated thrust)
 * - between points: linear interpolation
 */
export function evaluateThrustCurveAt(curve: Curve, tSinceOpenS: number): number {
  const pts = curve.points;
  if (pts.length === 0 || !Number.isFinite(tSinceOpenS) || tSinceOpenS < 0) {
    return 0;
  }
  if (tSinceOpenS <= pts[0]!.x) {
    return pts[0]!.y;
  }
  const last = pts[pts.length - 1]!;
  if (tSinceOpenS >= last.x) {
    return last.y;
  }
  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (tSinceOpenS <= b.x) {
      const span = b.x - a.x;
      if (span <= 0) return b.y;
      return a.y + ((b.y - a.y) * (tSinceOpenS - a.x)) / span;
    }
  }
  return last.y;
}

/**
 * Exact integral of piecewise-linear thruster curve at command 1 from 0 to `x` seconds,
 * matching `kinetra_engine.compiler.thrust._curve_impulse` (trapezoids + steady tail).
 */
export function integrateThrustCurveImpulse(curve: Curve, xS: number): number {
  if (!Number.isFinite(xS) || xS <= 0 || curve.points.length === 0) {
    return 0;
  }
  const pts = curve.points;
  const segments: number[] = [];

  for (let i = 0; i < pts.length - 1; i += 1) {
    const a = pts[i]!;
    const b = pts[i + 1]!;
    if (a.x >= xS) break;
    const end = Math.min(b.x, xS);
    if (end > a.x) {
      const span = b.x - a.x;
      const fEnd = span > 0 ? a.y + ((b.y - a.y) * (end - a.x)) / span : b.y;
      segments.push(0.5 * (a.y + fEnd) * (end - a.x));
    }
  }

  const last = pts[pts.length - 1]!;
  if (xS > last.x) {
    segments.push(last.y * (xS - last.x));
  }

  return compensatedSum(segments);
}

/**
 * Build merged valve opening intervals for one thruster actuator, mirroring
 * `kinetra_engine.compiler.thrust._openings`:
 * - Sorted by `(start, id)`.
 * - Entries with `command === 0` are omitted (valve closed; next entry restarts the ramp).
 * - Touching positive-command entries (`prev.end === entry.start`) share `openedAt`.
 */
export function buildThrusterOpenings(
  entries: readonly ActuateEntry[],
  actuatorId: string,
): readonly ThrusterOpeningInterval[] {
  const filtered = entries
    .filter((e) => e.actuator === actuatorId)
    .sort((a, b) => {
      if (a.start !== b.start) return a.start - b.start;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  const openings: ThrusterOpeningInterval[] = [];
  for (const e of filtered) {
    if (e.command === 0) continue;
    const prev = openings.length > 0 ? openings[openings.length - 1]! : null;
    const openedAt = prev !== null && prev.end === e.start ? prev.openedAt : e.start;
    openings.push({
      entryId: e.id,
      start: e.start,
      end: e.end,
      command: e.command,
      openedAt,
    });
  }
  return openings;
}

/**
 * Exact impulse [N·s] requested by one thruster over `[t0, t1]` with unlimited propellant,
 * mirroring `CompiledThruster.impulse(t0, t1)`.
 */
export function computeOpeningImpulse(
  curve: Curve,
  openings: readonly ThrusterOpeningInterval[],
  t0: number,
  t1: number,
): number {
  const terms: number[] = [];
  for (const o of openings) {
    const a = Math.max(t0, o.start);
    const b = Math.min(t1, o.end);
    if (b > a) {
      const impB = integrateThrustCurveImpulse(curve, b - o.openedAt);
      const impA = integrateThrustCurveImpulse(curve, a - o.openedAt);
      terms.push(o.command * (impB - impA));
    }
  }
  return compensatedSum(terms);
}

/**
 * Extract all `ActuateEntry` items from a `Project` schedule.
 */
function getScheduleActuateEntries(project: Project): readonly ActuateEntry[] {
  const raw = project.design?.schedule?.entries ?? [];
  return raw.filter((e): e is ActuateEntry => e.type === "actuate");
}

/**
 * Derive useful selectable time presets [s] from a project's thruster schedule for SC-15 S2.
 * Includes every thruster entry start, post-ramp steady instants (when inside the interval),
 * and entry end times, deduplicated and sorted ascending.
 */
export function deriveScheduleTimePresets(project: Project): readonly ScheduleTimePreset[] {
  const design = project.design;
  if (!design) return [];

  const thrusterActuators = (design.actuators ?? []).filter((a) => a.kind === "thruster");
  if (thrusterActuators.length === 0) return [];

  const thrusterIds = new Set(thrusterActuators.map((a) => a.id));
  const partById = new Map((design.parts ?? []).map((p) => [p.id, p]));
  const instById = new Map((design.instances ?? []).map((i) => [i.id, i]));
  const actuateEntries = getScheduleActuateEntries(project).filter((e) =>
    thrusterIds.has(e.actuator),
  );
  if (actuateEntries.length === 0) return [];

  const openingsByAct = new Map<string, readonly ThrusterOpeningInterval[]>();
  const rampEndByAct = new Map<string, number>();
  for (const act of thrusterActuators) {
    openingsByAct.set(act.id, buildThrusterOpenings(actuateEntries, act.id));
    const inst = instById.get(act.instance);
    const part = inst ? partById.get(inst.part) : undefined;
    const curve = part ? findThrustCurve(part) : null;
    const rampEnd = curve && curve.points.length > 0 ? curve.points[curve.points.length - 1]!.x : 0;
    rampEndByAct.set(act.id, rampEnd);
  }

  const candidateKinds = new Map<number, ScheduleTimePreset["kind"]>();
  const addCandidate = (t: number, kind: ScheduleTimePreset["kind"]): void => {
    if (!Number.isFinite(t) || t < 0) return;
    const key = Number(t.toFixed(6));
    if (!candidateKinds.has(key)) {
      candidateKinds.set(key, kind);
    }
  };

  for (const e of actuateEntries) {
    addCandidate(e.start, "entry_start");
    const rampEnd = rampEndByAct.get(e.actuator) ?? 0;
    const steadyTime = e.start + rampEnd;
    if (rampEnd > 0 && steadyTime < e.end) {
      addCandidate(steadyTime, "steady_after_ramp");
    }
    const mid = 0.5 * (e.start + e.end);
    if (mid > e.start && mid < e.end) {
      addCandidate(mid, "midpoint");
    }
    addCandidate(e.end, "entry_end");
  }

  const sortedTimes = [...candidateKinds.keys()].sort((a, b) => a - b);
  return sortedTimes.map((timeS) => {
    const activeIds: string[] = [];
    for (const act of thrusterActuators) {
      const ops = openingsByAct.get(act.id) ?? [];
      if (ops.some((o) => o.start <= timeS && timeS < o.end)) {
        activeIds.push(act.id);
      }
    }
    activeIds.sort();
    return {
      timeS,
      label: formatScheduleTimeS(timeS),
      activeActuatorIds: activeIds,
      kind: candidateKinds.get(timeS)!,
    };
  });
}

// ---------------------------------------------------------------------------
// 6. Wrench & Offset Moment Algebra (Exact X-06 Equations)
// ---------------------------------------------------------------------------

/**
 * Compute resultant wrench (`F`, `tau`, `center`, `direction`, `moment_arm`, `axial_torque`,
 * `offset_torque`) about `referenceComM` from a list of world-frame thruster forces.
 */
export function computeOffsetMomentDisclosure(
  thrusters: ReadonlyArray<{
    readonly nozzlePointM: Vec3;
    readonly forceVectorN: Vec3;
    readonly thrustN: number;
  }>,
  referenceComM: Vec3,
  precomputedForceN?: Vec3,
  precomputedTorqueNm?: Vec3,
): OffsetMomentDisclosure {
  const forceN: Vec3 = precomputedForceN ?? {
    x: compensatedSum(thrusters.map((t) => t.forceVectorN.x)),
    y: compensatedSum(thrusters.map((t) => t.forceVectorN.y)),
    z: compensatedSum(thrusters.map((t) => t.forceVectorN.z)),
  };

  const torqueNm: Vec3 = precomputedTorqueNm ?? (() => {
    const tx: number[] = [];
    const ty: number[] = [];
    const tz: number[] = [];
    for (const t of thrusters) {
      const r = sub3(t.nozzlePointM, referenceComM);
      const m = cross3(r, t.forceVectorN);
      tx.push(m.x);
      ty.push(m.y);
      tz.push(m.z);
    }
    return {
      x: compensatedSum(tx),
      y: compensatedSum(ty),
      z: compensatedSum(tz),
    };
  })();

  const forceMag = length3(forceN);
  const sumAbsThrust = compensatedSum(thrusters.map((t) => Math.abs(t.thrustN)));
  const torqueMag = length3(torqueNm);

  const absX = Math.abs(torqueNm.x);
  const absY = Math.abs(torqueNm.y);
  const absZ = Math.abs(torqueNm.z);
  let dominantTorqueAxis: "x" | "y" | "z" | null = null;
  if (torqueMag > TORQUE_EPSILON_NM) {
    if (absX >= absY && absX >= absZ) dominantTorqueAxis = "x";
    else if (absY >= absX && absY >= absZ) dominantTorqueAxis = "y";
    else dominantTorqueAxis = "z";
  }

  const hasResultant = forceMag > THRUST_ZERO_FORCE_RATIO * sumAbsThrust;

  if (!hasResultant) {
    const hasTorque = torqueMag > TORQUE_EPSILON_NM;
    return {
      referenceComM,
      torqueNm,
      torqueMagnitudeNm: torqueMag,
      nearestPointOnThrustLineM: null,
      leverArmVectorM: null,
      leverArmM: null,
      axialTorqueNm: null,
      axialTorqueMagnitudeNm: null,
      offsetTorqueNm: null,
      offsetTorqueMagnitudeNm: null,
      hasOffsetTorque: hasTorque,
      dominantTorqueAxis,
      disclosureNote: hasTorque
        ? `합력 0 · 순수 짝힘 토크 ${formatTorqueNm(torqueMag)} (L0 해석 계산)`
        : "합력과 토크가 모두 0입니다 (L0 해석 계산).",
    };
  }

  const f2 = forceMag * forceMag;
  const fCrossTau = cross3(forceN, torqueNm);
  const leverArmVectorM: Vec3 = {
    x: fCrossTau.x / f2,
    y: fCrossTau.y / f2,
    z: fCrossTau.z / f2,
  };
  const nearestPointOnThrustLineM = add3(referenceComM, leverArmVectorM);
  const leverArmM = length3(leverArmVectorM);

  const along = dot3(torqueNm, forceN) / f2;
  const axialTorqueNm: Vec3 = scale3(forceN, along);
  const axialTorqueMagnitudeNm = length3(axialTorqueNm);
  const offsetTorqueNm: Vec3 = sub3(torqueNm, axialTorqueNm);
  const offsetTorqueMagnitudeNm = length3(offsetTorqueNm);

  const hasOffsetTorque =
    leverArmM > OFFSET_TORQUE_ARM_EPSILON_M || torqueMag > TORQUE_EPSILON_NM;

  const disclosureNote = hasOffsetTorque
    ? `추력선이 무게중심에서 ${formatRigidNumber(leverArmM, 4)} m 벗어나 오프셋 토크 ${formatTorqueNm(offsetTorqueMagnitudeNm)}가 발생합니다 (L0 해석 계산).`
    : "추력선이 무게중심을 통과합니다 (오프셋 팔길이 0 m, L0 해석 계산).";

  return {
    referenceComM,
    torqueNm,
    torqueMagnitudeNm: torqueMag,
    nearestPointOnThrustLineM,
    leverArmVectorM,
    leverArmM,
    axialTorqueNm,
    axialTorqueMagnitudeNm,
    offsetTorqueNm,
    offsetTorqueMagnitudeNm,
    hasOffsetTorque,
    dominantTorqueAxis,
    disclosureNote,
  };
}

/**
 * Build dry vs. wet CoM comparison and resulting lever-arm / torque delta.
 */
function buildDryWetComparison(params: {
  readonly dryMassKg: number;
  readonly wetMassKg: number;
  readonly propellantRemainingKg: number;
  readonly dryComM: Vec3 | null;
  readonly wetComM: Vec3 | null;
  readonly thrusters: readonly ThrustOverlayThrusterEntry[];
  readonly activeForceN: Vec3;
  readonly activeWetOffset: OffsetMomentDisclosure | null;
}): DryWetComComparison {
  const {
    dryMassKg,
    wetMassKg,
    propellantRemainingKg,
    dryComM,
    wetComM,
    thrusters,
    activeForceN,
    activeWetOffset,
  } = params;

  const hasPropellant = propellantRemainingKg > 1e-12 || Math.abs(wetMassKg - dryMassKg) > 1e-12;

  const dryOffset =
    dryComM !== null
      ? computeOffsetMomentDisclosure(thrusters, dryComM, activeForceN)
      : null;

  const wetOffset =
    activeWetOffset ??
    (wetComM !== null
      ? computeOffsetMomentDisclosure(thrusters, wetComM, activeForceN)
      : null);

  let comShiftM: Vec3 | null = null;
  let comShiftDistanceM: number | null = null;
  if (dryComM && wetComM) {
    comShiftM = sub3(wetComM, dryComM);
    comShiftDistanceM = distance3(wetComM, dryComM);
  }

  const leverArmDeltaM =
    wetOffset?.leverArmM != null && dryOffset?.leverArmM != null
      ? wetOffset.leverArmM - dryOffset.leverArmM
      : null;

  const torqueMagnitudeDeltaNm =
    wetOffset != null && dryOffset != null
      ? wetOffset.torqueMagnitudeNm - dryOffset.torqueMagnitudeNm
      : null;

  let summaryNote: string;
  if (!hasPropellant) {
    summaryNote = "추진제 없음: 건조·습윤 무게중심이 같습니다.";
  } else if (comShiftDistanceM !== null && comShiftDistanceM > OFFSET_TORQUE_ARM_EPSILON_M) {
    const armText =
      leverArmDeltaM !== null
        ? `, 추력 팔길이 변화 ${leverArmDeltaM >= 0 ? "+" : ""}${formatRigidNumber(leverArmDeltaM, 4)} m`
        : "";
    summaryNote = `건조 대비 추진제(${formatRigidNumber(propellantRemainingKg, 3)} kg)로 무게중심이 ${formatRigidNumber(comShiftDistanceM, 4)} m 이동합니다${armText}.`;
  } else {
    summaryNote = `건조 대비 추진제 ${formatRigidNumber(propellantRemainingKg, 3)} kg 포함 (무게중심 이동 0 m).`;
  }

  return {
    hasPropellant,
    dryMassKg,
    wetMassKg,
    propellantRemainingKg,
    dryComM,
    wetComM,
    comShiftM,
    comShiftDistanceM,
    dryOffset,
    wetOffset,
    leverArmDeltaM,
    torqueMagnitudeDeltaNm,
    summaryNote,
  };
}

/** Build the SC-15 S2/S3 input-thrust provenance summary line. */
function buildInputThrustSummary(
  thrusters: readonly ThrustOverlayThrusterEntry[],
  forceUnit: ForceDisplayUnit,
): InputThrustBadgeSummary | null {
  if (thrusters.length === 0) return null;

  const inputBadges = rankBadgesByStrength(thrusters.map((t) => t.badge));
  const weakestBadge = weakestOverlayBadge(inputBadges);
  const anyOutOfCatalog = thrusters.some((t) => t.outOfCatalog);
  const displayBadgeLabel = formatThrustBadgeLabel(weakestBadge, anyOutOfCatalog);

  const ratedValues = thrusters
    .map((t) => t.ratedThrustN ?? t.thrustN)
    .filter((v) => Number.isFinite(v));
  const firstVal = ratedValues[0];
  const allEqual =
    firstVal !== undefined &&
    ratedValues.every((v) => Math.abs(v - firstVal) <= 1e-9 * Math.max(1, Math.abs(firstVal)));

  let summaryText: string;
  if (allEqual && firstVal !== undefined) {
    const unitForRated = resolveForceDisplayUnit(firstVal, { autoForceUnit: true });
    summaryText = `입력 추력: 노즐당 ${formatThrustForce(firstVal, unitForRated)}`;
  } else {
    const sumN = compensatedSum(thrusters.map((t) => t.thrustN));
    summaryText = `입력 추력: 추력기 ${thrusters.length}기 합계 ${formatThrustForce(sumN, forceUnit)}`;
  }

  return {
    inputBadges,
    weakestBadge,
    weakestBadgeLabel: VALUE_BADGE_LABELS[weakestBadge],
    anyOutOfCatalog,
    displayBadgeLabel,
    summaryText,
  };
}

// ---------------------------------------------------------------------------
// 7. Empty & Server-Authoritative Builders (`X-06` Adapter)
// ---------------------------------------------------------------------------

function buildNoThrustersSnapshot(
  options: ThrustOverlayOptions = {},
  assemblyRef?: {
    readonly dryMassKg: number;
    readonly wetMassKg: number;
    readonly propellantRemainingKg: number;
    readonly dryComM: Vec3 | null;
    readonly wetComM: Vec3 | null;
  } | null,
): ThrustOverlaySnapshot {
  const stale = options.engineOnline === false;
  const forceUnit = options.forceUnit ?? "N";
  const dryMassKg = assemblyRef?.dryMassKg ?? options.dryReference?.totalMassKg ?? 0;
  const wetMassKg = assemblyRef?.wetMassKg ?? dryMassKg;
  const propKg = assemblyRef?.propellantRemainingKg ?? Math.max(0, wetMassKg - dryMassKg);
  const dryComM = assemblyRef?.dryComM ?? options.dryReference?.centerOfMassM ?? null;
  const wetComM = assemblyRef?.wetComM ?? dryComM;

  return {
    evidenceLevel: THRUST_OVERLAY_EVIDENCE_LEVEL,
    evidenceLabel: THRUST_OVERLAY_EVIDENCE_LABEL,
    honestyBanner: THRUST_OVERLAY_HONESTY_BANNER,
    frameLabel: THRUST_OVERLAY_FRAME_LABEL,
    status: "no_thrusters",
    basis: "max_thrust",
    timeS: null,
    hasSchedule: false,
    totalThrusterCount: 0,
    countedThrusterCount: 0,
    firingThrusterCount: 0,
    coupleOnly: true,
    forceUnit,
    massKg: wetMassKg,
    centerOfMassM: wetComM,
    propellantRemainingByTank: {},
    forceN: ZERO_VEC3,
    forceMagnitudeN: 0,
    formattedForceMagnitude: formatThrustForce(0, forceUnit),
    direction: null,
    formattedDirection: null,
    centerOfThrustM: null,
    formattedCenterOfThrust: null,
    torqueNm: ZERO_VEC3,
    torqueMagnitudeNm: 0,
    formattedTorque: formatTorqueVec3(ZERO_VEC3),
    momentArmM: null,
    formattedMomentArm: null,
    axialTorqueNm: null,
    offsetMoment: null,
    dryWetComparison: buildDryWetComparison({
      dryMassKg,
      wetMassKg,
      propellantRemainingKg: propKg,
      dryComM,
      wetComM,
      thrusters: [],
      activeForceN: ZERO_VEC3,
      activeWetOffset: null,
    }),
    thrusters: [],
    byActuatorId: {},
    computedBadge: "sim",
    badge: "default",
    inputBadges: [],
    inputThrustSummary: null,
    basisNote: THRUST_NO_THRUSTERS_LABEL,
    propellantNote: THRUST_PROPELLANT_FULL_NOTE,
    statusNote: THRUST_NO_THRUSTERS_LABEL,
    assumptions: THRUST_OVERLAY_DEFAULT_ASSUMPTIONS,
    source: {
      ref: "조립체에 등록된 추력기 액추에이터가 없습니다.",
      locator: "apps/studio/src/inspector/thrust-overlay.ts#buildNoThrustersSnapshot",
    },
    stale,
    lastComputedAt: options.lastComputedAt ?? null,
    scheduleTimePresets: [],
  };
}

/**
 * Build a `ThrustOverlaySnapshot` directly from a server-authoritative
 * `kinetra_engine.statics.thrust_center.ThrustCenter` JSON payload (X-06, D4).
 *
 * Preserves the server's exact `force`, `torque`, `center`, `direction`, `moment_arm`,
 * `axial_torque`, `basis_note`, `propellant_note`, and `input_badges` verbatim.
 */
export function buildThrustOverlayFromServerResult(
  raw: RawServerThrustCenter,
  project: Project | null = null,
  options: ThrustOverlayOptions = {},
): ThrustOverlaySnapshot {
  const design = project?.design;
  const partById = new Map((design?.parts ?? []).map((p) => [p.id, p]));
  const instById = new Map((design?.instances ?? []).map((i) => [i.id, i]));
  const actById = new Map((design?.actuators ?? []).map((a) => [a.id, a]));
  const projectThrusters = (design?.actuators ?? []).filter((a) => a.kind === "thruster");
  const totalThrusterCount = Math.max(projectThrusters.length, raw.thrusters.length);
  const presets = project ? deriveScheduleTimePresets(project) : [];

  if (totalThrusterCount === 0 && raw.thrusters.length === 0) {
    const com = toVec3(raw.center_of_mass);
    return buildNoThrustersSnapshot(options, {
      dryMassKg: options.dryReference?.totalMassKg ?? raw.mass,
      wetMassKg: raw.mass,
      propellantRemainingKg: compensatedSum(Object.values(raw.propellant)),
      dryComM: options.dryReference?.centerOfMassM ?? com,
      wetComM: com,
    });
  }

  const stale = options.engineOnline === false;
  const comM = toVec3(raw.center_of_mass);
  const forceN = toVec3(raw.force);
  const torqueNm = toVec3(raw.torque);
  const forceMag = length3(forceN);
  const torqueMag = length3(torqueNm);
  const forceUnit = resolveForceDisplayUnit(forceMag, options);
  const direction = raw.direction !== null ? toVec3(raw.direction) : null;
  const centerOfThrustM = raw.center !== null ? toVec3(raw.center) : null;
  const axialTorqueNm = raw.axial_torque !== null ? toVec3(raw.axial_torque) : null;
  const coupleOnly = centerOfThrustM === null;

  const thrusters: ThrustOverlayThrusterEntry[] = raw.thrusters.map((tf) => {
    const act = actById.get(tf.actuator);
    const inst = instById.get(tf.instance);
    const part = inst ? partById.get(inst.part) ?? null : null;
    const ratedSpec = part ? findSpec(part, "rated_thrust") : null;
    const ratedThrustN = tf.rated_thrust_n ?? ratedSpec?.value ?? null;
    const outOfCatalog = isThrusterOutOfCatalog(ratedThrustN);
    const pt = toVec3(tf.point);
    const dir = toVec3(tf.direction);
    const fVec = scale3(dir, tf.thrust);
    const tVec = cross3(sub3(pt, comM), fVec);

    const curve = part ? findThrustCurve(part) : null;
    const source: Source =
      ratedSpec && tf.badge === ratedSpec.badge
        ? ratedSpec.source
        : curve && tf.badge === curve.badge
          ? curve.source
          : {
              ref: "kinetra_engine.statics.thrust_center (X-06)",
              locator: `ThrustCenter.thrusters[${tf.actuator}]`,
            };

    return {
      actuatorId: tf.actuator,
      instanceId: tf.instance,
      partId: part?.id ?? inst?.part ?? null,
      partName: part?.name ?? tf.instance,
      supplyInstanceId: act?.supply ?? null,
      command: tf.command,
      thrustN: tf.thrust,
      formattedThrust: formatThrustForce(tf.thrust, forceUnit),
      ratedThrustN,
      nozzlePointM: pt,
      direction: dir,
      forceVectorN: fVec,
      torqueAboutComNm: tVec,
      region: null,
      tankEmpty: tf.tank_empty,
      badge: tf.badge,
      badgeLabel: VALUE_BADGE_LABELS[tf.badge],
      outOfCatalog,
      displayBadgeLabel: formatThrustBadgeLabel(tf.badge, outOfCatalog),
      source,
    };
  });

  const byActuatorId: Record<string, ThrustOverlayThrusterEntry> = {};
  for (const entry of thrusters) {
    byActuatorId[entry.actuatorId] = entry;
  }

  const firingThrusterCount = thrusters.filter((t) => t.thrustN > 0).length;
  const inputBadges = rankBadgesByStrength([
    ...raw.input_badges,
    ...thrusters.map((t) => t.badge),
  ]);
  const badge: ValueBadgeKind =
    inputBadges.length > 0 ? weakestOverlayBadge(inputBadges) : "sim";

  const offsetMoment = computeOffsetMomentDisclosure(thrusters, comM, forceN, torqueNm);
  // Preserve authoritative server values for center/moment_arm/axial_torque verbatim.
  const exactOffsetMoment: OffsetMomentDisclosure = {
    ...offsetMoment,
    nearestPointOnThrustLineM: centerOfThrustM,
    leverArmVectorM: centerOfThrustM ? sub3(centerOfThrustM, comM) : null,
    leverArmM: raw.moment_arm,
    axialTorqueNm,
    axialTorqueMagnitudeNm: axialTorqueNm ? length3(axialTorqueNm) : null,
    offsetTorqueNm: axialTorqueNm ? sub3(torqueNm, axialTorqueNm) : null,
    offsetTorqueMagnitudeNm: axialTorqueNm ? length3(sub3(torqueNm, axialTorqueNm)) : null,
  };

  const propellantRemainingKg = compensatedSum(Object.values(raw.propellant));
  const dryMassKg =
    options.dryReference?.totalMassKg ?? Math.max(0, raw.mass - propellantRemainingKg);
  const dryComM = options.dryReference?.centerOfMassM ?? (propellantRemainingKg <= 1e-12 ? comM : null);

  const dryWetComparison = buildDryWetComparison({
    dryMassKg,
    wetMassKg: raw.mass,
    propellantRemainingKg,
    dryComM,
    wetComM: comM,
    thrusters,
    activeForceN: forceN,
    activeWetOffset: exactOffsetMoment,
  });

  let status: ThrustOverlayStatus;
  let statusNote: string | null = null;
  if (thrusters.length === 0 || (firingThrusterCount === 0 && torqueMag <= TORQUE_EPSILON_NM)) {
    status = "all_off_at_time";
    statusNote = THRUST_ALL_OFF_AT_TIME_NOTE;
  } else if (coupleOnly) {
    status = "couple_only";
    statusNote = THRUST_COUPLE_ONLY_NOTE;
  } else {
    status = "active";
  }

  const inputThrustSummary = buildInputThrustSummary(thrusters, forceUnit);

  return {
    evidenceLevel: THRUST_OVERLAY_EVIDENCE_LEVEL,
    evidenceLabel: THRUST_OVERLAY_EVIDENCE_LABEL,
    honestyBanner: THRUST_OVERLAY_HONESTY_BANNER,
    frameLabel: THRUST_OVERLAY_FRAME_LABEL,
    status,
    basis: raw.basis,
    timeS: raw.time,
    hasSchedule: raw.basis === "schedule",
    totalThrusterCount,
    countedThrusterCount: thrusters.length,
    firingThrusterCount,
    coupleOnly,
    forceUnit,
    massKg: raw.mass,
    centerOfMassM: comM,
    propellantRemainingByTank: { ...raw.propellant },
    forceN,
    forceMagnitudeN: forceMag,
    formattedForceMagnitude: formatThrustForce(forceMag, forceUnit),
    direction,
    formattedDirection: direction ? formatDirectionVec3(direction) : null,
    centerOfThrustM,
    formattedCenterOfThrust: centerOfThrustM ? formatPointVec3(centerOfThrustM) : null,
    torqueNm,
    torqueMagnitudeNm: torqueMag,
    formattedTorque: formatTorqueVec3(torqueNm),
    momentArmM: raw.moment_arm,
    formattedMomentArm:
      raw.moment_arm !== null ? `${formatRigidNumber(raw.moment_arm, 4)} m` : null,
    axialTorqueNm,
    offsetMoment: exactOffsetMoment,
    dryWetComparison,
    thrusters,
    byActuatorId,
    computedBadge: "sim",
    badge,
    inputBadges,
    inputThrustSummary,
    basisNote: raw.basis_note,
    propellantNote: raw.propellant_note,
    statusNote,
    assumptions:
      raw.assumptions && raw.assumptions.length > 0
        ? [...raw.assumptions]
        : THRUST_OVERLAY_DEFAULT_ASSUMPTIONS,
    source: {
      ref: `kinetra_engine.statics.thrust_center (X-06, ${raw.basis_note})`,
      locator: "packages/engine/src/kinetra_engine/statics/thrust_center.py#thrust_center",
    },
    stale,
    lastComputedAt: options.lastComputedAt ?? null,
    scheduleTimePresets: presets,
  };
}

// ---------------------------------------------------------------------------
// 8. Pure Client Mirror Evaluator (Matches X-06 `thrust_center.py` Equations)
// ---------------------------------------------------------------------------

function lookupMassProps(
  source: ReadonlyMap<string, MassProperties> | Readonly<Record<string, MassProperties>>,
  instanceId: string,
): MassProperties | undefined {
  if (source instanceof Map) {
    return source.get(instanceId);
  }
  return (source as Readonly<Record<string, MassProperties>>)[instanceId];
}

/**
 * Evaluate a `ThrustOverlaySnapshot` from a `Project`, server-computed per-instance
 * `MassProperties` (B-01a / B-02), and optional tank propellant stores (X-01c).
 *
 * Implements the exact X-06 `thrust_center(model, t)` mathematics:
 * - Schedule detection: ANY schedule entry referencing a thruster actuator activates `"schedule"`
 *   basis (even if all commands are 0).
 * - Valve openings: touching positive entries merge; command-0 entries close the valve.
 * - Propellant consumption: exact trapezoid+tail integral of thrust curve * `propellant_flow / rated_thrust`.
 * - Shared tank depletion: `remaining = max(0, initial - totalAsked)`; thrusters whose tank is
 *   depleted (`totalAsked >= initial`) produce 0 thrust with `tankEmpty = true`.
 * - Dry & wet CoM: computed using compensated summation over server `MassProperties` + tank cavity
 *   centroids, enabling direct dry-vs-wet CoM and offset moment comparison.
 * - Throws `RangeError` if the design has a thruster schedule and `timeS` is missing, negative,
 *   or non-finite (mirroring `thrust_center.py`'s `ValueError`).
 */
export function computeThrustOverlayFromProject(
  project: Project,
  massPropertiesByInstance:
    | ReadonlyMap<string, MassProperties>
    | Readonly<Record<string, MassProperties>>,
  options: ThrustOverlayOptions & {
    readonly propellantStores?: readonly TankPropellantStoreInput[];
    /** Optional precomputed dry assembly overlay snapshot to reuse CoM if desired. */
    readonly assemblySnapshot?: AssemblyOverlaySnapshot | null;
  } = {},
): ThrustOverlaySnapshot {
  const design = project.design;
  const instances = design?.instances ?? [];
  const parts = design?.parts ?? [];
  const materials = design?.materials ?? [];
  const actuators = design?.actuators ?? [];

  const partById = new Map(parts.map((p) => [p.id, p]));
  const materialById = new Map(materials.map((m) => [m.id, m]));
  const instanceById = new Map(instances.map((i) => [i.id, i]));

  const storeByTank = new Map<string, TankPropellantStoreInput>();
  for (const store of options.propellantStores ?? []) {
    storeByTank.set(store.instanceId, store);
  }

  // Canonical actuator ID order (mirrors `compile_thrust`).
  const thrusterActuators: Actuator[] = actuators
    .filter((a) => a.kind === "thruster")
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Build dry assembly overlay first so dry CoM is always available.
  const baseMassInputs: AssemblyInstanceMassInput[] = [];
  for (const inst of instances) {
    const mp = lookupMassProps(massPropertiesByInstance, inst.id);
    if (!mp) continue;
    const part = partById.get(inst.part) ?? null;
    const mat = inst.material ? (materialById.get(inst.material) ?? null) : null;
    const store = storeByTank.get(inst.id);
    baseMassInputs.push({
      instance: inst,
      part,
      material: mat,
      massProperties: mp,
      propellantMassKg: store?.initialMassKg ?? 0,
      propellantLocalCentroidM: store?.localCentroidM ?? null,
      propellantBadges: store?.inputBadges,
      propellantSource: store?.source ?? null,
    });
  }

  const dryAssembly =
    options.assemblySnapshot ?? computeAssemblyOverlay(baseMassInputs, { mode: "dry" });

  if (thrusterActuators.length === 0) {
    const startWet = computeAssemblyOverlay(baseMassInputs, { mode: "wet" });
    return buildNoThrustersSnapshot(options, {
      dryMassKg: dryAssembly.dryTotalMassKg,
      wetMassKg: startWet.wetTotalMassKg,
      propellantRemainingKg: startWet.propellantTotalMassKg,
      dryComM: dryAssembly.dryCenterOfMassM,
      wetComM: startWet.wetCenterOfMassM,
    });
  }

  const thrusterIds = new Set(thrusterActuators.map((a) => a.id));
  const actuateEntries = getScheduleActuateEntries(project);
  const scheduled = actuateEntries.some((e) => thrusterIds.has(e.actuator));

  let evalTimeS: number | null = null;
  if (scheduled) {
    if (options.timeS === undefined || options.timeS === null) {
      throw new RangeError(
        "the design has a thruster schedule: give the time timeS [s] to compute the thrust at",
      );
    }
    if (!Number.isFinite(options.timeS) || options.timeS < 0) {
      throw new RangeError(`timeS must be finite and not negative, got ${options.timeS}`);
    }
    evalTimeS = options.timeS;
  }

  // Pre-read each thruster's curve, specs, nozzle geometry, and openings.
  interface CompiledLocalThruster {
    readonly actuator: Actuator;
    readonly instance: Instance;
    readonly part: PartDef;
    readonly curve: Curve;
    readonly ratedThrustSpec: SpecDef;
    readonly propellantFlowSpec: SpecDef;
    readonly worldNozzlePointM: Vec3;
    readonly worldDirection: Vec3;
    readonly openings: readonly ThrusterOpeningInterval[];
  }

  const compiledThrusters: CompiledLocalThruster[] = [];
  for (const act of thrusterActuators) {
    const inst = instanceById.get(act.instance);
    if (!inst) continue;
    const part = partById.get(inst.part);
    if (!part) continue;
    const curve = findThrustCurve(part);
    const ratedSpec = findSpec(part, "rated_thrust");
    const flowSpec = findSpec(part, "propellant_flow");
    const nozzleSnap = part.snap_points?.find((s) => s.id === "nozzle") ?? null;
    if (!curve || !ratedSpec || !flowSpec || !nozzleSnap) continue;

    const params = resolveInstanceParams(part, inst);
    const localNozzlePos = evalPartPosition(nozzleSnap.position, params);
    // Nozzle +Z is exhaust direction -> force on the part is along local -Z of the nozzle snap frame.
    const localExhaust = rotateVec3ByQuat({ x: 0, y: 0, z: 1 }, nozzleSnap.orientation);
    const localForceDir = normalize3({
      x: -localExhaust.x,
      y: -localExhaust.y,
      z: -localExhaust.z,
    });

    const posePos = inst.pose.position;
    const poseOri: Quaternion = inst.pose.orientation;
    const worldNozzlePointM = transformPoint(localNozzlePos, posePos, poseOri);
    const worldDirection = normalize3(rotateVec3ByQuat(localForceDir, poseOri));

    compiledThrusters.push({
      actuator: act,
      instance: inst,
      part,
      curve,
      ratedThrustSpec: ratedSpec,
      propellantFlowSpec: flowSpec,
      worldNozzlePointM,
      worldDirection,
      openings: buildThrusterOpenings(actuateEntries, act.id),
    });
  }

  // Compute tank propellant asked & remaining at `evalTimeS` (exact X-06 rule).
  const askedByTank = new Map<string, number>();
  if (scheduled && evalTimeS !== null) {
    for (const ct of compiledThrusters) {
      const supplyId = ct.actuator.supply ?? null;
      if (!supplyId) continue;
      const k = ct.propellantFlowSpec.value / ct.ratedThrustSpec.value;
      const impulse = computeOpeningImpulse(ct.curve, ct.openings, 0, evalTimeS);
      askedByTank.set(supplyId, (askedByTank.get(supplyId) ?? 0) + impulse * k);
    }
  }

  const propellantRemainingByTank: Record<string, number> = {};
  const emptyTanks = new Set<string>();
  for (const [tankId, store] of storeByTank.entries()) {
    const asked = askedByTank.get(tankId) ?? 0;
    const rem = Math.max(0, store.initialMassKg - asked);
    propellantRemainingByTank[tankId] = rem;
    if (asked >= store.initialMassKg && (scheduled || store.initialMassKg <= 0)) {
      emptyTanks.add(tankId);
    }
  }

  // Recompute wet assembly mass & CoM using remaining propellant at `evalTimeS`.
  const wetMassInputs: AssemblyInstanceMassInput[] = baseMassInputs.map((input) => {
    const store = storeByTank.get(input.instance.id);
    if (!store) return input;
    return {
      ...input,
      propellantMassKg: propellantRemainingByTank[input.instance.id] ?? 0,
    };
  });
  const wetAssembly = computeAssemblyOverlay(wetMassInputs, { mode: "wet" });
  const activeMassKg = wetAssembly.wetTotalMassKg;
  const activeComM = wetAssembly.wetCenterOfMassM ?? ZERO_VEC3;

  // Evaluate each thruster active at `evalTimeS` (or all thrusters at max thrust when unscheduled).
  interface RawEvaluatedThruster {
    readonly compiled: CompiledLocalThruster;
    readonly command: number;
    readonly thrustN: number;
    readonly region: "steady" | "ramp";
    readonly tankEmpty: boolean;
    readonly badge: ValueBadgeKind;
    readonly source: Source;
  }

  const evaluated: RawEvaluatedThruster[] = [];
  for (const ct of compiledThrusters) {
    let command: number;
    let openedAt: number | null;
    if (scheduled && evalTimeS !== null) {
      const activeOpening = ct.openings.find(
        (o) => o.start <= evalTimeS! && evalTimeS! < o.end,
      );
      if (!activeOpening) continue;
      command = activeOpening.command;
      openedAt = activeOpening.openedAt;
    } else {
      command = 1.0;
      openedAt = null;
    }

    const supplyId = ct.actuator.supply ?? null;
    const tankEmpty = supplyId !== null && emptyTanks.has(supplyId);
    const pts = ct.curve.points;
    const maxCurveThrust = Math.max(...pts.map((p) => p.y));
    const lastCurveTime = pts.length > 0 ? pts[pts.length - 1]!.x : 0;

    const steady =
      openedAt === null
        ? maxCurveThrust === ct.ratedThrustSpec.value
        : (evalTimeS! - openedAt) >= lastCurveTime;

    let thrustN: number;
    if (tankEmpty) {
      thrustN = 0;
    } else if (openedAt === null) {
      thrustN = maxCurveThrust;
    } else {
      thrustN = command * evaluateThrustCurveAt(ct.curve, evalTimeS! - openedAt);
    }

    const badge: ValueBadgeKind = steady ? ct.ratedThrustSpec.badge : ct.curve.badge;
    const source: Source = steady ? ct.ratedThrustSpec.source : ct.curve.source;

    evaluated.push({
      compiled: ct,
      command,
      thrustN,
      region: steady ? "steady" : "ramp",
      tankEmpty,
      badge,
      source,
    });
  }

  // Sum resultant force & build thruster entries.
  const preliminaryForceN: Vec3 = {
    x: compensatedSum(evaluated.map((e) => e.thrustN * e.compiled.worldDirection.x)),
    y: compensatedSum(evaluated.map((e) => e.thrustN * e.compiled.worldDirection.y)),
    z: compensatedSum(evaluated.map((e) => e.thrustN * e.compiled.worldDirection.z)),
  };
  const forceMag = length3(preliminaryForceN);
  const forceUnit = resolveForceDisplayUnit(forceMag, options);

  const thrusters: ThrustOverlayThrusterEntry[] = evaluated.map((ev) => {
    const fVec = scale3(ev.compiled.worldDirection, ev.thrustN);
    const tVec = cross3(sub3(ev.compiled.worldNozzlePointM, activeComM), fVec);
    const ratedThrustN = ev.compiled.ratedThrustSpec.value;
    const outOfCatalog = isThrusterOutOfCatalog(ratedThrustN);
    return {
      actuatorId: ev.compiled.actuator.id,
      instanceId: ev.compiled.instance.id,
      partId: ev.compiled.part.id,
      partName: ev.compiled.part.name,
      supplyInstanceId: ev.compiled.actuator.supply ?? null,
      command: ev.command,
      thrustN: ev.thrustN,
      formattedThrust: formatThrustForce(ev.thrustN, forceUnit),
      ratedThrustN,
      nozzlePointM: ev.compiled.worldNozzlePointM,
      direction: ev.compiled.worldDirection,
      forceVectorN: fVec,
      torqueAboutComNm: tVec,
      region: ev.region,
      tankEmpty: ev.tankEmpty,
      badge: ev.badge,
      badgeLabel: VALUE_BADGE_LABELS[ev.badge],
      outOfCatalog,
      displayBadgeLabel: formatThrustBadgeLabel(ev.badge, outOfCatalog),
      source: ev.source,
    };
  });

  const byActuatorId: Record<string, ThrustOverlayThrusterEntry> = {};
  for (const entry of thrusters) {
    byActuatorId[entry.actuatorId] = entry;
  }

  const offsetMoment = computeOffsetMomentDisclosure(thrusters, activeComM, preliminaryForceN);
  const coupleOnly = offsetMoment.nearestPointOnThrustLineM === null;
  const direction = coupleOnly ? null : normalize3(preliminaryForceN);
  const firingThrusterCount = thrusters.filter((t) => t.thrustN > 0).length;

  const propellantRemainingKg = compensatedSum(Object.values(propellantRemainingByTank));
  const dryWetComparison = buildDryWetComparison({
    dryMassKg: dryAssembly.dryTotalMassKg,
    wetMassKg: activeMassKg,
    propellantRemainingKg,
    dryComM: dryAssembly.dryCenterOfMassM,
    wetComM: wetAssembly.wetCenterOfMassM,
    thrusters,
    activeForceN: preliminaryForceN,
    activeWetOffset: offsetMoment,
  });

  const basis: ThrustCalculationBasis = scheduled ? "schedule" : "max_thrust";
  const basisNote = formatThrustBasisNote(basis, evalTimeS);
  const propellantNote = scheduled ? THRUST_PROPELLANT_DRAWN_NOTE : THRUST_PROPELLANT_FULL_NOTE;

  let status: ThrustOverlayStatus;
  let statusNote: string | null = null;
  if (
    thrusters.length === 0 ||
    (firingThrusterCount === 0 && offsetMoment.torqueMagnitudeNm <= TORQUE_EPSILON_NM)
  ) {
    status = "all_off_at_time";
    statusNote = THRUST_ALL_OFF_AT_TIME_NOTE;
  } else if (coupleOnly) {
    status = "couple_only";
    statusNote = THRUST_COUPLE_ONLY_NOTE;
  } else {
    status = "active";
  }

  const inputBadges = rankBadgesByStrength(thrusters.map((t) => t.badge));
  const badge: ValueBadgeKind =
    inputBadges.length > 0 ? weakestOverlayBadge(inputBadges) : "sim";
  const inputThrustSummary = buildInputThrustSummary(thrusters, forceUnit);
  const stale = options.engineOnline === false;
  const presets = deriveScheduleTimePresets(project);

  return {
    evidenceLevel: THRUST_OVERLAY_EVIDENCE_LEVEL,
    evidenceLabel: THRUST_OVERLAY_EVIDENCE_LABEL,
    honestyBanner: THRUST_OVERLAY_HONESTY_BANNER,
    frameLabel: THRUST_OVERLAY_FRAME_LABEL,
    status,
    basis,
    timeS: evalTimeS,
    hasSchedule: scheduled,
    totalThrusterCount: thrusterActuators.length,
    countedThrusterCount: thrusters.length,
    firingThrusterCount,
    coupleOnly,
    forceUnit,
    massKg: activeMassKg,
    centerOfMassM: wetAssembly.wetCenterOfMassM,
    propellantRemainingByTank,
    forceN: preliminaryForceN,
    forceMagnitudeN: forceMag,
    formattedForceMagnitude: formatThrustForce(forceMag, forceUnit),
    direction,
    formattedDirection: direction ? formatDirectionVec3(direction) : null,
    centerOfThrustM: offsetMoment.nearestPointOnThrustLineM,
    formattedCenterOfThrust: offsetMoment.nearestPointOnThrustLineM
      ? formatPointVec3(offsetMoment.nearestPointOnThrustLineM)
      : null,
    torqueNm: offsetMoment.torqueNm,
    torqueMagnitudeNm: offsetMoment.torqueMagnitudeNm,
    formattedTorque: formatTorqueVec3(offsetMoment.torqueNm),
    momentArmM: offsetMoment.leverArmM,
    formattedMomentArm:
      offsetMoment.leverArmM !== null
        ? `${formatRigidNumber(offsetMoment.leverArmM, 4)} m`
        : null,
    axialTorqueNm: offsetMoment.axialTorqueNm,
    offsetMoment,
    dryWetComparison,
    thrusters,
    byActuatorId,
    computedBadge: "sim",
    badge,
    inputBadges,
    inputThrustSummary,
    basisNote,
    propellantNote,
    statusNote,
    assumptions: THRUST_OVERLAY_DEFAULT_ASSUMPTIONS,
    source: {
      ref: `추력중심·추력선 정적 합산 (X-06 호환 L0 해석 계산, ${basisNote})`,
      locator: "apps/studio/src/inspector/thrust-overlay.ts#computeThrustOverlayFromProject",
    },
    stale,
    lastComputedAt: options.lastComputedAt ?? null,
    scheduleTimePresets: presets,
  };
}

// ---------------------------------------------------------------------------
// 9. SC-15 S2 / S3 Panel View-Model Builder
// ---------------------------------------------------------------------------

/**
 * Build the SC-15 S2 / S3 right-panel `"조립 보조 → 추력"` view model from a
 * `ThrustOverlaySnapshot` and current visibility switch state.
 */
export function buildThrustPanelViewModel(
  snapshot: ThrustOverlaySnapshot,
  visible: boolean,
): ThrustPanelViewModel {
  if (snapshot.status === "no_thrusters") {
    return {
      headerTitle: `추력 · ${THRUST_NO_THRUSTERS_LABEL}`,
      switchChecked: false,
      switchDisabled: true,
      switchDisabledReason: THRUST_NO_THRUSTERS_SWITCH_REASON,
      timeSelectorDisabled: true,
      selectedTimeS: null,
      timePresets: [],
      basisNote: THRUST_NO_THRUSTERS_LABEL,
      propellantShortNote: null,
      propellantNote: snapshot.propellantNote,
      status: snapshot.status,
      statusBanner: THRUST_NO_THRUSTERS_LABEL,
      showReadouts: false,
      readoutHeading: THRUST_NO_THRUSTERS_LABEL,
      forceText: "–",
      forceUnit: snapshot.forceUnit,
      directionText: null,
      centerOfThrustText: null,
      torqueText: formatTorqueVec3(ZERO_VEC3),
      leverArmText: null,
      frameLabel: snapshot.frameLabel,
      computedBadge: "sim",
      inputThrustSummary: null,
      dryWetSummary: snapshot.dryWetComparison.summaryNote,
      honestyBanner: snapshot.honestyBanner,
      stale: snapshot.stale,
      lastComputedAt: snapshot.lastComputedAt,
    };
  }

  const headerSuffix = snapshot.hasSchedule ? "스케줄 있음" : "스케줄 없음";
  const readoutHeading = `읽기 값 · 켜진 추력기 ${snapshot.firingThrusterCount}개`;

  return {
    headerTitle: `추력 · ${headerSuffix}`,
    switchChecked: visible,
    switchDisabled: false,
    switchDisabledReason: null,
    timeSelectorDisabled: !snapshot.hasSchedule,
    selectedTimeS: snapshot.timeS,
    timePresets: snapshot.scheduleTimePresets,
    basisNote: snapshot.basisNote,
    propellantShortNote: snapshot.hasSchedule ? null : THRUST_PROPELLANT_FULL_SHORT_LABEL,
    propellantNote: snapshot.propellantNote,
    status: snapshot.status,
    statusBanner: snapshot.statusNote,
    showReadouts: true,
    readoutHeading,
    forceText: snapshot.formattedForceMagnitude,
    forceUnit: snapshot.forceUnit,
    directionText: snapshot.formattedDirection,
    centerOfThrustText: snapshot.formattedCenterOfThrust,
    torqueText: snapshot.formattedTorque,
    leverArmText: snapshot.formattedMomentArm,
    frameLabel: snapshot.frameLabel,
    computedBadge: snapshot.computedBadge,
    inputThrustSummary: snapshot.inputThrustSummary,
    dryWetSummary: snapshot.dryWetComparison.summaryNote,
    honestyBanner: snapshot.honestyBanner,
    stale: snapshot.stale,
    lastComputedAt: snapshot.lastComputedAt,
  };
}

// ---------------------------------------------------------------------------
// 10. Viewport 3D -> 2D Thrust Overlay Projector
// ---------------------------------------------------------------------------

/** Build 2D arrowhead wing segments pointing from `(x1, y1)` toward `(x2, y2)`. */
function buildArrowHeadSegments(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  headLengthPx = 10,
  halfAngleRad = Math.PI / 6,
): readonly ScreenLineSegment[] {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len = Math.hypot(dx, dy);
  if (!Number.isFinite(len) || len < 1e-3) return [];
  const ux = dx / len;
  const uy = dy / len;
  const cos = Math.cos(halfAngleRad);
  const sin = Math.sin(halfAngleRad);

  // Rotate (-u) by ±halfAngleRad.
  const bx = -ux;
  const by = -uy;
  const leftX = x2 + headLengthPx * (bx * cos - by * sin);
  const leftY = y2 + headLengthPx * (bx * sin + by * cos);
  const rightX = x2 + headLengthPx * (bx * cos + by * sin);
  const rightY = y2 + headLengthPx * (-bx * sin + by * cos);

  return [
    { x1: x2, y1: y2, x2: leftX, y2: leftY },
    { x1: x2, y1: y2, x2: rightX, y2: rightY },
  ];
}

/**
 * Project a `ThrustOverlaySnapshot` onto 2D viewport screen coordinates using the workbench
 * right-handed +Z up perspective camera (`projectWorldToScreen`).
 *
 * Uses original geometric markers (diamond CoT reticle + directional thrust vector arrow +
 * dashed CoM-to-CoT lever arm segment + dry/wet CoM shift indicator) — never borrows glyphs
 * or styling from other products (SC-15 4.2).
 */
export function projectThrustOverlay(
  snapshot: ThrustOverlaySnapshot,
  camera: CameraState,
  viewport: ViewportSize,
  options: ProjectThrustOverlayOptions = {},
): ThrustOverlayProjection {
  const visible = options.visible ?? true;
  if (!visible || snapshot.status === "no_thrusters") {
    return {
      visible,
      status: snapshot.status,
      cotMarker: null,
      thrustLine: null,
      leverArmLine: null,
      dryWetShiftLine: null,
      thrusterVectors: [],
      callout: null,
    };
  }

  const radiusPx = clampPx(options.markerRadiusPx ?? DEFAULT_COT_MARKER_RADIUS_PX, 5, 22);
  const thrustLineLengthM =
    options.thrustLineLengthM !== undefined && options.thrustLineLengthM > 0
      ? options.thrustLineLengthM
      : DEFAULT_THRUST_LINE_LENGTH_M;
  const thrusterVecLenM =
    options.thrusterVectorLengthM !== undefined && options.thrusterVectorLengthM > 0
      ? options.thrusterVectorLengthM
      : 0.35;

  let cotMarker: ProjectedCotMarker | null = null;
  let thrustLine: ProjectedThrustLine | null = null;
  let leverArmLine: ProjectedLeverArmLine | null = null;

  if (!snapshot.coupleOnly && snapshot.centerOfThrustM && snapshot.direction) {
    const cotWorld = snapshot.centerOfThrustM;
    const cotScreen = projectWorldToScreen(cotWorld, camera, viewport);
    const top = { x: cotScreen.x, y: cotScreen.y - radiusPx };
    const right = { x: cotScreen.x + radiusPx, y: cotScreen.y };
    const bottom = { x: cotScreen.x, y: cotScreen.y + radiusPx };
    const left = { x: cotScreen.x - radiusPx, y: cotScreen.y };

    cotMarker = {
      worldM: cotWorld,
      screen: cotScreen,
      radiusPx,
      diamondSegments: [
        { x1: top.x, y1: top.y, x2: right.x, y2: right.y },
        { x1: right.x, y1: right.y, x2: bottom.x, y2: bottom.y },
        { x1: bottom.x, y1: bottom.y, x2: left.x, y2: left.y },
        { x1: left.x, y1: left.y, x2: top.x, y2: top.y },
      ],
    };

    if (options.showThrustLine ?? true) {
      const half = thrustLineLengthM * 0.5;
      const startWorld = sub3(cotWorld, scale3(snapshot.direction, half));
      const endWorld = add3(cotWorld, scale3(snapshot.direction, half));
      const startScreen = projectWorldToScreen(startWorld, camera, viewport);
      const endScreen = projectWorldToScreen(endWorld, camera, viewport);
      const lineVisible = startScreen.visible && endScreen.visible;

      thrustLine = {
        originWorldM: cotWorld,
        startWorldM: startWorld,
        endWorldM: endWorld,
        startScreen,
        endScreen,
        arrowHeadSegments: lineVisible
          ? buildArrowHeadSegments(startScreen.x, startScreen.y, endScreen.x, endScreen.y)
          : [],
        direction: snapshot.direction,
        forceMagnitudeN: snapshot.forceMagnitudeN,
        formattedForce: snapshot.formattedForceMagnitude,
        visible: lineVisible,
      };
    }

    if (
      (options.showLeverArm ?? true) &&
      snapshot.centerOfMassM &&
      snapshot.momentArmM !== null
    ) {
      const comScreen = projectWorldToScreen(snapshot.centerOfMassM, camera, viewport);
      const armVisible = comScreen.visible && cotScreen.visible;
      const offsetMag = snapshot.offsetMoment?.offsetTorqueMagnitudeNm ?? 0;
      leverArmLine = {
        comWorldM: snapshot.centerOfMassM,
        cotWorldM: cotWorld,
        comScreen,
        cotScreen,
        segment: {
          x1: comScreen.x,
          y1: comScreen.y,
          x2: cotScreen.x,
          y2: cotScreen.y,
        },
        leverArmM: snapshot.momentArmM,
        formattedLeverArm: snapshot.formattedMomentArm ?? "0 m",
        offsetTorqueMagnitudeNm: offsetMag,
        formattedOffsetTorque: formatTorqueNm(offsetMag),
        visible: armVisible,
      };
    }
  }

  let dryWetShiftLine: ProjectedDryWetShiftLine | null = null;
  if (
    (options.showDryWetShift ?? true) &&
    snapshot.dryWetComparison.hasPropellant &&
    snapshot.dryWetComparison.dryComM &&
    snapshot.dryWetComparison.wetComM &&
    snapshot.dryWetComparison.comShiftDistanceM !== null
  ) {
    const dryScreen = projectWorldToScreen(snapshot.dryWetComparison.dryComM, camera, viewport);
    const wetScreen = projectWorldToScreen(snapshot.dryWetComparison.wetComM, camera, viewport);
    dryWetShiftLine = {
      dryComWorldM: snapshot.dryWetComparison.dryComM,
      wetComWorldM: snapshot.dryWetComparison.wetComM,
      dryScreen,
      wetScreen,
      segment: {
        x1: dryScreen.x,
        y1: dryScreen.y,
        x2: wetScreen.x,
        y2: wetScreen.y,
      },
      shiftDistanceM: snapshot.dryWetComparison.comShiftDistanceM,
      formattedShiftDistance: `${formatRigidNumber(snapshot.dryWetComparison.comShiftDistanceM, 4)} m`,
      visible: dryScreen.visible && wetScreen.visible,
    };
  }

  const thrusterVectors: ProjectedThrusterVector[] = [];
  if (options.showThrusterVectors ?? true) {
    const maxThrustN = Math.max(
      1e-12,
      ...snapshot.thrusters.map((t) => Math.abs(t.thrustN)),
    );
    const selectedId = options.selectedActuatorId ?? null;
    for (const entry of snapshot.thrusters) {
      const scaledLen =
        entry.thrustN > 0 ? thrusterVecLenM * (0.35 + 0.65 * (entry.thrustN / maxThrustN)) : 0;
      const tipWorld = add3(entry.nozzlePointM, scale3(entry.direction, scaledLen));
      const nozzleScreen = projectWorldToScreen(entry.nozzlePointM, camera, viewport);
      const tipScreen = projectWorldToScreen(tipWorld, camera, viewport);
      thrusterVectors.push({
        actuatorId: entry.actuatorId,
        instanceId: entry.instanceId,
        partName: entry.partName,
        nozzleWorldM: entry.nozzlePointM,
        tipWorldM: tipWorld,
        nozzleScreen,
        tipScreen,
        thrustN: entry.thrustN,
        formattedThrust: entry.formattedThrust,
        command: entry.command,
        tankEmpty: entry.tankEmpty,
        badge: entry.badge,
        displayBadgeLabel: entry.displayBadgeLabel,
        selected: entry.actuatorId === selectedId,
        visible: nozzleScreen.visible && tipScreen.visible,
      });
    }
  }

  // Anchor callout at CoT when available, else at CoM (for pure couples / all-off).
  const anchorWorld = snapshot.centerOfThrustM ?? snapshot.centerOfMassM;
  let callout: ProjectedTorqueCallout | null = null;
  if (anchorWorld) {
    const anchorScreen = projectWorldToScreen(anchorWorld, camera, viewport);
    const padX = 16;
    const padY = 16;
    callout = {
      x: clampPx(anchorScreen.x + radiusPx + 14, padX, Math.max(padX, viewport.width - 210)),
      y: clampPx(anchorScreen.y + radiusPx + 10, padY, Math.max(padY, viewport.height - 64)),
      forceText: snapshot.formattedForceMagnitude,
      torqueText: formatTorqueNm(snapshot.torqueMagnitudeNm),
      leverArmText: snapshot.formattedMomentArm,
      coupleOnly: snapshot.coupleOnly,
      computedBadge: snapshot.computedBadge,
      inputBadge: snapshot.badge,
      inputBadgeLabel: snapshot.inputThrustSummary?.displayBadgeLabel ?? VALUE_BADGE_LABELS[snapshot.badge],
      basisNote: snapshot.basisNote,
      stale: snapshot.stale,
    };
  }

  return {
    visible,
    status: snapshot.status,
    cotMarker,
    thrustLine,
    leverArmLine,
    dryWetShiftLine,
    thrusterVectors,
    callout,
  };
}

// ---------------------------------------------------------------------------
// 11. Parity Verification Helper (Against X-06 `thrust_center.py`)
// ---------------------------------------------------------------------------

/**
 * Compare a `ThrustOverlaySnapshot` against an expected X-06 `thrust_center` result or
 * hand-calculated reference (`force`, `torque`, `center`, `moment_arm`).
 */
export function verifyThrustOverlayParity(
  snapshot: ThrustOverlaySnapshot,
  expected: {
    readonly forceN: Vec3;
    readonly torqueNm: Vec3;
    readonly centerOfThrustM: Vec3 | null;
    readonly momentArmM: number | null;
  },
  tolerances: { readonly relTol?: number; readonly absTol?: number } = {},
): ThrustParityCheckResult {
  const relTol = tolerances.relTol ?? 1e-9;
  const absTol = tolerances.absTol ?? 1e-12;
  const reasons: string[] = [];

  const forceDiffN = distance3(snapshot.forceN, expected.forceN);
  const forceNorm = length3(expected.forceN);
  if (forceDiffN > Math.max(absTol, relTol * forceNorm)) {
    reasons.push(`합력 불일치: 오차=${forceDiffN} N`);
  }

  const torqueDiffNm = distance3(snapshot.torqueNm, expected.torqueNm);
  const torqueNorm = length3(expected.torqueNm);
  if (torqueDiffNm > Math.max(absTol, relTol * torqueNorm)) {
    reasons.push(`토크 불일치: 오차=${torqueDiffNm} N·m`);
  }

  let centerDiffM: number | null = null;
  if (expected.centerOfThrustM === null) {
    if (snapshot.centerOfThrustM !== null) {
      reasons.push("순수 짝힘이어야 하나 추력중심이 null이 아닙니다.");
    }
  } else if (snapshot.centerOfThrustM === null) {
    reasons.push("추력중심이 비어 있습니다(null).");
  } else {
    centerDiffM = distance3(snapshot.centerOfThrustM, expected.centerOfThrustM);
    const centerNorm = length3(expected.centerOfThrustM);
    if (centerDiffM > Math.max(absTol, relTol * centerNorm)) {
      reasons.push(`추력중심 불일치: 오차=${centerDiffM} m`);
    }
  }

  let momentArmDiffM: number | null = null;
  if (expected.momentArmM === null) {
    if (snapshot.momentArmM !== null) {
      reasons.push("순수 짝힘이어야 하나 팔길이가 null이 아닙니다.");
    }
  } else if (snapshot.momentArmM === null) {
    reasons.push("팔길이가 비어 있습니다(null).");
  } else {
    momentArmDiffM = Math.abs(snapshot.momentArmM - expected.momentArmM);
    if (momentArmDiffM > Math.max(absTol, relTol * Math.abs(expected.momentArmM))) {
      reasons.push(`팔길이 불일치: 오차=${momentArmDiffM} m`);
    }
  }

  return {
    matches: reasons.length === 0,
    forceDiffN,
    torqueDiffNm,
    centerDiffM,
    momentArmDiffM,
    reasons,
  };
}

// ---------------------------------------------------------------------------
// 12. Observable Controller (`ThrustOverlay`)
// ---------------------------------------------------------------------------

type CachedThrustSource =
  | { readonly kind: "empty" }
  | {
      readonly kind: "project";
      readonly project: Project;
      readonly massPropertiesByInstance:
        | ReadonlyMap<string, MassProperties>
        | Readonly<Record<string, MassProperties>>;
      readonly propellantStores: readonly TankPropellantStoreInput[];
      readonly extraOptions: ThrustOverlayOptions;
    }
  | {
      readonly kind: "server_result";
      readonly raw: RawServerThrustCenter;
      readonly project: Project | null;
      readonly extraOptions: ThrustOverlayOptions;
    };

/**
 * Stateful, framework-agnostic controller for the center-of-thrust & thrust-line viewport
 * overlay (`B-13`, issue #445; `SC-15` S2/S3).
 *
 * Manages local display state (visibility switch, schedule time `t`, force unit, display flags,
 * offline staleness, selected thruster), computes `ThrustOverlaySnapshot` from server X-06
 * `ThrustCenter` results or from `Project` + server `MassProperties`, projects 3D -> 2D overlay
 * geometry, and notifies subscribed UI / viewport renderers.
 */
export class ThrustOverlay {
  private visible: boolean;
  private showThrustLine: boolean;
  private showLeverArm: boolean;
  private showThrusterVectors: boolean;
  private showDryWetShift: boolean;
  private timeS: number | null;
  private forceUnit: ForceDisplayUnit;
  private autoForceUnit: boolean;
  private engineOnline: boolean;
  private lastComputedAt: string | null;
  private selectedActuatorId: string | null;
  private cachedSource: CachedThrustSource = { kind: "empty" };
  private snapshot: ThrustOverlaySnapshot;
  private readonly listeners = new Set<ThrustOverlayListener>();

  constructor(options: ThrustOverlayControllerOptions = {}) {
    this.visible = options.visible ?? true;
    this.showThrustLine = options.showThrustLine ?? true;
    this.showLeverArm = options.showLeverArm ?? true;
    this.showThrusterVectors = options.showThrusterVectors ?? true;
    this.showDryWetShift = options.showDryWetShift ?? true;
    this.timeS = options.timeS ?? null;
    this.forceUnit = options.forceUnit ?? "N";
    this.autoForceUnit = options.autoForceUnit ?? options.forceUnit === undefined;
    this.engineOnline = options.engineOnline ?? true;
    this.lastComputedAt = options.lastComputedAt ?? null;
    this.selectedActuatorId = options.initialSelectedActuatorId ?? null;
    this.snapshot = buildNoThrustersSnapshot(this.buildOptions());
  }

  private buildOptions(overrides: ThrustOverlayOptions = {}): ThrustOverlayOptions {
    return {
      ...overrides,
      timeS: overrides.timeS !== undefined ? overrides.timeS : this.timeS,
      forceUnit: overrides.forceUnit ?? (this.autoForceUnit ? undefined : this.forceUnit),
      autoForceUnit: overrides.autoForceUnit ?? this.autoForceUnit,
      engineOnline: overrides.engineOnline ?? this.engineOnline,
      lastComputedAt:
        overrides.lastComputedAt !== undefined ? overrides.lastComputedAt : this.lastComputedAt,
    };
  }

  private recompute(): ThrustOverlaySnapshot {
    if (this.cachedSource.kind === "project") {
      const presets = deriveScheduleTimePresets(this.cachedSource.project);
      const hasSchedule = presets.length > 0;
      let resolvedTime = this.timeS;
      if (hasSchedule && resolvedTime === null) {
        resolvedTime = presets[0]!.timeS;
        this.timeS = resolvedTime;
      }
      this.snapshot = computeThrustOverlayFromProject(
        this.cachedSource.project,
        this.cachedSource.massPropertiesByInstance,
        {
          ...this.buildOptions(this.cachedSource.extraOptions),
          timeS: hasSchedule ? resolvedTime : null,
          propellantStores: this.cachedSource.propellantStores,
        },
      );
    } else if (this.cachedSource.kind === "server_result") {
      this.snapshot = buildThrustOverlayFromServerResult(
        this.cachedSource.raw,
        this.cachedSource.project,
        this.buildOptions(this.cachedSource.extraOptions),
      );
      this.timeS = this.snapshot.timeS;
    } else {
      this.snapshot = buildNoThrustersSnapshot(this.buildOptions());
    }
    this.forceUnit = this.snapshot.forceUnit;
    return this.snapshot;
  }

  private notify(): void {
    const state = this.getState();
    for (const listener of this.listeners) {
      listener(state);
    }
  }

  /** Update overlay from a `Project`, per-instance server `MassProperties`, and optional tank stores. */
  public updateFromProject(
    project: Project,
    massPropertiesByInstance:
      | ReadonlyMap<string, MassProperties>
      | Readonly<Record<string, MassProperties>>,
    overrides: ThrustOverlayOptions & {
      readonly propellantStores?: readonly TankPropellantStoreInput[];
    } = {},
  ): ThrustOverlaySnapshot {
    if (overrides.timeS !== undefined) this.timeS = overrides.timeS;
    if (overrides.forceUnit !== undefined) {
      this.forceUnit = overrides.forceUnit;
      this.autoForceUnit = false;
    }
    if (overrides.autoForceUnit !== undefined) this.autoForceUnit = overrides.autoForceUnit;
    if (overrides.engineOnline !== undefined) this.engineOnline = overrides.engineOnline;
    if (overrides.lastComputedAt !== undefined) this.lastComputedAt = overrides.lastComputedAt;

    this.cachedSource = {
      kind: "project",
      project,
      massPropertiesByInstance,
      propellantStores: overrides.propellantStores ? [...overrides.propellantStores] : [],
      extraOptions: overrides,
    };
    this.recompute();
    this.notify();
    return this.snapshot;
  }

  /** Update overlay directly from a server X-06 `ThrustCenter` JSON payload. */
  public updateFromServerResult(
    raw: RawServerThrustCenter,
    project: Project | null = null,
    overrides: ThrustOverlayOptions = {},
  ): ThrustOverlaySnapshot {
    if (overrides.forceUnit !== undefined) {
      this.forceUnit = overrides.forceUnit;
      this.autoForceUnit = false;
    }
    if (overrides.autoForceUnit !== undefined) this.autoForceUnit = overrides.autoForceUnit;
    if (overrides.engineOnline !== undefined) this.engineOnline = overrides.engineOnline;
    if (overrides.lastComputedAt !== undefined) this.lastComputedAt = overrides.lastComputedAt;

    this.cachedSource = {
      kind: "server_result",
      raw,
      project,
      extraOptions: overrides,
    };
    this.recompute();
    this.notify();
    return this.snapshot;
  }

  /** Change the schedule evaluation time `t` [s] and recompute immediately (`B-13` DoD #2). */
  public setTime(timeS: number): ThrustOverlayState {
    if (!Number.isFinite(timeS) || timeS < 0) {
      throw new RangeError(`timeS must be finite and not negative, got ${timeS}`);
    }
    if (this.timeS !== timeS) {
      this.timeS = timeS;
      if (this.cachedSource.kind === "project") {
        this.cachedSource = {
          ...this.cachedSource,
          extraOptions: { ...this.cachedSource.extraOptions, timeS },
        };
      }
      this.recompute();
      this.notify();
    }
    return this.getState();
  }

  public clear(): ThrustOverlaySnapshot {
    this.cachedSource = { kind: "empty" };
    this.timeS = null;
    this.selectedActuatorId = null;
    this.recompute();
    this.notify();
    return this.snapshot;
  }

  public getSnapshot(): ThrustOverlaySnapshot {
    return this.snapshot;
  }

  public getState(): ThrustOverlayState {
    return {
      visible: this.visible,
      showThrustLine: this.showThrustLine,
      showLeverArm: this.showLeverArm,
      showThrusterVectors: this.showThrusterVectors,
      showDryWetShift: this.showDryWetShift,
      timeS: this.timeS,
      forceUnit: this.forceUnit,
      autoForceUnit: this.autoForceUnit,
      engineOnline: this.engineOnline,
      lastComputedAt: this.lastComputedAt,
      selectedActuatorId: this.selectedActuatorId,
      snapshot: this.snapshot,
      panel: buildThrustPanelViewModel(this.snapshot, this.visible),
    };
  }

  public setVisible(visible: boolean): ThrustOverlayState {
    if (this.visible !== visible) {
      this.visible = visible;
      this.notify();
    }
    return this.getState();
  }

  public toggleVisible(): ThrustOverlayState {
    return this.setVisible(!this.visible);
  }

  public setDisplayFlags(flags: Partial<ThrustOverlayDisplayFlags>): ThrustOverlayState {
    let changed = false;
    if (flags.visible !== undefined && flags.visible !== this.visible) {
      this.visible = flags.visible;
      changed = true;
    }
    if (flags.showThrustLine !== undefined && flags.showThrustLine !== this.showThrustLine) {
      this.showThrustLine = flags.showThrustLine;
      changed = true;
    }
    if (flags.showLeverArm !== undefined && flags.showLeverArm !== this.showLeverArm) {
      this.showLeverArm = flags.showLeverArm;
      changed = true;
    }
    if (
      flags.showThrusterVectors !== undefined &&
      flags.showThrusterVectors !== this.showThrusterVectors
    ) {
      this.showThrusterVectors = flags.showThrusterVectors;
      changed = true;
    }
    if (flags.showDryWetShift !== undefined && flags.showDryWetShift !== this.showDryWetShift) {
      this.showDryWetShift = flags.showDryWetShift;
      changed = true;
    }
    if (changed) {
      this.notify();
    }
    return this.getState();
  }

  public setForceUnit(unit: ForceDisplayUnit): ThrustOverlayState {
    this.autoForceUnit = false;
    if (this.forceUnit !== unit) {
      this.forceUnit = unit;
      this.recompute();
      this.notify();
    }
    return this.getState();
  }

  public setEngineOnline(online: boolean, lastComputedAt?: string | null): ThrustOverlayState {
    const nextTimestamp = lastComputedAt !== undefined ? lastComputedAt : this.lastComputedAt;
    if (this.engineOnline !== online || this.lastComputedAt !== nextTimestamp) {
      this.engineOnline = online;
      this.lastComputedAt = nextTimestamp;
      this.recompute();
      this.notify();
    }
    return this.getState();
  }

  public setSelectedActuator(actuatorId: string | null): ThrustOverlayState {
    if (this.selectedActuatorId !== actuatorId) {
      this.selectedActuatorId = actuatorId;
      this.notify();
    }
    return this.getState();
  }

  public project(
    camera: CameraState,
    viewport: ViewportSize,
    overrides: Partial<ProjectThrustOverlayOptions> = {},
  ): ThrustOverlayProjection {
    return projectThrustOverlay(this.snapshot, camera, viewport, {
      visible: overrides.visible ?? this.visible,
      showThrustLine: overrides.showThrustLine ?? this.showThrustLine,
      showLeverArm: overrides.showLeverArm ?? this.showLeverArm,
      showThrusterVectors: overrides.showThrusterVectors ?? this.showThrusterVectors,
      showDryWetShift: overrides.showDryWetShift ?? this.showDryWetShift,
      markerRadiusPx: overrides.markerRadiusPx,
      thrustLineLengthM: overrides.thrustLineLengthM,
      thrusterVectorLengthM: overrides.thrusterVectorLengthM,
      selectedActuatorId:
        overrides.selectedActuatorId !== undefined
          ? overrides.selectedActuatorId
          : this.selectedActuatorId,
    });
  }

  /**
   * Build a V5 evidence payload for the `"readout"` (`sim` group badge), `"input_thrust"`
   * (propagated input badge), or a specific thruster actuator ID. Always inspectable even offline (V1).
   */
  public getEvidence(
    target: "readout" | "input_thrust" | string = "readout",
  ): ThrustOverlayEvidence | null {
    if (target === "readout") {
      return {
        target: "readout",
        title: "추력중심 · 추력선 · 토크 (L0 해석 계산)",
        badge: this.snapshot.computedBadge,
        badgeLabel: VALUE_BADGE_LABELS[this.snapshot.computedBadge],
        displayBadgeLabel: VALUE_BADGE_LABELS[this.snapshot.computedBadge],
        modifier: null,
        inputBadges: this.snapshot.inputBadges,
        source: this.snapshot.source,
        stale: this.snapshot.stale,
        lastComputedAt: this.snapshot.lastComputedAt,
        assumptions: this.snapshot.assumptions,
      };
    }

    if (target === "input_thrust") {
      const summary = this.snapshot.inputThrustSummary;
      if (!summary) return null;
      const weakestEntry =
        this.snapshot.thrusters.find((t) => t.badge === summary.weakestBadge) ??
        this.snapshot.thrusters[0];
      return {
        target: "input_thrust",
        title: summary.summaryText,
        badge: summary.weakestBadge,
        badgeLabel: summary.weakestBadgeLabel,
        displayBadgeLabel: summary.displayBadgeLabel,
        modifier: summary.anyOutOfCatalog ? OUT_OF_CATALOG_MODIFIER : null,
        inputBadges: summary.inputBadges,
        source: weakestEntry?.source ?? this.snapshot.source,
        stale: this.snapshot.stale,
        lastComputedAt: this.snapshot.lastComputedAt,
        assumptions: this.snapshot.assumptions,
      };
    }

    const entry = this.snapshot.byActuatorId[target];
    if (!entry) return null;
    return {
      target: entry.actuatorId,
      title: `${entry.partName} (${entry.actuatorId})`,
      badge: entry.badge,
      badgeLabel: entry.badgeLabel,
      displayBadgeLabel: entry.displayBadgeLabel,
      modifier: entry.outOfCatalog ? OUT_OF_CATALOG_MODIFIER : null,
      inputBadges: [entry.badge],
      source: entry.source,
      stale: this.snapshot.stale,
      lastComputedAt: this.snapshot.lastComputedAt,
      assumptions: this.snapshot.assumptions,
    };
  }

  public subscribe(listener: ThrustOverlayListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

// Re-export shared badge helpers & parameter lookup helpers for callers bridging B-06e & B-13.
export {
  BADGE_STRENGTH_ORDER,
  findInstanceParamValue,
  findParamDef,
  rankBadgesByStrength,
  weakestOverlayBadge,
};
