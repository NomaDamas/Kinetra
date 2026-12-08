import type {
  Actuator,
  AddActuator,
  AddAssumption,
  AddControlEntry,
  AddInstance,
  AddJoint,
  Assumption,
  BreakThreshold,
  Command,
  CommandBatch,
  EditCommand,
  Instance,
  Joint,
  JointAxis,
  JointKind,
  JointLimits,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  Quaternion,
  ScheduleEntry,
  SnapPoint,
  SnapRef,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import { allocateDeterministicId, DEFAULT_DUPLICATE_OFFSET_M } from "../assembly/ops.ts";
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
  buildJointAxis,
  computeAlignedSnapPose,
  evaluateInstanceWorldSnapFrames,
  resolveSnapFacingRule,
  suggestJointKindForSnapPair,
  type SnapFacing,
  type SnapFacingRule,
} from "../snap/index.ts";
import {
  add3,
  conjugateQuat,
  IDENTITY_QUAT,
  multiplyQuat,
  normalizeQuat,
  rotateVec3ByQuat,
  sub3,
  type Vec3,
} from "../viewport/index.ts";
import {
  computeProjectMassSummary,
  selectSubassembly,
  type SubassemblyClosureMode,
  type SubassemblyMassSummary,
  type SubassemblySelection,
} from "./closure.ts";

/**
 * Atomic rigid sub-assembly cloning (`B-12`, issue #444).
 *
 * Clean-room design basis: `docs/research/benchmarks/kerbal-space-program.md` A14 / 4.1절,
 * PC-02 (#422).
 *
 * Protocol guarantees (`docs/architecture/client-adapter.md` C1, C2, I1, I4, D1; V5):
 * - Cloning a selected part and its connected descendant sub-assembly emits ONE atomic
 *   `Command` / `CommandBatch` wrapped in one `Publish` message, identically across all
 *   input origins (`mouse`, `agent`, `voice`, `xr`, `mcp`).
 * - Preserves internal joints (kind, axis, limits, break threshold + badges/sources),
 *   internal actuators (motors on internal joints, thrusters, mapped or shared supply),
 *   materials, parameter overrides & declared-value badges/sources, and optionally bound
 *   editable assumptions and internal control schedule entries.
 * - Cleanly excludes external boundary joints (the parent link that anchored the original
 *   sub-assembly), optionally attaching the cloned root to a new target snap point in the
 *   exact same atomic `CommandBatch` via rigid transform `(q_delta, t_delta)`.
 * - One `undo` request reverses the entire cloned sub-assembly cleanly.
 */

export const DEFAULT_SUBASSEMBLY_SOURCE_REF =
  "Kinetra Studio sub-assembly clone (B-12)" as const;

const VALID_NAME_RE = /^[a-z][a-z0-9_]{0,63}$/;

export interface SubassemblyAttachSpec {
  /**
   * Snap point on the selected sub-assembly root (or `sourceInstanceId`) that will mate onto
   * `target`. Defaults to the single free boundary snap on the root if omitted and unambiguous.
   */
  readonly sourceInstanceId?: string;
  readonly sourceSnapPointId?: string;
  /** Target snap point on an existing project instance to attach the cloned sub-assembly onto. */
  readonly target: SnapRef;
  /** Optional joint kind for the new attachment joint (inferred from snap kinds if omitted). */
  readonly jointKind?: JointKind;
  /** Optional explicit joint ID for the new attachment joint. */
  readonly jointId?: string;
  /** Optional facing rule override (`opposed` | `aligned` | `either`). */
  readonly facingRule?: SnapFacingRule;
  /** Optional explicit facing (`opposed` | `aligned`), overriding `facingRule`. */
  readonly facing?: SnapFacing;
  /** Optional roll angle [rad] around the mated snap's +Z axis. */
  readonly rollRad?: number;
  /** Optional unit axis in `target` (`a`) snap frame for `hinge`/`slider` attachment joints. */
  readonly jointAxis?: Vec3;
  readonly jointLimits?: JointLimits | null;
  readonly breakThreshold?: BreakThreshold | null;
}

export interface RigidTransform3D {
  /** Rotation applied to every member instance: `q' = q_delta * q`. */
  readonly rotation: Quaternion;
  /** Pivot point in world space around which `rotation` is applied (`p_anchor_old`). */
  readonly pivot: WorldPosition;
  /** World-space position of `pivot` after the transform (`p_anchor_new`). */
  readonly destination: WorldPosition;
}

export interface DuplicateSubtreeOptions {
  readonly project: Project;
  /** Root instance ID to clone along with its descendant sub-assembly. */
  readonly rootInstanceId?: string;
  /** Optional multiple seed instance IDs (used with any closure mode). */
  readonly seedInstanceIds?: readonly string[];
  /** Closure traversal policy (default `"descendants"`). */
  readonly mode?: SubassemblyClosureMode;
  /** Optional instance IDs that act as traversal cut boundaries. */
  readonly stopAtInstanceIds?: readonly string[];
  /** Optional joint IDs that act as traversal cut boundaries. */
  readonly excludeJointIds?: readonly string[];
  /**
   * Deterministic rigid world translation [m] applied when `attach` is not provided
   * (default `DEFAULT_DUPLICATE_OFFSET_M` = `{ x: 0.25, y: 0, z: 0 }`).
   */
  readonly offsetM?: Vec3;
  /**
   * Optional rigid rotation applied around the root instance's world position before
   * translating by `offsetM` (ignored when `attach` is provided, since `attach` solves
   * the exact mating rigid transform).
   */
  readonly rotation?: Quaternion;
  /**
   * Optional snap-point attachment for the cloned sub-assembly. When provided, solves the
   * exact closed-form rigid transform `(q_delta, t_delta)` carrying the entire cloned
   * sub-assembly onto `attach.target` and appends the attachment `AddJoint` to the SAME
   * atomic `CommandBatch`.
   */
  readonly attach?: SubassemblyAttachSpec;
  /** Suffix tag used for deterministic unique IDs (default `"copy"`). */
  readonly idSuffix?: string;
  /** Clone internal actuators (default `true`). */
  readonly cloneActuators?: boolean;
  /**
   * Clone editable `instance_parameter` assumptions bound to cloned instances with new
   * `NAME_PATTERN`-compliant keys (default `true`).
   */
  readonly cloneBoundAssumptions?: boolean;
  /**
   * Clone control schedule entries strictly targeting cloned internal actuators or cloned
   * separator instances (default `false` so clones do not silently double-fire unless opted in).
   */
  readonly cloneScheduleEntries?: boolean;
  readonly provenance?: PoseProvenanceOptions;
  /** If provided, wraps the resulting `Command` into a wire `Publish` message. */
  readonly commandId?: string;
  readonly baseRevision?: number;
  /** Input origin (`mouse` | `agent` | `voice` | `xr` | `mcp`, default `"mouse"`). */
  readonly origin?: Origin;
}

export interface DuplicateSubtreeResult {
  readonly selection: SubassemblySelection;
  readonly transform: RigidTransform3D | null;
  readonly instanceIdMap: Readonly<Record<string, string>>;
  readonly jointIdMap: Readonly<Record<string, string>>;
  readonly actuatorIdMap: Readonly<Record<string, string>>;
  readonly scheduleEntryIdMap: Readonly<Record<string, string>>;
  readonly assumptionKeyMap: Readonly<Record<string, string>>;
  readonly createdInstances: readonly Instance[];
  readonly createdInternalJoints: readonly Joint[];
  readonly attachmentJoint: Joint | null;
  readonly createdJoints: readonly Joint[];
  readonly createdActuators: readonly Actuator[];
  readonly createdScheduleEntries: readonly ScheduleEntry[];
  readonly createdAssumptions: readonly Assumption[];
  /** Analytic mass summary of the source sub-assembly (and equal expected mass increase of the clone). */
  readonly sourceMass: SubassemblyMassSummary;
  /** Ordered atomic edit commands forming the batch. */
  readonly commands: readonly EditCommand[];
  /** Single atomic `Command` (`CommandBatch` when > 1 edit, or single edit), `null` when empty. */
  readonly command: Command | null;
  /** Wire `Publish` message when `commandId` is provided and `command !== null`. */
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

function cloneJointLimits(limits: Joint["limits"]): Joint["limits"] {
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

function cloneAssumptionDistribution(
  dist: Assumption["distribution"],
): Assumption["distribution"] {
  if (!dist) return undefined;
  if (dist.kind === "fixed") {
    return { kind: "fixed" };
  }
  if (dist.kind === "uniform") {
    return {
      ...dist,
      source: cloneSource(dist.source),
    };
  }
  return {
    ...dist,
    source: cloneSource(dist.source),
  };
}

/**
 * Deterministically allocate a unique `NAME_PATTERN`-compliant key (`^[a-z][a-z0-9_]{0,63}$`)
 * for cloned `Assumption.key` entries (which disallow hyphens).
 */
export function allocateDeterministicNameKey(
  sourceKey: string,
  suffix: string,
  taken: Set<string>,
  fallbackPrefix = "assumption",
): string {
  const cleanSource = sourceKey
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const cleanSuffix = suffix
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");

  const prefixedSource =
    cleanSource.length === 0
      ? fallbackPrefix
      : /^[a-z]/.test(cleanSource)
        ? cleanSource
        : `a_${cleanSource}`;

  const maxStemLen = Math.max(1, 64 - (cleanSuffix.length > 0 ? cleanSuffix.length + 1 : 0) - 6);
  const stem = prefixedSource.slice(0, maxStemLen).replace(/_+$/g, "") || fallbackPrefix;
  const base = cleanSuffix.length > 0 ? `${stem}_${cleanSuffix}` : stem;

  if (VALID_NAME_RE.test(base) && !taken.has(base)) {
    taken.add(base);
    return base;
  }

  for (let idx = 2; idx < 100000; idx += 1) {
    const candidate = `${base}_${idx}`;
    if (VALID_NAME_RE.test(candidate) && !taken.has(candidate)) {
      taken.add(candidate);
      return candidate;
    }
  }

  const fallback = `${fallbackPrefix}_${taken.size + 1}`;
  taken.add(fallback);
  return fallback;
}

function buildClonePoseProvenance(
  src: Instance,
  provenance: PoseProvenanceOptions | undefined,
  attachTarget?: SnapRef,
): PoseProvenanceOptions {
  if (provenance?.source) return provenance;
  // Preserve the source instance's badge when no explicit provenance override is given,
  // while keeping V5 provenance rules valid (e.g. `declared_by`/`declared_at` only on `declared`,
  // `locator`/`url`/`license` only on `cite`).
  const badge = provenance?.badge ?? (attachTarget ? "sim" : src.pose.badge);
  const suffix = attachTarget
    ? `${DEFAULT_SUBASSEMBLY_SOURCE_REF}: rigid clone of ${src.id} attached to ${attachTarget.instance}/${attachTarget.snap_point}`
    : `${DEFAULT_SUBASSEMBLY_SOURCE_REF}: rigid clone of ${src.id}`;

  const source: Source = {
    ref: suffix.slice(0, 500),
  };

  if (badge === "declared") {
    const declaredBy = provenance?.declaredBy ?? src.pose.source.declared_by ?? undefined;
    const declaredAt = provenance?.declaredAt ?? src.pose.source.declared_at ?? undefined;
    if (declaredBy !== undefined && declaredBy !== null) source.declared_by = declaredBy;
    if (declaredAt !== undefined && declaredAt !== null) source.declared_at = declaredAt;
  } else if (badge === "cite") {
    if (src.pose.source.locator) source.locator = src.pose.source.locator;
    if (src.pose.source.url) source.url = src.pose.source.url;
    if (src.pose.source.license) source.license = src.pose.source.license;
    if (!source.locator && !source.url) {
      // Fallback to declared if a cited pose had no locator/url (should not occur on valid projects).
      return { badge: "declared", source };
    }
  }

  return { badge, source };
}

function applyRigidTransformToPose(
  position: WorldPosition,
  orientation: Quaternion,
  transform: RigidTransform3D,
): { readonly position: WorldPosition; readonly orientation: Quaternion } {
  const rel = sub3(position, transform.pivot);
  const rotated = rotateVec3ByQuat(rel, transform.rotation);
  const nextPos = cleanVec3(add3(transform.destination, rotated));
  const nextQuat = cleanQuat(multiplyQuat(transform.rotation, normalizeQuat(orientation)));
  return { position: nextPos, orientation: nextQuat };
}

function snapPointsMutuallyCompatible(a: SnapPoint, b: SnapPoint): boolean {
  const aAccepts = a.accepts ?? [];
  const bAccepts = b.accepts ?? [];
  return aAccepts.includes(b.kind) && bAccepts.includes(a.kind);
}

interface ResolvedAttachment {
  readonly transform: RigidTransform3D;
  readonly sourceInstanceId: string;
  readonly sourceSnapPointId: string;
  readonly targetSnapRef: SnapRef;
  readonly jointKind: JointKind;
}

function resolveAttachmentTransform(
  project: Project,
  selection: SubassemblySelection,
  attach: SubassemblyAttachSpec,
): ResolvedAttachment {
  const partById = new Map<string, PartDef>(
    (project.design?.parts ?? []).map((p) => [p.id, p]),
  );
  const instanceById = new Map<string, Instance>(
    (project.design?.instances ?? []).map((i) => [i.id, i]),
  );

  // 1. Validate target instance & snap point and ensure the target snap is unoccupied.
  const targetInst = instanceById.get(attach.target.instance);
  if (!targetInst) {
    throw new Error(`subassembly attach: unknown target instance '${attach.target.instance}'`);
  }
  const targetPart = partById.get(targetInst.part);
  if (!targetPart) {
    throw new Error(`subassembly attach: missing PartDef '${targetInst.part}' for target instance '${targetInst.id}'`);
  }
  const targetFrames = evaluateInstanceWorldSnapFrames(targetPart, targetInst);
  const targetFrame = targetFrames.find((f) => f.snap.id === attach.target.snap_point);
  if (!targetFrame) {
    throw new Error(
      `subassembly attach: unknown target snap point '${attach.target.snap_point}' on '${targetInst.id}'`,
    );
  }

  for (const joint of project.design?.joints ?? []) {
    if (
      (joint.a.instance === attach.target.instance &&
        joint.a.snap_point === attach.target.snap_point) ||
      (joint.b.instance === attach.target.instance &&
        joint.b.snap_point === attach.target.snap_point)
    ) {
      throw new Error(
        `subassembly attach: target snap '${attach.target.instance}/${attach.target.snap_point}' is already occupied by joint '${joint.id}'`,
      );
    }
  }

  // 2. Resolve source instance & source snap point inside the selected sub-assembly.
  const sourceInstanceId = attach.sourceInstanceId ?? selection.rootInstanceIds[0]!;
  const sourceInst = selection.instances.find((i) => i.id === sourceInstanceId);
  if (!sourceInst) {
    throw new Error(
      `subassembly attach: source instance '${sourceInstanceId}' is not inside the selected sub-assembly`,
    );
  }
  const sourcePart = partById.get(sourceInst.part);
  if (!sourcePart) {
    throw new Error(
      `subassembly attach: missing PartDef '${sourceInst.part}' for source instance '${sourceInst.id}'`,
    );
  }

  // Internal joints will occupy snaps on the cloned source instance; external boundary snaps are free.
  const internalUsedOnSource = new Set<string>();
  for (const joint of selection.internalJoints) {
    if (joint.a.instance === sourceInst.id) internalUsedOnSource.add(joint.a.snap_point);
    if (joint.b.instance === sourceInst.id) internalUsedOnSource.add(joint.b.snap_point);
  }

  let sourceSnapPointId = attach.sourceSnapPointId;
  if (sourceSnapPointId === undefined) {
    // Prefer the boundary snap on `sourceInst` (the port where the original sub-assembly attached to its parent).
    const boundaryOnSource = selection.externalBoundaryJoints.filter(
      (b) => b.insideInstanceId === sourceInst.id,
    );
    if (boundaryOnSource.length === 1) {
      sourceSnapPointId = boundaryOnSource[0]!.insideSnapPointId;
    } else {
      // Otherwise choose the unique compatible free snap on `sourceInst`.
      const compatibleFree = (sourcePart.snap_points ?? []).filter(
        (s) =>
          !internalUsedOnSource.has(s.id) && snapPointsMutuallyCompatible(targetFrame.snap, s),
      );
      if (compatibleFree.length === 1) {
        sourceSnapPointId = compatibleFree[0]!.id;
      } else {
        throw new Error(
          `subassembly attach: ambiguous or missing sourceSnapPointId on '${sourceInst.id}' (specify attach.sourceSnapPointId explicitly)`,
        );
      }
    }
  }

  if (internalUsedOnSource.has(sourceSnapPointId)) {
    throw new Error(
      `subassembly attach: source snap '${sourceInst.id}/${sourceSnapPointId}' is occupied by an internal joint of the sub-assembly`,
    );
  }

  const sourceFrames = evaluateInstanceWorldSnapFrames(sourcePart, sourceInst);
  const sourceFrame = sourceFrames.find((f) => f.snap.id === sourceSnapPointId);
  if (!sourceFrame) {
    throw new Error(
      `subassembly attach: unknown source snap point '${sourceSnapPointId}' on '${sourceInst.id}'`,
    );
  }

  if (!snapPointsMutuallyCompatible(targetFrame.snap, sourceFrame.snap)) {
    throw new Error(
      `subassembly attach: snap '${sourceInst.id}/${sourceSnapPointId}' (${sourceFrame.snap.kind}) is incompatible with target '${targetInst.id}/${attach.target.snap_point}' (${targetFrame.snap.kind})`,
    );
  }

  // 3. Solve exact closed-form aligned pose for `sourceInst` and lift it to a rigid transform
  //    carrying EVERY instance of the sub-assembly rigidly together.
  const facingRule =
    attach.facingRule ?? resolveSnapFacingRule(sourceFrame.snap.kind, targetFrame.snap.kind);
  const facing: SnapFacing =
    attach.facing ?? (facingRule === "aligned" ? "aligned" : "opposed");

  const aligned = computeAlignedSnapPose({
    movingSnap: sourceFrame,
    targetSnap: targetFrame,
    facing,
    rollRad: attach.rollRad,
  });

  const oldQ = normalizeQuat(sourceInst.pose.orientation);
  const newQ = normalizeQuat(aligned.orientation);
  const qDelta = cleanQuat(multiplyQuat(newQ, conjugateQuat(oldQ)));

  const jointKind =
    attach.jointKind ??
    suggestJointKindForSnapPair({
      movingKind: sourceFrame.snap.kind,
      targetKind: targetFrame.snap.kind,
      movingRole: sourceFrame.partRole,
      targetRole: targetFrame.partRole,
    });

  return {
    transform: {
      rotation: qDelta,
      pivot: sourceInst.pose.position,
      destination: aligned.position,
    },
    sourceInstanceId: sourceInst.id,
    sourceSnapPointId,
    targetSnapRef: { instance: targetInst.id, snap_point: targetFrame.snap.id },
    jointKind,
  };
}

/**
 * Plan and build ONE atomic `Command` / `CommandBatch` (and optional `Publish` message) that
 * clones the selected sub-assembly rigidly with deterministic unique IDs.
 *
 * Ordering inside the batch guarantees every intermediate `Project` state is valid:
 * 1. `add_instance` for every cloned instance (preserving part, material, parameters, badges/sources)
 * 2. `add_joint` for every internal joint (and optional root attachment joint)
 * 3. `add_actuator` for every internal actuator (pointing to cloned instance & cloned joint;
 *    supply remapped to cloned supply if inside the sub-assembly, or shared with original supply)
 * 4. `add_control_entry` (when `cloneScheduleEntries: true`)
 * 5. `add_assumption` for editable `instance_parameter` assumptions bound to cloned instances
 *    (when `cloneBoundAssumptions !== false`)
 */
export function planDuplicateSubtree(options: DuplicateSubtreeOptions): DuplicateSubtreeResult {
  const selection = selectSubassembly({
    project: options.project,
    rootInstanceId: options.rootInstanceId,
    seedInstanceIds: options.seedInstanceIds,
    mode: options.mode,
    stopAtInstanceIds: options.stopAtInstanceIds,
    excludeJointIds: options.excludeJointIds,
  });

  const sourceMass = computeProjectMassSummary(options.project, selection.instanceIds);

  if (selection.instances.length === 0) {
    return {
      selection,
      transform: null,
      instanceIdMap: {},
      jointIdMap: {},
      actuatorIdMap: {},
      scheduleEntryIdMap: {},
      assumptionKeyMap: {},
      createdInstances: [],
      createdInternalJoints: [],
      attachmentJoint: null,
      createdJoints: [],
      createdActuators: [],
      createdScheduleEntries: [],
      createdAssumptions: [],
      sourceMass,
      commands: [],
      command: null,
      publish: null,
    };
  }

  const suffix = options.idSuffix ?? "copy";
  const cloneActuators = options.cloneActuators ?? true;
  const cloneBoundAssumptions = options.cloneBoundAssumptions ?? true;
  const cloneScheduleEntries = options.cloneScheduleEntries ?? false;

  // Determine the rigid transform applied to every member instance.
  let resolvedAttach: ResolvedAttachment | null = null;
  let transform: RigidTransform3D;

  if (options.attach) {
    resolvedAttach = resolveAttachmentTransform(options.project, selection, options.attach);
    transform = resolvedAttach.transform;
  } else {
    const offsetM = options.offsetM ?? DEFAULT_DUPLICATE_OFFSET_M;
    const pivotInst = selection.instances.find((i) => i.id === selection.rootInstanceIds[0]) ?? selection.instances[0]!;
    const rot = options.rotation ? cleanQuat(options.rotation) : IDENTITY_QUAT;
    transform = {
      rotation: rot,
      pivot: pivotInst.pose.position,
      destination: cleanVec3(add3(pivotInst.pose.position, offsetM)),
    };
  }

  const takenInstances = new Set((options.project.design?.instances ?? []).map((i) => i.id));
  const takenJoints = new Set((options.project.design?.joints ?? []).map((j) => j.id));
  const takenActuators = new Set((options.project.design?.actuators ?? []).map((a) => a.id));
  const takenScheduleEntries = new Set(
    (options.project.design?.schedule?.entries ?? []).map((e) => e.id),
  );
  const takenAssumptionKeys = new Set(
    (options.project.assumptions?.assumptions ?? []).map((a) => a.key),
  );

  const instanceIdMap: Record<string, string> = {};
  const jointIdMap: Record<string, string> = {};
  const actuatorIdMap: Record<string, string> = {};
  const scheduleEntryIdMap: Record<string, string> = {};
  const assumptionKeyMap: Record<string, string> = {};

  const createdInstances: Instance[] = [];
  const createdInternalJoints: Joint[] = [];
  const createdActuators: Actuator[] = [];
  const createdScheduleEntries: ScheduleEntry[] = [];
  const createdAssumptions: Assumption[] = [];
  const edits: EditCommand[] = [];

  // 1. Instances (rigidly transformed, preserving material, parameters, and V5 badges/sources).
  for (const src of selection.instances) {
    const newId = allocateDeterministicId(src.id, suffix, takenInstances, "part");
    instanceIdMap[src.id] = newId;

    const transformed = applyRigidTransformToPose(
      src.pose.position,
      src.pose.orientation,
      transform,
    );
    const newPose = buildPose(
      transformed.position,
      transformed.orientation,
      buildClonePoseProvenance(src, options.provenance, resolvedAttach?.targetSnapRef),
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

  // 2. Internal joints (exact rigid preservation; axis is local to `a` snap frame so it is invariant under rigid motion).
  for (const joint of selection.internalJoints) {
    const clonedA = instanceIdMap[joint.a.instance]!;
    const clonedB = instanceIdMap[joint.b.instance]!;
    const newJointId = allocateDeterministicId(joint.id, suffix, takenJoints, "joint");
    jointIdMap[joint.id] = newJointId;

    const clonedJoint: Joint = {
      id: newJointId,
      kind: joint.kind,
      a: { instance: clonedA, snap_point: joint.a.snap_point },
      b: { instance: clonedB, snap_point: joint.b.snap_point },
      axis: cloneJointAxis(joint.axis),
      limits: cloneJointLimits(joint.limits),
      break_threshold: cloneBreakThreshold(joint.break_threshold),
    };

    createdInternalJoints.push(clonedJoint);
    const cmd: AddJoint = { type: "add_joint", joint: clonedJoint };
    edits.push(cmd);
  }

  // 2b. Optional root attachment joint onto `attach.target` inside the same atomic batch.
  let attachmentJoint: Joint | null = null;
  if (resolvedAttach && options.attach) {
    const clonedSourceId = instanceIdMap[resolvedAttach.sourceInstanceId]!;
    let attachJointId: string;
    if (options.attach.jointId !== undefined) {
      if (takenJoints.has(options.attach.jointId)) {
        throw new Error(`subassembly attach: jointId '${options.attach.jointId}' already exists`);
      }
      takenJoints.add(options.attach.jointId);
      attachJointId = options.attach.jointId;
    } else {
      const stem = `joint-${resolvedAttach.targetSnapRef.instance}-${clonedSourceId}`;
      attachJointId = allocateDeterministicId(stem, "", takenJoints, "joint");
    }

    const kind = resolvedAttach.jointKind;
    const axis =
      kind !== "fixed" && options.attach.jointAxis
        ? buildJointAxis(options.attach.jointAxis, options.provenance)
        : null;

    attachmentJoint = {
      id: attachJointId,
      kind,
      a: resolvedAttach.targetSnapRef,
      b: { instance: clonedSourceId, snap_point: resolvedAttach.sourceSnapPointId },
      axis,
      limits: kind !== "fixed" ? cloneJointLimits(options.attach.jointLimits ?? null) : null,
      break_threshold: cloneBreakThreshold(options.attach.breakThreshold ?? null),
    };

    const cmd: AddJoint = { type: "add_joint", joint: attachmentJoint };
    edits.push(cmd);
  }

  const createdJoints: readonly Joint[] = attachmentJoint
    ? [...createdInternalJoints, attachmentJoint]
    : createdInternalJoints;

  // 3. Internal actuators (motors driving cloned internal joints + thrusters on cloned instances).
  if (cloneActuators) {
    for (const act of selection.internalActuators) {
      const clonedInst = instanceIdMap[act.instance]!;
      const clonedJoint = act.kind === "motor" ? jointIdMap[act.joint!]! : null;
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

  // 4. Optional schedule entries targeting cloned internal actuators / separators.
  if (cloneScheduleEntries) {
    for (const entry of selection.internalScheduleEntries) {
      if (entry.type === "actuate") {
        const mappedAct = actuatorIdMap[entry.actuator];
        if (!mappedAct) continue;
        const newEntryId = allocateDeterministicId(entry.id, suffix, takenScheduleEntries, "sched");
        scheduleEntryIdMap[entry.id] = newEntryId;

        const clonedEntry: ScheduleEntry = {
          ...entry,
          id: newEntryId,
          actuator: mappedAct,
          source: cloneSource(entry.source),
        };
        createdScheduleEntries.push(clonedEntry);
        const cmd: AddControlEntry = { type: "add_control_entry", entry: clonedEntry };
        edits.push(cmd);
      } else {
        const mappedSep = instanceIdMap[entry.separator];
        if (!mappedSep) continue;
        const newEntryId = allocateDeterministicId(entry.id, suffix, takenScheduleEntries, "sep");
        scheduleEntryIdMap[entry.id] = newEntryId;

        const clonedEntry: ScheduleEntry = {
          ...entry,
          id: newEntryId,
          separator: mappedSep,
          source: cloneSource(entry.source),
        };
        createdScheduleEntries.push(clonedEntry);
        const cmd: AddControlEntry = { type: "add_control_entry", entry: clonedEntry };
        edits.push(cmd);
      }
    }
  }

  // 5. Editable `instance_parameter` assumptions bound to cloned instances (preserves value badge & source).
  if (cloneBoundAssumptions) {
    for (const assumption of selection.boundAssumptions) {
      const binding = assumption.binding;
      if (binding?.kind !== "instance_parameter") continue;
      const clonedInstId = instanceIdMap[binding.instance];
      if (!clonedInstId) continue;

      const newKey = allocateDeterministicNameKey(
        assumption.key,
        suffix,
        takenAssumptionKeys,
        "assumption",
      );
      assumptionKeyMap[assumption.key] = newKey;

      const clonedLabel = `${assumption.label} (${clonedInstId})`.slice(0, 100);
      const clonedAssumption: Assumption = {
        key: newKey,
        label: clonedLabel,
        value: {
          ...assumption.value,
          source: cloneSource(assumption.value.source),
        },
        distribution: cloneAssumptionDistribution(assumption.distribution),
        confidence: assumption.confidence,
        editable: true,
        binding: {
          kind: "instance_parameter",
          instance: clonedInstId,
          parameter: binding.parameter,
        },
      };

      createdAssumptions.push(clonedAssumption);
      const cmd: AddAssumption = { type: "add_assumption", assumption: clonedAssumption };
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
    selection,
    transform,
    instanceIdMap,
    jointIdMap,
    actuatorIdMap,
    scheduleEntryIdMap,
    assumptionKeyMap,
    createdInstances,
    createdInternalJoints,
    attachmentJoint,
    createdJoints,
    createdActuators,
    createdScheduleEntries,
    createdAssumptions,
    sourceMass,
    commands: edits,
    command,
    publish,
  };
}

// ---------------------------------------------------------------------------
// Transport-agnostic controller (identical CommandBatch across mouse/agent/voice/xr/mcp)
// ---------------------------------------------------------------------------

export interface SubassemblyControllerOptions {
  readonly origin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly provenance?: PoseProvenanceOptions;
  readonly onPublish?: (message: Publish) => void;
}

/**
 * Transport-agnostic controller for sub-assembly cloning (`B-12`).
 * Produces the exact same atomic `Command` / `CommandBatch` regardless of whether it is
 * invoked from `mouse`, `agent`, `voice`, `xr`, or `mcp`.
 */
export class SubassemblyController {
  private readonly origin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly provenance?: PoseProvenanceOptions;
  private readonly onPublish?: (message: Publish) => void;

  constructor(options: SubassemblyControllerOptions = {}) {
    this.origin = options.origin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("subassembly");
    this.provenance = options.provenance;
    this.onPublish = options.onPublish;
  }

  duplicateSubtree(params: {
    readonly project: Project;
    readonly rootInstanceId?: string;
    readonly seedInstanceIds?: readonly string[];
    readonly baseRevision: number;
    readonly mode?: SubassemblyClosureMode;
    readonly stopAtInstanceIds?: readonly string[];
    readonly excludeJointIds?: readonly string[];
    readonly offsetM?: Vec3;
    readonly rotation?: Quaternion;
    readonly attach?: SubassemblyAttachSpec;
    readonly idSuffix?: string;
    readonly cloneActuators?: boolean;
    readonly cloneBoundAssumptions?: boolean;
    readonly cloneScheduleEntries?: boolean;
    /** Optional per-call origin override (defaults to controller's configured origin). */
    readonly origin?: Origin;
  }): DuplicateSubtreeResult {
    const commandId = this.idGen.next("duplicate-subtree");
    const result = planDuplicateSubtree({
      project: params.project,
      rootInstanceId: params.rootInstanceId,
      seedInstanceIds: params.seedInstanceIds,
      mode: params.mode,
      stopAtInstanceIds: params.stopAtInstanceIds,
      excludeJointIds: params.excludeJointIds,
      offsetM: params.offsetM,
      rotation: params.rotation,
      attach: params.attach,
      idSuffix: params.idSuffix,
      cloneActuators: params.cloneActuators,
      cloneBoundAssumptions: params.cloneBoundAssumptions,
      cloneScheduleEntries: params.cloneScheduleEntries,
      provenance: this.provenance,
      commandId,
      baseRevision: params.baseRevision,
      origin: params.origin ?? this.origin,
    });
    if (result.publish) {
      this.onPublish?.(result.publish);
    }
    return result;
  }
}

export type { CommandBatch };
