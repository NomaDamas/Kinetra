import type {
  Actuator,
  AddActuator,
  AddInstance,
  AddJoint,
  Command,
  EditCommand,
  Instance,
  Joint,
  JointAxis,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  RemoveAssumption,
  RemoveInstance,
  RemoveJoint,
  SnapPoint,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import {
  buildAtomicCommand,
  buildPose,
  buildPublishMessage,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import { cleanQuat, cleanVec3 } from "../gizmo/math.ts";
import {
  distance3,
  dot3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  multiplyQuat,
  normalizeQuat,
  resolveParameterMap,
  transformPoint,
  type Vec3,
} from "../viewport/index.ts";
import {
  applyLocalAxisFlip,
  mirrorJointAxisToTargetSnapFrame,
  mirrorOrientationAcrossPlane,
  mirrorPositionAcrossPlane,
  normalizeMirrorPlane,
  offsetWorldPosition,
  quatToMat3Cols,
  type LocalFlipAxis,
  type MirrorPlane,
  type NormalizedMirrorPlane,
} from "./math.ts";

/**
 * Workbench assembly operations: delete (with dangling-joint cleanup), duplicate (with
 * deterministic offset & unique IDs), and planar mirror symmetry (across X/Y plane with
 * handedness-preserving orientation & mirrored joint preservation) (`B-05c`).
 *
 * Protocol rules (`docs/architecture/client-adapter.md`, `kinetra_core/commands.py`, `validator.py`):
 * - C1: Every edit is emitted as a `Publish` message carrying validated core `Command`s.
 * - C2 / I4: Each user action (delete, duplicate, mirror) is a single atomic `Command` or
 *   `CommandBatch` so one `undo` reverses the entire operation cleanly.
 * - D1: Client never mutates `Project` directly.
 * - V5: Every generated `Pose` / `JointAxis` carries explicit provenance (`badge: "declared"`,
 *   non-empty `source.ref`).
 */

export const DEFAULT_ASSEMBLY_SOURCE_REF =
  "Kinetra Studio workbench assembly operation (delete/duplicate/mirror)" as const;

/** Default deterministic duplicate offset [m] along +X (UI default, not a physical claim). */
export const DEFAULT_DUPLICATE_OFFSET_M: Vec3 = Object.freeze({ x: 0.25, y: 0, z: 0 });

/**
 * Maximum world-space gap [m] tolerated when matching mirrored snap points to preserve a joint.
 * Matches `kinetra_core.validator.PLACEMENT_TOLERANCE` (1 micrometre) as default; callers may
 * pass a looser tolerance if needed, though core validator checks `1e-6` m.
 */
export const DEFAULT_SNAP_MATCH_TOLERANCE_M = 1e-6;

const VALID_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const LOCAL_FLIP_AXES: readonly LocalFlipAxis[] = ["x", "y", "z"];

function normalizeIdBase(raw: string, fallback = "item"): string {
  const lower = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (lower.length === 0) return fallback;
  const prefixed = /^[a-z]/.test(lower) ? lower : `i-${lower}`;
  return prefixed.slice(0, 48);
}

/**
 * Deterministically allocate a unique `ID_PATTERN`-compliant ID (`^[a-z][a-z0-9_-]{0,63}$`)
 * given a preferred base stem, a suffix tag (e.g. `"copy"`, `"mirror"`), and the set of
 * already-taken IDs (which is mutated in place so batch allocations never collide).
 */
export function allocateDeterministicId(
  sourceId: string,
  suffix: string,
  taken: Set<string>,
  fallbackPrefix = "item",
): string {
  const cleanSource = normalizeIdBase(sourceId, fallbackPrefix);
  const cleanSuffix = suffix
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");

  // Keep room for "-<suffix>-<num>" inside the 64-char ID_PATTERN limit.
  const maxStemLen = Math.max(1, 64 - (cleanSuffix.length > 0 ? cleanSuffix.length + 1 : 0) - 6);
  const stem = cleanSource.slice(0, maxStemLen).replace(/-+$/g, "") || fallbackPrefix;
  const base = cleanSuffix.length > 0 ? `${stem}-${cleanSuffix}` : stem;

  if (VALID_ID_RE.test(base) && !taken.has(base)) {
    taken.add(base);
    return base;
  }

  for (let idx = 2; idx < 100000; idx += 1) {
    const candidate = `${base}-${idx}`;
    if (VALID_ID_RE.test(candidate) && !taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }

  const fallback = `${fallbackPrefix}-${taken.size + 1}`;
  taken.add(fallback);
  return fallback;
}

function cloneParamValues(params: readonly ParamValue[] | undefined): ParamValue[] {
  if (!params || params.length === 0) return [];
  return params.map((p) => ({
    ...p,
    source: { ...p.source },
  }));
}

function cloneJointLimits(limits: Joint["limits"]): Joint["limits"] {
  if (!limits) return null;
  return {
    lower: { ...limits.lower, source: { ...limits.lower.source } },
    upper: { ...limits.upper, source: { ...limits.upper.source } },
  };
}

function buildAssemblyProvenance(
  provenance: PoseProvenanceOptions | undefined,
  defaultRef: string,
): PoseProvenanceOptions {
  if (provenance?.source) return provenance;
  const source: Source = {
    ref: defaultRef,
  };
  if (provenance?.declaredBy !== undefined) {
    source.declared_by = provenance.declaredBy;
  }
  if (provenance?.declaredAt !== undefined) {
    source.declared_at = provenance.declaredAt;
  }
  return {
    badge: provenance?.badge ?? "declared",
    source,
    declaredBy: provenance?.declaredBy,
    declaredAt: provenance?.declaredAt,
  };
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

function snapPointsCompatible(a: SnapPoint, b: SnapPoint): boolean {
  const aAccepts = a.accepts ?? [];
  const bAccepts = b.accepts ?? [];
  return aAccepts.includes(b.kind) && bAccepts.includes(a.kind);
}

/**
 * Check whether two snap points have compatible `kind` and identical `accepts` sets,
 * so reflecting a part across a local symmetry plane maps each snap point to an
 * interchangeable partner (preserving every joint's snap compatibility).
 */
function snapPointsEquivalent(a: SnapPoint, b: SnapPoint): boolean {
  if (a.kind !== b.kind) return false;
  const acceptsA = a.accepts ?? [];
  const acceptsB = b.accepts ?? [];
  if (acceptsA.length !== acceptsB.length) return false;
  return acceptsA.every((tag) => acceptsB.includes(tag));
}

/**
 * Choose the best local flip axis (`"x" | "y" | "z"`) for a specific part instance being
 * mirrored across `plane`:
 * 1. Maximize preservation of active joint snap points with identical `(kind, accepts)` under
 *    local reflection `S` (so asymmetric parts like motors/thrusters or beams whose `end-a`
 *    and `end-b` have different `accepts` sets preserve exact snap compatibility!).
 * 2. Maximize preservation of all snap points on the part.
 * 3. Prefer keeping active snap points mapped to their exact same snap ID when possible.
 * 4. Break ties by alignment `|dot(localAxisWorld, plane.normal)|` so symmetric parts keep
 *    the cleanest reflected orientation (e.g. an identity box keeps identity orientation).
 * 5. Final deterministic tie-break: `"x" > "y" > "z"`.
 */
export function selectPartAwareLocalFlipAxis(params: {
  readonly instance: Instance;
  readonly part: PartDef | undefined;
  readonly plane: NormalizedMirrorPlane;
  readonly activeSnapIds?: ReadonlySet<string>;
  readonly toleranceM?: number;
}): LocalFlipAxis {
  const cols = quatToMat3Cols(params.instance.pose.orientation);
  const alignments: Readonly<Record<LocalFlipAxis, number>> = {
    x: Math.abs(dot3(cols.cx, params.plane.normal)),
    y: Math.abs(dot3(cols.cy, params.plane.normal)),
    z: Math.abs(dot3(cols.cz, params.plane.normal)),
  };

  const part = params.part;
  const snaps = part?.snap_points ?? [];
  if (!part || snaps.length === 0) {
    let bestAxis: LocalFlipAxis = "x";
    for (const axis of LOCAL_FLIP_AXES) {
      if (alignments[axis] > alignments[bestAxis] + 1e-12) {
        bestAxis = axis;
      }
    }
    return bestAxis;
  }

  const tol = params.toleranceM ?? DEFAULT_SNAP_MATCH_TOLERANCE_M;
  const paramValues = resolveParameterMap(part, params.instance.parameters);
  const localSnaps = snaps.map((snap) => ({
    snap,
    localPos: {
      x: evaluateAxisExpr(snap.position.x, paramValues),
      y: evaluateAxisExpr(snap.position.y, paramValues),
      z: evaluateAxisExpr(snap.position.z, paramValues),
    },
  }));

  const activeSet = params.activeSnapIds;
  let bestAxis: LocalFlipAxis = "x";
  let bestActiveMatches = -1;
  let bestAllMatches = -1;
  let bestAlign = -1;

  for (const axis of LOCAL_FLIP_AXES) {
    let activeMatches = 0;
    let allMatches = 0;

    for (const entry of localSnaps) {
      const flipped = applyLocalAxisFlip(entry.localPos, axis);
      const hasMatch = localSnaps.some(
        (candidate) =>
          snapPointsEquivalent(candidate.snap, entry.snap) &&
          distance3(candidate.localPos, flipped) <= tol,
      );
      if (hasMatch) {
        allMatches += 1;
        if (activeSet?.has(entry.snap.id)) {
          activeMatches += 1;
        }
      }
    }

    const align = alignments[axis];
    const better =
      activeMatches > bestActiveMatches ||
      (activeMatches === bestActiveMatches &&
        (allMatches > bestAllMatches ||
          (allMatches === bestAllMatches && align > bestAlign + 1e-12)));

    if (better) {
      bestAxis = axis;
      bestActiveMatches = activeMatches;
      bestAllMatches = allMatches;
      bestAlign = align;
    }
  }

  return bestAxis;
}

/**
 * Find the best compatible, unused snap point on `targetPart` (at `targetInstance` pose)
 * whose world position coincides with `desiredWorldPos` within `toleranceM`.
 */
function findMatchingSnapPoint(params: {
  readonly part: PartDef;
  readonly instance: Pick<Instance, "id" | "parameters" | "pose">;
  readonly desiredWorldPos: WorldPosition;
  readonly requiredKind?: string;
  readonly compatibleWith?: SnapPoint;
  readonly preferredSnapId?: string;
  readonly usedSnapKeys: ReadonlySet<string>;
  readonly toleranceM: number;
}): SnapWorldPose | null {
  let best: { readonly pose: SnapWorldPose; readonly dist: number; readonly preferred: boolean } | null =
    null;

  for (const snap of params.part.snap_points ?? []) {
    const key = `${params.instance.id}/${snap.id}`;
    if (params.usedSnapKeys.has(key)) continue;
    if (params.requiredKind !== undefined && snap.kind !== params.requiredKind) continue;
    if (params.compatibleWith !== undefined && !snapPointsCompatible(params.compatibleWith, snap)) {
      continue;
    }

    const wp = computeSnapWorldPose(params.part, params.instance, snap);
    const dist = distance3(wp.worldPosition, params.desiredWorldPos);
    if (dist > params.toleranceM) continue;

    const isPreferred = params.preferredSnapId !== undefined && snap.id === params.preferredSnapId;
    if (
      best === null ||
      dist < best.dist - 1e-12 ||
      (Math.abs(dist - best.dist) <= 1e-12 && isPreferred && !best.preferred)
    ) {
      best = { pose: wp, dist, preferred: isPreferred };
    }
  }

  return best?.pose ?? null;
}

// ---------------------------------------------------------------------------
// 1. Delete (with explicit dangling-joint & dependent-binding cleanup)
// ---------------------------------------------------------------------------

export interface DeleteInstancesOptions {
  readonly project: Project;
  readonly instanceIds: readonly string[];
  /**
   * When `true` (default), emit explicit `RemoveJoint` commands before `RemoveInstance` for
   * every joint touching a deleted instance so client-side previews, partial validators, and
   * protocol observers see deterministic joint cleanup before instance removal.
   * Note: Core's `RemoveInstance` also cascades remaining actuators and schedule entries.
   */
  readonly explicitJointCleanup?: boolean;
  /**
   * When `true` (default), emit `RemoveAssumption` for editable assumptions whose
   * `instance_parameter` binding targets a deleted instance (otherwise `Project` validation
   * rejects removing an instance that still has a bound assumption).
   */
  readonly cleanupBoundAssumptions?: boolean;
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
}

export interface DeleteInstancesResult {
  readonly deletedInstanceIds: readonly string[];
  readonly removedJointIds: readonly string[];
  readonly affectedActuatorIds: readonly string[];
  readonly removedAssumptionKeys: readonly string[];
  readonly blockedAssumptionKeys: readonly string[];
  readonly commands: readonly EditCommand[];
  readonly command: Command | null;
  readonly publish: Publish | null;
}

/**
 * Plan and build an atomic delete command (or `CommandBatch`) removing `instanceIds`
 * along with dangling joints and editable instance-bound assumptions.
 *
 * Ordering inside the batch guarantees every intermediate `Project` state is valid:
 * 1. `remove_assumption` for editable assumptions bound to deleted instances
 * 2. `remove_joint` for every joint connected to any deleted instance (deduplicated)
 * 3. `remove_instance` for each deleted instance (cascading remaining actuators & schedule entries)
 */
export function planDeleteInstances(options: DeleteInstancesOptions): DeleteInstancesResult {
  const wantedIds = new Set(options.instanceIds);
  const targets = (options.project.design?.instances ?? []).filter((inst) =>
    wantedIds.has(inst.id),
  );
  if (targets.length === 0) {
    return {
      deletedInstanceIds: [],
      removedJointIds: [],
      affectedActuatorIds: [],
      removedAssumptionKeys: [],
      blockedAssumptionKeys: [],
      commands: [],
      command: null,
      publish: null,
    };
  }

  const targetIdSet = new Set(targets.map((inst) => inst.id));
  const explicitJointCleanup = options.explicitJointCleanup ?? true;
  const cleanupBoundAssumptions = options.cleanupBoundAssumptions ?? true;

  const joints = options.project.design?.joints ?? [];
  const danglingJointIds = joints
    .filter((joint) => targetIdSet.has(joint.a.instance) || targetIdSet.has(joint.b.instance))
    .map((joint) => joint.id);
  const danglingJointSet = new Set(danglingJointIds);

  const actuators = options.project.design?.actuators ?? [];
  const affectedActuatorIds = actuators
    .filter(
      (act) =>
        targetIdSet.has(act.instance) ||
        (act.supply != null && targetIdSet.has(act.supply)) ||
        (act.joint != null && danglingJointSet.has(act.joint)),
    )
    .map((act) => act.id);

  const removedAssumptionKeys: string[] = [];
  const blockedAssumptionKeys: string[] = [];
  for (const assumption of options.project.assumptions?.assumptions ?? []) {
    const binding = assumption.binding;
    if (binding?.kind === "instance_parameter" && targetIdSet.has(binding.instance)) {
      if (assumption.editable ?? true) {
        removedAssumptionKeys.push(assumption.key);
      } else {
        blockedAssumptionKeys.push(assumption.key);
      }
    }
  }

  const edits: EditCommand[] = [];

  if (cleanupBoundAssumptions) {
    for (const key of removedAssumptionKeys) {
      const cmd: RemoveAssumption = { type: "remove_assumption", key };
      edits.push(cmd);
    }
  }

  if (explicitJointCleanup) {
    for (const jointId of danglingJointIds) {
      const cmd: RemoveJoint = { type: "remove_joint", id: jointId };
      edits.push(cmd);
    }
  }

  for (const inst of targets) {
    const cmd: RemoveInstance = { type: "remove_instance", id: inst.id };
    edits.push(cmd);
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
    deletedInstanceIds: targets.map((inst) => inst.id),
    removedJointIds: danglingJointIds,
    affectedActuatorIds,
    removedAssumptionKeys: cleanupBoundAssumptions ? removedAssumptionKeys : [],
    blockedAssumptionKeys,
    commands: edits,
    command,
    publish,
  };
}

// ---------------------------------------------------------------------------
// 2. Duplicate (with deterministic offset, unique IDs, internal joint preservation)
// ---------------------------------------------------------------------------

export interface DuplicateInstancesOptions {
  readonly project: Project;
  readonly instanceIds: readonly string[];
  /** Deterministic world-space offset [m] applied to every duplicated instance (default `+0.25 m` on X). */
  readonly offsetM?: Vec3;
  /** Suffix used when generating unique IDs (default `"copy"`). */
  readonly idSuffix?: string;
  /**
   * When `true` (default), recreate internal joints whose `a` and `b` instances are both
   * inside the duplicated selection, preserving joint kind, axis, limits, and break threshold.
   */
  readonly preserveInternalJoints?: boolean;
  /**
   * When `true` (default), recreate actuators belonging strictly to duplicated instances
   * (and duplicated joints for motors; preserving `supply` mapped to the clone if cloned,
   * or shared with the original supply instance if not cloned).
   */
  readonly preserveActuators?: boolean;
  readonly provenance?: PoseProvenanceOptions;
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
}

export interface DuplicateInstancesResult {
  readonly instanceIdMap: Readonly<Record<string, string>>;
  readonly jointIdMap: Readonly<Record<string, string>>;
  readonly actuatorIdMap: Readonly<Record<string, string>>;
  readonly createdInstances: readonly Instance[];
  readonly createdJoints: readonly Joint[];
  readonly createdActuators: readonly Actuator[];
  readonly commands: readonly EditCommand[];
  readonly command: Command | null;
  readonly publish: Publish | null;
}

/**
 * Plan and build an atomic duplicate command (or `CommandBatch`) cloning `instanceIds`
 * with deterministic unique IDs and a deterministic world offset.
 *
 * Internal joints connecting two selected instances are preserved verbatim (rigid translation
 * keeps snap points coincident to machine precision).
 */
export function planDuplicateInstances(
  options: DuplicateInstancesOptions,
): DuplicateInstancesResult {
  const wantedIds = new Set(options.instanceIds);
  const targets = (options.project.design?.instances ?? []).filter((inst) =>
    wantedIds.has(inst.id),
  );
  if (targets.length === 0) {
    return {
      instanceIdMap: {},
      jointIdMap: {},
      actuatorIdMap: {},
      createdInstances: [],
      createdJoints: [],
      createdActuators: [],
      commands: [],
      command: null,
      publish: null,
    };
  }

  const offsetM = options.offsetM ?? DEFAULT_DUPLICATE_OFFSET_M;
  const suffix = options.idSuffix ?? "copy";
  const preserveInternalJoints = options.preserveInternalJoints ?? true;
  const preserveActuators = options.preserveActuators ?? true;

  const takenInstances = new Set((options.project.design?.instances ?? []).map((i) => i.id));
  const takenJoints = new Set((options.project.design?.joints ?? []).map((j) => j.id));
  const takenActuators = new Set((options.project.design?.actuators ?? []).map((a) => a.id));

  const instanceIdMap: Record<string, string> = {};
  const jointIdMap: Record<string, string> = {};
  const actuatorIdMap: Record<string, string> = {};

  const createdInstances: Instance[] = [];
  const createdJoints: Joint[] = [];
  const createdActuators: Actuator[] = [];
  const edits: EditCommand[] = [];

  for (const src of targets) {
    const newId = allocateDeterministicId(src.id, suffix, takenInstances, "part");
    instanceIdMap[src.id] = newId;

    const newPos = offsetWorldPosition(src.pose.position, offsetM);
    const newPose = buildPose(
      newPos,
      src.pose.orientation,
      buildAssemblyProvenance(
        options.provenance,
        `${DEFAULT_ASSEMBLY_SOURCE_REF}: duplicate of ${src.id}`,
      ),
    );

    const clonedInstance: Instance = {
      id: newId,
      part: src.part,
      parameters: cloneParamValues(src.parameters),
      material: src.material ?? null,
      pose: newPose,
    };

    createdInstances.push(clonedInstance);
    const cmd: AddInstance = { type: "add_instance", instance: clonedInstance };
    edits.push(cmd);
  }

  if (preserveInternalJoints) {
    for (const joint of options.project.design?.joints ?? []) {
      const clonedA = instanceIdMap[joint.a.instance];
      const clonedB = instanceIdMap[joint.b.instance];
      if (!clonedA || !clonedB) continue;

      const newJointId = allocateDeterministicId(joint.id, suffix, takenJoints, "joint");
      jointIdMap[joint.id] = newJointId;

      const clonedJoint: Joint = {
        id: newJointId,
        kind: joint.kind,
        a: { instance: clonedA, snap_point: joint.a.snap_point },
        b: { instance: clonedB, snap_point: joint.b.snap_point },
        axis: joint.axis ? { ...joint.axis, source: { ...joint.axis.source } } : null,
        limits: cloneJointLimits(joint.limits),
        break_threshold: joint.break_threshold
          ? { ...joint.break_threshold, source: { ...joint.break_threshold.source } }
          : null,
      };

      createdJoints.push(clonedJoint);
      const cmd: AddJoint = { type: "add_joint", joint: clonedJoint };
      edits.push(cmd);
    }
  }

  if (preserveActuators) {
    for (const act of options.project.design?.actuators ?? []) {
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
      const newActId = allocateDeterministicId(act.id, suffix, takenActuators, "actuator");
      actuatorIdMap[act.id] = newActId;

      const clonedActuator: Actuator = {
        id: newActId,
        kind: act.kind,
        instance: clonedInst,
        joint: clonedJoint,
        supply: clonedSupply,
      };

      createdActuators.push(clonedActuator);
      const cmd: AddActuator = { type: "add_actuator", actuator: clonedActuator };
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
    instanceIdMap,
    jointIdMap,
    actuatorIdMap,
    createdInstances,
    createdJoints,
    createdActuators,
    commands: edits,
    command,
    publish,
  };
}

// ---------------------------------------------------------------------------
// 3. Mirror Symmetry (across X/Y plane with handedness-preserving orientation
//    & optional mirrored joint creation)
// ---------------------------------------------------------------------------

export interface MirrorJointSkipped {
  readonly sourceJointId: string;
  readonly reason:
    | "missing_part_definition"
    | "missing_snap_point"
    | "no_matching_mirrored_snap"
    | "snap_point_in_use";
}

export interface MirrorInstancesOptions {
  readonly project: Project;
  readonly instanceIds: readonly string[];
  /** Mirror plane across X (`x = offsetM`, YZ plane) or Y (`y = offsetM`, XZ plane). */
  readonly plane: MirrorPlane;
  /** Suffix used when generating unique IDs (default `"mirror"`). */
  readonly idSuffix?: string;
  /**
   * Override which local part axis is flipped to preserve right-handedness (`det = +1`).
   * Omit for part-aware symmetry selection (`selectPartAwareLocalFlipAxis`).
   */
  readonly localFlipAxis?: LocalFlipAxis;
  /**
   * When `true` (default), recreate joints involving the mirrored instances:
   * - Internal joints (both `a` and `b` in selection): connects mirrored `a'` to mirrored `b'`.
   * - Boundary joints (one end in selection, the other on an un-mirrored anchor/chassis):
   *   connects the mirrored instance to a compatible, unused mirrored snap point on the
   *   anchor instance whose world position matches the reflected joint point within `snapToleranceM`.
   */
  readonly createMirroredJoints?: boolean;
  /**
   * When `true` (default), also mirror actuators attached to mirrored instances (motors only
   * when their joint was also mirrored).
   */
  readonly createMirroredActuators?: boolean;
  /** World-space distance tolerance [m] for snap-point matching (default `1e-6` m). */
  readonly snapToleranceM?: number;
  readonly provenance?: PoseProvenanceOptions;
  readonly commandId?: string;
  readonly baseRevision?: number;
  readonly origin?: Origin;
}

export interface MirrorInstancesResult {
  readonly plane: NormalizedMirrorPlane;
  readonly instanceIdMap: Readonly<Record<string, string>>;
  readonly localFlipAxes: Readonly<Record<string, LocalFlipAxis>>;
  readonly jointIdMap: Readonly<Record<string, string>>;
  readonly actuatorIdMap: Readonly<Record<string, string>>;
  readonly createdInstances: readonly Instance[];
  readonly createdJoints: readonly Joint[];
  readonly createdActuators: readonly Actuator[];
  readonly skippedJoints: readonly MirrorJointSkipped[];
  readonly commands: readonly EditCommand[];
  readonly command: Command | null;
  readonly publish: Publish | null;
}

/**
 * Plan and build an atomic mirror command (or `CommandBatch`) reflecting `instanceIds`
 * across an X (`x = offset`) or Y (`y = offset`) plane.
 *
 * Handedness preservation:
 * - Positions reflect via `p' = p - 2 * dot(p - origin, n) * n`.
 * - Orientations transform via `R' = M R S` where `det(S) = -1`, guaranteeing `det(R') = +1`
 *   (a valid proper rigid-body unit quaternion in `SO(3)`).
 *
 * Joint preservation (when `createMirroredJoints !== false`):
 * - Both internal joints (within the mirrored selection) and boundary joints (between a
 *   mirrored instance and a symmetric parent/chassis outside the selection) are reconstructed
 *   by matching each endpoint's reflected world snap-point coordinates against compatible,
 *   unused snap points on the corresponding target instance within `snapToleranceM`.
 * - Hinge axes transform as axial vectors (`-M w_world`) and slider axes as polar vectors
 *   (`M v_world`), expressed in the mirrored `a'` snap frame.
 */
export function planMirrorInstances(options: MirrorInstancesOptions): MirrorInstancesResult {
  const normPlane = normalizeMirrorPlane(options.plane);
  const wantedIds = new Set(options.instanceIds);
  const targets = (options.project.design?.instances ?? []).filter((inst) =>
    wantedIds.has(inst.id),
  );

  if (targets.length === 0) {
    return {
      plane: normPlane,
      instanceIdMap: {},
      localFlipAxes: {},
      jointIdMap: {},
      actuatorIdMap: {},
      createdInstances: [],
      createdJoints: [],
      createdActuators: [],
      skippedJoints: [],
      commands: [],
      command: null,
      publish: null,
    };
  }

  const suffix = options.idSuffix ?? "mirror";
  const createMirroredJoints = options.createMirroredJoints ?? true;
  const createMirroredActuators = options.createMirroredActuators ?? true;
  const snapToleranceM = options.snapToleranceM ?? DEFAULT_SNAP_MATCH_TOLERANCE_M;

  const partById = new Map<string, PartDef>(
    (options.project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const origInstanceById = new Map<string, Instance>(
    (options.project.design?.instances ?? []).map((i) => [i.id, i]),
  );

  const takenInstances = new Set((options.project.design?.instances ?? []).map((i) => i.id));
  const takenJoints = new Set((options.project.design?.joints ?? []).map((j) => j.id));
  const takenActuators = new Set((options.project.design?.actuators ?? []).map((a) => a.id));

  // Map each instance to the snap point IDs it uses in existing joints, and track occupied snaps.
  const activeSnapsByInstance = new Map<string, Set<string>>();
  const usedSnapKeys = new Set<string>();
  for (const joint of options.project.design?.joints ?? []) {
    usedSnapKeys.add(`${joint.a.instance}/${joint.a.snap_point}`);
    usedSnapKeys.add(`${joint.b.instance}/${joint.b.snap_point}`);
    const setA = activeSnapsByInstance.get(joint.a.instance) ?? new Set<string>();
    setA.add(joint.a.snap_point);
    activeSnapsByInstance.set(joint.a.instance, setA);
    const setB = activeSnapsByInstance.get(joint.b.instance) ?? new Set<string>();
    setB.add(joint.b.snap_point);
    activeSnapsByInstance.set(joint.b.instance, setB);
  }

  const instanceIdMap: Record<string, string> = {};
  const localFlipAxes: Record<string, LocalFlipAxis> = {};
  const jointIdMap: Record<string, string> = {};
  const actuatorIdMap: Record<string, string> = {};

  const createdInstances: Instance[] = [];
  const createdInstanceById = new Map<string, Instance>();
  const createdJoints: Joint[] = [];
  const createdActuators: Actuator[] = [];
  const skippedJoints: MirrorJointSkipped[] = [];
  const edits: EditCommand[] = [];

  for (const src of targets) {
    const newId = allocateDeterministicId(src.id, suffix, takenInstances, "part");
    instanceIdMap[src.id] = newId;

    const flipAxis =
      options.localFlipAxis ??
      selectPartAwareLocalFlipAxis({
        instance: src,
        part: partById.get(src.part),
        plane: normPlane,
        activeSnapIds: activeSnapsByInstance.get(src.id),
        toleranceM: snapToleranceM,
      });

    const mirroredPos = mirrorPositionAcrossPlane(src.pose.position, normPlane);
    const mirroredRot = mirrorOrientationAcrossPlane(src.pose.orientation, normPlane, flipAxis);
    localFlipAxes[src.id] = mirroredRot.localFlipAxis;

    const newPose = buildPose(
      mirroredPos,
      mirroredRot.orientation,
      buildAssemblyProvenance(
        options.provenance,
        `${DEFAULT_ASSEMBLY_SOURCE_REF}: mirror(${normPlane.axis}=${normPlane.offsetM}) of ${src.id}`,
      ),
    );

    const mirroredInstance: Instance = {
      id: newId,
      part: src.part,
      parameters: cloneParamValues(src.parameters),
      material: src.material ?? null,
      pose: newPose,
    };

    createdInstances.push(mirroredInstance);
    createdInstanceById.set(newId, mirroredInstance);
    const cmd: AddInstance = { type: "add_instance", instance: mirroredInstance };
    edits.push(cmd);
  }

  if (createMirroredJoints) {
    for (const joint of options.project.design?.joints ?? []) {
      const mappedAId = instanceIdMap[joint.a.instance];
      const mappedBId = instanceIdMap[joint.b.instance];

      // Only process joints where at least one endpoint is in the mirrored selection.
      if (!mappedAId && !mappedBId) continue;

      const origInstA = origInstanceById.get(joint.a.instance);
      const origInstB = origInstanceById.get(joint.b.instance);
      if (!origInstA || !origInstB) continue;

      const partA = partById.get(origInstA.part);
      const partB = partById.get(origInstB.part);
      if (!partA || !partB) {
        skippedJoints.push({ sourceJointId: joint.id, reason: "missing_part_definition" });
        continue;
      }

      const origSnapA = (partA.snap_points ?? []).find((s) => s.id === joint.a.snap_point);
      const origSnapB = (partB.snap_points ?? []).find((s) => s.id === joint.b.snap_point);
      if (!origSnapA || !origSnapB) {
        skippedJoints.push({ sourceJointId: joint.id, reason: "missing_snap_point" });
        continue;
      }

      const origWorldA = computeSnapWorldPose(partA, origInstA, origSnapA);
      const origWorldB = computeSnapWorldPose(partB, origInstB, origSnapB);
      const desiredWorldA = mirrorPositionAcrossPlane(origWorldA.worldPosition, normPlane);
      const desiredWorldB = mirrorPositionAcrossPlane(origWorldB.worldPosition, normPlane);

      // Target instances: mirrored clone if in selection, otherwise the original anchor instance.
      const targetInstA = mappedAId ? createdInstanceById.get(mappedAId)! : origInstA;
      const targetInstB = mappedBId ? createdInstanceById.get(mappedBId)! : origInstB;

      // Guard against degenerate self-joint if somehow both resolve to the same instance.
      if (targetInstA.id === targetInstB.id) {
        skippedJoints.push({ sourceJointId: joint.id, reason: "no_matching_mirrored_snap" });
        continue;
      }

      const matchA = findMatchingSnapPoint({
        part: partA,
        instance: targetInstA,
        desiredWorldPos: desiredWorldA,
        requiredKind: origSnapA.kind,
        preferredSnapId: mappedAId ? origSnapA.id : undefined,
        usedSnapKeys,
        toleranceM: snapToleranceM,
      });

      if (!matchA) {
        const anyWithoutUsedCheck = findMatchingSnapPoint({
          part: partA,
          instance: targetInstA,
          desiredWorldPos: desiredWorldA,
          requiredKind: origSnapA.kind,
          usedSnapKeys: new Set(),
          toleranceM: snapToleranceM,
        });
        skippedJoints.push({
          sourceJointId: joint.id,
          reason: anyWithoutUsedCheck ? "snap_point_in_use" : "no_matching_mirrored_snap",
        });
        continue;
      }

      const matchB = findMatchingSnapPoint({
        part: partB,
        instance: targetInstB,
        desiredWorldPos: desiredWorldB,
        requiredKind: origSnapB.kind,
        compatibleWith: matchA.snap,
        preferredSnapId: mappedBId ? origSnapB.id : undefined,
        usedSnapKeys,
        toleranceM: snapToleranceM,
      });

      if (!matchB) {
        const anyWithoutUsedCheck = findMatchingSnapPoint({
          part: partB,
          instance: targetInstB,
          desiredWorldPos: desiredWorldB,
          requiredKind: origSnapB.kind,
          compatibleWith: matchA.snap,
          usedSnapKeys: new Set(),
          toleranceM: snapToleranceM,
        });
        skippedJoints.push({
          sourceJointId: joint.id,
          reason: anyWithoutUsedCheck ? "snap_point_in_use" : "no_matching_mirrored_snap",
        });
        continue;
      }

      // Final coincident check between the two resolved snap points in world space.
      if (distance3(matchA.worldPosition, matchB.worldPosition) > snapToleranceM) {
        skippedJoints.push({ sourceJointId: joint.id, reason: "no_matching_mirrored_snap" });
        continue;
      }

      let mirroredAxis: JointAxis | null = null;
      if (joint.kind !== "fixed") {
        const sourceAxisLocal: Vec3 = joint.axis
          ? { x: joint.axis.x, y: joint.axis.y, z: joint.axis.z }
          : { x: 0, y: 0, z: 1 };
        const axisInTargetSnap = mirrorJointAxisToTargetSnapFrame({
          sourceAxisLocal,
          sourceSnapWorldOrientation: origWorldA.worldOrientation,
          targetSnapWorldOrientation: matchA.worldOrientation,
          plane: normPlane,
          kind: joint.kind,
        });

        const isDefaultZ =
          Math.abs(axisInTargetSnap.x) <= 1e-9 &&
          Math.abs(axisInTargetSnap.y) <= 1e-9 &&
          Math.abs(axisInTargetSnap.z - 1) <= 1e-9;

        if (joint.axis != null || !isDefaultZ) {
          const prov = buildAssemblyProvenance(
            options.provenance,
            `${DEFAULT_ASSEMBLY_SOURCE_REF}: mirrored ${joint.kind} axis of ${joint.id}`,
          );
          mirroredAxis = {
            badge: prov.badge ?? "declared",
            source: prov.source ?? {
              ref: `${DEFAULT_ASSEMBLY_SOURCE_REF}: mirrored ${joint.kind} axis of ${joint.id}`,
            },
            x: axisInTargetSnap.x,
            y: axisInTargetSnap.y,
            z: axisInTargetSnap.z,
          };
        }
      }

      const newJointId = allocateDeterministicId(joint.id, suffix, takenJoints, "joint");
      jointIdMap[joint.id] = newJointId;
      usedSnapKeys.add(`${targetInstA.id}/${matchA.snap.id}`);
      usedSnapKeys.add(`${targetInstB.id}/${matchB.snap.id}`);

      const mirroredJoint: Joint = {
        id: newJointId,
        kind: joint.kind,
        a: { instance: targetInstA.id, snap_point: matchA.snap.id },
        b: { instance: targetInstB.id, snap_point: matchB.snap.id },
        axis: mirroredAxis,
        limits: cloneJointLimits(joint.limits),
        break_threshold: joint.break_threshold
          ? { ...joint.break_threshold, source: { ...joint.break_threshold.source } }
          : null,
      };

      createdJoints.push(mirroredJoint);
      const cmd: AddJoint = { type: "add_joint", joint: mirroredJoint };
      edits.push(cmd);
    }
  }

  if (createMirroredActuators) {
    for (const act of options.project.design?.actuators ?? []) {
      const mirroredInst = instanceIdMap[act.instance];
      if (!mirroredInst) continue;

      let mirroredJoint: string | null = null;
      if (act.kind === "motor") {
        if (!act.joint) continue;
        const mappedJoint = jointIdMap[act.joint];
        if (!mappedJoint) continue;
        mirroredJoint = mappedJoint;
      }

      const mirroredSupply =
        act.supply != null ? (instanceIdMap[act.supply] ?? act.supply) : null;
      const newActId = allocateDeterministicId(act.id, suffix, takenActuators, "actuator");
      actuatorIdMap[act.id] = newActId;

      const mirroredActuator: Actuator = {
        id: newActId,
        kind: act.kind,
        instance: mirroredInst,
        joint: mirroredJoint,
        supply: mirroredSupply,
      };

      createdActuators.push(mirroredActuator);
      const cmd: AddActuator = { type: "add_actuator", actuator: mirroredActuator };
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
    plane: normPlane,
    instanceIdMap,
    localFlipAxes,
    jointIdMap,
    actuatorIdMap,
    createdInstances,
    createdJoints,
    createdActuators,
    skippedJoints,
    commands: edits,
    command,
    publish,
  };
}

// ---------------------------------------------------------------------------
// 4. Stateful transport-agnostic controller (mirrors GizmoController pattern)
// ---------------------------------------------------------------------------

export interface AssemblyControllerOptions {
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: PoseProvenanceOptions;
  readonly onPublish?: (message: Publish) => void;
}

/**
 * Transport-agnostic workbench assembly controller emitting atomic `Publish` messages
 * for delete, duplicate, and planar mirror operations (`B-05c`).
 */
export class AssemblyController {
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;

  constructor(options: AssemblyControllerOptions = {}) {
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("assembly");
    this.provenance = options.provenance;
    this.onPublish = options.onPublish;
  }

  deleteInstances(params: {
    readonly project: Project;
    readonly instanceIds: readonly string[];
    readonly baseRevision: number;
    readonly explicitJointCleanup?: boolean;
    readonly cleanupBoundAssumptions?: boolean;
  }): DeleteInstancesResult {
    const commandId = this.idGen.next("delete");
    const result = planDeleteInstances({
      project: params.project,
      instanceIds: params.instanceIds,
      explicitJointCleanup: params.explicitJointCleanup,
      cleanupBoundAssumptions: params.cleanupBoundAssumptions,
      commandId,
      baseRevision: params.baseRevision,
      origin: this.origin,
    });
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }

  duplicateInstances(params: {
    readonly project: Project;
    readonly instanceIds: readonly string[];
    readonly baseRevision: number;
    readonly offsetM?: Vec3;
    readonly idSuffix?: string;
    readonly preserveInternalJoints?: boolean;
    readonly preserveActuators?: boolean;
  }): DuplicateInstancesResult {
    const commandId = this.idGen.next("duplicate");
    const result = planDuplicateInstances({
      project: params.project,
      instanceIds: params.instanceIds,
      offsetM: params.offsetM,
      idSuffix: params.idSuffix,
      preserveInternalJoints: params.preserveInternalJoints,
      preserveActuators: params.preserveActuators,
      provenance: this.provenance,
      commandId,
      baseRevision: params.baseRevision,
      origin: this.origin,
    });
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }

  mirrorInstances(params: {
    readonly project: Project;
    readonly instanceIds: readonly string[];
    readonly plane: MirrorPlane;
    readonly baseRevision: number;
    readonly idSuffix?: string;
    readonly localFlipAxis?: LocalFlipAxis;
    readonly createMirroredJoints?: boolean;
    readonly createMirroredActuators?: boolean;
    readonly snapToleranceM?: number;
  }): MirrorInstancesResult {
    const commandId = this.idGen.next("mirror");
    const result = planMirrorInstances({
      project: params.project,
      instanceIds: params.instanceIds,
      plane: params.plane,
      idSuffix: params.idSuffix,
      localFlipAxis: params.localFlipAxis,
      createMirroredJoints: params.createMirroredJoints,
      createMirroredActuators: params.createMirroredActuators,
      snapToleranceM: params.snapToleranceM,
      provenance: this.provenance,
      commandId,
      baseRevision: params.baseRevision,
      origin: this.origin,
    });
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }
}

export { IDENTITY_QUAT };
