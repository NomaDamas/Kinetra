import type {
  AddInstance,
  AddJoint,
  AddPartDef,
  BreakThreshold,
  Command,
  CommandBatch,
  EditCommand,
  Joint,
  JointAxis,
  JointKind,
  JointLimits,
  MoveInstance,
  Origin,
  ParamValue,
  PartDef,
  Project,
  Publish,
  SnapRef,
} from "@kinetra/schemas";
import {
  buildAddInstanceCommand,
  buildAddPartDefCommand,
  buildAtomicCommand,
  buildMoveInstanceCommand,
  buildPublishMessage,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import { cleanVec3 } from "../gizmo/math.ts";
import {
  add3,
  conjugateQuat,
  length3,
  multiplyQuat,
  normalize3,
  normalizeQuat,
  rotateVec3ByQuat,
  sub3,
  type Vec3,
} from "../viewport/index.ts";
import { collectConnectedInstances, type SnapCandidate } from "./matcher.ts";

/**
 * Joint & snap-placement command builders (`B-04b`).
 *
 * Protocol guarantees (`docs/architecture/client-adapter.md` C1, C2, I4; `kinetra_core/commands.py`, `validator.py`):
 * - Every snap attach emits ONE atomic `CommandBatch` inside a single `Publish` message:
 *   - New library part snapped to existing part:
 *     `batch([add_part_def (if missing), add_instance (aligned pose), add_joint])`
 *   - Existing instance snapped to another existing part (carrying any already-connected assembly):
 *     `batch([move_instance (for moved assembly members), add_joint])`
 * - Because `validate_command` judges `CommandBatch` on its end state while `History` records one
 *   undo entry per `Publish`, a single `undo` cleanly detaches the joint and restores prior poses.
 * - Snapped poses are closed-form geometric computations, carrying `badge: "sim"` (matching
 *   `kinetra_engine/agent/edit_tools.py` & `project-model.md`) with a descriptive `source.ref`
 *   naming the two mated snap points.
 */

export const DEFAULT_SNAP_SOURCE_REF_PREFIX =
  "Kinetra Studio snap alignment" as const;

const VALID_ID_RE = /^[a-z][a-z0-9_-]{0,63}$/;

function normalizeJointIdBase(raw: string): string {
  const lower = raw.toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
  if (lower.length === 0) return "joint";
  const prefixed = /^[a-z]/.test(lower) ? lower : `j-${lower}`;
  return prefixed.slice(0, 48);
}

/**
 * Generate the next deterministic unique joint ID matching `kinetra_core.conventions.ID_PATTERN`
 * (`^[a-z][a-z0-9_-]{0,63}$`).
 */
export function nextUniqueJointId(
  project: Project | null | undefined,
  prefix = "joint",
  extraTakenIds: readonly string[] = [],
): string {
  const taken = new Set<string>(extraTakenIds);
  for (const joint of project?.design?.joints ?? []) {
    taken.add(joint.id);
  }
  const base = normalizeJointIdBase(prefix);
  for (let idx = 1; idx < 10000; idx += 1) {
    const candidate = `${base}-${idx}`;
    if (VALID_ID_RE.test(candidate) && !taken.has(candidate)) {
      return candidate;
    }
  }
  return `${base}-${taken.size + 1}`;
}

export interface SnapJointOptions {
  /** Explicit joint ID; if omitted, generated deterministically via `nextUniqueJointId`. */
  readonly jointId?: string;
  /** Override joint kind (defaults to `candidate.jointKind`). */
  readonly kind?: JointKind;
  /**
   * Optional unit axis vector in the `a` (parent/target) snap frame for `hinge`/`slider` joints.
   * Ignored for `fixed` joints (per `Joint._consistent`: a fixed joint has no axis).
   */
  readonly axis?: Vec3;
  readonly limits?: JointLimits | null;
  readonly breakThreshold?: BreakThreshold | null;
  readonly axisProvenance?: PoseProvenanceOptions;
}

/** Build a `JointAxis` record (unit vector in `a` snap frame) with V5 provenance. */
export function buildJointAxis(
  axis: Vec3,
  provenance: PoseProvenanceOptions = {},
): JointAxis {
  const unit = normalize3(axis);
  const safe = length3(unit) > 1e-9 ? cleanVec3(unit) : { x: 0, y: 0, z: 1 };
  const badge = provenance.badge ?? "declared";
  const source = provenance.source ?? {
    ref: `${DEFAULT_SNAP_SOURCE_REF_PREFIX}: joint axis in parent snap frame`,
  };
  return {
    badge,
    source,
    x: safe.x,
    y: safe.y,
    z: safe.z,
  };
}

/** Build an `AddJoint` command conforming strictly to `kinetra_core.Joint` (`extra="forbid"`). */
export function buildAddJointCommand(params: {
  readonly id: string;
  readonly kind: JointKind;
  readonly a: SnapRef;
  readonly b: SnapRef;
  readonly axis?: JointAxis | null;
  readonly limits?: JointLimits | null;
  readonly breakThreshold?: BreakThreshold | null;
  readonly index?: number | null;
}): AddJoint {
  const joint: Joint = {
    id: params.id,
    kind: params.kind,
    a: { instance: params.a.instance, snap_point: params.a.snap_point },
    b: { instance: params.b.instance, snap_point: params.b.snap_point },
  };
  if (params.kind !== "fixed" && params.axis !== undefined && params.axis !== null) {
    joint.axis = params.axis;
  }
  if (params.kind !== "fixed" && params.limits !== undefined && params.limits !== null) {
    joint.limits = params.limits;
  }
  if (params.breakThreshold !== undefined && params.breakThreshold !== null) {
    joint.break_threshold = params.breakThreshold;
  }

  if (params.index !== undefined) {
    return { type: "add_joint", joint, index: params.index };
  }
  return { type: "add_joint", joint };
}

export function createComputedSnapPoseProvenance(candidate: SnapCandidate): PoseProvenanceOptions {
  return {
    badge: "sim",
    source: {
      ref: `${DEFAULT_SNAP_SOURCE_REF_PREFIX}: '${candidate.movingSnap.ref.snap_point}' of '${candidate.movingSnap.ref.instance}' meets '${candidate.targetSnap.ref.snap_point}' of '${candidate.targetSnap.ref.instance}' (${candidate.facing})`,
    },
  };
}

export interface SnapCommitResult {
  readonly jointId: string;
  readonly jointKind: JointKind;
  readonly candidate: SnapCandidate;
  readonly movedInstanceIds: readonly string[];
  readonly addedInstanceId: string | null;
  readonly command: CommandBatch;
  readonly publish: Publish;
}

/**
 * Build the atomic `CommandBatch` and `Publish` message to snap a newly placed library part onto
 * an existing target snap point:
 *   `[add_part_def (if missing), add_instance (aligned pose), add_joint]`
 */
export function buildSnapPlacePartCommand(params: {
  readonly candidate: SnapCandidate;
  readonly project: Project | null | undefined;
  readonly partDef: PartDef;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly material?: string | null;
  readonly parameters?: readonly ParamValue[];
  readonly origin?: Origin;
  readonly jointOptions?: SnapJointOptions;
  readonly poseProvenance?: PoseProvenanceOptions;
}): SnapCommitResult {
  const edits: EditCommand[] = [];
  const existingPartIds = new Set((params.project?.design?.parts ?? []).map((p) => p.id));
  if (!existingPartIds.has(params.partDef.id)) {
    const addDef: AddPartDef = buildAddPartDefCommand(params.partDef);
    edits.push(addDef);
  }

  const provenance = params.poseProvenance ?? createComputedSnapPoseProvenance(params.candidate);
  const addInst: AddInstance = buildAddInstanceCommand({
    id: params.candidate.movingSnap.instanceId,
    partId: params.partDef.id,
    position: params.candidate.alignedPose.position,
    orientation: params.candidate.alignedPose.orientation,
    material: params.material,
    parameters: params.parameters,
    provenance,
  });
  edits.push(addInst);

  const jointKind = params.jointOptions?.kind ?? params.candidate.jointKind;
  const jointId = params.jointOptions?.jointId ?? nextUniqueJointId(params.project);
  const jointAxis =
    jointKind !== "fixed" && params.jointOptions?.axis
      ? buildJointAxis(params.jointOptions.axis, params.jointOptions.axisProvenance)
      : undefined;

  const addJoint = buildAddJointCommand({
    id: jointId,
    kind: jointKind,
    // Parent side `a` is the existing target snap; child side `b` is the newly snapped part.
    a: params.candidate.targetSnap.ref,
    b: params.candidate.movingSnap.ref,
    axis: jointAxis,
    limits: params.jointOptions?.limits,
    breakThreshold: params.jointOptions?.breakThreshold,
  });
  edits.push(addJoint);

  const command = buildAtomicCommand(edits) as CommandBatch;
  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: params.origin ?? "mouse",
  });

  return {
    jointId,
    jointKind,
    candidate: params.candidate,
    movedInstanceIds: [],
    addedInstanceId: params.candidate.movingSnap.instanceId,
    command,
    publish,
  };
}

/**
 * Build the atomic `CommandBatch` and `Publish` message to snap an already-placed instance
 * (and any sub-assembly already joined to it) onto a target snap point and create the `Joint`:
 *   `[move_instance..., add_joint]`
 */
export function buildSnapMoveAndJoinCommand(params: {
  readonly candidate: SnapCandidate;
  readonly project: Project | null | undefined;
  readonly commandId: string;
  readonly baseRevision: number;
  readonly origin?: Origin;
  readonly moveConnectedAssembly?: boolean;
  readonly jointOptions?: SnapJointOptions;
  readonly poseProvenance?: PoseProvenanceOptions;
}): SnapCommitResult {
  const movingId = params.candidate.movingSnap.instanceId;
  const provenance = params.poseProvenance ?? createComputedSnapPoseProvenance(params.candidate);

  const instances = params.project?.design?.instances ?? [];
  const movingInst = instances.find((i) => i.id === movingId);

  const edits: EditCommand[] = [];
  const movedInstanceIds: string[] = [];

  if (movingInst && (params.moveConnectedAssembly ?? true)) {
    const oldPos = movingInst.pose.position;
    const oldQ = normalizeQuat(movingInst.pose.orientation);
    const newPos = params.candidate.alignedPose.position;
    const newQ = normalizeQuat(params.candidate.alignedPose.orientation);

    // Rigid delta transform carrying the whole sub-assembly attached to `movingId`:
    //   q_delta = newQ * conj(oldQ)
    //   p_m'    = newPos + rotate(p_m - oldPos, q_delta)
    //   q_m'    = q_delta * q_m
    const qDelta = normalizeQuat(multiplyQuat(newQ, conjugateQuat(oldQ)));
    const connected = collectConnectedInstances(params.project, movingId);

    for (const inst of instances) {
      if (!connected.has(inst.id)) continue;
      if (inst.id === movingId) {
        const moveCmd: MoveInstance = buildMoveInstanceCommand({
          id: inst.id,
          position: newPos,
          orientation: newQ,
          provenance,
        });
        edits.push(moveCmd);
        movedInstanceIds.push(inst.id);
      } else {
        const relPos = sub3(inst.pose.position, oldPos);
        const carriedPos = add3(rotateVec3ByQuat(relPos, qDelta), newPos);
        const carriedQ = normalizeQuat(multiplyQuat(qDelta, normalizeQuat(inst.pose.orientation)));
        const moveCmd: MoveInstance = buildMoveInstanceCommand({
          id: inst.id,
          position: carriedPos,
          orientation: carriedQ,
          provenance,
        });
        edits.push(moveCmd);
        movedInstanceIds.push(inst.id);
      }
    }
  } else {
    edits.push(
      buildMoveInstanceCommand({
        id: movingId,
        position: params.candidate.alignedPose.position,
        orientation: params.candidate.alignedPose.orientation,
        provenance,
      }),
    );
    movedInstanceIds.push(movingId);
  }

  const jointKind = params.jointOptions?.kind ?? params.candidate.jointKind;
  const jointId = params.jointOptions?.jointId ?? nextUniqueJointId(params.project);
  const jointAxis =
    jointKind !== "fixed" && params.jointOptions?.axis
      ? buildJointAxis(params.jointOptions.axis, params.jointOptions.axisProvenance)
      : undefined;

  edits.push(
    buildAddJointCommand({
      id: jointId,
      kind: jointKind,
      a: params.candidate.targetSnap.ref,
      b: params.candidate.movingSnap.ref,
      axis: jointAxis,
      limits: params.jointOptions?.limits,
      breakThreshold: params.jointOptions?.breakThreshold,
    }),
  );

  const command: Command = buildAtomicCommand(edits) as CommandBatch;
  const publish = buildPublishMessage({
    id: params.commandId,
    baseRevision: params.baseRevision,
    command,
    origin: params.origin ?? "mouse",
  });

  return {
    jointId,
    jointKind,
    candidate: params.candidate,
    movedInstanceIds,
    addedInstanceId: null,
    command: command as CommandBatch,
    publish,
  };
}
