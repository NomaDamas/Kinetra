import type {
  Actuator,
  AddActuator,
  AddAssumption,
  AddInstance,
  AddJoint,
  Assumption,
  Badge,
  BreakThreshold,
  Command,
  CommandBatch,
  EditCommand,
  Instance,
  Joint,
  JointAxis,
  JointLimits,
  Material,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Reason,
  ReasonCode,
  Rejected,
  Request,
  SnapPoint,
  SnapRef,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import {
  buildAtomicCommand,
  buildPose,
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import {
  applyRotationAroundPivot,
  cleanQuat,
  cleanVec3,
  cleanZero,
  quatFromAxisAngle,
} from "../gizmo/math.ts";
import {
  areBodiesSeparated,
  buildPartWorldBodies,
  doBodySetsOverlap,
  evaluateWorldSnapFrame,
  lowestWorldZ,
  type ConvexBody,
} from "../snap/index.ts";
import {
  allocateDeterministicNameKey,
  computeInstanceMassKg,
  selectSubassembly,
  type SubassemblyBoundaryJoint,
  type SubassemblyClosureMode,
  type SubassemblySelection,
} from "../subassembly/index.ts";
import {
  add3,
  conjugateQuat,
  distance3,
  dot3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  resolveParameterMap,
  rotateVec3ByQuat,
  scale3,
  sub3,
  transformPoint,
  type Vec3,
} from "../viewport/index.ts";
import {
  allocateDeterministicId,
  DEFAULT_SNAP_MATCH_TOLERANCE_M,
  planDeleteInstances,
  planMirrorInstances,
  type DeleteInstancesResult,
  type MirrorInstancesOptions,
  type MirrorInstancesResult,
} from "./ops.ts";

/**
 * N-fold radial symmetry placement, atomic symmetry bundle rules, deterministic SO(3)
 * transforms, CoM-on-axis verification, and symmetry group metadata (`B-11`, issue #443).
 *
 * Clean-room design basis:
 * - `docs/research/benchmarks/kerbal-space-program.md` A5 / 4.1절, 7절 3번; PC-02 (#422).
 * - Approved screen specification: `design/briefs/sc-15.md` (S10, S11) & `design/exports/sc-15/`.
 *
 * Protocol & core invariants (`docs/architecture/client-adapter.md` C1, C2, I4, D1, D7; V1, V5):
 * - C1: Every symmetry placement emits a validated core `Command` wrapped in one `Publish` message.
 * - C2 / I4: Both radial and planar symmetry emit ONE atomic `CommandBatch` (never nested) so one
 *   `undo` reverses the entire symmetry bundle cleanly.
 * - All-or-nothing bundle rule: if ANY copy fails validation (overlap, below ground, invalid/missing
 *   snap, floating), the entire bundle is rejected (`command: null`, `publish: null`) with per-copy
 *   reasons identifying which copy violated which rule while leaving the original untouched.
 * - D1: Client never mutates `Project` directly.
 * - D7: Symmetry group records and toolbar state live strictly client-side (never written into
 *   `Project` JSON, which uses `extra="forbid"`).
 * - B-11 scope boundary: live post-placement symmetry propagation ("edit one, auto-edit siblings")
 *   is explicitly out of scope; editing a member follows explicit independent/unlink/break rules.
 * - V5: Configurable count upper bound carries an explicit `"default"` badge and source; every
 *   generated pose and joint axis carries explicit provenance (`badge: "declared"`, non-empty `source.ref`).
 */

export const DEFAULT_RADIAL_SYMMETRY_SOURCE_REF =
  "Kinetra Studio radial symmetry placement (B-11)" as const;

export const DEFAULT_RADIAL_MAX_COUNT_SOURCE_REF =
  "Kinetra Studio radial symmetry default count upper limit (B-11)" as const;

/** Minimum valid radial symmetry count `n` (inclusive of original: 1 original + 1 copy). */
export const RADIAL_SYMMETRY_MIN_COUNT = 2 as const;

/** Default configurable upper limit for radial symmetry count `n` (UI setting, badge: `default`). */
export const DEFAULT_RADIAL_SYMMETRY_MAX_COUNT = 12 as const;

/** Evidence level for analytic radial CoM & angular interval display (SC-15 / V1). */
export const RADIAL_SYMMETRY_EVIDENCE_LEVEL = "L0" as const;

/** SC-15 4.2 / design-system 9 forbidden wording list (never emit in labels or reasons). */
export const FORBIDDEN_RADIAL_SYMMETRY_TERMS = [
  "현실과 동일",
  "실제와 똑같이",
  "검증됨",
  "보장",
  "판정 통과",
  "성공 확인",
  "Kerbal",
  "KSP",
  "VAB",
  "SPH",
  "Action Groups",
  "Engineer's Report",
] as const;

/** Configurable setting carrying V5 provenance (`default` or `declared` badge + source). */
export interface RadialMaxCountSetting {
  readonly value: number;
  readonly badge: Badge;
  readonly source: Source;
}

export interface RadialSymmetryConfig {
  /** Upper bound for `n` (inclusive of original). Default is `12` with `badge: "default"`. */
  readonly maxCount: RadialMaxCountSetting;
  /** Snap-point world coincidence tolerance [m] (matches `kinetra_core.validator.PLACEMENT_TOLERANCE`). */
  readonly snapToleranceM: number;
  /** Ground plane elevation [m] in +Z up world frame (default `0`). */
  readonly groundZM: number;
  /** Reject entire bundle if any copy overlaps an existing instance or another copy (default `true`). */
  readonly checkOverlap: boolean;
  /** Reject entire bundle if any copy penetrates below `groundZM` (default `true`). */
  readonly checkGround: boolean;
  /**
   * Reject entire bundle if any copy is neither attached by a boundary joint to an existing
   * instance nor touching ground/existing supported geometry (default `true`).
   */
  readonly checkFloating: boolean;
  /**
   * When the source sub-assembly has external boundary joint(s) to a parent, reject the entire
   * bundle if any copy cannot match a free compatible snap point on that parent (default `true`).
   */
  readonly requireBoundaryJoints: boolean;
}

export const DEFAULT_RADIAL_SYMMETRY_CONFIG: RadialSymmetryConfig = Object.freeze({
  maxCount: Object.freeze({
    value: DEFAULT_RADIAL_SYMMETRY_MAX_COUNT,
    badge: "default" as const,
    source: Object.freeze({ ref: DEFAULT_RADIAL_MAX_COUNT_SOURCE_REF }),
  }),
  snapToleranceM: DEFAULT_SNAP_MATCH_TOLERANCE_M,
  groundZM: 0,
  checkOverlap: true,
  checkGround: true,
  checkFloating: true,
  requireBoundaryJoints: true,
});

export function createRadialSymmetryConfig(
  overrides: Partial<{
    readonly maxCount: number | RadialMaxCountSetting;
    readonly snapToleranceM: number;
    readonly groundZM: number;
    readonly checkOverlap: boolean;
    readonly checkGround: boolean;
    readonly checkFloating: boolean;
    readonly requireBoundaryJoints: boolean;
  }> = {},
): RadialSymmetryConfig {
  let maxCountSetting: RadialMaxCountSetting = DEFAULT_RADIAL_SYMMETRY_CONFIG.maxCount;
  if (overrides.maxCount !== undefined) {
    if (typeof overrides.maxCount === "number") {
      const value = Math.max(RADIAL_SYMMETRY_MIN_COUNT, Math.trunc(overrides.maxCount));
      maxCountSetting = {
        value,
        badge: value === DEFAULT_RADIAL_SYMMETRY_MAX_COUNT ? "default" : "declared",
        source: {
          ref:
            value === DEFAULT_RADIAL_SYMMETRY_MAX_COUNT
              ? DEFAULT_RADIAL_MAX_COUNT_SOURCE_REF
              : "Kinetra Studio user-configured radial symmetry count upper limit (B-11)",
        },
      };
    } else {
      maxCountSetting = {
        value: Math.max(RADIAL_SYMMETRY_MIN_COUNT, Math.trunc(overrides.maxCount.value)),
        badge: overrides.maxCount.badge,
        source: cloneSource(overrides.maxCount.source),
      };
    }
  }
  return {
    maxCount: maxCountSetting,
    snapToleranceM: overrides.snapToleranceM ?? DEFAULT_RADIAL_SYMMETRY_CONFIG.snapToleranceM,
    groundZM: overrides.groundZM ?? DEFAULT_RADIAL_SYMMETRY_CONFIG.groundZM,
    checkOverlap: overrides.checkOverlap ?? DEFAULT_RADIAL_SYMMETRY_CONFIG.checkOverlap,
    checkGround: overrides.checkGround ?? DEFAULT_RADIAL_SYMMETRY_CONFIG.checkGround,
    checkFloating: overrides.checkFloating ?? DEFAULT_RADIAL_SYMMETRY_CONFIG.checkFloating,
    requireBoundaryJoints:
      overrides.requireBoundaryJoints ?? DEFAULT_RADIAL_SYMMETRY_CONFIG.requireBoundaryJoints,
  };
}

// ---------------------------------------------------------------------------
// 1. Axis Resolution & Deterministic SO(3) Radial Transform Math
// ---------------------------------------------------------------------------

export interface RadialSymmetryAxis {
  /** World-space origin point on the symmetry axis [m]. */
  readonly origin: WorldPosition;
  /** Unit world-space direction vector of the symmetry axis (right-handed). */
  readonly direction: Vec3;
  /** How the axis was determined. */
  readonly source: "parent_snap_point" | "explicit_axis";
  /** Parent instance ID when resolved from a parent snap point. */
  readonly parentInstanceId?: string;
  /** Parent snap point ID whose local +Z axis defines the radial axis. */
  readonly parentSnapPointId?: string;
  /** Korean UI label matching SC-15 S10 ("축: 부모 스냅 포인트의 축"). */
  readonly labelKo: string;
}

export interface ExplicitRadialAxisInput {
  readonly origin: WorldPosition;
  readonly direction: Vec3;
  readonly labelKo?: string;
}

export type RadialAxisResolutionResult =
  | { readonly ok: true; readonly axis: RadialSymmetryAxis }
  | {
      readonly ok: false;
      readonly code:
        | "empty_selection"
        | "no_parent_snap_point"
        | "missing_parent_instance"
        | "missing_parent_part"
        | "missing_parent_snap_point"
        | "invalid_axis_direction";
      readonly messageKo: string;
    };

/**
 * Resolve the radial symmetry axis for a selected part/sub-assembly.
 *
 * Resolution precedence:
 * 1. Explicit `axis: { origin, direction }` when caller provides a geometric axis directly.
 * 2. Explicit `parentSnapRef: { instance, snap_point }` — evaluates that snap point's world
 *    position and world `+Z` axis.
 * 3. Automatic parent snap-point resolution from `selection.externalBoundaryJoints` — uses
 *    the parent-side snap point (`joint.a` when `insideEnd === "b"`, else `joint.b`). If
 *    `axisSnapPointId` is specified, resolves that snap point on the same parent instance.
 *
 * If no parent snap point exists, returns `code: "no_parent_snap_point"` with the SC-15 S10(c)
 * message `"방사: 부모 스냅 포인트가 없어 쓸 수 없습니다"`.
 */
export function resolveRadialSymmetryAxis(params: {
  readonly project: Project;
  readonly selection: SubassemblySelection;
  readonly parentSnapRef?: SnapRef;
  readonly axisSnapPointId?: string;
  readonly axis?: ExplicitRadialAxisInput;
}): RadialAxisResolutionResult {
  if (params.selection.instances.length === 0) {
    return {
      ok: false,
      code: "empty_selection",
      messageKo: "방사 대칭을 적용할 부품이 선택되지 않았습니다.",
    };
  }

  if (params.axis) {
    const dir = normalize3(params.axis.direction);
    if (length3(dir) <= 1e-9 || !Number.isFinite(dir.x) || !Number.isFinite(dir.y) || !Number.isFinite(dir.z)) {
      return {
        ok: false,
        code: "invalid_axis_direction",
        messageKo: "방사 대칭 축 방향 벡터가 유효하지 않습니다.",
      };
    }
    return {
      ok: true,
      axis: {
        origin: cleanVec3(params.axis.origin),
        direction: cleanVec3(dir),
        source: "explicit_axis",
        labelKo: params.axis.labelKo ?? "지정 축",
      },
    };
  }

  const partById = new Map<string, PartDef>(
    (params.project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const instanceById = new Map<string, Instance>(
    (params.project.design?.instances ?? []).map((i) => [i.id, i]),
  );

  let targetRef: SnapRef | null = params.parentSnapRef ?? null;

  if (!targetRef) {
    // Prefer a boundary joint where the selected root is the child (`insideEnd === "b"`).
    const parentSideBoundary =
      params.selection.externalBoundaryJoints.find((b) => b.insideEnd === "b") ??
      params.selection.externalBoundaryJoints[0] ??
      null;

    if (!parentSideBoundary) {
      return {
        ok: false,
        code: "no_parent_snap_point",
        messageKo: "방사: 부모 스냅 포인트가 없어 쓸 수 없습니다",
      };
    }

    targetRef = {
      instance: parentSideBoundary.outsideInstanceId,
      snap_point: params.axisSnapPointId ?? parentSideBoundary.outsideSnapPointId,
    };
  } else if (params.axisSnapPointId !== undefined) {
    targetRef = {
      instance: targetRef.instance,
      snap_point: params.axisSnapPointId,
    };
  }

  const parentInst = instanceById.get(targetRef.instance);
  if (!parentInst) {
    return {
      ok: false,
      code: "missing_parent_instance",
      messageKo: `부모 부품 인스턴스 '${targetRef.instance}'를 찾을 수 없습니다.`,
    };
  }
  const parentPart = partById.get(parentInst.part);
  if (!parentPart) {
    return {
      ok: false,
      code: "missing_parent_part",
      messageKo: `부모 부품 정의 '${parentInst.part}'를 찾을 수 없습니다.`,
    };
  }
  const parentSnap = (parentPart.snap_points ?? []).find((s) => s.id === targetRef!.snap_point);
  if (!parentSnap) {
    return {
      ok: false,
      code: "missing_parent_snap_point",
      messageKo: `부모 스냅 포인트 '${targetRef.instance}/${targetRef.snap_point}'를 찾을 수 없습니다.`,
    };
  }

  const frame = evaluateWorldSnapFrame({
    instanceId: parentInst.id,
    part: parentPart,
    snap: parentSnap,
    position: parentInst.pose.position,
    orientation: parentInst.pose.orientation,
    instanceParameters: parentInst.parameters,
  });

  return {
    ok: true,
    axis: {
      origin: frame.worldPosition,
      direction: cleanVec3(frame.axisZ),
      source: "parent_snap_point",
      parentInstanceId: parentInst.id,
      parentSnapPointId: parentSnap.id,
      labelKo: "부모 스냅 포인트의 축",
    },
  };
}

/** Angular spacing [rad] between adjacent radial copies: `2 * pi / n`. */
export function computeRadialAngleStepRad(count: number): number {
  return (2 * Math.PI) / count;
}

/** Angular spacing [deg] between adjacent radial copies: `360 / n`. */
export function computeRadialAngleStepDeg(count: number): number {
  return 360 / count;
}

/** Rotation angle [rad] for copy `copyIndex` (`1 <= copyIndex < count`) around the radial axis. */
export function computeRadialCopyAngleRad(count: number, copyIndex: number): number {
  return (2 * Math.PI * copyIndex) / count;
}

/** Deterministic unit quaternion rotating by `angleRad` about `axis.direction` (`SO(3)`, `det = +1`). */
export function computeRadialRotationQuat(
  axis: Pick<RadialSymmetryAxis, "direction">,
  angleRad: number,
): Quaternion {
  return cleanQuat(quatFromAxisAngle(axis.direction, angleRad));
}

/** Rotate a 3D world point around `axis` by `angleRad`. */
export function rotatePointAroundRadialAxis(
  point: WorldPosition,
  axis: Pick<RadialSymmetryAxis, "origin" | "direction">,
  angleRad: number,
): WorldPosition {
  const q = computeRadialRotationQuat(axis, angleRad);
  const rel = sub3(point, axis.origin);
  return cleanVec3(add3(axis.origin, rotateVec3ByQuat(rel, q)));
}

/** Rotate a world `(position, orientation)` pose rigidly around `axis` by `angleRad`. */
export function rotatePoseAroundRadialAxis(
  position: WorldPosition,
  orientation: Quaternion,
  axis: Pick<RadialSymmetryAxis, "origin" | "direction">,
  angleRad: number,
): { readonly position: WorldPosition; readonly orientation: Quaternion; readonly rotation: Quaternion } {
  const rotation = computeRadialRotationQuat(axis, angleRad);
  const rotated = applyRotationAroundPivot(position, orientation, axis.origin, rotation);
  return {
    position: rotated.position,
    orientation: rotated.orientation,
    rotation,
  };
}

/**
 * Rotate a joint axis expressed in `sourceSnapWorldOrientation` by `deltaQuat`, then re-express
 * the rotated world axis in `targetSnapWorldOrientation`.
 *
 * Unlike planar reflection (`det = -1`), a radial rotation `R_k ∈ SO(3)` is a proper rotation
 * (`det = +1`), so both polar (slider) and axial (hinge) vectors transform identically by `R_k`.
 */
export function rotateJointAxisToTargetSnapFrame(params: {
  readonly sourceAxisLocal: Vec3;
  readonly sourceSnapWorldOrientation: Quaternion;
  readonly targetSnapWorldOrientation: Quaternion;
  readonly deltaQuat: Quaternion;
}): Vec3 {
  const unitSource = normalize3(params.sourceAxisLocal);
  const worldAxis = rotateVec3ByQuat(unitSource, normalizeQuat(params.sourceSnapWorldOrientation));
  const rotatedWorld = rotateVec3ByQuat(worldAxis, normalizeQuat(params.deltaQuat));
  const invTarget = conjugateQuat(normalizeQuat(params.targetSnapWorldOrientation));
  const localInTarget = normalize3(rotateVec3ByQuat(rotatedWorld, invTarget));
  if (length3(localInTarget) <= 1e-9) {
    return { x: 0, y: 0, z: 1 };
  }
  return cleanVec3(localInTarget);
}

// ---------------------------------------------------------------------------
// 2. Count Validation (SC-15 S10(b))
// ---------------------------------------------------------------------------

export type RadialCountValidationResult =
  | {
      readonly ok: true;
      readonly count: number;
      readonly copyCount: number;
      readonly angleStepRad: number;
      readonly angleStepDeg: number;
    }
  | {
      readonly ok: false;
      readonly code: "not_an_integer" | "below_minimum" | "exceeds_maximum";
      readonly count: number;
      readonly minCount: number;
      readonly maxCount: RadialMaxCountSetting;
      readonly messageKo: string;
    };

/**
 * Validate radial symmetry count `n` (inclusive of original: `n >= 2` and `n <= config.maxCount.value`).
 * Returns SC-15 S10(b) Korean messages on rejection.
 */
export function validateRadialSymmetryCount(
  count: number,
  config: Pick<RadialSymmetryConfig, "maxCount"> = DEFAULT_RADIAL_SYMMETRY_CONFIG,
): RadialCountValidationResult {
  if (!Number.isFinite(count) || !Number.isInteger(count)) {
    return {
      ok: false,
      code: "not_an_integer",
      count,
      minCount: RADIAL_SYMMETRY_MIN_COUNT,
      maxCount: config.maxCount,
      messageKo: "2 이상의 정수여야 합니다. 적용하지 않았습니다",
    };
  }
  if (count < RADIAL_SYMMETRY_MIN_COUNT) {
    return {
      ok: false,
      code: "below_minimum",
      count,
      minCount: RADIAL_SYMMETRY_MIN_COUNT,
      maxCount: config.maxCount,
      messageKo: "2 이상이어야 합니다. 적용하지 않았습니다",
    };
  }
  if (count > config.maxCount.value) {
    return {
      ok: false,
      code: "exceeds_maximum",
      count,
      minCount: RADIAL_SYMMETRY_MIN_COUNT,
      maxCount: config.maxCount,
      messageKo: `상한 ${config.maxCount.value}을 넘습니다. 상한은 설정 값입니다. 적용하지 않았습니다`,
    };
  }
  return {
    ok: true,
    count,
    copyCount: count - 1,
    angleStepRad: computeRadialAngleStepRad(count),
    angleStepDeg: computeRadialAngleStepDeg(count),
  };
}

// ---------------------------------------------------------------------------
// 3. Atomic Radial Symmetry Planning & All-or-Nothing Bundle Validation
// ---------------------------------------------------------------------------

export type RadialCopyViolationCode =
  | "overlap"
  | "below_ground"
  | "invalid_snap"
  | "snap_point_in_use"
  | "floating"
  | "missing_part_definition"
  | "missing_snap_point"
  | "validator_rejected";

export interface RadialCopyViolation {
  /** 1-based copy index (`1 .. n - 1`; 0 is the original). */
  readonly copyIndex: number;
  readonly code: RadialCopyViolationCode;
  /** Short Korean category label (e.g. `"겹침"`, `"지면 관통"`, `"스냅 불일치"`, `"뜬 부품"`). */
  readonly ruleLabelKo: string;
  /** Specific Korean explanation naming the offending part/instance/rule. */
  readonly detailKo: string;
  /** SC-15 S11(a) formatted line: `"복제본 2 · 겹침 · 바퀴와 겹칩니다"`. */
  readonly lineKo: string;
  readonly instanceId?: string;
  readonly collidingWithId?: string;
  readonly sourceJointId?: string;
  readonly serverReasonCode?: ReasonCode;
}

export interface RadialCopyPlan {
  /** 1-based copy index (`1 .. n - 1`). */
  readonly copyIndex: number;
  readonly angleRad: number;
  readonly angleDeg: number;
  readonly rotation: Quaternion;
  readonly instanceIdMap: Readonly<Record<string, string>>;
  readonly jointIdMap: Readonly<Record<string, string>>;
  readonly actuatorIdMap: Readonly<Record<string, string>>;
  readonly assumptionKeyMap: Readonly<Record<string, string>>;
  readonly instances: readonly Instance[];
  readonly internalJoints: readonly Joint[];
  readonly boundaryJoints: readonly Joint[];
  readonly actuators: readonly Actuator[];
  readonly assumptions: readonly Assumption[];
  readonly violations: readonly RadialCopyViolation[];
}

export interface SymmetryBundleRejectionReport {
  readonly kind: "radial" | "planar";
  /** Total number of planned copies (`n - 1` for radial, `1` for planar). */
  readonly totalCopies: number;
  /** 1-based indices of copies that violated at least one rule. */
  readonly failedCopyIndices: readonly number[];
  /** 1-based indices of copies that had no rule violations (still not placed due to atomicity). */
  readonly cleanCopyIndices: readonly number[];
  /** Detailed violations across all failed copies. */
  readonly violations: readonly RadialCopyViolation[];
  /** SC-15 S11(a) headline: `"복제 3개 중 1개가 규칙에 걸려 전체를 놓지 않았습니다. 원본은 그대로입니다"`. */
  readonly summaryKo: string;
  /** SC-15 S11(a) clean-copy footer: `"복제본 1, 3: 걸린 규칙 없음(함께 놓지 않음)"`, or `null` if all failed. */
  readonly cleanCopiesLineKo: string | null;
}

export interface PlanRadialSymmetryOptions {
  readonly project: Project;
  /** Primary root instance ID to replicate radially (along with its descendant sub-assembly by default). */
  readonly rootInstanceId?: string;
  /** Alternative multi-seed instance IDs. */
  readonly instanceIds?: readonly string[];
  /** Total number of copies `n` INCLUDING the original (`2 <= n <= config.maxCount.value`). */
  readonly count: number;
  /** Sub-assembly closure mode (default `"descendants"` so selected part + subtree are replicated together). */
  readonly closureMode?: SubassemblyClosureMode;
  /** Optional traversal cut boundaries. */
  readonly stopAtInstanceIds?: readonly string[];
  readonly excludeJointIds?: readonly string[];
  /** Explicit parent snap point defining the radial axis (overrides auto-detected boundary parent snap). */
  readonly parentSnapRef?: SnapRef;
  /** Optional snap point ID on the detected parent instance to use as the radial axis. */
  readonly axisSnapPointId?: string;
  /** Explicit geometric axis (origin + direction) when not using a parent snap point. */
  readonly axis?: ExplicitRadialAxisInput;
  /** Configurable radial symmetry settings (upper limit with `default` badge, tolerances, checks). */
  readonly config?: RadialSymmetryConfig;
  /** Suffix stem used for deterministic unique IDs (default `"radial"`). */
  readonly idSuffix?: string;
  /** Preserve external boundary joints to the parent by matching rotated snap points (default `true`). */
  readonly preserveBoundaryJoints?: boolean;
  /** Preserve internal actuators and motors (default `true`). */
  readonly preserveActuators?: boolean;
  /** Preserve editable bound assumptions (default `true`). */
  readonly cloneBoundAssumptions?: boolean;
  readonly provenance?: PoseProvenanceOptions;
  /** If provided and bundle is accepted, wraps `command` into a wire `Publish` message. */
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
}

export interface PlanRadialSymmetryResult {
  readonly accepted: boolean;
  readonly count: number;
  readonly angleStepRad: number | null;
  readonly angleStepDeg: number | null;
  readonly config: RadialSymmetryConfig;
  readonly selection: SubassemblySelection;
  readonly axis: RadialSymmetryAxis | null;
  /** Input-level failure (invalid `n`, missing selection, or missing parent snap point). */
  readonly inputError: {
    readonly code: string;
    readonly messageKo: string;
  } | null;
  /** Per-copy plans (`copyIndex = 1 .. n - 1`). */
  readonly copies: readonly RadialCopyPlan[];
  /** Non-null when any copy violated a placement/snap rule (all-or-nothing rejection). */
  readonly bundleRejection: SymmetryBundleRejectionReport | null;
  /** All created instances/joints/actuators/assumptions (empty when `accepted === false`). */
  readonly createdInstances: readonly Instance[];
  readonly createdJoints: readonly Joint[];
  readonly createdActuators: readonly Actuator[];
  readonly createdAssumptions: readonly Assumption[];
  /** Ordered atomic edit commands (empty when `accepted === false`). */
  readonly commands: readonly EditCommand[];
  /** Single atomic `Command` (`CommandBatch` for multi-edit bundle), `null` when rejected. */
  readonly command: Command | null;
  /** Wire `Publish` message when `accepted && commandId !== undefined`. */
  readonly publish: Publish | null;
}

function cloneSource(source: Source): Source {
  const out: Source = { ref: source.ref };
  if (source.locator !== undefined) out.locator = source.locator;
  if (source.url !== undefined) out.url = source.url;
  if (source.license !== undefined) out.license = source.license;
  if (source.declared_by !== undefined) out.declared_by = source.declared_by;
  if (source.declared_at !== undefined) out.declared_at = source.declared_at;
  return out;
}

function cloneParamValues(params: readonly ParamValue[] | undefined): ParamValue[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => ({
    ...p,
    source: cloneSource(p.source),
  }));
}

function cloneJointLimits(limits: Joint["limits"]): JointLimits | null {
  if (!limits) return null;
  return {
    lower: { ...limits.lower, source: cloneSource(limits.lower.source) },
    upper: { ...limits.upper, source: cloneSource(limits.upper.source) },
  };
}

function cloneBreakThreshold(threshold: BreakThreshold | null | undefined): BreakThreshold | null {
  if (!threshold) return null;
  return {
    ...threshold,
    source: cloneSource(threshold.source),
  };
}

function cloneJointAxis(axis: JointAxis | null | undefined): JointAxis | null {
  if (!axis) return null;
  return {
    ...axis,
    source: cloneSource(axis.source),
  };
}

function cloneAssumptionDistribution(dist: Assumption["distribution"]): Assumption["distribution"] {
  if (!dist) return undefined;
  if (dist.kind === "fixed") return { kind: "fixed" };
  return { ...dist, source: cloneSource(dist.source) };
}

function buildRadialProvenance(
  provenance: PoseProvenanceOptions | undefined,
  defaultRef: string,
): PoseProvenanceOptions {
  if (provenance?.source) return provenance;
  const source: Source = { ref: defaultRef.slice(0, 500) };
  if (provenance?.declaredBy !== undefined) source.declared_by = provenance.declaredBy;
  if (provenance?.declaredAt !== undefined) source.declared_at = provenance.declaredAt;
  return {
    badge: provenance?.badge ?? "declared",
    source,
    declaredBy: provenance?.declaredBy,
    declaredAt: provenance?.declaredAt,
  };
}

function snapPointsMutuallyCompatible(a: SnapPoint, b: SnapPoint): boolean {
  const aAccepts = a.accepts ?? [];
  const bAccepts = b.accepts ?? [];
  return aAccepts.includes(b.kind) && bAccepts.includes(a.kind);
}

interface SnapWorldPose {
  readonly snap: SnapPoint;
  readonly worldPosition: WorldPosition;
  readonly worldOrientation: Quaternion;
}

function computeSnapWorldPose(
  part: PartDef,
  instance: Pick<Instance, "parameters" | "pose">,
  snap: SnapPoint,
): SnapWorldPose {
  const params = resolveParameterMap(part, instance.parameters);
  const localPos: Vec3 = {
    x: evaluateAxisExpr(snap.position.x, params),
    y: evaluateAxisExpr(snap.position.y, params),
    z: evaluateAxisExpr(snap.position.z, params),
  };
  const instQuat = normalizeQuat(instance.pose.orientation);
  const worldPosition = cleanVec3(transformPoint(localPos, instance.pose.position, instQuat));
  const worldOrientation = cleanQuat(multiplyQuat(instQuat, normalizeQuat(snap.orientation)));
  return { snap, worldPosition, worldOrientation };
}

function findMatchingRadialSnap(params: {
  readonly part: PartDef;
  readonly instance: Instance;
  readonly desiredWorldPos: WorldPosition;
  readonly compatibleWith: SnapPoint;
  readonly usedSnapKeys: ReadonlySet<string>;
  readonly toleranceM: number;
}): {
  readonly match: SnapWorldPose | null;
  readonly occupiedMatch: SnapWorldPose | null;
  readonly incompatibleMatch: SnapWorldPose | null;
} {
  let bestFree: { readonly pose: SnapWorldPose; readonly dist: number } | null = null;
  let bestOccupied: { readonly pose: SnapWorldPose; readonly dist: number } | null = null;
  let bestIncompatible: { readonly pose: SnapWorldPose; readonly dist: number } | null = null;

  for (const snap of params.part.snap_points ?? []) {
    const pose = computeSnapWorldPose(params.part, params.instance, snap);
    const dist = distance3(pose.worldPosition, params.desiredWorldPos);
    if (dist > params.toleranceM) continue;

    if (!snapPointsMutuallyCompatible(snap, params.compatibleWith)) {
      if (!bestIncompatible || dist < bestIncompatible.dist) {
        bestIncompatible = { pose, dist };
      }
      continue;
    }

    const key = `${params.instance.id}/${snap.id}`;
    if (params.usedSnapKeys.has(key)) {
      if (!bestOccupied || dist < bestOccupied.dist) {
        bestOccupied = { pose, dist };
      }
      continue;
    }

    if (!bestFree || dist < bestFree.dist) {
      bestFree = { pose, dist };
    }
  }

  return {
    match: bestFree?.pose ?? null,
    occupiedMatch: bestOccupied?.pose ?? null,
    incompatibleMatch: bestIncompatible?.pose ?? null,
  };
}

function makeViolation(params: {
  readonly copyIndex: number;
  readonly code: RadialCopyViolationCode;
  readonly ruleLabelKo: string;
  readonly detailKo: string;
  readonly instanceId?: string;
  readonly collidingWithId?: string;
  readonly sourceJointId?: string;
  readonly serverReasonCode?: ReasonCode;
}): RadialCopyViolation {
  return {
    copyIndex: params.copyIndex,
    code: params.code,
    ruleLabelKo: params.ruleLabelKo,
    detailKo: params.detailKo,
    lineKo: `복제본 ${params.copyIndex} · ${params.ruleLabelKo} · ${params.detailKo}`,
    instanceId: params.instanceId,
    collidingWithId: params.collidingWithId,
    sourceJointId: params.sourceJointId,
    serverReasonCode: params.serverReasonCode,
  };
}

function formatBundleRejectionReport(
  kind: "radial" | "planar",
  totalCopies: number,
  violations: readonly RadialCopyViolation[],
): SymmetryBundleRejectionReport {
  const failedSet = new Set(violations.map((v) => v.copyIndex));
  const failedCopyIndices = [...failedSet].sort((a, b) => a - b);
  const cleanCopyIndices: number[] = [];
  for (let i = 1; i <= totalCopies; i += 1) {
    if (!failedSet.has(i)) cleanCopyIndices.push(i);
  }

  const summaryKo = `복제 ${totalCopies}개 중 ${failedCopyIndices.length}개가 규칙에 걸려 전체를 놓지 않았습니다. 원본은 그대로입니다`;
  const cleanCopiesLineKo =
    cleanCopyIndices.length > 0
      ? `복제본 ${cleanCopyIndices.join(", ")}: 걸린 규칙 없음(함께 놓지 않음)`
      : null;

  return {
    kind,
    totalCopies,
    failedCopyIndices,
    cleanCopyIndices,
    violations,
    summaryKo,
    cleanCopiesLineKo,
  };
}

function bodiesTouchWithinTolerance(
  bodiesA: readonly ConvexBody[],
  bodiesB: readonly ConvexBody[],
  toleranceM: number,
): boolean {
  // Two convex bodies touch (or are within toleranceM) iff they are NOT separated with `-toleranceM`.
  for (const a of bodiesA) {
    for (const b of bodiesB) {
      if (!areBodiesSeparated(a, b, -toleranceM)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Plan and validate an n-fold radial symmetry placement around a parent snap point's axis
 * (or an explicit axis), emitting ONE atomic `CommandBatch` (or rejecting the whole bundle
 * with per-copy diagnostics if any copy fails validation).
 */
export function planRadialSymmetry(options: PlanRadialSymmetryOptions): PlanRadialSymmetryResult {
  const config = options.config ?? DEFAULT_RADIAL_SYMMETRY_CONFIG;
  const closureMode: SubassemblyClosureMode = options.closureMode ?? "descendants";

  const selection = selectSubassembly({
    project: options.project,
    rootInstanceId: options.rootInstanceId,
    seedInstanceIds: options.instanceIds,
    mode: closureMode,
    stopAtInstanceIds: options.stopAtInstanceIds,
    excludeJointIds: options.excludeJointIds,
  });

  const emptyFailure = (
    code: string,
    messageKo: string,
    axis: RadialSymmetryAxis | null = null,
    angleStepRad: number | null = null,
    angleStepDeg: number | null = null,
  ): PlanRadialSymmetryResult => ({
    accepted: false,
    count: options.count,
    angleStepRad,
    angleStepDeg,
    config,
    selection,
    axis,
    inputError: { code, messageKo },
    copies: [],
    bundleRejection: null,
    createdInstances: [],
    createdJoints: [],
    createdActuators: [],
    createdAssumptions: [],
    commands: [],
    command: null,
    publish: null,
  });

  if (selection.instances.length === 0) {
    return emptyFailure("empty_selection", "방사 대칭을 적용할 부품이 선택되지 않았습니다.");
  }

  const countCheck = validateRadialSymmetryCount(options.count, config);
  if (!countCheck.ok) {
    return emptyFailure(countCheck.code, countCheck.messageKo);
  }

  const axisRes = resolveRadialSymmetryAxis({
    project: options.project,
    selection,
    parentSnapRef: options.parentSnapRef,
    axisSnapPointId: options.axisSnapPointId,
    axis: options.axis,
  });
  if (!axisRes.ok) {
    return emptyFailure(
      axisRes.code,
      axisRes.messageKo,
      null,
      countCheck.angleStepRad,
      countCheck.angleStepDeg,
    );
  }

  const axis = axisRes.axis;
  const suffixStem = options.idSuffix ?? "radial";
  const preserveBoundaryJoints = options.preserveBoundaryJoints ?? true;
  const preserveActuators = options.preserveActuators ?? true;
  const cloneBoundAssumptions = options.cloneBoundAssumptions ?? true;
  const tol = config.snapToleranceM;

  const partById = new Map<string, PartDef>(
    (options.project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const origInstanceById = new Map<string, Instance>(
    (options.project.design?.instances ?? []).map((i) => [i.id, i]),
  );

  const takenInstances = new Set((options.project.design?.instances ?? []).map((i) => i.id));
  const takenJoints = new Set((options.project.design?.joints ?? []).map((j) => j.id));
  const takenActuators = new Set((options.project.design?.actuators ?? []).map((a) => a.id));
  const takenAssumptions = new Set(
    (options.project.assumptions?.assumptions ?? []).map((a) => a.key),
  );

  const usedSnapKeys = new Set<string>();
  for (const joint of options.project.design?.joints ?? []) {
    usedSnapKeys.add(`${joint.a.instance}/${joint.a.snap_point}`);
    usedSnapKeys.add(`${joint.b.instance}/${joint.b.snap_point}`);
  }

  // Pre-build collision bodies for all existing instances once for overlap/contact checks.
  const existingBodiesByInstId = new Map<string, readonly ConvexBody[]>();
  for (const inst of options.project.design?.instances ?? []) {
    existingBodiesByInstId.set(
      inst.id,
      buildPartWorldBodies({
        partDef: partById.get(inst.part),
        position: inst.pose.position,
        orientation: inst.pose.orientation,
        instanceParameters: inst.parameters,
      }),
    );
  }

  // Pre-collect external boundary actuators (motors driving an external boundary joint)
  // that live on instances inside the selected sub-assembly.
  const boundaryJointById = new Map<string, SubassemblyBoundaryJoint>(
    selection.externalBoundaryJoints.map((b) => [b.joint.id, b]),
  );

  const copyPlans: RadialCopyPlan[] = [];
  const copyBodiesMap = new Map<number, readonly { readonly inst: Instance; readonly bodies: readonly ConvexBody[] }[]>();

  // Phase 1: Construct all n - 1 radial copies (deterministic IDs, poses, internal & boundary joints).
  for (let copyIndex = 1; copyIndex < countCheck.count; copyIndex += 1) {
    const angleRad = computeRadialCopyAngleRad(countCheck.count, copyIndex);
    const angleDeg = cleanZero((angleRad * 180) / Math.PI);
    const copySuffix = `${suffixStem}-${copyIndex}`;
    const rotation = computeRadialRotationQuat(axis, angleRad);

    const instanceIdMap: Record<string, string> = {};
    const jointIdMap: Record<string, string> = {};
    const actuatorIdMap: Record<string, string> = {};
    const assumptionKeyMap: Record<string, string> = {};

    const copyInstances: Instance[] = [];
    const copyInstanceById = new Map<string, Instance>();
    const copyInternalJoints: Joint[] = [];
    const copyBoundaryJoints: Joint[] = [];
    const copyActuators: Actuator[] = [];
    const copyAssumptions: Assumption[] = [];
    const violations: RadialCopyViolation[] = [];

    // 1a. Clone every instance in the selected sub-assembly rigidly around `axis` by `angleRad`.
    for (const src of selection.instances) {
      const newId = allocateDeterministicId(src.id, copySuffix, takenInstances, "part");
      instanceIdMap[src.id] = newId;

      const rotatedPose = rotatePoseAroundRadialAxis(
        src.pose.position,
        src.pose.orientation,
        axis,
        angleRad,
      );

      const newPose = buildPose(
        rotatedPose.position,
        rotatedPose.orientation,
        buildRadialProvenance(
          options.provenance,
          `${DEFAULT_RADIAL_SYMMETRY_SOURCE_REF}: copy ${copyIndex}/${countCheck.count} (${angleDeg} deg) of ${src.id}`,
        ),
      );

      const clonedInst: Instance = {
        id: newId,
        part: src.part,
        parameters: cloneParamValues(src.parameters),
        material: src.material ?? null,
        pose: newPose,
      };

      copyInstances.push(clonedInst);
      copyInstanceById.set(newId, clonedInst);
    }

    // 1b. Clone internal joints (both endpoints inside the sub-assembly).
    // Rigid rotation preserves both snap frames equally, so local joint axis in `a` snap frame is invariant.
    for (const joint of selection.internalJoints) {
      const clonedA = instanceIdMap[joint.a.instance];
      const clonedB = instanceIdMap[joint.b.instance];
      if (!clonedA || !clonedB) continue;

      const newJointId = allocateDeterministicId(joint.id, copySuffix, takenJoints, "joint");
      jointIdMap[joint.id] = newJointId;
      usedSnapKeys.add(`${clonedA}/${joint.a.snap_point}`);
      usedSnapKeys.add(`${clonedB}/${joint.b.snap_point}`);

      copyInternalJoints.push({
        id: newJointId,
        kind: joint.kind,
        a: { instance: clonedA, snap_point: joint.a.snap_point },
        b: { instance: clonedB, snap_point: joint.b.snap_point },
        axis: cloneJointAxis(joint.axis),
        limits: cloneJointLimits(joint.limits),
        break_threshold: cloneBreakThreshold(joint.break_threshold),
      });
    }

    // 1c. Reconnect external boundary joints to matching rotated snap points on the parent/outside instance.
    if (preserveBoundaryJoints) {
      for (const boundary of selection.externalBoundaryJoints) {
        const joint = boundary.joint;
        const origOutsideInst = origInstanceById.get(boundary.outsideInstanceId);
        const origInsideInst = origInstanceById.get(boundary.insideInstanceId);
        const clonedInsideId = instanceIdMap[boundary.insideInstanceId];
        const clonedInsideInst = clonedInsideId ? copyInstanceById.get(clonedInsideId) : undefined;

        if (!origOutsideInst || !origInsideInst || !clonedInsideInst) continue;

        const outsidePart = partById.get(origOutsideInst.part);
        const insidePart = partById.get(origInsideInst.part);
        if (!outsidePart || !insidePart) {
          if (config.requireBoundaryJoints) {
            violations.push(
              makeViolation({
                copyIndex,
                code: "missing_part_definition",
                ruleLabelKo: "부품 정의 없음",
                detailKo: `결합 '${joint.id}'의 부품 정의를 찾을 수 없습니다`,
                instanceId: clonedInsideInst.id,
                sourceJointId: joint.id,
              }),
            );
          }
          continue;
        }

        const origOutsideSnap = (outsidePart.snap_points ?? []).find(
          (s) => s.id === boundary.outsideSnapPointId,
        );
        const origInsideSnap = (insidePart.snap_points ?? []).find(
          (s) => s.id === boundary.insideSnapPointId,
        );
        if (!origOutsideSnap || !origInsideSnap) {
          if (config.requireBoundaryJoints) {
            violations.push(
              makeViolation({
                copyIndex,
                code: "missing_snap_point",
                ruleLabelKo: "스냅 포인트 없음",
                detailKo: `결합 '${joint.id}'의 스냅 포인트를 찾을 수 없습니다`,
                instanceId: clonedInsideInst.id,
                sourceJointId: joint.id,
              }),
            );
          }
          continue;
        }

        const clonedInsideSnapPose = computeSnapWorldPose(
          insidePart,
          clonedInsideInst,
          origInsideSnap,
        );
        const search = findMatchingRadialSnap({
          part: outsidePart,
          instance: origOutsideInst,
          desiredWorldPos: clonedInsideSnapPose.worldPosition,
          compatibleWith: origInsideSnap,
          usedSnapKeys,
          toleranceM: tol,
        });

        if (!search.match) {
          if (config.requireBoundaryJoints) {
            if (search.occupiedMatch) {
              violations.push(
                makeViolation({
                  copyIndex,
                  code: "snap_point_in_use",
                  ruleLabelKo: "스냅 점유됨",
                  detailKo: `${origOutsideInst.id}/${search.occupiedMatch.snap.id} 스냅이 이미 결합되어 있습니다`,
                  instanceId: clonedInsideInst.id,
                  sourceJointId: joint.id,
                }),
              );
            } else if (search.incompatibleMatch) {
              violations.push(
                makeViolation({
                  copyIndex,
                  code: "invalid_snap",
                  ruleLabelKo: "호환되지 않는 스냅",
                  detailKo: `${origOutsideInst.id}/${search.incompatibleMatch.snap.id} 스냅 종류(${search.incompatibleMatch.snap.kind})가 맞지 않습니다`,
                  instanceId: clonedInsideInst.id,
                  sourceJointId: joint.id,
                }),
              );
            } else {
              violations.push(
                makeViolation({
                  copyIndex,
                  code: "invalid_snap",
                  ruleLabelKo: "스냅 불일치",
                  detailKo: `${origOutsideInst.id}의 회전 위치에 맞는 호환 스냅 포인트가 없습니다`,
                  instanceId: clonedInsideInst.id,
                  sourceJointId: joint.id,
                }),
              );
            }
          }
          continue;
        }

        const targetOutsideSnapPose = search.match;
        const origOutsideSnapPose = computeSnapWorldPose(
          outsidePart,
          origOutsideInst,
          origOutsideSnap,
        );

        const newA: SnapRef =
          boundary.insideEnd === "a"
            ? { instance: clonedInsideInst.id, snap_point: origInsideSnap.id }
            : { instance: origOutsideInst.id, snap_point: targetOutsideSnapPose.snap.id };
        const newB: SnapRef =
          boundary.insideEnd === "b"
            ? { instance: clonedInsideInst.id, snap_point: origInsideSnap.id }
            : { instance: origOutsideInst.id, snap_point: targetOutsideSnapPose.snap.id };

        let rotatedAxis: JointAxis | null = null;
        if (joint.kind !== "fixed") {
          if (boundary.insideEnd === "a") {
            // Inside snap frame already rotated by `rotation`, so local axis in `a` frame is unchanged.
            rotatedAxis = cloneJointAxis(joint.axis);
          } else {
            // Parent is `a`: transform world axis by `rotation`, then express in target parent snap frame.
            const sourceAxisLocal: Vec3 = joint.axis
              ? { x: joint.axis.x, y: joint.axis.y, z: joint.axis.z }
              : { x: 0, y: 0, z: 1 };
            const axisInTargetSnap = rotateJointAxisToTargetSnapFrame({
              sourceAxisLocal,
              sourceSnapWorldOrientation: origOutsideSnapPose.worldOrientation,
              targetSnapWorldOrientation: targetOutsideSnapPose.worldOrientation,
              deltaQuat: rotation,
            });
            const isDefaultZ =
              Math.abs(axisInTargetSnap.x) <= 1e-9 &&
              Math.abs(axisInTargetSnap.y) <= 1e-9 &&
              Math.abs(axisInTargetSnap.z - 1) <= 1e-9;

            if (joint.axis != null || !isDefaultZ) {
              const prov = buildRadialProvenance(
                options.provenance,
                `${DEFAULT_RADIAL_SYMMETRY_SOURCE_REF}: rotated ${joint.kind} axis for copy ${copyIndex} of ${joint.id}`,
              );
              rotatedAxis = {
                badge: prov.badge ?? "declared",
                source: prov.source ?? {
                  ref: `${DEFAULT_RADIAL_SYMMETRY_SOURCE_REF}: rotated ${joint.kind} axis of ${joint.id}`,
                },
                x: axisInTargetSnap.x,
                y: axisInTargetSnap.y,
                z: axisInTargetSnap.z,
              };
            }
          }
        }

        const newJointId = allocateDeterministicId(joint.id, copySuffix, takenJoints, "joint");
        jointIdMap[joint.id] = newJointId;
        usedSnapKeys.add(`${newA.instance}/${newA.snap_point}`);
        usedSnapKeys.add(`${newB.instance}/${newB.snap_point}`);

        copyBoundaryJoints.push({
          id: newJointId,
          kind: joint.kind,
          a: newA,
          b: newB,
          axis: rotatedAxis,
          limits: cloneJointLimits(joint.limits),
          break_threshold: cloneBreakThreshold(joint.break_threshold),
        });
      }
    }

    // 1d. Clone actuators (internal actuators + motors driving recreated boundary joints).
    if (preserveActuators) {
      const candidateActuators: readonly Actuator[] = [
        ...selection.internalActuators,
        ...selection.excludedBoundaryActuators.filter(
          (a) => a.kind === "motor" && a.joint != null && boundaryJointById.has(a.joint),
        ),
      ];
      for (const act of candidateActuators) {
        const clonedInst = instanceIdMap[act.instance];
        if (!clonedInst) continue;

        let clonedJoint: string | null = null;
        if (act.kind === "motor") {
          if (!act.joint) continue;
          const mappedJoint = jointIdMap[act.joint];
          if (!mappedJoint) continue;
          clonedJoint = mappedJoint;
        }

        const clonedSupply =
          act.supply != null ? (instanceIdMap[act.supply] ?? act.supply) : null;
        const newActId = allocateDeterministicId(act.id, copySuffix, takenActuators, "actuator");
        actuatorIdMap[act.id] = newActId;

        copyActuators.push({
          id: newActId,
          kind: act.kind,
          instance: clonedInst,
          joint: clonedJoint,
          supply: clonedSupply,
        });
      }
    }

    // 1e. Clone editable assumptions bound to cloned instances.
    if (cloneBoundAssumptions) {
      for (const assumption of selection.boundAssumptions) {
        if (assumption.binding?.kind !== "instance_parameter") continue;
        const clonedInst = instanceIdMap[assumption.binding.instance];
        if (!clonedInst) continue;

        const newKey = allocateDeterministicNameKey(
          assumption.key,
          copySuffix,
          takenAssumptions,
          "assumption",
        );
        assumptionKeyMap[assumption.key] = newKey;

        copyAssumptions.push({
          key: newKey,
          label: `${assumption.label} (radial ${copyIndex})`,
          value: {
            ...assumption.value,
            source: cloneSource(assumption.value.source),
          },
          distribution: cloneAssumptionDistribution(assumption.distribution),
          confidence: assumption.confidence,
          editable: true,
          binding: {
            kind: "instance_parameter",
            instance: clonedInst,
            parameter: assumption.binding.parameter,
          },
        });
      }
    }

    // Build collision bodies for every instance in this copy.
    const bodiesForCopy = copyInstances.map((inst) => ({
      inst,
      bodies: buildPartWorldBodies({
        partDef: partById.get(inst.part),
        position: inst.pose.position,
        orientation: inst.pose.orientation,
        instanceParameters: inst.parameters,
      }),
    }));
    copyBodiesMap.set(copyIndex, bodiesForCopy);

    copyPlans.push({
      copyIndex,
      angleRad,
      angleDeg,
      rotation,
      instanceIdMap,
      jointIdMap,
      actuatorIdMap,
      assumptionKeyMap,
      instances: copyInstances,
      internalJoints: copyInternalJoints,
      boundaryJoints: copyBoundaryJoints,
      actuators: copyActuators,
      assumptions: copyAssumptions,
      violations,
    });
  }

  // Phase 2: Geometry & placement validation across all copies (ground, existing overlap,
  // inter-copy overlap, floating). Every copy is checked so diagnostics report ALL offending copies.
  const allViolations: RadialCopyViolation[] = [];
  const validatedCopyPlans: RadialCopyPlan[] = [];

  for (const plan of copyPlans) {
    const copyViolations: RadialCopyViolation[] = [...plan.violations];
    const myBodiesList = copyBodiesMap.get(plan.copyIndex) ?? [];

    // 2a. Ground penetration check (`z < groundZM - tol`).
    if (config.checkGround) {
      for (const { inst, bodies } of myBodiesList) {
        const minZ = lowestWorldZ(bodies);
        if (minZ !== null && minZ < config.groundZM - tol) {
          copyViolations.push(
            makeViolation({
              copyIndex: plan.copyIndex,
              code: "below_ground",
              ruleLabelKo: "지면 관통",
              detailKo: `${inst.id}가 지면(z = ${config.groundZM} m) 아래로 들어갑니다`,
              instanceId: inst.id,
            }),
          );
        }
      }
    }

    // 2b. Overlap against existing project instances.
    if (config.checkOverlap) {
      for (const { inst, bodies } of myBodiesList) {
        if (bodies.length === 0) continue;
        for (const existingInst of options.project.design?.instances ?? []) {
          const existingBodies = existingBodiesByInstId.get(existingInst.id) ?? [];
          if (existingBodies.length === 0) continue;
          if (doBodySetsOverlap(bodies, existingBodies, tol)) {
            copyViolations.push(
              makeViolation({
                copyIndex: plan.copyIndex,
                code: "overlap",
                ruleLabelKo: "겹침",
                detailKo: `${existingInst.id}와 겹칩니다`,
                instanceId: inst.id,
                collidingWithId: existingInst.id,
              }),
            );
            break;
          }
        }
      }

      // 2c. Overlap against other copies in the same radial bundle.
      for (const otherPlan of copyPlans) {
        if (otherPlan.copyIndex === plan.copyIndex) continue;
        const otherBodiesList = copyBodiesMap.get(otherPlan.copyIndex) ?? [];
        let foundPairOverlap = false;
        for (const { inst, bodies } of myBodiesList) {
          if (bodies.length === 0) continue;
          for (const { inst: otherInst, bodies: otherBodies } of otherBodiesList) {
            if (otherBodies.length === 0) continue;
            if (doBodySetsOverlap(bodies, otherBodies, tol)) {
              copyViolations.push(
                makeViolation({
                  copyIndex: plan.copyIndex,
                  code: "overlap",
                  ruleLabelKo: "겹침",
                  detailKo: `복제본 ${otherPlan.copyIndex}(${otherInst.id})과 겹칩니다`,
                  instanceId: inst.id,
                  collidingWithId: otherInst.id,
                }),
              );
              foundPairOverlap = true;
              break;
            }
          }
          if (foundPairOverlap) break;
        }
      }
    }

    // 2d. Floating check: a copy with shape geometry must either attach to an existing instance
    // via a boundary joint, touch the ground (`minZ <= groundZM + tol`), or touch an existing body.
    if (config.checkFloating) {
      const hasAnyGeometry = myBodiesList.some((entry) => entry.bodies.length > 0);
      if (hasAnyGeometry && plan.boundaryJoints.length === 0) {
        const touchesGround = myBodiesList.some(({ bodies }) => {
          const minZ = lowestWorldZ(bodies);
          return minZ !== null && minZ <= config.groundZM + tol;
        });
        let touchesExisting = false;
        if (!touchesGround) {
          for (const { bodies } of myBodiesList) {
            if (bodies.length === 0) continue;
            for (const existingBodies of existingBodiesByInstId.values()) {
              if (existingBodies.length === 0) continue;
              if (bodiesTouchWithinTolerance(bodies, existingBodies, tol)) {
                touchesExisting = true;
                break;
              }
            }
            if (touchesExisting) break;
          }
        }
        if (!touchesGround && !touchesExisting) {
          copyViolations.push(
            makeViolation({
              copyIndex: plan.copyIndex,
              code: "floating",
              ruleLabelKo: "뜬 부품",
              detailKo: "이 위치에서는 어느 부품이나 지면에도 결합·접촉되지 않습니다",
              instanceId: plan.instances[0]?.id,
            }),
          );
        }
      }
    }

    validatedCopyPlans.push({ ...plan, violations: copyViolations });
    allViolations.push(...copyViolations);
  }

  // All-or-nothing rule: if ANY copy violated ANY rule, reject the entire bundle!
  if (allViolations.length > 0) {
    const bundleRejection = formatBundleRejectionReport(
      "radial",
      countCheck.copyCount,
      allViolations,
    );
    return {
      accepted: false,
      count: countCheck.count,
      angleStepRad: countCheck.angleStepRad,
      angleStepDeg: countCheck.angleStepDeg,
      config,
      selection,
      axis,
      inputError: null,
      copies: validatedCopyPlans,
      bundleRejection,
      createdInstances: [],
      createdJoints: [],
      createdActuators: [],
      createdAssumptions: [],
      commands: [],
      command: null,
      publish: null,
    };
  }

  // Phase 3: Assemble ONE atomic CommandBatch in strict topological order
  // (instances -> joints -> actuators -> assumptions) so every intermediate state in `batch`
  // is a valid `Project` (`docs/architecture/project-model.md` batch rule).
  const createdInstances: Instance[] = [];
  const createdJoints: Joint[] = [];
  const createdActuators: Actuator[] = [];
  const createdAssumptions: Assumption[] = [];
  const edits: EditCommand[] = [];

  for (const plan of copyPlans) {
    for (const inst of plan.instances) {
      createdInstances.push(inst);
      const cmd: AddInstance = { type: "add_instance", instance: inst };
      edits.push(cmd);
    }
  }
  for (const plan of copyPlans) {
    for (const joint of [...plan.boundaryJoints, ...plan.internalJoints]) {
      createdJoints.push(joint);
      const cmd: AddJoint = { type: "add_joint", joint };
      edits.push(cmd);
    }
  }
  for (const plan of copyPlans) {
    for (const actuator of plan.actuators) {
      createdActuators.push(actuator);
      const cmd: AddActuator = { type: "add_actuator", actuator };
      edits.push(cmd);
    }
  }
  for (const plan of copyPlans) {
    for (const assumption of plan.assumptions) {
      createdAssumptions.push(assumption);
      const cmd: AddAssumption = { type: "add_assumption", assumption };
      edits.push(cmd);
    }
  }

  const command = buildAtomicCommand(edits);
  const publish =
    command && options.commandId !== undefined
      ? buildPublishMessage({
          id: options.commandId,
          baseRevision: options.baseRevision ?? 0,
          command,
          origin: options.origin ?? "mouse",
        })
      : null;

  return {
    accepted: true,
    count: countCheck.count,
    angleStepRad: countCheck.angleStepRad,
    angleStepDeg: countCheck.angleStepDeg,
    config,
    selection,
    axis,
    inputError: null,
    copies: validatedCopyPlans,
    bundleRejection: null,
    createdInstances,
    createdJoints,
    createdActuators,
    createdAssumptions,
    commands: edits,
    command,
    publish,
  };
}

// ---------------------------------------------------------------------------
// 4. Server Validator Rejection Mapper (maps core `Rejected` -> per-copy report)
// ---------------------------------------------------------------------------

function mapReasonCodeToCopyViolation(code: ReasonCode): {
  readonly code: RadialCopyViolationCode;
  readonly labelKo: string;
} {
  switch (code) {
    case "overlap":
      return { code: "overlap", labelKo: "겹침" };
    case "floating":
      return { code: "floating", labelKo: "뜬 부품" };
    case "invalid_snap":
      return { code: "invalid_snap", labelKo: "스냅 불일치" };
    case "in_use":
      return { code: "snap_point_in_use", labelKo: "스냅 점유됨" };
    case "missing_definition":
      return { code: "missing_part_definition", labelKo: "부품 정의 없음" };
    default:
      return { code: "validator_rejected", labelKo: "검증 거부" };
  }
}

/**
 * Map a server `Rejected` response (`kinetra_core/validator.py`) for a radial or planar
 * symmetry `CommandBatch` onto the exact copy index (`복제본 k`) that triggered each reason,
 * producing an SC-15 S11(a) `SymmetryBundleRejectionReport`.
 */
export function mapServerRejectionToBundleReport(params: {
  readonly kind: "radial" | "planar";
  readonly rejected: Pick<Rejected, "reasons">;
  readonly copyInstanceIds: ReadonlyMap<number, readonly string[]>;
  readonly copyJointIds?: ReadonlyMap<number, readonly string[]>;
  readonly copyActuatorIds?: ReadonlyMap<number, readonly string[]>;
  readonly commands?: readonly EditCommand[];
}): SymmetryBundleRejectionReport {
  const totalCopies = Math.max(1, params.copyInstanceIds.size);
  const idToCopyIndex = new Map<string, number>();

  for (const [copyIndex, ids] of params.copyInstanceIds.entries()) {
    for (const id of ids) idToCopyIndex.set(id, copyIndex);
  }
  if (params.copyJointIds) {
    for (const [copyIndex, ids] of params.copyJointIds.entries()) {
      for (const id of ids) idToCopyIndex.set(id, copyIndex);
    }
  }
  if (params.copyActuatorIds) {
    for (const [copyIndex, ids] of params.copyActuatorIds.entries()) {
      for (const id of ids) idToCopyIndex.set(id, copyIndex);
    }
  }

  const inferCopyFromCommandIndex = (msg: string): number | null => {
    const match = /commands\[(\d+)\]/.exec(msg);
    if (!match || !params.commands) return null;
    const cmdIdx = Number(match[1]);
    const cmd = params.commands[cmdIdx];
    if (!cmd) return null;
    if (cmd.type === "add_instance") return idToCopyIndex.get(cmd.instance.id) ?? null;
    if (cmd.type === "add_joint") return idToCopyIndex.get(cmd.joint.id) ?? null;
    if (cmd.type === "add_actuator") return idToCopyIndex.get(cmd.actuator.id) ?? null;
    return null;
  };

  const violations: RadialCopyViolation[] = [];
  for (const reason of params.rejected.reasons) {
    const mapped = mapReasonCodeToCopyViolation(reason.code);
    const matchedCopyIndices = new Set<number>();
    let matchedInstId: string | undefined;

    for (const ref of reason.ids ?? []) {
      const bareId = ref.id.includes("/") ? ref.id.split("/")[0]! : ref.id;
      const copyIdx = idToCopyIndex.get(ref.id) ?? idToCopyIndex.get(bareId);
      if (copyIdx !== undefined) {
        matchedCopyIndices.add(copyIdx);
        if (ref.kind === "instance" || ref.kind === "snap_point") {
          matchedInstId = bareId;
        }
      }
    }

    if (matchedCopyIndices.size === 0) {
      const fromCmd = inferCopyFromCommandIndex(reason.message);
      if (fromCmd !== null) matchedCopyIndices.add(fromCmd);
    }

    // Fallback to copy 1 if server reason did not name a specific ref ID.
    if (matchedCopyIndices.size === 0) {
      matchedCopyIndices.add(1);
    }

    for (const copyIndex of [...matchedCopyIndices].sort((a, b) => a - b)) {
      violations.push(
        makeViolation({
          copyIndex,
          code: mapped.code,
          ruleLabelKo: mapped.labelKo,
          detailKo: reason.message,
          instanceId: matchedInstId,
          serverReasonCode: reason.code,
        }),
      );
    }
  }

  return formatBundleRejectionReport(params.kind, totalCopies, violations);
}

/**
 * Convenience wrapper over `planMirrorInstances` (`B-05c`) that enforces the same all-or-nothing
 * symmetry bundle checks (ground, overlap, boundary snap failure) as radial symmetry (`B-11`),
 * emitting one atomic `CommandBatch` or rejecting the entire planar mirror bundle with reasons.
 */
export interface ValidatedPlanarMirrorResult {
  readonly accepted: boolean;
  readonly mirror: MirrorInstancesResult;
  readonly bundleRejection: SymmetryBundleRejectionReport | null;
  readonly command: Command | null;
  readonly publish: Publish | null;
}

export function planValidatedPlanarMirror(
  options: MirrorInstancesOptions & {
    readonly config?: RadialSymmetryConfig;
  },
): ValidatedPlanarMirrorResult {
  const config = options.config ?? DEFAULT_RADIAL_SYMMETRY_CONFIG;
  const mirror = planMirrorInstances(options);
  const violations: RadialCopyViolation[] = [];
  const tol = config.snapToleranceM;

  if (config.requireBoundaryJoints && mirror.skippedJoints.length > 0) {
    for (const skipped of mirror.skippedJoints) {
      violations.push(
        makeViolation({
          copyIndex: 1,
          code: skipped.reason === "snap_point_in_use" ? "snap_point_in_use" : "invalid_snap",
          ruleLabelKo: skipped.reason === "snap_point_in_use" ? "스냅 점유됨" : "스냅 불일치",
          detailKo: `결합 '${skipped.sourceJointId}'의 대칭 스냅 포인트를 연결할 수 없습니다 (${skipped.reason})`,
          sourceJointId: skipped.sourceJointId,
        }),
      );
    }
  }

  const partById = new Map<string, PartDef>(
    (options.project.design?.parts ?? []).map((p) => [p.id, p]),
  );

  for (const inst of mirror.createdInstances) {
    const bodies = buildPartWorldBodies({
      partDef: partById.get(inst.part),
      position: inst.pose.position,
      orientation: inst.pose.orientation,
      instanceParameters: inst.parameters,
    });
    if (config.checkGround) {
      const minZ = lowestWorldZ(bodies);
      if (minZ !== null && minZ < config.groundZM - tol) {
        violations.push(
          makeViolation({
            copyIndex: 1,
            code: "below_ground",
            ruleLabelKo: "지면 관통",
            detailKo: `${inst.id}가 지면(z = ${config.groundZM} m) 아래로 들어갑니다`,
            instanceId: inst.id,
          }),
        );
      }
    }
    if (config.checkOverlap && bodies.length > 0) {
      for (const existing of options.project.design?.instances ?? []) {
        const existingBodies = buildPartWorldBodies({
          partDef: partById.get(existing.part),
          position: existing.pose.position,
          orientation: existing.pose.orientation,
          instanceParameters: existing.parameters,
        });
        if (existingBodies.length > 0 && doBodySetsOverlap(bodies, existingBodies, tol)) {
          violations.push(
            makeViolation({
              copyIndex: 1,
              code: "overlap",
              ruleLabelKo: "겹침",
              detailKo: `${existing.id}와 겹칩니다`,
              instanceId: inst.id,
              collidingWithId: existing.id,
            }),
          );
          break;
        }
      }
    }
  }

  if (violations.length > 0) {
    return {
      accepted: false,
      mirror,
      bundleRejection: formatBundleRejectionReport("planar", 1, violations),
      command: null,
      publish: null,
    };
  }

  return {
    accepted: mirror.command !== null,
    mirror,
    bundleRejection: null,
    command: mirror.command,
    publish: mirror.publish,
  };
}

// ---------------------------------------------------------------------------
// 5. Analytic Centre-of-Mass (CoM) Symmetry Verification (DoD: 수계산 대조)
// ---------------------------------------------------------------------------

export interface InstanceCoMContribution {
  readonly instanceId: string;
  readonly partId: string;
  readonly massKg: number;
  readonly localCoM: Vec3;
  readonly worldCoM: WorldPosition;
}

export interface RadialCoMVerificationResult {
  /** Analytic L0 evidence level (never a simulation verdict). */
  readonly evidenceLevel: typeof RADIAL_SYMMETRY_EVIDENCE_LEVEL;
  readonly badge: "sim";
  readonly complete: boolean;
  readonly totalMassKg: number;
  readonly centerOfMass: WorldPosition;
  /** Closest point to `centerOfMass` lying on `axis`. */
  readonly closestPointOnAxis: WorldPosition;
  /** Signed coordinate along `axis.direction` from `axis.origin` [m]. */
  readonly axialOffsetM: number;
  /** Perpendicular Euclidean distance [m] from `centerOfMass` to `axis`. */
  readonly radialOffsetM: number;
  /** `true` when `complete && radialOffsetM <= toleranceM`. */
  readonly onAxis: boolean;
  readonly toleranceM: number;
  readonly contributions: readonly InstanceCoMContribution[];
}

/**
 * Compute the closed-form local centre of mass [m] of a `PartDef`'s shape recipe at resolved
 * parameters (signed volume-weighted centroid of box/cylinder/sphere components, matching
 * `kinetra_engine.parts._shape`). Returns `(0, 0, 0)` for `mass_parameter` parts without shape.
 */
export function computePartLocalCoM(part: PartDef, instance: Instance): Vec3 {
  const shape = part.shape;
  if (!shape || shape.components.length === 0) {
    return { x: 0, y: 0, z: 0 };
  }

  const params = resolveParameterMap(part, instance.parameters);
  let totalVol = 0;
  let wx = 0;
  let wy = 0;
  let wz = 0;

  for (const comp of shape.components) {
    const p = comp.primitive;
    let vol = 0;
    if (p.kind === "box") {
      const sx = evaluateAxisExpr(p.size_x, params);
      const sy = evaluateAxisExpr(p.size_y, params);
      const sz = evaluateAxisExpr(p.size_z, params);
      if (!(sx > 0 && sy > 0 && sz > 0)) continue;
      vol = sx * sy * sz;
    } else if (p.kind === "cylinder") {
      const r = evaluateAxisExpr(p.radius, params);
      const l = evaluateAxisExpr(p.length, params);
      if (!(r > 0 && l > 0)) continue;
      vol = Math.PI * r * r * l;
    } else {
      const r = evaluateAxisExpr(p.radius, params);
      if (!(r > 0)) continue;
      vol = (4 / 3) * Math.PI * r * r * r;
    }

    const signedVol = (comp.operation ?? "add") === "subtract" ? -vol : vol;
    const cx = evaluateAxisExpr(comp.position.x, params);
    const cy = evaluateAxisExpr(comp.position.y, params);
    const cz = evaluateAxisExpr(comp.position.z, params);

    totalVol += signedVol;
    wx += signedVol * cx;
    wy += signedVol * cy;
    wz += signedVol * cz;
  }

  if (Math.abs(totalVol) <= 1e-12) {
    return { x: 0, y: 0, z: 0 };
  }

  return cleanVec3({ x: wx / totalVol, y: wy / totalVol, z: wz / totalVol });
}

function kahanAdd(sum: number, c: number, value: number): readonly [number, number] {
  const y = value - c;
  const t = sum + y;
  return [t, t - sum - y];
}

/**
 * Analytically verify that the combined centre of mass (CoM) of a set of instances (or the
 * entire project) lies on `axis` within `toleranceM` (default `1e-9` m).
 *
 * Uses Kahan compensated summation in canonical `instanceId` order so floating-point
 * cancellation around `n`-fold symmetric rings (`n = 3, 4, 6, ...`) stays exact.
 */
export function verifyRadialCoMOnAxis(params: {
  readonly project: Project;
  readonly axis: Pick<RadialSymmetryAxis, "origin" | "direction">;
  readonly instanceIds?: readonly string[];
  readonly toleranceM?: number;
}): RadialCoMVerificationResult {
  const toleranceM = params.toleranceM ?? 1e-9;
  const partById = new Map<string, PartDef>(
    (params.project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const materialById = new Map<string, Material>(
    (params.project.design?.materials ?? []).map((m) => [m.id, m]),
  );
  const filter = params.instanceIds ? new Set(params.instanceIds) : null;
  const targets = (params.project.design?.instances ?? [])
    .filter((inst) => (filter === null ? true : filter.has(inst.id)))
    .slice()
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  let massSum = 0;
  let massComp = 0;
  let mxSum = 0;
  let mxComp = 0;
  let mySum = 0;
  let myComp = 0;
  let mzSum = 0;
  let mzComp = 0;
  let complete = targets.length > 0;
  const contributions: InstanceCoMContribution[] = [];

  for (const inst of targets) {
    const breakdown = computeInstanceMassKg(inst, partById, materialById);
    const part = partById.get(inst.part);
    if (breakdown.massKg === null || !part) {
      complete = false;
      continue;
    }

    const localCoM = computePartLocalCoM(part, inst);
    const worldCoM = cleanVec3(
      transformPoint(localCoM, inst.pose.position, normalizeQuat(inst.pose.orientation)),
    );
    const m = breakdown.massKg;

    [massSum, massComp] = kahanAdd(massSum, massComp, m);
    [mxSum, mxComp] = kahanAdd(mxSum, mxComp, m * worldCoM.x);
    [mySum, myComp] = kahanAdd(mySum, myComp, m * worldCoM.y);
    [mzSum, mzComp] = kahanAdd(mzSum, mzComp, m * worldCoM.z);

    contributions.push({
      instanceId: inst.id,
      partId: inst.part,
      massKg: m,
      localCoM,
      worldCoM,
    });
  }

  const unitDir = normalize3(params.axis.direction);
  const centerOfMass: WorldPosition =
    massSum > 0
      ? cleanVec3({ x: mxSum / massSum, y: mySum / massSum, z: mzSum / massSum })
      : cleanVec3(params.axis.origin);

  const rel = sub3(centerOfMass, params.axis.origin);
  const axialOffsetM = cleanZero(dot3(rel, unitDir));
  const closestPointOnAxis = cleanVec3(add3(params.axis.origin, scale3(unitDir, axialOffsetM)));
  const radialOffsetM = cleanZero(distance3(centerOfMass, closestPointOnAxis));

  return {
    evidenceLevel: RADIAL_SYMMETRY_EVIDENCE_LEVEL,
    badge: "sim",
    complete,
    totalMassKg: cleanZero(massSum),
    centerOfMass,
    closestPointOnAxis,
    axialOffsetM,
    radialOffsetM,
    onAxis: complete && massSum > 0 && radialOffsetM <= toleranceM,
    toleranceM,
    contributions,
  };
}

// ---------------------------------------------------------------------------
// 6. Client-Side Symmetry Group Metadata & Edit / Break / Unlink Rules (D7)
// ---------------------------------------------------------------------------

/**
 * B-11 scope rule ("범위 밖: 대칭 연결의 사후 유지"):
 * Symmetry groups are non-propagating (`"independent"`): editing a member after placement
 * never silently mutates its siblings. Users can inspect group membership, unlink a single
 * member/copy, break the group, or delete the entire group atomically.
 */
export type SymmetryLinkageMode = "independent";
export type SymmetryGroupStatus = "active" | "broken";

export interface SymmetryGroupCopyMember {
  /** `0` for the original sub-assembly, `1 .. n - 1` for generated copies. */
  readonly copyIndex: number;
  readonly angleRad: number;
  readonly instanceIds: readonly string[];
  readonly jointIds: readonly string[];
  readonly actuatorIds: readonly string[];
  readonly unlinked: boolean;
}

export interface SymmetryGroupRecord {
  readonly groupId: string;
  readonly kind: "radial" | "planar";
  readonly count: number;
  readonly status: SymmetryGroupStatus;
  readonly linkageMode: SymmetryLinkageMode;
  readonly axis: RadialSymmetryAxis | null;
  readonly copies: readonly SymmetryGroupCopyMember[];
  readonly unlinkedInstanceIds: readonly string[];
  readonly brokenReasonKo: string | null;
}

export interface SymmetryMemberEditResolution {
  readonly group: SymmetryGroupRecord;
  /** Always `false` in B-11 (post-placement propagation is explicitly out of scope). */
  readonly propagatedToSiblings: false;
  readonly unlinkedInstanceId: string | null;
  readonly groupBroken: boolean;
  readonly noticeKo: string;
}

/** Create a client-side `SymmetryGroupRecord` from an accepted radial symmetry plan. */
export function createRadialSymmetryGroupRecord(
  plan: PlanRadialSymmetryResult,
  groupId: string,
): SymmetryGroupRecord | null {
  if (!plan.accepted || !plan.axis) return null;

  const originalMember: SymmetryGroupCopyMember = {
    copyIndex: 0,
    angleRad: 0,
    instanceIds: [...plan.selection.instanceIds],
    jointIds: [
      ...plan.selection.externalBoundaryJoints.map((b) => b.joint.id),
      ...plan.selection.internalJoints.map((j) => j.id),
    ],
    actuatorIds: plan.selection.internalActuators.map((a) => a.id),
    unlinked: false,
  };

  const copyMembers: SymmetryGroupCopyMember[] = plan.copies.map((c) => ({
    copyIndex: c.copyIndex,
    angleRad: c.angleRad,
    instanceIds: c.instances.map((i) => i.id),
    jointIds: [...c.boundaryJoints.map((j) => j.id), ...c.internalJoints.map((j) => j.id)],
    actuatorIds: c.actuators.map((a) => a.id),
    unlinked: false,
  }));

  return {
    groupId,
    kind: "radial",
    count: plan.count,
    status: "active",
    linkageMode: "independent",
    axis: plan.axis,
    copies: [originalMember, ...copyMembers],
    unlinkedInstanceIds: [],
    brokenReasonKo: null,
  };
}

/** Create a client-side `SymmetryGroupRecord` from an accepted planar mirror result. */
export function createPlanarSymmetryGroupRecord(
  mirror: MirrorInstancesResult,
  groupId: string,
): SymmetryGroupRecord | null {
  if (!mirror.command || mirror.createdInstances.length === 0) return null;

  const origInstIds = Object.keys(mirror.instanceIdMap);
  const origJointIds = Object.keys(mirror.jointIdMap);
  const origActIds = Object.keys(mirror.actuatorIdMap);

  return {
    groupId,
    kind: "planar",
    count: 2,
    status: "active",
    linkageMode: "independent",
    axis: null,
    copies: [
      {
        copyIndex: 0,
        angleRad: 0,
        instanceIds: origInstIds,
        jointIds: origJointIds,
        actuatorIds: origActIds,
        unlinked: false,
      },
      {
        copyIndex: 1,
        angleRad: Math.PI,
        instanceIds: mirror.createdInstances.map((i) => i.id),
        jointIds: mirror.createdJoints.map((j) => j.id),
        actuatorIds: mirror.createdActuators.map((a) => a.id),
        unlinked: false,
      },
    ],
    unlinkedInstanceIds: [],
    brokenReasonKo: null,
  };
}

/**
 * Unlink a single instance (and its enclosing copy slot) from a symmetry group.
 * Does NOT mutate `Project` or siblings. If fewer than 2 linked copies remain, the group
 * transitions to `status: "broken"`.
 */
export function unlinkInstanceFromSymmetryGroup(
  group: SymmetryGroupRecord,
  instanceId: string,
): SymmetryGroupRecord {
  if (group.status === "broken") return group;

  let touched = false;
  const unlinkedSet = new Set(group.unlinkedInstanceIds);
  const nextCopies = group.copies.map((copy) => {
    if (copy.unlinked || !copy.instanceIds.includes(instanceId)) return copy;
    touched = true;
    for (const id of copy.instanceIds) unlinkedSet.add(id);
    return { ...copy, unlinked: true };
  });

  if (!touched) return group;

  const remainingActiveCopies = nextCopies.filter((c) => !c.unlinked).length;
  const isNowBroken = remainingActiveCopies < 2;

  return {
    ...group,
    status: isNowBroken ? "broken" : "active",
    copies: nextCopies,
    unlinkedInstanceIds: [...unlinkedSet],
    brokenReasonKo: isNowBroken
      ? "남은 대칭 복제본이 2개 미만이어서 대칭 묶음이 해제되었습니다."
      : null,
  };
}

/**
 * Break (dissolve) an entire symmetry group so all members become independent ordinary instances.
 * Pure client-side metadata transition (D7): leaves `Project` completely unchanged.
 */
export function breakSymmetryGroup(
  group: SymmetryGroupRecord,
  reasonKo = "사용자가 대칭 묶음을 해제했습니다.",
): SymmetryGroupRecord {
  if (group.status === "broken") return group;
  const allIds = group.copies.flatMap((c) => c.instanceIds);
  return {
    ...group,
    status: "broken",
    copies: group.copies.map((c) => ({ ...c, unlinked: true })),
    unlinkedInstanceIds: [...new Set([...group.unlinkedInstanceIds, ...allIds])],
    brokenReasonKo: reasonKo,
  };
}

/**
 * Apply B-11 edit rule when a member of a symmetry group is edited individually:
 * - Never propagates edits to sibling copies (`propagatedToSiblings: false`).
 * - By default (`autoUnlinkOnEdit: true`), unlinks the edited member's copy from the group
 *   so group metadata honestly reflects that it diverged from the symmetric ring (and breaks
 *   the group if fewer than 2 linked copies remain).
 */
export function resolveSymmetryMemberEdit(
  group: SymmetryGroupRecord,
  editedInstanceId: string,
  options: { readonly autoUnlinkOnEdit?: boolean } = {},
): SymmetryMemberEditResolution {
  const autoUnlink = options.autoUnlinkOnEdit ?? true;
  if (group.status === "broken") {
    return {
      group,
      propagatedToSiblings: false,
      unlinkedInstanceId: null,
      groupBroken: true,
      noticeKo: "이미 해제된 대칭 묶음입니다. 선택한 부품만 개별 편집됩니다.",
    };
  }

  const isLinkedMember = group.copies.some(
    (c) => !c.unlinked && c.instanceIds.includes(editedInstanceId),
  );
  if (!isLinkedMember) {
    return {
      group,
      propagatedToSiblings: false,
      unlinkedInstanceId: null,
      groupBroken: false,
      noticeKo: "선택한 부품은 대칭 묶음에 연결되어 있지 않습니다. 개별 편집됩니다.",
    };
  }

  if (!autoUnlink) {
    return {
      group,
      propagatedToSiblings: false,
      unlinkedInstanceId: null,
      groupBroken: false,
      noticeKo: "대칭 연결의 사후 유지는 지원하지 않아 선택한 부품만 개별 편집됩니다.",
    };
  }

  const nextGroup = unlinkInstanceFromSymmetryGroup(group, editedInstanceId);
  return {
    group: nextGroup,
    propagatedToSiblings: false,
    unlinkedInstanceId: editedInstanceId,
    groupBroken: nextGroup.status === "broken",
    noticeKo:
      nextGroup.status === "broken"
        ? `'${editedInstanceId}' 개별 편집으로 대칭 묶음이 해제되었습니다(다른 복제본은 변경되지 않습니다).`
        : `'${editedInstanceId}'이(가) 대칭 묶음에서 분리되어 개별 편집됩니다(다른 복제본은 변경되지 않습니다).`,
  };
}

/**
 * Plan atomic deletion of all generated copies (or the entire group including original) in one
 * `CommandBatch` via `planDeleteInstances` (`B-05c`).
 */
export function planDeleteSymmetryGroup(params: {
  readonly project: Project;
  readonly group: SymmetryGroupRecord;
  /** When `true`, deletes only generated copies (`copyIndex >= 1`), keeping the original. Default `true`. */
  readonly copiesOnly?: boolean;
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
}): DeleteInstancesResult {
  const copiesOnly = params.copiesOnly ?? true;
  const instanceIds = params.group.copies
    .filter((c) => !c.unlinked && (copiesOnly ? c.copyIndex >= 1 : true))
    .flatMap((c) => c.instanceIds);

  return planDeleteInstances({
    project: params.project,
    instanceIds,
    commandId: params.commandId,
    baseRevision: params.baseRevision,
    origin: params.origin,
  });
}

// ---------------------------------------------------------------------------
// 7. Transport-Agnostic Symmetry Controller & SC-15 S10/S11 UI State Model
// ---------------------------------------------------------------------------

export type SymmetryToolMode = "none" | "planar" | "radial";

export interface RadialSymmetryToolbarState {
  readonly mode: SymmetryToolMode;
  readonly radialEnabled: boolean;
  readonly radialDisabledReasonKo: string | null;
  readonly count: number;
  readonly maxCount: RadialMaxCountSetting;
  readonly axisLabelKo: string | null;
  readonly angleStepDeg: number | null;
  readonly countErrorKo: string | null;
  readonly undoHintKo: string;
}

export interface SymmetryAppliedToast {
  readonly kind: "radial" | "planar";
  readonly copyCount: number;
  /** SC-15 S11(b): `"방사 대칭 3개 적용"` (where 3 = `n - 1` copies for `n = 4`). */
  readonly titleKo: string;
  readonly undoLabelKo: "되돌리기";
  readonly undoSubtextKo: "한 번에 전부 되돌립니다";
  readonly groupId: string | null;
}

export interface RadialSymmetryControllerOptions {
  readonly config?: RadialSymmetryConfig;
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: PoseProvenanceOptions;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
}

/**
 * Transport-agnostic controller for radial & planar symmetry placement (`B-11`, SC-15 S10/S11).
 *
 * Manages:
 * - SC-15 S10 toolbar state (mode `none | planar | radial`, `n` input validation, disabled state
 *   when no parent snap point exists, live angular spacing display).
 * - Atomic `Publish` emission for radial (`planRadialSymmetry`) and planar (`planValidatedPlanarMirror`).
 * - SC-15 S11(a) bundle rejection card (both client pre-validation and server `Rejected` mapping).
 * - SC-15 S11(b) applied toast with one-click atomic `undo` (`buildUndoRedoRequest`).
 * - Client-side `SymmetryGroupRecord` registry (D7) with edit/unlink/break rules.
 */
export class RadialSymmetryController {
  private readonly config: RadialSymmetryConfig;
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;

  private mode: SymmetryToolMode = "none";
  private count = 3;
  private lastRejectionCard: SymmetryBundleRejectionReport | null = null;
  private lastToast: SymmetryAppliedToast | null = null;
  private readonly groups = new Map<string, SymmetryGroupRecord>();
  private lastPendingPlan: {
    readonly commandId: string;
    readonly kind: "radial" | "planar";
    readonly copyInstanceIds: ReadonlyMap<number, readonly string[]>;
    readonly copyJointIds: ReadonlyMap<number, readonly string[]>;
    readonly copyActuatorIds: ReadonlyMap<number, readonly string[]>;
    readonly commands: readonly EditCommand[];
    readonly groupId: string;
  } | null = null;

  constructor(options: RadialSymmetryControllerOptions = {}) {
    this.config = options.config ?? DEFAULT_RADIAL_SYMMETRY_CONFIG;
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("symmetry");
    this.provenance = options.provenance;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
  }

  getConfig(): RadialSymmetryConfig {
    return this.config;
  }

  getMode(): SymmetryToolMode {
    return this.mode;
  }

  setMode(mode: SymmetryToolMode): void {
    this.mode = mode;
    if (mode !== "radial") {
      this.lastRejectionCard = null;
    }
  }

  getCount(): number {
    return this.count;
  }

  setCount(nextCount: number): RadialCountValidationResult {
    this.count = nextCount;
    return validateRadialSymmetryCount(nextCount, this.config);
  }

  getRejectionCard(): SymmetryBundleRejectionReport | null {
    return this.lastRejectionCard;
  }

  dismissRejectionCard(): void {
    this.lastRejectionCard = null;
  }

  getAppliedToast(): SymmetryAppliedToast | null {
    return this.lastToast;
  }

  dismissAppliedToast(): void {
    this.lastToast = null;
  }

  getGroup(groupId: string): SymmetryGroupRecord | undefined {
    return this.groups.get(groupId);
  }

  listGroups(): readonly SymmetryGroupRecord[] {
    return [...this.groups.values()];
  }

  /** Compute the SC-15 S10 toolbar snapshot for the currently selected instance(s). */
  buildToolbarState(params: {
    readonly project: Project;
    readonly rootInstanceId?: string;
    readonly instanceIds?: readonly string[];
    readonly parentSnapRef?: SnapRef;
    readonly axisSnapPointId?: string;
    readonly axis?: ExplicitRadialAxisInput;
  }): RadialSymmetryToolbarState {
    const selection = selectSubassembly({
      project: params.project,
      rootInstanceId: params.rootInstanceId,
      seedInstanceIds: params.instanceIds,
      mode: "descendants",
    });

    const axisRes = resolveRadialSymmetryAxis({
      project: params.project,
      selection,
      parentSnapRef: params.parentSnapRef,
      axisSnapPointId: params.axisSnapPointId,
      axis: params.axis,
    });

    const countCheck = validateRadialSymmetryCount(this.count, this.config);

    return {
      mode: this.mode,
      radialEnabled: axisRes.ok,
      radialDisabledReasonKo: axisRes.ok ? null : axisRes.messageKo,
      count: this.count,
      maxCount: this.config.maxCount,
      axisLabelKo: axisRes.ok ? axisRes.axis.labelKo : null,
      angleStepDeg: countCheck.ok ? cleanZero(countCheck.angleStepDeg) : null,
      countErrorKo: countCheck.ok ? null : countCheck.messageKo,
      undoHintKo: "복제는 한 번에 되돌립니다",
    };
  }

  /** Apply radial symmetry atomically; emits one `Publish` on pass or sets rejection card on fail. */
  applyRadialSymmetry(params: {
    readonly project: Project;
    readonly rootInstanceId?: string;
    readonly instanceIds?: readonly string[];
    readonly count?: number;
    readonly baseRevision: number;
    readonly closureMode?: SubassemblyClosureMode;
    readonly parentSnapRef?: SnapRef;
    readonly axisSnapPointId?: string;
    readonly axis?: ExplicitRadialAxisInput;
    readonly idSuffix?: string;
    readonly preserveBoundaryJoints?: boolean;
    readonly preserveActuators?: boolean;
    readonly cloneBoundAssumptions?: boolean;
  }): { readonly result: PlanRadialSymmetryResult; readonly group: SymmetryGroupRecord | null } {
    const targetCount = params.count ?? this.count;
    this.count = targetCount;
    const commandId = this.idGen.next("radial");

    const result = planRadialSymmetry({
      project: params.project,
      rootInstanceId: params.rootInstanceId,
      instanceIds: params.instanceIds,
      count: targetCount,
      closureMode: params.closureMode,
      parentSnapRef: params.parentSnapRef,
      axisSnapPointId: params.axisSnapPointId,
      axis: params.axis,
      config: this.config,
      idSuffix: params.idSuffix,
      preserveBoundaryJoints: params.preserveBoundaryJoints,
      preserveActuators: params.preserveActuators,
      cloneBoundAssumptions: params.cloneBoundAssumptions,
      provenance: this.provenance,
      commandId,
      baseRevision: params.baseRevision,
      origin: this.origin,
    });

    if (!result.accepted || !result.publish) {
      this.lastRejectionCard = result.bundleRejection;
      this.lastToast = null;
      this.lastPendingPlan = null;
      return { result, group: null };
    }

    const groupId = this.idGen.next("symgroup");
    const group = createRadialSymmetryGroupRecord(result, groupId);
    if (group) {
      this.groups.set(groupId, group);
    }

    const copyInstanceIds = new Map<number, readonly string[]>();
    const copyJointIds = new Map<number, readonly string[]>();
    const copyActuatorIds = new Map<number, readonly string[]>();
    for (const copy of result.copies) {
      copyInstanceIds.set(
        copy.copyIndex,
        copy.instances.map((i) => i.id),
      );
      copyJointIds.set(copy.copyIndex, [
        ...copy.boundaryJoints.map((j) => j.id),
        ...copy.internalJoints.map((j) => j.id),
      ]);
      copyActuatorIds.set(
        copy.copyIndex,
        copy.actuators.map((a) => a.id),
      );
    }

    this.lastRejectionCard = null;
    this.lastToast = {
      kind: "radial",
      copyCount: result.copies.length,
      titleKo: `방사 대칭 ${result.copies.length}개 적용`,
      undoLabelKo: "되돌리기",
      undoSubtextKo: "한 번에 전부 되돌립니다",
      groupId,
    };
    this.lastPendingPlan = {
      commandId,
      kind: "radial",
      copyInstanceIds,
      copyJointIds,
      copyActuatorIds,
      commands: result.commands,
      groupId,
    };

    this.onPublish?.(result.publish);
    return { result, group };
  }

  /** Apply validated planar mirror atomically under the same all-or-nothing bundle rules. */
  applyPlanarSymmetry(
    params: Omit<MirrorInstancesOptions, "commandId" | "origin" | "provenance"> & {
      readonly baseRevision: number;
    },
  ): { readonly result: ValidatedPlanarMirrorResult; readonly group: SymmetryGroupRecord | null } {
    const commandId = this.idGen.next("mirror");
    const result = planValidatedPlanarMirror({
      ...params,
      config: this.config,
      provenance: this.provenance,
      commandId,
      baseRevision: params.baseRevision,
      origin: this.origin,
    });

    if (!result.accepted || !result.publish) {
      this.lastRejectionCard = result.bundleRejection;
      this.lastToast = null;
      this.lastPendingPlan = null;
      return { result, group: null };
    }

    const groupId = this.idGen.next("symgroup");
    const group = createPlanarSymmetryGroupRecord(result.mirror, groupId);
    if (group) {
      this.groups.set(groupId, group);
    }

    const copyInstanceIds = new Map<number, readonly string[]>([
      [1, result.mirror.createdInstances.map((i) => i.id)],
    ]);
    const copyJointIds = new Map<number, readonly string[]>([
      [1, result.mirror.createdJoints.map((j) => j.id)],
    ]);
    const copyActuatorIds = new Map<number, readonly string[]>([
      [1, result.mirror.createdActuators.map((a) => a.id)],
    ]);

    this.lastRejectionCard = null;
    this.lastToast = {
      kind: "planar",
      copyCount: 1,
      titleKo: "평면 대칭 1개 적용",
      undoLabelKo: "되돌리기",
      undoSubtextKo: "한 번에 전부 되돌립니다",
      groupId,
    };
    this.lastPendingPlan = {
      commandId,
      kind: "planar",
      copyInstanceIds,
      copyJointIds,
      copyActuatorIds,
      commands: result.mirror.commands,
      groupId,
    };

    this.onPublish?.(result.publish);
    return { result, group };
  }

  /**
   * Handle a server `Rejected` message for a previously published symmetry bundle.
   * Rolls back the optimistic client-side group entry and populates the SC-15 S11(a) card.
   */
  handleServerRejected(rejected: Rejected): SymmetryBundleRejectionReport | null {
    if (!this.lastPendingPlan || this.lastPendingPlan.commandId !== rejected.id) {
      return null;
    }

    const pending = this.lastPendingPlan;
    this.groups.delete(pending.groupId);
    this.lastToast = null;
    this.lastPendingPlan = null;

    const report = mapServerRejectionToBundleReport({
      kind: pending.kind,
      rejected,
      copyInstanceIds: pending.copyInstanceIds,
      copyJointIds: pending.copyJointIds,
      copyActuatorIds: pending.copyActuatorIds,
      commands: pending.commands,
    });
    this.lastRejectionCard = report;
    return report;
  }

  /** Emit a single atomic `undo` request reversing the whole symmetry bundle (SC-15 S11(b)). */
  requestUndo(): Request {
    const req = buildUndoRedoRequest({
      id: this.idGen.next("undo"),
      action: "undo",
      origin: this.origin,
    });
    if (this.lastToast?.groupId) {
      this.groups.delete(this.lastToast.groupId);
    }
    this.lastToast = null;
    this.lastPendingPlan = null;
    this.onRequest?.(req);
    return req;
  }

  /** Unlink a single instance from its symmetry group (client-side metadata only). */
  unlinkInstance(groupId: string, instanceId: string): SymmetryGroupRecord | null {
    const group = this.groups.get(groupId);
    if (!group) return null;
    const updated = unlinkInstanceFromSymmetryGroup(group, instanceId);
    this.groups.set(groupId, updated);
    return updated;
  }

  /** Break a symmetry group completely (client-side metadata only). */
  breakGroup(groupId: string, reasonKo?: string): SymmetryGroupRecord | null {
    const group = this.groups.get(groupId);
    if (!group) return null;
    const updated = breakSymmetryGroup(group, reasonKo);
    this.groups.set(groupId, updated);
    return updated;
  }

  /** Notify the registry that a member instance was edited individually (enforces B-11 no-propagation rule). */
  notifyMemberEdited(
    instanceId: string,
    options?: { readonly autoUnlinkOnEdit?: boolean },
  ): readonly SymmetryMemberEditResolution[] {
    const resolutions: SymmetryMemberEditResolution[] = [];
    for (const [groupId, group] of this.groups.entries()) {
      const hasMember = group.copies.some((c) => c.instanceIds.includes(instanceId));
      if (!hasMember) continue;
      const res = resolveSymmetryMemberEdit(group, instanceId, options);
      this.groups.set(groupId, res.group);
      resolutions.push(res);
    }
    return resolutions;
  }
}

export type { Reason, ReasonCode, Rejected, CommandBatch };
