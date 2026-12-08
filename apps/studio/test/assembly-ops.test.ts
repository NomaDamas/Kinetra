import type {
  Actuator,
  Applied,
  Command,
  CommandBatch,
  EditCommand,
  Instance,
  Joint,
  Origin,
  PartDef,
  Project,
  ProjectChanges,
  Publish,
  Quaternion,
  Request,
  ScheduleEntry,
  SnapPoint,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  allocateDeterministicId,
  AssemblyController,
  DEFAULT_DUPLICATE_OFFSET_M,
  detMat3Cols,
  IDENTITY_QUAT,
  mirrorJointAxisToTargetSnapFrame,
  mirrorOrientationAcrossPlane,
  mirrorPositionAcrossPlane,
  planDeleteInstances,
  planDuplicateInstances,
  planMirrorInstances,
  quatToMat3Cols,
  selectPartAwareLocalFlipAxis,
} from "../src/assembly/index.ts";
import {
  buildUndoRedoRequest,
  quatAngleBetween,
  quatFromAxisAngle,
} from "../src/gizmo/index.ts";
import {
  createInitialDocumentState,
  distance3,
  dot3,
  evaluateAxisExpr,
  multiplyQuat,
  normalizeQuat,
  reduceDocumentServerMessage,
  resolveParameterMap,
  rotateVec3ByQuat,
  transformPoint,
} from "../src/viewport/index.ts";

const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;
const PLACEMENT_TOL_M = 1e-6;
const SRC = { ref: "unit test assembly fixture" } as const;

function makeSnapPoint(params: {
  id: string;
  kind: string;
  accepts: string[];
  x: number;
  y: number;
  z: number;
  orientation?: Quaternion;
}): SnapPoint {
  return {
    badge: "declared",
    source: SRC,
    id: params.id,
    kind: params.kind,
    accepts: params.accepts,
    position: {
      x: { offset: params.x, terms: [] },
      y: { offset: params.y, terms: [] },
      z: { offset: params.z, terms: [] },
    },
    orientation: params.orientation ?? IDENTITY_QUAT,
  };
}

/** Chassis plate centered at origin with symmetric left/right (`±Y`) and front/rear (`±X`) sockets. */
function makeChassisPart(): PartDef {
  const qPosY = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2); // +Z -> +Y
  const qNegY = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI / 2); // +Z -> -Y
  const qPosX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2); // +Z -> +X
  const qNegX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, -Math.PI / 2); // +Z -> -X
  return {
    id: "chassis",
    name: "섀시 플레이트",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "side-yp", kind: "mount", accepts: ["mount", "end"], x: 0, y: 0.25, z: 0, orientation: qPosY }),
      makeSnapPoint({ id: "side-ym", kind: "mount", accepts: ["mount", "end"], x: 0, y: -0.25, z: 0, orientation: qNegY }),
      makeSnapPoint({ id: "front-xp", kind: "mount", accepts: ["mount", "end"], x: 0.4, y: 0, z: 0, orientation: qPosX }),
      makeSnapPoint({ id: "rear-xm", kind: "mount", accepts: ["mount", "end"], x: -0.4, y: 0, z: 0, orientation: qNegX }),
      makeSnapPoint({ id: "top", kind: "face", accepts: ["face"], x: 0, y: 0, z: 0.05 }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "deck",
          primitive: {
            kind: "box",
            size_x: { offset: 0.8, terms: [] },
            size_y: { offset: 0.5, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Beam along local X (`length = 0.4 m`) with `end-a` at `x = -0.2` (mount/end) and `end-b` at `x = +0.2` (mount/end/axle). */
function makeArmPart(): PartDef {
  const qNegX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, -Math.PI / 2);
  const qPosX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2);
  return {
    id: "arm",
    name: "서스펜션 암",
    parameters: [
      {
        name: "length",
        unit: "m",
        default: { badge: "default", source: SRC, value: 0.4, unit: "m" },
        min: { badge: "default", source: SRC, value: 0.1, unit: "m" },
        max: { badge: "default", source: SRC, value: 2.0, unit: "m" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "end-a", kind: "end", accepts: ["mount", "end"], x: -0.2, y: 0, z: 0, orientation: qNegX }),
      makeSnapPoint({ id: "end-b", kind: "end", accepts: ["mount", "end", "axle"], x: 0.2, y: 0, z: 0, orientation: qPosX }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.08, terms: [] },
            size_z: { offset: 0.08, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Asymmetric motor/wheel hub: `mount` at z = 0, `shaft` at z = +0.1 (symmetric in local X & Y, NOT Z). */
function makeMotorWheelPart(): PartDef {
  return {
    id: "motor-unit",
    name: "구동 모터 유닛",
    role: "motor",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "mount", kind: "axle", accepts: ["end", "axle"], x: 0, y: 0, z: 0 }),
      makeSnapPoint({ id: "shaft", kind: "shaft", accepts: ["shaft"], x: 0, y: 0, z: 0.1 }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "can",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.05, terms: [] },
            length: { offset: 0.1, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0.05, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

function makeBatteryPart(): PartDef {
  return {
    id: "battery-pack",
    name: "배터리 팩",
    role: "battery",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "bottom", kind: "face", accepts: ["face"], x: 0, y: 0, z: -0.04 }),
    ],
  };
}

function snapWorldPos(project: Project, instId: string, snapId: string): WorldPosition {
  const inst = (project.design?.instances ?? []).find((i) => i.id === instId)!;
  const part = (project.design?.parts ?? []).find((p) => p.id === inst.part)!;
  const snap = (part.snap_points ?? []).find((s) => s.id === snapId)!;
  const params = resolveParameterMap(part, inst.parameters);
  return transformPoint(
    {
      x: evaluateAxisExpr(snap.position.x, params),
      y: evaluateAxisExpr(snap.position.y, params),
      z: evaluateAxisExpr(snap.position.z, params),
    },
    inst.pose.position,
    inst.pose.orientation,
  );
}

/**
 * Rover-side subassembly anchored to symmetric chassis at origin:
 * - `chassis-1` at `(0, 0, 0.2)`, identity orientation; `side-yp` at `(0, +0.25, 0.2)`, `side-ym` at `(0, -0.25, 0.2)`.
 * - `arm-left` rotated +90 deg about Z so local +X points +Y, placed at `(0, +0.45, 0.2)`:
 *     - `arm-left/end-a` sits at `(0, +0.25, 0.2)` (coincident with `chassis-1/side-yp`)
 *     - `arm-left/end-b` sits at `(0, +0.65, 0.2)`
 * - `motor-left` rotated -90 deg about X so local +Z points +Y, placed at `(0, +0.65, 0.2)`:
 *     - `motor-left/mount` sits at `(0, +0.65, 0.2)` (coincident with `arm-left/end-b`)
 *     - `motor-left/shaft` sits at `(0, +0.75, 0.2)` pointing outward along +Y
 * - `joint-chassis-arm`: fixed joint `chassis-1/side-yp` <-> `arm-left/end-a`
 * - `joint-arm-motor`: hinge joint `arm-left/end-b` <-> `motor-left/mount` with limits `[-1.5, 1.5]` rad
 * - `battery-1` at `(0, 0, 0.29)` joined to `chassis-1/top`
 * - `drive-left`: motor actuator on `motor-left` driving `joint-arm-motor` supplied by `battery-1`
 */
function makeRoverSideProject(): Project {
  const qArmLeft = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2); // local +X -> +Y
  const qMotorLeft = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2); // local +Z -> +Y

  return {
    world: { planet: "mars", terrain_props: [] },
    design: {
      materials: [],
      parts: [makeChassisPart(), makeArmPart(), makeMotorWheelPart(), makeBatteryPart()],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SRC, position: { x: 0, y: 0, z: 0.2 }, orientation: IDENTITY_QUAT },
        },
        {
          id: "arm-left",
          part: "arm",
          parameters: [
            { name: "length", badge: "declared", source: SRC, value: 0.4, unit: "m" },
          ],
          material: null,
          pose: { badge: "declared", source: SRC, position: { x: 0, y: 0.45, z: 0.2 }, orientation: qArmLeft },
        },
        {
          id: "motor-left",
          part: "motor-unit",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SRC, position: { x: 0, y: 0.65, z: 0.2 }, orientation: qMotorLeft },
        },
        {
          id: "battery-1",
          part: "battery-pack",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SRC, position: { x: 0, y: 0, z: 0.29 }, orientation: IDENTITY_QUAT },
        },
      ],
      joints: [
        {
          id: "joint-chassis-arm",
          kind: "fixed",
          a: { instance: "chassis-1", snap_point: "side-yp" },
          b: { instance: "arm-left", snap_point: "end-a" },
          axis: null,
          limits: null,
          break_threshold: { badge: "declared", source: SRC, value: 500, unit: "N" },
        },
        {
          id: "joint-arm-motor",
          kind: "hinge",
          a: { instance: "arm-left", snap_point: "end-b" },
          b: { instance: "motor-left", snap_point: "mount" },
          axis: { badge: "declared", source: SRC, x: 0, y: 0, z: 1 },
          limits: {
            lower: { badge: "declared", source: SRC, value: -1.5, unit: "rad" },
            upper: { badge: "declared", source: SRC, value: 1.5, unit: "rad" },
          },
          break_threshold: null,
        },
        {
          id: "joint-chassis-battery",
          kind: "fixed",
          a: { instance: "chassis-1", snap_point: "top" },
          b: { instance: "battery-1", snap_point: "bottom" },
          axis: null,
          limits: null,
          break_threshold: null,
        },
      ],
      actuators: [
        {
          id: "drive-left",
          kind: "motor",
          instance: "motor-left",
          joint: "joint-arm-motor",
          supply: "battery-1",
        },
      ],
      schedule: {
        entries: [
          {
            type: "actuate",
            id: "sched-drive-left",
            badge: "declared",
            source: SRC,
            actuator: "drive-left",
            start: 0,
            end: 5,
            command: 0.75,
          },
        ],
      },
    },
    assumptions: {
      assumptions: [
        {
          key: "left_arm_length",
          label: "Left arm length",
          value: { badge: "declared", source: SRC, value: 0.4, unit: "m" },
          distribution: { kind: "fixed" },
          confidence: "high",
          editable: true,
          binding: { kind: "instance_parameter", instance: "arm-left", parameter: "length" },
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic pure-TS protocol & core invariant harness (Node-only CI safe)
// ---------------------------------------------------------------------------

interface HistoryEntry {
  readonly origin: Origin;
  readonly command: Command;
  readonly inverse: Command;
}

interface CoreStepResult {
  readonly reply: {
    readonly type: "accepted" | "rejected";
    readonly id: string;
    readonly revision?: number;
    readonly reasons?: readonly { readonly code: string; readonly message: string }[];
  };
  readonly applied: Applied | null;
}

function validateProjectInvariants(project: Project): void {
  const parts = new Map((project.design?.parts ?? []).map((p) => [p.id, p]));
  const instances = new Map<string, Instance>();
  for (const inst of project.design?.instances ?? []) {
    if (!ID_PATTERN_RE.test(inst.id)) throw new Error(`invalid instance id ${inst.id}`);
    if (instances.has(inst.id)) throw new Error(`duplicate instance id ${inst.id}`);
    if (!parts.has(inst.part)) throw new Error(`unknown part ${inst.part}`);
    if (!inst.pose.source?.ref?.trim()) throw new Error(`empty pose source on ${inst.id}`);
    const q = inst.pose.orientation;
    const norm = Math.hypot(q.x, q.y, q.z, q.w);
    if (!Number.isFinite(norm) || Math.abs(norm - 1) > QUAT_NORM_TOL) {
      throw new Error(`non-unit quaternion on ${inst.id}: ${norm}`);
    }
    instances.set(inst.id, inst);
  }

  const joints = new Map<string, Joint>();
  const usedSnaps = new Set<string>();
  for (const joint of project.design?.joints ?? []) {
    if (!ID_PATTERN_RE.test(joint.id)) throw new Error(`invalid joint id ${joint.id}`);
    if (joints.has(joint.id)) throw new Error(`duplicate joint id ${joint.id}`);
    if (joint.a.instance === joint.b.instance) throw new Error(`self joint ${joint.id}`);
    for (const end of [joint.a, joint.b]) {
      const inst = instances.get(end.instance);
      if (!inst) throw new Error(`joint ${joint.id}: dangling instance ${end.instance}`);
      const part = parts.get(inst.part)!;
      if (!(part.snap_points ?? []).some((s) => s.id === end.snap_point)) {
        throw new Error(`joint ${joint.id}: unknown snap point ${end.snap_point}`);
      }
      const key = `${end.instance}/${end.snap_point}`;
      if (usedSnaps.has(key)) throw new Error(`snap ${key} used twice`);
      usedSnaps.add(key);
    }
    if (joint.kind === "fixed" && joint.axis != null) {
      throw new Error(`fixed joint ${joint.id} cannot have axis`);
    }
    if (joint.axis != null) {
      const norm = Math.hypot(joint.axis.x, joint.axis.y, joint.axis.z);
      if (Math.abs(norm - 1) > 1e-6) throw new Error(`non-unit joint axis on ${joint.id}`);
    }
    // Check snap compatibility + world coincidence (kinetra_core.validator._snap_findings)
    const instA = instances.get(joint.a.instance)!;
    const instB = instances.get(joint.b.instance)!;
    const snapA = (parts.get(instA.part)?.snap_points ?? []).find((s) => s.id === joint.a.snap_point)!;
    const snapB = (parts.get(instB.part)?.snap_points ?? []).find((s) => s.id === joint.b.snap_point)!;
    if (!(snapA.accepts ?? []).includes(snapB.kind) || !(snapB.accepts ?? []).includes(snapA.kind)) {
      throw new Error(`incompatible snaps on joint ${joint.id}`);
    }
    const posA = snapWorldPos(project, joint.a.instance, joint.a.snap_point);
    const posB = snapWorldPos(project, joint.b.instance, joint.b.snap_point);
    const gap = distance3(posA, posB);
    if (gap > PLACEMENT_TOL_M) {
      throw new Error(`joint ${joint.id} snaps separated by ${gap} m`);
    }
    joints.set(joint.id, joint);
  }

  const actuators = new Map<string, Actuator>();
  for (const act of project.design?.actuators ?? []) {
    if (!ID_PATTERN_RE.test(act.id)) throw new Error(`invalid actuator id ${act.id}`);
    if (actuators.has(act.id)) throw new Error(`duplicate actuator id ${act.id}`);
    if (!instances.has(act.instance)) throw new Error(`dangling actuator instance ${act.instance}`);
    if (act.supply != null && !instances.has(act.supply)) {
      throw new Error(`dangling actuator supply ${act.supply}`);
    }
    if (act.kind === "motor") {
      if (!act.joint || !joints.has(act.joint)) throw new Error(`motor ${act.id}: missing joint`);
      const j = joints.get(act.joint)!;
      if (j.kind === "fixed") throw new Error(`motor ${act.id} on fixed joint`);
      if (j.a.instance !== act.instance && j.b.instance !== act.instance) {
        throw new Error(`motor ${act.id} not on joint end`);
      }
    }
    actuators.set(act.id, act);
  }

  for (const entry of project.design?.schedule?.entries ?? []) {
    if (entry.type === "actuate" && !actuators.has(entry.actuator)) {
      throw new Error(`dangling schedule actuator ${entry.actuator}`);
    }
  }

  for (const assumption of project.assumptions?.assumptions ?? []) {
    if (assumption.binding?.kind === "instance_parameter") {
      if (!instances.has(assumption.binding.instance)) {
        throw new Error(`dangling assumption binding ${assumption.key} -> ${assumption.binding.instance}`);
      }
    }
  }
}

function applySingleEdit(
  project: Project,
  cmd: EditCommand,
): { readonly project: Project; readonly inverse: readonly EditCommand[] } {
  const design = project.design ?? {
    materials: [],
    parts: [],
    instances: [],
    joints: [],
    actuators: [],
    schedule: { entries: [] },
  };
  const instances = [...(design.instances ?? [])];
  const joints = [...(design.joints ?? [])];
  const actuators = [...(design.actuators ?? [])];
  const entries: ScheduleEntry[] = [...(design.schedule?.entries ?? [])];
  const assumptions = [...(project.assumptions?.assumptions ?? [])];

  switch (cmd.type) {
    case "add_instance": {
      const at = cmd.index ?? instances.length;
      instances.splice(at, 0, cmd.instance);
      const next: Project = { ...project, design: { ...design, instances } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_instance", id: cmd.instance.id }] };
    }
    case "remove_instance": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      const removedInst = instances[idx]!;
      instances.splice(idx, 1);

      const removedJoints: Array<{ idx: number; joint: Joint }> = [];
      const keptJoints: Joint[] = [];
      joints.forEach((j, n) => {
        if (j.a.instance === cmd.id || j.b.instance === cmd.id) removedJoints.push({ idx: n, joint: j });
        else keptJoints.push(j);
      });
      const removedJointIdSet = new Set(removedJoints.map((x) => x.joint.id));

      const removedActs: Array<{ idx: number; act: Actuator }> = [];
      const keptActs: Actuator[] = [];
      actuators.forEach((a, n) => {
        if (a.instance === cmd.id || a.supply === cmd.id || (a.joint != null && removedJointIdSet.has(a.joint))) {
          removedActs.push({ idx: n, act: a });
        } else {
          keptActs.push(a);
        }
      });
      const removedActIdSet = new Set(removedActs.map((x) => x.act.id));

      const removedEntries: Array<{ idx: number; entry: ScheduleEntry }> = [];
      const keptEntries: ScheduleEntry[] = [];
      entries.forEach((e, n) => {
        if (e.type === "actuate" && removedActIdSet.has(e.actuator)) removedEntries.push({ idx: n, entry: e });
        else keptEntries.push(e);
      });

      const next: Project = {
        ...project,
        design: {
          ...design,
          instances,
          joints: keptJoints,
          actuators: keptActs,
          schedule: { entries: keptEntries },
        },
      };
      validateProjectInvariants(next);
      const inverse: EditCommand[] = [
        { type: "add_instance", instance: removedInst, index: idx },
        ...removedJoints.map((x): EditCommand => ({ type: "add_joint", joint: x.joint, index: x.idx })),
        ...removedActs.map((x): EditCommand => ({ type: "add_actuator", actuator: x.act, index: x.idx })),
        ...removedEntries.map((x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx })),
      ];
      return { project: next, inverse };
    }
    case "add_joint": {
      const at = cmd.index ?? joints.length;
      joints.splice(at, 0, cmd.joint);
      const next: Project = { ...project, design: { ...design, joints } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_joint", id: cmd.joint.id }] };
    }
    case "remove_joint": {
      const idx = joints.findIndex((j) => j.id === cmd.id);
      if (idx < 0) throw new Error(`unknown joint ${cmd.id}`);
      const removedJoint = joints[idx]!;
      joints.splice(idx, 1);

      const removedActs: Array<{ idx: number; act: Actuator }> = [];
      const keptActs: Actuator[] = [];
      actuators.forEach((a, n) => {
        if (a.joint === cmd.id) removedActs.push({ idx: n, act: a });
        else keptActs.push(a);
      });
      const removedActIdSet = new Set(removedActs.map((x) => x.act.id));

      const removedEntries: Array<{ idx: number; entry: ScheduleEntry }> = [];
      const keptEntries: ScheduleEntry[] = [];
      entries.forEach((e, n) => {
        if (e.type === "actuate" && removedActIdSet.has(e.actuator)) removedEntries.push({ idx: n, entry: e });
        else keptEntries.push(e);
      });

      const next: Project = {
        ...project,
        design: { ...design, joints, actuators: keptActs, schedule: { entries: keptEntries } },
      };
      validateProjectInvariants(next);
      const inverse: EditCommand[] = [
        { type: "add_joint", joint: removedJoint, index: idx },
        ...removedActs.map((x): EditCommand => ({ type: "add_actuator", actuator: x.act, index: x.idx })),
        ...removedEntries.map((x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx })),
      ];
      return { project: next, inverse };
    }
    case "add_actuator": {
      const at = cmd.index ?? actuators.length;
      actuators.splice(at, 0, cmd.actuator);
      const next: Project = { ...project, design: { ...design, actuators } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_actuator", id: cmd.actuator.id }] };
    }
    case "remove_actuator": {
      const idx = actuators.findIndex((a) => a.id === cmd.id);
      if (idx < 0) throw new Error(`unknown actuator ${cmd.id}`);
      const removedAct = actuators[idx]!;
      actuators.splice(idx, 1);
      const removedEntries: Array<{ idx: number; entry: ScheduleEntry }> = [];
      const keptEntries: ScheduleEntry[] = [];
      entries.forEach((e, n) => {
        if (e.type === "actuate" && e.actuator === cmd.id) removedEntries.push({ idx: n, entry: e });
        else keptEntries.push(e);
      });
      const next: Project = {
        ...project,
        design: { ...design, actuators, schedule: { entries: keptEntries } },
      };
      validateProjectInvariants(next);
      const inverse: EditCommand[] = [
        { type: "add_actuator", actuator: removedAct, index: idx },
        ...removedEntries.map((x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx })),
      ];
      return { project: next, inverse };
    }
    case "add_control_entry": {
      const at = cmd.index ?? entries.length;
      entries.splice(at, 0, cmd.entry);
      const next: Project = { ...project, design: { ...design, schedule: { entries } } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_control_entry", id: cmd.entry.id }] };
    }
    case "remove_control_entry": {
      const idx = entries.findIndex((e) => e.id === cmd.id);
      if (idx < 0) throw new Error(`unknown control entry ${cmd.id}`);
      const removed = entries[idx]!;
      entries.splice(idx, 1);
      const next: Project = { ...project, design: { ...design, schedule: { entries } } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "add_control_entry", entry: removed, index: idx }] };
    }
    case "add_assumption": {
      const at = cmd.index ?? assumptions.length;
      assumptions.splice(at, 0, cmd.assumption);
      const next: Project = { ...project, assumptions: { assumptions } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_assumption", key: cmd.assumption.key }] };
    }
    case "remove_assumption": {
      const idx = assumptions.findIndex((a) => a.key === cmd.key);
      if (idx < 0) throw new Error(`unknown assumption ${cmd.key}`);
      const removed = assumptions[idx]!;
      if (removed.editable === false) throw new Error(`assumption ${cmd.key} is not editable`);
      assumptions.splice(idx, 1);
      const next: Project = { ...project, assumptions: { assumptions } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "add_assumption", assumption: removed, index: idx }] };
    }
    default:
      throw new Error(`unsupported test harness command: ${cmd.type}`);
  }
}

function applyCommandWithInverse(
  project: Project,
  command: Command,
): { readonly project: Project; readonly inverse: Command } {
  if (command.type === "batch") {
    let cur = project;
    let inverseAcc: EditCommand[] = [];
    for (const sub of command.commands) {
      const step = applySingleEdit(cur, sub);
      cur = step.project;
      inverseAcc = [...step.inverse, ...inverseAcc];
    }
    return {
      project: cur,
      inverse:
        inverseAcc.length === 1
          ? inverseAcc[0]!
          : ({ type: "batch", commands: inverseAcc } satisfies CommandBatch),
    };
  }
  const step = applySingleEdit(project, command);
  return {
    project: step.project,
    inverse:
      step.inverse.length === 1
        ? step.inverse[0]!
        : ({ type: "batch", commands: [...step.inverse] } satisfies CommandBatch),
  };
}

function diffProjectChanges(before: Project, after: Project): ProjectChanges {
  const changes: ProjectChanges = {};
  if (JSON.stringify(before.design?.instances) !== JSON.stringify(after.design?.instances)) {
    changes.instances = after.design?.instances ?? [];
  }
  if (JSON.stringify(before.design?.joints) !== JSON.stringify(after.design?.joints)) {
    changes.joints = after.design?.joints ?? [];
  }
  if (JSON.stringify(before.design?.actuators) !== JSON.stringify(after.design?.actuators)) {
    changes.actuators = after.design?.actuators ?? [];
  }
  if (JSON.stringify(before.design?.schedule) !== JSON.stringify(after.design?.schedule)) {
    changes.schedule = after.design?.schedule ?? { entries: [] };
  }
  if (JSON.stringify(before.assumptions) !== JSON.stringify(after.assumptions)) {
    changes.assumptions = after.assumptions ?? { assumptions: [] };
  }
  return changes;
}

function runDocumentProtocol(
  initialProject: Project,
  messages: readonly (Publish | Request)[],
): {
  readonly steps: readonly CoreStepResult[];
  readonly finalProject: Project;
  readonly finalRevision: number;
} {
  validateProjectInvariants(initialProject);
  let project = initialProject;
  let revision = 0;
  let entries: HistoryEntry[] = [];
  let cursor = 0;
  const steps: CoreStepResult[] = [];

  for (const msg of messages) {
    if (msg.type === "publish") {
      try {
        const { project: next, inverse } = applyCommandWithInverse(project, msg.command);
        const changes = diffProjectChanges(project, next);
        revision += 1;
        entries = [...entries.slice(0, cursor), { origin: msg.origin, command: msg.command, inverse }];
        cursor += 1;
        project = next;
        steps.push({
          reply: { type: "accepted", id: msg.id, revision },
          applied: {
            type: "applied",
            revision,
            id: msg.id,
            cause: "publish",
            origin: msg.origin,
            command: msg.command,
            changes,
            verdict: "none",
          },
        });
      } catch (err) {
        steps.push({
          reply: {
            type: "rejected",
            id: msg.id,
            reasons: [{ code: "invalid_command", message: String(err) }],
          },
          applied: null,
        });
      }
      continue;
    }

    if (msg.action === "undo") {
      const entry = entries[cursor - 1];
      if (!entry) {
        steps.push({
          reply: {
            type: "rejected",
            id: msg.id,
            reasons: [{ code: "nothing_to_undo", message: "nothing to undo" }],
          },
          applied: null,
        });
        continue;
      }
      const { project: next } = applyCommandWithInverse(project, entry.inverse);
      const changes = diffProjectChanges(project, next);
      revision += 1;
      cursor -= 1;
      project = next;
      steps.push({
        reply: { type: "accepted", id: msg.id, revision },
        applied: {
          type: "applied",
          revision,
          id: msg.id,
          cause: "undo",
          origin: entry.origin,
          command: entry.inverse,
          changes,
          verdict: "none",
        },
      });
    } else {
      const entry = entries[cursor];
      if (!entry) {
        steps.push({
          reply: {
            type: "rejected",
            id: msg.id,
            reasons: [{ code: "nothing_to_redo", message: "nothing to redo" }],
          },
          applied: null,
        });
        continue;
      }
      const { project: next } = applyCommandWithInverse(project, entry.command);
      const changes = diffProjectChanges(project, next);
      revision += 1;
      cursor += 1;
      project = next;
      steps.push({
        reply: { type: "accepted", id: msg.id, revision },
        applied: {
          type: "applied",
          revision,
          id: msg.id,
          cause: "redo",
          origin: entry.origin,
          command: entry.command,
          changes,
          verdict: "none",
        },
      });
    }
  }

  return { steps, finalProject: project, finalRevision: revision };
}

// ===========================================================================
// Test Suites
// ===========================================================================

describe("assembly delete with dangling-joint cleanup (B-05c)", () => {
  it("emits an atomic CommandBatch cleaning up bound assumptions, dangling joints, and instances in valid order", () => {
    const project = makeRoverSideProject();
    const res = planDeleteInstances({
      project,
      instanceIds: ["arm-left"],
      commandId: "del-1",
      baseRevision: 0,
    });

    expect(res.deletedInstanceIds).toEqual(["arm-left"]);
    expect(res.removedJointIds).toEqual(["joint-chassis-arm", "joint-arm-motor"]);
    expect(res.affectedActuatorIds).toEqual(["drive-left"]);
    expect(res.removedAssumptionKeys).toEqual(["left_arm_length"]);
    expect(res.blockedAssumptionKeys).toEqual([]);
    expect(res.command?.type).toBe("batch");
    expect(res.commands.map((c) => c.type)).toEqual([
      "remove_assumption",
      "remove_joint",
      "remove_joint",
      "remove_instance",
    ]);
    expect(res.publish).not.toBeNull();

    // Round-trip through protocol + undo restores the exact original project.
    const undoReq = buildUndoRedoRequest({ id: "undo-1", action: "undo" });
    const run = runDocumentProtocol(project, [res.publish!, undoReq]);
    expect(run.steps[0]?.reply.type).toBe("accepted");
    expect(run.steps[1]?.reply.type).toBe("accepted");

    // Verify intermediate post-delete state had zero dangling joints/actuators/schedule entries.
    const afterDelete = applyCommandWithInverse(project, res.publish!.command).project;
    expect(afterDelete.design?.instances?.map((i) => i.id)).toEqual([
      "chassis-1",
      "motor-left",
      "battery-1",
    ]);
    expect(afterDelete.design?.joints?.map((j) => j.id)).toEqual(["joint-chassis-battery"]);
    expect(afterDelete.design?.actuators).toEqual([]);
    expect(afterDelete.design?.schedule?.entries).toEqual([]);
    expect(afterDelete.assumptions?.assumptions).toEqual([]);

    // Undo restores everything verbatim in one step.
    expect(run.finalProject).toEqual(project);
  });

  it("deduplicates shared joints when deleting multiple connected instances at once", () => {
    const project = makeRoverSideProject();
    const res = planDeleteInstances({
      project,
      instanceIds: ["motor-left", "arm-left", "arm-left", "non-existent"],
      commandId: "del-multi",
      baseRevision: 0,
    });

    // Preserves document order for deterministic emission.
    expect(res.deletedInstanceIds).toEqual(["arm-left", "motor-left"]);
    expect(res.removedJointIds).toEqual(["joint-chassis-arm", "joint-arm-motor"]);

    const run = runDocumentProtocol(project, [res.publish!]);
    expect(run.steps[0]?.reply.type).toBe("accepted");
    expect(run.finalProject.design?.instances?.map((i) => i.id)).toEqual([
      "chassis-1",
      "battery-1",
    ]);
    expect(run.finalProject.design?.joints?.map((j) => j.id)).toEqual(["joint-chassis-battery"]);
  });

  it("emits a single RemoveInstance (not a batch) when deleting an isolated instance with no joints", () => {
    const base = makeRoverSideProject();
    const isolated: Instance = {
      id: "loose-arm",
      part: "arm",
      parameters: [],
      material: null,
      pose: { badge: "declared", source: SRC, position: { x: 2, y: 0, z: 0.2 }, orientation: IDENTITY_QUAT },
    };
    const project: Project = {
      ...base,
      design: { ...base.design!, instances: [...(base.design?.instances ?? []), isolated] },
    };

    const res = planDeleteInstances({
      project,
      instanceIds: ["loose-arm"],
      commandId: "del-single",
      baseRevision: 0,
    });
    expect(res.command).toEqual({ type: "remove_instance", id: "loose-arm" });
    expect(res.removedJointIds).toEqual([]);
  });

  it("returns null command/publish when target selection is empty or unknown", () => {
    const project = makeRoverSideProject();
    const res = planDeleteInstances({
      project,
      instanceIds: ["ghost-1"],
      commandId: "del-empty",
      baseRevision: 0,
    });
    expect(res.command).toBeNull();
    expect(res.publish).toBeNull();
    expect(res.deletedInstanceIds).toEqual([]);
  });
});

describe("assembly duplicate with deterministic offset & unique IDs (B-05c)", () => {
  it("duplicates a connected subassembly with deterministic offset, unique IDs, internal joints, and actuators", () => {
    const project = makeRoverSideProject();
    const offset = { x: 0.5, y: 0.25, z: 0 };
    const res = planDuplicateInstances({
      project,
      instanceIds: ["arm-left", "motor-left"],
      offsetM: offset,
      commandId: "dup-1",
      baseRevision: 0,
    });

    expect(res.instanceIdMap).toEqual({
      "arm-left": "arm-left-copy",
      "motor-left": "motor-left-copy",
    });
    // Only internal joint (`joint-arm-motor`) is cloned; boundary joint to `chassis-1` is NOT cloned.
    expect(res.jointIdMap).toEqual({
      "joint-arm-motor": "joint-arm-motor-copy",
    });
    expect(res.actuatorIdMap).toEqual({
      "drive-left": "drive-left-copy",
    });
    expect(res.command?.type).toBe("batch");
    expect(res.commands.map((c) => c.type)).toEqual([
      "add_instance",
      "add_instance",
      "add_joint",
      "add_actuator",
    ]);

    // Check deterministic offset and provenance badge (V5).
    const dupArm = res.createdInstances[0]!;
    expect(dupArm.pose.position).toEqual({ x: 0.5, y: 0.7, z: 0.2 });
    expect(dupArm.pose.badge).toBe("declared");
    expect(dupArm.pose.source.ref).toContain("duplicate of arm-left");
    expect(dupArm.parameters).toEqual([
      { name: "length", badge: "declared", source: SRC, value: 0.4, unit: "m" },
    ]);

    // Motor actuator preserves shared supply (`battery-1`) and points to cloned joint.
    expect(res.createdActuators[0]).toEqual({
      id: "drive-left-copy",
      kind: "motor",
      instance: "motor-left-copy",
      joint: "joint-arm-motor-copy",
      supply: "battery-1",
    });

    // Apply and undo in one atomic step.
    const undoReq = buildUndoRedoRequest({ id: "undo-dup", action: "undo" });
    const run = runDocumentProtocol(project, [res.publish!, undoReq]);
    expect(run.steps[0]?.reply.type).toBe("accepted");
    expect(run.steps[1]?.reply.type).toBe("accepted");
    expect(run.finalProject).toEqual(project);
  });

  it("allocates collision-free sequential IDs across repeated duplicates and respects ID_PATTERN", () => {
    const taken = new Set<string>(["arm-left", "arm-left-copy"]);
    const id2 = allocateDeterministicId("arm-left", "copy", taken);
    const id3 = allocateDeterministicId("arm-left", "copy", taken);
    expect(id2).toBe("arm-left-copy-2");
    expect(id3).toBe("arm-left-copy-3");
    expect(ID_PATTERN_RE.test(id2)).toBe(true);
    expect(ID_PATTERN_RE.test(id3)).toBe(true);

    // Long source ID stays within 64-character ID_PATTERN bound.
    const longId = allocateDeterministicId("a".repeat(64), "mirror", new Set());
    expect(longId.length).toBeLessThanOrEqual(64);
    expect(ID_PATTERN_RE.test(longId)).toBe(true);
  });

  it("uses DEFAULT_DUPLICATE_OFFSET_M when offsetM is omitted and emits single AddInstance for 1 unjoined part", () => {
    const project = makeRoverSideProject();
    const res = planDuplicateInstances({
      project,
      instanceIds: ["chassis-1"],
      commandId: "dup-chassis",
      baseRevision: 0,
    });
    expect(res.command?.type).toBe("add_instance");
    expect(res.createdInstances[0]!.pose.position).toEqual({
      x: DEFAULT_DUPLICATE_OFFSET_M.x,
      y: DEFAULT_DUPLICATE_OFFSET_M.y,
      z: 0.2 + DEFAULT_DUPLICATE_OFFSET_M.z,
    });
  });
});

describe("mirror symmetry math & handedness preservation (B-05c)", () => {
  it("reflects positions across X and Y planes with arbitrary offsets", () => {
    expect(mirrorPositionAcrossPlane({ x: 1.2, y: -0.4, z: 0.5 }, { axis: "x", offsetM: 0 })).toEqual({
      x: -1.2,
      y: -0.4,
      z: 0.5,
    });
    expect(mirrorPositionAcrossPlane({ x: 1.2, y: 0.4, z: 0.5 }, { axis: "x", offsetM: 1.0 })).toEqual({
      x: 0.8,
      y: 0.4,
      z: 0.5,
    });
    expect(mirrorPositionAcrossPlane({ x: 0.3, y: 0.75, z: 0.2 }, { axis: "y", offsetM: 0 })).toEqual({
      x: 0.3,
      y: -0.75,
      z: 0.2,
    });
    expect(mirrorPositionAcrossPlane({ x: 0.3, y: 0.75, z: 0.2 }, { axis: "y", offsetM: 0.5 })).toEqual({
      x: 0.3,
      y: 0.25,
      z: 0.2,
    });
  });

  it("always produces proper SO(3) right-handed rotations (det = +1, unit norm) across X and Y planes", () => {
    const orientations: Quaternion[] = [
      IDENTITY_QUAT,
      quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 6),
      quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 3),
      quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 4),
      normalizeQuat(
        multiplyQuat(
          quatFromAxisAngle({ x: 0, y: 0, z: 1 }, 0.7),
          quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -0.5),
        ),
      ),
    ];

    for (const axis of ["x", "y"] as const) {
      for (const q of orientations) {
        const mirrored = mirrorOrientationAcrossPlane(q, { axis });
        const norm = Math.hypot(
          mirrored.orientation.x,
          mirrored.orientation.y,
          mirrored.orientation.z,
          mirrored.orientation.w,
        );
        expect(Math.abs(norm - 1)).toBeLessThan(QUAT_NORM_TOL);

        const cols = quatToMat3Cols(mirrored.orientation);
        // Orthonormality & proper right-handedness (det = +1, NEVER -1).
        expect(detMat3Cols(cols)).toBeCloseTo(1, 9);
        expect(Math.abs(dot3(cols.cx, cols.cy))).toBeLessThan(1e-9);
        expect(Math.abs(dot3(cols.cy, cols.cz))).toBeLessThan(1e-9);
        expect(Math.abs(dot3(cols.cz, cols.cx))).toBeLessThan(1e-9);

        // Mirroring twice with the same local flip axis returns the exact original rotation (involution).
        const twice = mirrorOrientationAcrossPlane(
          mirrored.orientation,
          { axis },
          mirrored.localFlipAxis,
        );
        expect(quatAngleBetween(q, twice.orientation)).toBeLessThan(1e-9);
      }
    }
  });

  it("reflects yaw symmetrically when mirroring a yawed part across X or Y plane", () => {
    const yaw30 = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 6);
    const yawNeg30 = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, -Math.PI / 6);

    const acrossX = mirrorOrientationAcrossPlane(yaw30, { axis: "x" }, "x");
    expect(quatAngleBetween(acrossX.orientation, yawNeg30)).toBeLessThan(1e-9);

    const acrossY = mirrorOrientationAcrossPlane(yaw30, { axis: "y" }, "y");
    expect(quatAngleBetween(acrossY.orientation, yawNeg30)).toBeLessThan(1e-9);
  });

  it("distinguishes axial hinge vectors (-M w) from polar slider vectors (M v)", () => {
    // Source snap aligned with world; hinge axis along +Z mirrored across Y (XZ plane):
    // M(+Z) = +Z, axial reflection => -M(+Z) = -Z (left/right symmetric wheel or steering deflection).
    const hingeMirrored = mirrorJointAxisToTargetSnapFrame({
      sourceAxisLocal: { x: 0, y: 0, z: 1 },
      sourceSnapWorldOrientation: IDENTITY_QUAT,
      targetSnapWorldOrientation: IDENTITY_QUAT,
      plane: { axis: "y" },
      kind: "hinge",
    });
    expect(hingeMirrored).toEqual({ x: 0, y: 0, z: -1 });

    // Slider axis along +Y mirrored across Y (XZ plane): M(+Y) = -Y (polar reflection).
    const sliderMirrored = mirrorJointAxisToTargetSnapFrame({
      sourceAxisLocal: { x: 0, y: 1, z: 0 },
      sourceSnapWorldOrientation: IDENTITY_QUAT,
      targetSnapWorldOrientation: IDENTITY_QUAT,
      plane: { axis: "y" },
      kind: "slider",
    });
    expect(sliderMirrored).toEqual({ x: 0, y: -1, z: 0 });
  });

  it("selects a snap-preserving local flip axis for asymmetric parts (motor Z & arm X)", () => {
    const project = makeRoverSideProject();
    const motorInst = project.design!.instances!.find((i) => i.id === "motor-left")!;
    const motorPart = project.design!.parts!.find((p) => p.id === "motor-unit")!;
    const armInst = project.design!.instances!.find((i) => i.id === "arm-left")!;
    const armPart = project.design!.parts!.find((p) => p.id === "arm")!;
    const planeY = { axis: "y" as const, offsetM: 0, origin: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 1, z: 0 } };

    // `motor-left` has `shaft` at z = +0.1 (asymmetric in Z), so flip axis must NOT be Z.
    const motorAxis = selectPartAwareLocalFlipAxis({
      instance: motorInst,
      part: motorPart,
      plane: planeY,
      activeSnapIds: new Set(["mount"]),
    });
    expect(motorAxis).not.toBe("z");

    // `arm-left` has `end-a` (accepts mount/end) at -X and `end-b` (accepts mount/end/axle) at +X,
    // so flipping local X would swap non-equivalent sockets; part-aware selection flips Y or Z instead.
    const armAxis = selectPartAwareLocalFlipAxis({
      instance: armInst,
      part: armPart,
      plane: planeY,
      activeSnapIds: new Set(["end-a", "end-b"]),
    });
    expect(armAxis).not.toBe("x");
  });
});

describe("mirror symmetry preserves joints end-to-end (B-05c DoD: 대칭 복제 후 결합 보존)", () => {
  it("mirrors a left-side rover subassembly across Y=0 (XZ plane) preserving boundary & internal joints, hinge axis, and motor actuator", () => {
    const project = makeRoverSideProject();
    const res = planMirrorInstances({
      project,
      instanceIds: ["arm-left", "motor-left"],
      plane: { axis: "y", offsetM: 0 },
      commandId: "mirror-y-1",
      baseRevision: 0,
    });

    expect(res.skippedJoints).toEqual([]);
    expect(res.instanceIdMap).toEqual({
      "arm-left": "arm-left-mirror",
      "motor-left": "motor-left-mirror",
    });
    expect(res.jointIdMap).toEqual({
      "joint-chassis-arm": "joint-chassis-arm-mirror",
      "joint-arm-motor": "joint-arm-motor-mirror",
    });
    expect(res.actuatorIdMap).toEqual({
      "drive-left": "drive-left-mirror",
    });
    expect(res.command?.type).toBe("batch");

    // Verify mirrored instances sit symmetrically on the -Y side.
    const mirroredArm = res.createdInstances.find((i) => i.id === "arm-left-mirror")!;
    const mirroredMotor = res.createdInstances.find((i) => i.id === "motor-left-mirror")!;
    expect(mirroredArm.pose.position).toEqual({ x: 0, y: -0.45, z: 0.2 });
    expect(mirroredMotor.pose.position).toEqual({ x: 0, y: -0.65, z: 0.2 });

    // Apply via deterministic core protocol (validates every snap compatibility & <= 1e-6 m coincidence).
    const run = runDocumentProtocol(project, [res.publish!]);
    expect(run.steps[0]?.reply.type).toBe("accepted");

    const after = run.finalProject;
    expect(after.design?.instances?.length).toBe(6);
    expect(after.design?.joints?.length).toBe(5);
    expect(after.design?.actuators?.length).toBe(2);

    // Boundary joint attaches mirrored arm to the opposite symmetric socket (`chassis-1/side-ym`)!
    const boundaryJoint = after.design!.joints!.find((j) => j.id === "joint-chassis-arm-mirror")!;
    expect(boundaryJoint.kind).toBe("fixed");
    expect(boundaryJoint.a).toEqual({ instance: "chassis-1", snap_point: "side-ym" });
    expect(boundaryJoint.b).toEqual({ instance: "arm-left-mirror", snap_point: "end-a" });
    expect(boundaryJoint.break_threshold?.value).toBe(500);

    // Internal hinge joint connects mirrored arm outer end (`end-b`) to mirrored motor mount!
    const internalJoint = after.design!.joints!.find((j) => j.id === "joint-arm-motor-mirror")!;
    expect(internalJoint.kind).toBe("hinge");
    expect(internalJoint.a).toEqual({ instance: "arm-left-mirror", snap_point: "end-b" });
    expect(internalJoint.b).toEqual({ instance: "motor-left-mirror", snap_point: "mount" });
    expect(internalJoint.limits?.lower.value).toBe(-1.5);
    expect(internalJoint.limits?.upper.value).toBe(1.5);

    // Mirrored motor shaft points outward to (0, -0.75, 0.2), NOT back into the chassis!
    const mirroredShaftWorld = snapWorldPos(after, "motor-left-mirror", "shaft");
    expect(distance3(mirroredShaftWorld, { x: 0, y: -0.75, z: 0.2 })).toBeLessThan(1e-9);

    // Verify mirrored hinge world axis is properly reflected axial vector:
    // Original hinge axis was +Y (along arm-left/end-b +Z); M(+Y) = -Y, axial => -M(+Y) = +Y.
    const armPart = after.design!.parts!.find((p) => p.id === "arm")!;
    const mirroredSnapA = (armPart.snap_points ?? []).find((s) => s.id === internalJoint.a.snap_point)!;
    const mirroredSnapWorldQuat = multiplyQuat(
      mirroredArm.pose.orientation,
      mirroredSnapA.orientation,
    );
    const localAxis = internalJoint.axis ?? { x: 0, y: 0, z: 1 };
    const worldHingeAxis = rotateVec3ByQuat(localAxis, mirroredSnapWorldQuat);
    // Original wheel axle pointed +Y; axial reflection across XZ plane (-M(+Y) = +Y)
    // keeps both wheels spinning forward under the same positive motor command!
    expect(distance3(worldHingeAxis, { x: 0, y: 1, z: 0 })).toBeLessThan(1e-9);

    // Single undo reverts all mirrored instances, joints, and actuators cleanly.
    const undoRun = runDocumentProtocol(project, [
      res.publish!,
      buildUndoRedoRequest({ id: "undo-mirror-y", action: "undo" }),
    ]);
    expect(undoRun.steps[1]?.reply.type).toBe("accepted");
    expect(undoRun.finalProject).toEqual(project);
  });

  it("mirrors a front-mounted arm across X=0 (YZ plane) onto rear socket preserving joint", () => {
    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [],
        parts: [makeChassisPart(), makeArmPart()],
        instances: [
          {
            id: "chassis-1",
            part: "chassis",
            parameters: [],
            material: null,
            pose: { badge: "declared", source: SRC, position: { x: 0, y: 0, z: 0.2 }, orientation: IDENTITY_QUAT },
          },
          {
            id: "boom-front",
            part: "arm",
            parameters: [],
            material: null,
            pose: { badge: "declared", source: SRC, position: { x: 0.6, y: 0, z: 0.2 }, orientation: IDENTITY_QUAT },
          },
        ],
        joints: [
          {
            id: "joint-front-boom",
            kind: "fixed",
            a: { instance: "chassis-1", snap_point: "front-xp" },
            b: { instance: "boom-front", snap_point: "end-a" },
            axis: null,
            limits: null,
            break_threshold: null,
          },
        ],
        actuators: [],
        schedule: { entries: [] },
      },
    };

    const res = planMirrorInstances({
      project,
      instanceIds: ["boom-front"],
      plane: { axis: "x", offsetM: 0 },
      commandId: "mirror-x-1",
      baseRevision: 0,
    });

    expect(res.skippedJoints).toEqual([]);
    expect(res.createdInstances[0]!.pose.position).toEqual({ x: -0.6, y: 0, z: 0.2 });
    expect(res.createdJoints).toHaveLength(1);
    expect(res.createdJoints[0]!.a).toEqual({ instance: "chassis-1", snap_point: "rear-xm" });
    // Because arm's `end-a` and `end-b` differ in `accepts`, part-aware selection flips Y/Z
    // (rotating boom 180° around Z) so `end-a` still meets `chassis-1/rear-xm` and `end-b` points outward!
    expect(res.createdJoints[0]!.b).toEqual({ instance: "boom-front-mirror", snap_point: "end-a" });

    const run = runDocumentProtocol(project, [res.publish!]);
    expect(run.steps[0]?.reply.type).toBe("accepted");
    expect(run.finalProject.design?.joints?.length).toBe(2);
  });

  it("skips mirrored joint creation cleanly when createMirroredJoints is false", () => {
    const project = makeRoverSideProject();
    const res = planMirrorInstances({
      project,
      instanceIds: ["arm-left", "motor-left"],
      plane: { axis: "y", offsetM: 0 },
      createMirroredJoints: false,
      commandId: "mirror-no-joints",
      baseRevision: 0,
    });

    expect(res.createdInstances).toHaveLength(2);
    expect(res.createdJoints).toHaveLength(0);
    // Motor actuator requires its joint, so it is also omitted when mirrored joints are disabled.
    expect(res.createdActuators).toHaveLength(0);
    expect(res.commands.map((c) => c.type)).toEqual(["add_instance", "add_instance"]);

    const run = runDocumentProtocol(project, [res.publish!]);
    expect(run.steps[0]?.reply.type).toBe("accepted");
  });

  it("reports snap_point_in_use when the opposite socket on the anchor is already occupied", () => {
    const project = makeRoverSideProject();
    // First mirror fills `chassis-1/side-ym`.
    const first = planMirrorInstances({
      project,
      instanceIds: ["arm-left", "motor-left"],
      plane: { axis: "y", offsetM: 0 },
      commandId: "mirror-1",
      baseRevision: 0,
    });
    const afterFirst = runDocumentProtocol(project, [first.publish!]).finalProject;

    // Second mirror across the same plane sees `chassis-1/side-ym` already occupied and reports it.
    const second = planMirrorInstances({
      project: afterFirst,
      instanceIds: ["arm-left", "motor-left"],
      plane: { axis: "y", offsetM: 0 },
      commandId: "mirror-2",
      baseRevision: 1,
    });

    expect(second.skippedJoints).toContainEqual({
      sourceJointId: "joint-chassis-arm",
      reason: "snap_point_in_use",
    });
    // Internal joint between the second pair of mirrored parts still succeeds!
    expect(second.createdJoints.map((j) => j.kind)).toEqual(["hinge"]);
    const runSecond = runDocumentProtocol(afterFirst, [second.publish!]);
    expect(runSecond.steps[0]?.reply.type).toBe("accepted");
  });
});

describe("AssemblyController & client DocumentChannel synchronization (B-05c)", () => {
  it("emits sequential Publish messages and syncs through reduceDocumentServerMessage across mirror -> duplicate -> delete -> undo", () => {
    const project = makeRoverSideProject();
    const published: Publish[] = [];
    const controller = new AssemblyController({
      origin: "mouse",
      onPublish: (msg) => published.push(msg),
    });

    // 1. Mirror left arm+motor across Y=0.
    const mRes = controller.mirrorInstances({
      project,
      instanceIds: ["arm-left", "motor-left"],
      plane: { axis: "y", offsetM: 0 },
      baseRevision: 0,
    });
    expect(published).toHaveLength(1);
    expect(mRes.publish?.id).toBe("mirror-1");

    const step1 = runDocumentProtocol(project, [mRes.publish!]);
    expect(step1.steps[0]?.reply.type).toBe("accepted");

    // 2. Duplicate the newly mirrored subassembly with +0.5 m X offset.
    const dRes = controller.duplicateInstances({
      project: step1.finalProject,
      instanceIds: ["arm-left-mirror", "motor-left-mirror"],
      offsetM: { x: 0.5, y: 0, z: 0 },
      baseRevision: step1.finalRevision,
    });
    expect(published).toHaveLength(2);
    expect(dRes.publish?.id).toBe("duplicate-2");

    const step2 = runDocumentProtocol(step1.finalProject, [dRes.publish!]);
    expect(step2.steps[0]?.reply.type).toBe("accepted");

    // 3. Delete the duplicated pair.
    const delRes = controller.deleteInstances({
      project: step2.finalProject,
      instanceIds: ["arm-left-mirror-copy", "motor-left-mirror-copy"],
      baseRevision: step2.finalRevision,
    });
    expect(published).toHaveLength(3);
    expect(delRes.publish?.id).toBe("delete-3");

    // Run full sequence + 3 undos in one protocol session and feed client reducer.
    const fullMsgs: (Publish | Request)[] = [
      mRes.publish!,
      dRes.publish!,
      delRes.publish!,
      buildUndoRedoRequest({ id: "undo-3", action: "undo" }),
      buildUndoRedoRequest({ id: "undo-2", action: "undo" }),
      buildUndoRedoRequest({ id: "undo-1", action: "undo" }),
    ];
    const fullRun = runDocumentProtocol(project, fullMsgs);
    expect(fullRun.steps.every((s) => s.reply.type === "accepted")).toBe(true);
    expect(fullRun.finalProject).toEqual(project);

    let clientState = createInitialDocumentState();
    clientState = reduceDocumentServerMessage(clientState, {
      type: "snapshot",
      project_id: "rover-test",
      epoch: "epoch-1",
      revision: 0,
      verdict: "none",
      project,
    }).state;

    for (const step of fullRun.steps) {
      expect(step.applied).not.toBeNull();
      clientState = reduceDocumentServerMessage(clientState, step.applied!).state;
    }

    expect(clientState.revision).toBe(6);
    expect(clientState.project).toEqual(project);
  });
});
