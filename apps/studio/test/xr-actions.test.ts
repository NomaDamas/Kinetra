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
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quatFromAxisAngle } from "../src/gizmo/math.ts";
import {
  distance3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  normalizeQuat,
  resolveParameterMap,
  transformPoint,
} from "../src/viewport/index.ts";
import {
  buildXrDeletePublish,
  buildXrDuplicatePublish,
  buildXrHistoryRequest,
  DEFAULT_XR_DUPLICATE_OFFSET_M,
  evaluateWristMenuVisibility,
  isXrOriginMessage,
  resolveControllerButtonRisingEdges,
  resolveHandGestureRisingEdges,
  XR_ACTIONS_DEFAULT_PROVENANCE,
  XRActionsController,
  XRWristActionMenu,
  type XRActionOutcome,
  type XRControllerActionSample,
  type XRHandActionSample,
} from "../src/xr/actions/index.ts";
import { XRGrabController } from "../src/xr/grab/index.ts";
import {
  SharedSceneAdapter,
  type SharedSceneSocketLike,
} from "../src/xr/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;
const PLACEMENT_TOL_M = 1e-6;
const TEST_SRC = { ref: "unit test xr-actions fixture" } as const;

// ---------------------------------------------------------------------------
// Deterministic Project fixture (chassis + arm + motor + battery + joints + actuator + assumption)
// ---------------------------------------------------------------------------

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
    source: TEST_SRC,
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

function makeChassisPart(): PartDef {
  const qPosY = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2);
  return {
    id: "chassis",
    name: "섀시 플레이트",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({
        id: "side-yp",
        kind: "mount",
        accepts: ["mount", "end"],
        x: 0,
        y: 0.25,
        z: 0,
        orientation: qPosY,
      }),
      makeSnapPoint({ id: "top", kind: "face", accepts: ["face"], x: 0, y: 0, z: 0.05 }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "deck",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.8, terms: [] },
            size_y: { offset: 0.5, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };
}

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
        default: { badge: "default", source: TEST_SRC, value: 0.4, unit: "m" },
        min: { badge: "default", source: TEST_SRC, value: 0.1, unit: "m" },
        max: { badge: "default", source: TEST_SRC, value: 2.0, unit: "m" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({
        id: "end-a",
        kind: "end",
        accepts: ["mount", "end"],
        x: -0.2,
        y: 0,
        z: 0,
        orientation: qNegX,
      }),
      makeSnapPoint({
        id: "end-b",
        kind: "end",
        accepts: ["mount", "end", "axle"],
        x: 0.2,
        y: 0,
        z: 0,
        orientation: qPosX,
      }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "beam",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.06, terms: [] },
            size_z: { offset: 0.06, terms: [] },
          },
        },
      ],
    },
  };
}

function makeMotorPart(): PartDef {
  return {
    id: "motor-unit",
    name: "구동 모터",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "mount", kind: "axle", accepts: ["end", "mount"], x: 0, y: 0, z: 0 }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "housing",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.06, terms: [] },
            length: { offset: 0.08, terms: [] },
          },
        },
      ],
    },
  };
}

function makeBatteryPart(): PartDef {
  return {
    id: "battery-pack",
    name: "배터리 팩",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "bottom", kind: "face", accepts: ["face"], x: 0, y: 0, z: -0.04 }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "pack",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "box",
            size_x: { offset: 0.2, terms: [] },
            size_y: { offset: 0.14, terms: [] },
            size_z: { offset: 0.08, terms: [] },
          },
        },
      ],
    },
  };
}

function makeRoverFixture(options: { readonly lockAssumption?: boolean } = {}): Project {
  const qArmLeft = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
  const qMotorLeft = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2);

  return {
    world: { planet: "mars", terrain_props: [] },
    design: {
      materials: [],
      parts: [makeChassisPart(), makeArmPart(), makeMotorPart(), makeBatteryPart()],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 0, y: 0, z: 0.2 },
            orientation: IDENTITY_QUAT,
          },
        },
        {
          id: "arm-left",
          part: "arm",
          parameters: [
            { name: "length", badge: "declared", source: TEST_SRC, value: 0.4, unit: "m" },
          ],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 0, y: 0.45, z: 0.2 },
            orientation: qArmLeft,
          },
        },
        {
          id: "motor-left",
          part: "motor-unit",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 0, y: 0.65, z: 0.2 },
            orientation: qMotorLeft,
          },
        },
        {
          id: "battery-1",
          part: "battery-pack",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 0, y: 0, z: 0.29 },
            orientation: IDENTITY_QUAT,
          },
        },
        {
          id: "spare-battery",
          part: "battery-pack",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SRC,
            position: { x: 0.9, y: 0, z: 0.29 },
            orientation: IDENTITY_QUAT,
          },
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
          break_threshold: { badge: "declared", source: TEST_SRC, value: 500, unit: "N" },
        },
        {
          id: "joint-arm-motor",
          kind: "hinge",
          a: { instance: "arm-left", snap_point: "end-b" },
          b: { instance: "motor-left", snap_point: "mount" },
          axis: { badge: "declared", source: TEST_SRC, x: 0, y: 0, z: 1 },
          limits: {
            lower: { badge: "declared", source: TEST_SRC, value: -1.5, unit: "rad" },
            upper: { badge: "declared", source: TEST_SRC, value: 1.5, unit: "rad" },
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
            source: TEST_SRC,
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
          value: { badge: "declared", source: TEST_SRC, value: 0.4, unit: "m" },
          distribution: { kind: "fixed" },
          confidence: "high",
          editable: !options.lockAssumption,
          binding: { kind: "instance_parameter", instance: "arm-left", parameter: "length" },
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Pure-TS Core Hub linear History & Document protocol harness (Node-only CI safe)
// ---------------------------------------------------------------------------

function snapWorldPos(project: Project, instanceId: string, snapId: string) {
  const inst = (project.design?.instances ?? []).find((i) => i.id === instanceId);
  if (!inst) throw new Error(`missing instance ${instanceId}`);
  const part = (project.design?.parts ?? []).find((p) => p.id === inst.part);
  if (!part) throw new Error(`missing part ${inst.part}`);
  const snap = (part.snap_points ?? []).find((s) => s.id === snapId);
  if (!snap) throw new Error(`missing snap ${snapId}`);
  const params = resolveParameterMap(part, inst.parameters);
  const local = {
    x: evaluateAxisExpr(snap.position.x, params),
    y: evaluateAxisExpr(snap.position.y, params),
    z: evaluateAxisExpr(snap.position.z, params),
  };
  return transformPoint(local, inst.pose.position, normalizeQuat(inst.pose.orientation));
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
        throw new Error(`dangling assumption binding ${assumption.key}`);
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
    case "move_instance": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      const prev = instances[idx]!;
      instances[idx] = { ...prev, pose: cmd.pose };
      const next: Project = { ...project, design: { ...design, instances } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "move_instance", id: cmd.id, pose: prev.pose }] };
    }
    case "remove_instance": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      const removedInst = instances[idx]!;
      instances.splice(idx, 1);

      const removedJoints: Array<{ idx: number; joint: Joint }> = [];
      const keptJoints: Joint[] = [];
      joints.forEach((j, n) => {
        if (j.a.instance === cmd.id || j.b.instance === cmd.id) {
          removedJoints.push({ idx: n, joint: j });
        } else {
          keptJoints.push(j);
        }
      });
      const removedJointIds = new Set(removedJoints.map((x) => x.joint.id));

      const removedActs: Array<{ idx: number; act: Actuator }> = [];
      const keptActs: Actuator[] = [];
      actuators.forEach((a, n) => {
        if (
          a.instance === cmd.id ||
          a.supply === cmd.id ||
          (a.joint != null && removedJointIds.has(a.joint))
        ) {
          removedActs.push({ idx: n, act: a });
        } else {
          keptActs.push(a);
        }
      });
      const removedActIds = new Set(removedActs.map((x) => x.act.id));

      const removedEntries: Array<{ idx: number; entry: ScheduleEntry }> = [];
      const keptEntries: ScheduleEntry[] = [];
      entries.forEach((e, n) => {
        if (e.type === "actuate" && removedActIds.has(e.actuator)) {
          removedEntries.push({ idx: n, entry: e });
        } else {
          keptEntries.push(e);
        }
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
        ...removedEntries.map(
          (x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx }),
        ),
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
      const removedActIds = new Set(removedActs.map((x) => x.act.id));

      const removedEntries: Array<{ idx: number; entry: ScheduleEntry }> = [];
      const keptEntries: ScheduleEntry[] = [];
      entries.forEach((e, n) => {
        if (e.type === "actuate" && removedActIds.has(e.actuator)) {
          removedEntries.push({ idx: n, entry: e });
        } else {
          keptEntries.push(e);
        }
      });

      const next: Project = {
        ...project,
        design: { ...design, joints, actuators: keptActs, schedule: { entries: keptEntries } },
      };
      validateProjectInvariants(next);
      const inverse: EditCommand[] = [
        { type: "add_joint", joint: removedJoint, index: idx },
        ...removedActs.map((x): EditCommand => ({ type: "add_actuator", actuator: x.act, index: x.idx })),
        ...removedEntries.map(
          (x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx }),
        ),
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
      return {
        project: next,
        inverse: [
          { type: "add_actuator", actuator: removedAct, index: idx },
          ...removedEntries.map(
            (x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx }),
          ),
        ],
      };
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
      throw new Error(`unsupported command in test hub: ${cmd.type}`);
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

interface HistoryEntry {
  readonly origin: Origin;
  readonly command: Command;
  readonly inverse: Command;
}

/**
 * In-memory Core Hub simulator attached to a `SharedSceneAdapter` via a deterministic mock socket.
 * Automatically processes outbound `Publish` and `Request` (undo/redo) messages sent by XR
 * and feeds back authoritative `applied` messages so the client's read-only Project stays synced.
 */
class InMemoryCoreHub {
  project: Project;
  revision = 0;
  entries: HistoryEntry[] = [];
  cursor = 0;
  readonly receivedMessages: Array<Publish | Request> = [];
  readonly appliedMessages: Applied[] = [];
  readonly rejectedReasons: string[] = [];

  private readonly adapter: SharedSceneAdapter;

  constructor(initialProject: Project, adapter: SharedSceneAdapter) {
    validateProjectInvariants(initialProject);
    this.project = initialProject;
    this.adapter = adapter;
  }

  get canUndo(): boolean {
    return this.cursor > 0;
  }

  get canRedo(): boolean {
    return this.cursor < this.entries.length;
  }

  handleClientMessage(msg: Publish | Request): Applied | null {
    this.receivedMessages.push(msg);

    if (msg.type === "publish") {
      try {
        const { project: next, inverse } = applyCommandWithInverse(this.project, msg.command);
        const changes = diffProjectChanges(this.project, next);
        this.revision += 1;
        this.entries = [
          ...this.entries.slice(0, this.cursor),
          { origin: msg.origin, command: msg.command, inverse },
        ];
        this.cursor += 1;
        this.project = next;

        const applied: Applied = {
          type: "applied",
          revision: this.revision,
          id: msg.id,
          cause: "publish",
          origin: msg.origin,
          command: msg.command,
          changes,
          verdict: "none",
        };
        this.appliedMessages.push(applied);
        this.adapter.handleServerMessage(applied);
        return applied;
      } catch (err) {
        this.rejectedReasons.push(String(err));
        return null;
      }
    }

    if (msg.action === "undo") {
      const entry = this.entries[this.cursor - 1];
      if (!entry) {
        this.rejectedReasons.push("nothing_to_undo");
        return null;
      }
      const { project: next } = applyCommandWithInverse(this.project, entry.inverse);
      const changes = diffProjectChanges(this.project, next);
      this.revision += 1;
      this.cursor -= 1;
      this.project = next;

      const applied: Applied = {
        type: "applied",
        revision: this.revision,
        id: msg.id,
        cause: "undo",
        origin: msg.origin,
        command: entry.inverse,
        changes,
        verdict: "none",
      };
      this.appliedMessages.push(applied);
      this.adapter.handleServerMessage(applied);
      return applied;
    }

    const entry = this.entries[this.cursor];
    if (!entry) {
      this.rejectedReasons.push("nothing_to_redo");
      return null;
    }
    const { project: next } = applyCommandWithInverse(this.project, entry.command);
    const changes = diffProjectChanges(this.project, next);
    this.revision += 1;
    this.cursor += 1;
    this.project = next;

    const applied: Applied = {
      type: "applied",
      revision: this.revision,
      id: msg.id,
      cause: "redo",
      origin: msg.origin,
      command: entry.command,
      changes,
      verdict: "none",
    };
    this.appliedMessages.push(applied);
    this.adapter.handleServerMessage(applied);
    return applied;
  }
}

class LoopbackCoreSocket implements SharedSceneSocketLike {
  readyState = 1;
  readonly sent: string[] = [];
  private readonly onClientFrame: (raw: string) => void;

  constructor(onClientFrame: (raw: string) => void) {
    this.onClientFrame = onClientFrame;
  }

  send(data: string): void {
    this.sent.push(data);
    this.onClientFrame(data);
  }

  close(): void {
    this.readyState = 3;
  }

  addEventListener(): void {
    // Handled directly by synchronous loopback in tests.
  }
}

function createConnectedHarness(initialProject: Project) {
  let hub: InMemoryCoreHub | null = null;
  const socket = new LoopbackCoreSocket((raw) => {
    const parsed = JSON.parse(raw) as Publish | Request | { type: string };
    if (parsed.type === "publish" || parsed.type === "request") {
      hub?.handleClientMessage(parsed as Publish | Request);
    }
  });

  const sharedScene = new SharedSceneAdapter({
    projectId: "xr-rover",
    initialProject,
    initialRevision: 0,
    createSocket: () => socket,
  });
  sharedScene.connectCoreHub("ws://127.0.0.1:9999", "xr-rover");
  // Feed initial snapshot so document channel is subscribed at revision 0.
  sharedScene.handleServerMessage({
    type: "snapshot",
    project_id: "xr-rover",
    epoch: "ep-1",
    revision: 0,
    verdict: "none",
    project: initialProject,
  });

  hub = new InMemoryCoreHub(initialProject, sharedScene);
  return { sharedScene, hub, socket };
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("XR-02d: XR Delete, Duplicate, and Undo/Redo (Issue #212)", () => {
  it("records V5 default provenance for ergonomic XR action defaults", () => {
    expect(XR_ACTIONS_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(XR_ACTIONS_DEFAULT_PROVENANCE.source.ref.length).toBeGreaterThan(10);
    expect(DEFAULT_XR_DUPLICATE_OFFSET_M).toEqual({ x: 0.25, y: 0, z: 0 });
  });

  it("xr-undo: deletes part with confirmation & dangling-joint cleanup, then undoing restores exact project state", () => {
    const initial = makeRoverFixture();
    const initialSnapshot = structuredClone(initial);
    const { sharedScene, hub } = createConnectedHarness(initial);

    const published: Publish[] = [];
    const requests: Request[] = [];
    const controller = new XRActionsController({
      sharedScene,
      getHistoryAvailability: () => ({ canUndo: hub.canUndo, canRedo: hub.canRedo }),
      onPublish: (msg) => published.push(msg),
      onRequest: (req) => requests.push(req),
    });

    controller.setSelection(["arm-left"]);

    // 1. First delete trigger requests confirmation without mutating or emitting anything.
    const first = controller.triggerWristMenuAction("delete", { timeMs: 1000 });
    expect(first.status).toBe("awaiting_confirmation");
    expect(first.reason).toBe("confirmation_required");
    expect(first.publish).toBeNull();
    expect(first.removedJointIds).toEqual(["joint-chassis-arm", "joint-arm-motor"]);
    expect(first.affectedActuatorIds).toEqual(["drive-left"]);
    expect(first.removedAssumptionKeys).toEqual(["left_arm_length"]);
    expect(published).toHaveLength(0);
    expect(hub.revision).toBe(0);

    // 2. Confirming emits ONE atomic Publish with origin="xr" and ordered cleanup:
    //    remove_assumption -> remove_joint (x2) -> remove_instance.
    const confirmed = controller.confirmPendingDelete({ inputSource: "wrist-menu", timeMs: 1500 });
    expect(confirmed.status).toBe("emitted");
    expect(confirmed.publish).not.toBeNull();
    expect(confirmed.publish?.origin).toBe("xr");
    expect(isXrOriginMessage(confirmed.publish!)).toBe(true);
    expect(confirmed.command?.type).toBe("batch");
    const batch = confirmed.command as CommandBatch;
    expect(batch.commands.map((c) => c.type)).toEqual([
      "remove_assumption",
      "remove_joint",
      "remove_joint",
      "remove_instance",
    ]);

    // Verify Project after delete: arm-left, its two dangling joints, motor actuator, schedule entry, and assumption are gone.
    expect(hub.revision).toBe(1);
    expect(sharedScene.documentState.revision).toBe(1);
    const afterDelete = sharedScene.documentState.project!;
    expect(afterDelete.design?.instances?.map((i) => i.id)).not.toContain("arm-left");
    expect(afterDelete.design?.joints?.map((j) => j.id)).toEqual(["joint-chassis-battery"]);
    expect(afterDelete.design?.actuators).toHaveLength(0);
    expect(afterDelete.design?.schedule?.entries).toHaveLength(0);
    expect(afterDelete.assumptions?.assumptions).toHaveLength(0);

    // 3. Undo via wrist menu emits Request{ action: "undo", origin: "xr" } and restores EXACT initial Project state.
    const undone = controller.triggerWristMenuAction("undo", { timeMs: 2000 });
    expect(undone.status).toBe("emitted");
    expect(undone.request).not.toBeNull();
    expect(undone.request?.type).toBe("request");
    expect(undone.request?.action).toBe("undo");
    expect(undone.request?.origin).toBe("xr");
    expect(isXrOriginMessage(undone.request!)).toBe(true);
    expect(requests).toHaveLength(1);

    expect(hub.revision).toBe(2);
    expect(sharedScene.documentState.revision).toBe(2);
    expect(sharedScene.documentState.project).toEqual(initialSnapshot);
    expect(hub.project).toEqual(initialSnapshot);

    // 4. Redo re-applies the exact delete atomically.
    const redone = controller.triggerWristMenuAction("redo", { timeMs: 2500 });
    expect(redone.status).toBe("emitted");
    expect(redone.request?.action).toBe("redo");
    expect(redone.request?.origin).toBe("xr");
    expect(hub.revision).toBe(3);
    expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
      "arm-left",
    );
    expect(sharedScene.documentState.project?.design?.joints?.map((j) => j.id)).toEqual([
      "joint-chassis-battery",
    ]);
  });

  it("xr-undo: duplicates multi-part selection with deterministic offset/IDs and internal joints, then undoing restores exact state", () => {
    const initial = makeRoverFixture();
    const initialSnapshot = structuredClone(initial);
    const { sharedScene, hub } = createConnectedHarness(initial);

    const controller = new XRActionsController({
      sharedScene,
      getHistoryAvailability: () => ({ canUndo: hub.canUndo, canRedo: hub.canRedo }),
    });

    // Duplicate coupled arm-left + motor-left together.
    controller.setSelection(["arm-left", "motor-left"]);
    const dup1 = controller.triggerWristMenuAction("duplicate", { timeMs: 1000 });
    expect(dup1.status).toBe("emitted");
    expect(dup1.publish?.origin).toBe("xr");
    expect(dup1.createdInstanceIds).toEqual(["arm-left-copy", "motor-left-copy"]);
    expect(dup1.duplicatePlan?.jointIdMap).toEqual({ "joint-arm-motor": "joint-arm-motor-copy" });
    expect(dup1.duplicatePlan?.actuatorIdMap).toEqual({ "drive-left": "drive-left-copy" });

    // Check deterministic +0.25m X offset and V5 provenance on cloned instances.
    const projAfter1 = sharedScene.documentState.project!;
    const origArm = projAfter1.design!.instances!.find((i) => i.id === "arm-left")!;
    const copyArm = projAfter1.design!.instances!.find((i) => i.id === "arm-left-copy")!;
    expect(copyArm.pose.position.x).toBeCloseTo(origArm.pose.position.x + 0.25, 9);
    expect(copyArm.pose.position.y).toBeCloseTo(origArm.pose.position.y, 9);
    expect(copyArm.pose.position.z).toBeCloseTo(origArm.pose.position.z, 9);
    expect(copyArm.pose.badge).toBe("declared");
    expect(copyArm.pose.source.ref).toContain("wrist-menu");

    // Second duplicate of the same selection deterministically allocates `-copy-2` IDs without collision.
    const dup2 = controller.duplicate({ timeMs: 1400, inputSource: "controller-button" });
    expect(dup2.status).toBe("emitted");
    expect(dup2.createdInstanceIds).toEqual(["arm-left-copy-2", "motor-left-copy-2"]);
    expect(sharedScene.documentState.project?.design?.instances).toHaveLength(
      (initial.design?.instances ?? []).length + 4,
    );

    // Two undos revert both duplicates cleanly back to the exact initial project state.
    expect(controller.undo({ timeMs: 1800, inputSource: "controller-button" }).status).toBe(
      "emitted",
    );
    expect(sharedScene.documentState.project?.design?.instances).toHaveLength(
      (initial.design?.instances ?? []).length + 2,
    );

    expect(controller.undo({ timeMs: 2200, inputSource: "controller-button" }).status).toBe(
      "emitted",
    );
    expect(sharedScene.documentState.project).toEqual(initialSnapshot);
    expect(hub.canUndo).toBe(false);
    expect(hub.canRedo).toBe(true);
  });

  it("supports when-destructive and never delete confirmation policies plus cancellation and expiry", () => {
    const initial = makeRoverFixture();
    const { sharedScene, hub } = createConnectedHarness(initial);

    // Policy: when-destructive -> isolated single part deletes immediately; connected part requires confirmation.
    const controller = new XRActionsController({
      sharedScene,
      config: {
        deleteConfirmationPolicy: "when-destructive",
        deleteConfirmationTimeoutMs: 2000,
        actionDebounceMs: 100,
      },
    });

    // Connected part ("arm-left" has 2 joints + 1 assumption) requires confirmation.
    const pendingOutcome = controller.requestDelete({
      instanceIds: ["arm-left"],
      inputSource: "controller-button",
      timeMs: 1000,
    });
    expect(pendingOutcome.status).toBe("awaiting_confirmation");
    expect(controller.currentState.pendingDelete).not.toBeNull();

    // Cancel clears confirmation and emits nothing.
    const cancelled = controller.cancelPendingDelete("controller-button", 1200);
    expect(cancelled.status).toBe("cancelled");
    expect(cancelled.reason).toBe("confirmation_cancelled");
    expect(controller.currentState.pendingDelete).toBeNull();
    expect(hub.revision).toBe(0);

    // Re-request confirmation, then advance past timeout -> expires cleanly without deleting.
    controller.requestDelete({
      instanceIds: ["arm-left"],
      inputSource: "controller-button",
      timeMs: 2000,
    });
    const expiredConfirm = controller.confirmPendingDelete({
      inputSource: "controller-button",
      timeMs: 4500,
    });
    expect(expiredConfirm.status).toBe("cancelled");
    expect(expiredConfirm.reason).toBe("confirmation_expired");
    expect(hub.revision).toBe(0);

    // Isolated part ("spare-battery", 0 joints, 0 actuators, 0 assumptions) deletes immediately under when-destructive.
    const immediate = controller.requestDelete({
      instanceIds: ["spare-battery"],
      inputSource: "controller-button",
      timeMs: 5000,
    });
    expect(immediate.status).toBe("emitted");
    expect(immediate.publish?.origin).toBe("xr");
    expect(immediate.removedJointIds).toEqual([]);
    expect(hub.revision).toBe(1);
    expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
      "spare-battery",
    );
  });

  it("blocks deletion when a non-editable assumption is bound to the target instance", () => {
    const locked = makeRoverFixture({ lockAssumption: true });
    const { sharedScene, hub } = createConnectedHarness(locked);

    const controller = new XRActionsController({
      sharedScene,
      config: { deleteConfirmationPolicy: "never" },
    });

    const outcome = controller.requestDelete({
      instanceIds: ["arm-left"],
      inputSource: "wrist-menu",
      timeMs: 100,
    });
    expect(outcome.status).toBe("blocked");
    expect(outcome.reason).toBe("blocked_non_editable_assumptions");
    expect(outcome.blockedAssumptionKeys).toEqual(["left_arm_length"]);
    expect(outcome.publish).toBeNull();
    expect(hub.revision).toBe(0);
  });

  it("dispatches controller button bindings with rising-edge detection, squeeze chord priority, and double-press delete confirmation", () => {
    const initial = makeRoverFixture();
    const { sharedScene, hub } = createConnectedHarness(initial);
    const controller = new XRActionsController({
      sharedScene,
      config: { actionDebounceMs: 150 },
      getHistoryAvailability: () => ({ canUndo: hub.canUndo, canRedo: hub.canRedo }),
    });

    controller.setSelection(["spare-battery"]);

    // Right A -> duplicate (rising edge)
    const sampleDupDown: XRControllerActionSample = {
      hand: "right",
      buttons: { a: true },
    };
    const out1 = controller.stepControllerButtons(sampleDupDown, { timeMs: 1000 });
    expect(out1).toHaveLength(1);
    expect(out1[0]?.action).toBe("duplicate");
    expect(out1[0]?.status).toBe("emitted");
    expect(out1[0]?.publish?.origin).toBe("xr");
    expect(out1[0]?.createdInstanceIds).toEqual(["spare-battery-copy"]);

    // Holding Right A on next frame does NOT re-trigger.
    expect(controller.stepControllerButtons(sampleDupDown, { timeMs: 1500 })).toHaveLength(0);
    // Release Right A.
    controller.stepControllerButtons({ hand: "right", buttons: { a: false } }, { timeMs: 1600 });

    // Left X (without squeeze) -> undo
    const outUndo = controller.stepControllerButtons(
      { hand: "left", squeezePressed: false, buttons: { x: true } },
      { timeMs: 2000 },
    );
    expect(outUndo).toHaveLength(1);
    expect(outUndo[0]?.action).toBe("undo");
    expect(outUndo[0]?.request?.action).toBe("undo");
    expect(outUndo[0]?.request?.origin).toBe("xr");
    expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
      "spare-battery-copy",
    );

    // Release Left X, then Left Grip + X -> chorded redo (must NOT fire undo).
    controller.stepControllerButtons({ hand: "left", buttons: { x: false } }, { timeMs: 2100 });
    const outRedo = controller.stepControllerButtons(
      { hand: "left", squeezePressed: true, buttons: { x: true } },
      { timeMs: 2400 },
    );
    expect(outRedo).toHaveLength(1);
    expect(outRedo[0]?.action).toBe("redo");
    expect(outRedo[0]?.request?.action).toBe("redo");
    expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).toContain(
      "spare-battery-copy",
    );

    // Right B -> first press requests delete confirmation.
    const outDel1 = controller.stepControllerButtons(
      { hand: "right", buttons: { b: true } },
      { timeMs: 3000 },
    );
    expect(outDel1[0]?.status).toBe("awaiting_confirmation");
    controller.stepControllerButtons({ hand: "right", buttons: { b: false } }, { timeMs: 3050 });

    // Rapid second press within debounce window (< 150ms) is debounced and does not emit yet.
    const outDelFast = controller.stepControllerButtons(
      { hand: "right", buttons: { b: true } },
      { timeMs: 3100 },
    );
    expect(outDelFast[0]?.status).toBe("debounced");
    controller.stepControllerButtons({ hand: "right", buttons: { b: false } }, { timeMs: 3150 });

    // Second press after debounce window confirms delete and emits origin="xr" Publish.
    const outDelConfirm = controller.stepControllerButtons(
      { hand: "right", buttons: { b: true } },
      { timeMs: 3400 },
    );
    expect(outDelConfirm[0]?.status).toBe("emitted");
    expect(outDelConfirm[0]?.publish?.origin).toBe("xr");
    expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
      "spare-battery",
    );
  });

  it("evaluates wrist-menu palm-up visibility and hand-tracking gestures (pinch-wrist & wrist-flick)", () => {
    const initial = makeRoverFixture();
    const { sharedScene, hub } = createConnectedHarness(initial);
    const controller = new XRActionsController({
      sharedScene,
      config: { deleteConfirmationPolicy: "never", actionDebounceMs: 100 },
      getHistoryAvailability: () => ({ canUndo: hub.canUndo, canRedo: hub.canRedo }),
    });
    controller.setSelection(["spare-battery"]);

    const viewerPose = {
      position: { x: 0, y: 1.65, z: 0 },
      orientation: IDENTITY_QUAT,
    };
    const wristPose = {
      position: { x: -0.25, y: 1.25, z: -0.35 },
      orientation: IDENTITY_QUAT,
    };

    // Palm facing away from viewer -> wrist menu hidden.
    const awaySample: XRHandActionSample = {
      hand: "left",
      wristPoseYUp: wristPose,
      palmNormalStageYUp: { x: 0, y: -1, z: 0 },
      activeGestures: [],
    };
    controller.stepHandGestures(awaySample, { viewerPoseYUp: viewerPose, timeMs: 100 });
    expect(controller.currentState.wristMenu.visible).toBe(false);

    // Palm turned up toward viewer -> wrist menu becomes visible and pinch-wrist-duplicate fires.
    const towardSample: XRHandActionSample = {
      hand: "left",
      wristPoseYUp: wristPose,
      palmNormalStageYUp: { x: 0.3, y: 0.75, z: 0.58 },
      activeGestures: ["pinch-wrist-duplicate"],
    };
    const dupOutcomes = controller.stepHandGestures(towardSample, {
      viewerPoseYUp: viewerPose,
      timeMs: 300,
    });
    expect(controller.currentState.wristMenu.visible).toBe(true);
    expect(controller.currentState.wristMenu.palmAlignmentCos).toBeGreaterThan(0.9);
    expect(dupOutcomes).toHaveLength(1);
    expect(dupOutcomes[0]?.action).toBe("duplicate");
    expect(dupOutcomes[0]?.inputSource).toBe("wrist-menu");
    expect(dupOutcomes[0]?.publish?.origin).toBe("xr");

    // Wrist-flick undo fires with inputSource="hand-gesture" and reverts the duplicate.
    const flickOutcomes = controller.stepHandGestures(
      {
        hand: "left",
        wristPoseYUp: wristPose,
        palmNormalStageYUp: { x: 0.3, y: 0.75, z: 0.58 },
        activeGestures: ["wrist-flick-undo"],
      },
      { viewerPoseYUp: viewerPose, timeMs: 600 },
    );
    expect(flickOutcomes).toHaveLength(1);
    expect(flickOutcomes[0]?.action).toBe("undo");
    expect(flickOutcomes[0]?.inputSource).toBe("hand-gesture");
    expect(flickOutcomes[0]?.request?.origin).toBe("xr");
    expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
      "spare-battery-copy",
    );
  });

  it("falls back to XRGrabController active grabbed part and cancels active grab when deleted", () => {
    const initial = makeRoverFixture();
    const { sharedScene } = createConnectedHarness(initial);

    const grab = new XRGrabController({ sharedScene });
    const actions = new XRActionsController({
      sharedScene,
      grabController: grab,
      config: { deleteConfirmationPolicy: "never" },
    });

    // Begin holding spare-battery with the right hand (no explicit selection set on actions).
    const session = grab.beginGrab({
      hand: "right",
      inputKind: "hand-pinch",
      pointerStagePoseYUp: {
        position: { x: 0.9, y: 0.29, z: 0 },
        orientation: IDENTITY_QUAT,
      },
      instanceId: "spare-battery",
      timeMs: 100,
    });
    expect(session?.instanceId).toBe("spare-battery");

    // Duplicate automatically targets the held part.
    const dup = actions.duplicate({ timeMs: 200, inputSource: "wrist-menu" });
    expect(dup.status).toBe("emitted");
    expect(dup.createdInstanceIds).toEqual(["spare-battery-copy"]);

    // Delete automatically targets the held part and cancels the active grab cleanly.
    const del = actions.requestDelete({ timeMs: 500, inputSource: "wrist-menu" });
    expect(del.status).toBe("emitted");
    expect(del.targetInstanceIds).toEqual(["spare-battery"]);
    expect(grab.currentState.activeByHand.right).toBeNull();
    expect(grab.currentState.lastOutcome?.cancelReason).toBe("target_removed");
  });

  it("xr-undo: preserves shared Core Hub history across interleaved XR grab, duplicate, delete, and desktop edits", () => {
    const initial = makeRoverFixture();
    const initialSnapshot = structuredClone(initial);
    const { sharedScene, hub } = createConnectedHarness(initial);

    const grab = new XRGrabController({ sharedScene });
    const actions = new XRActionsController({
      sharedScene,
      grabController: grab,
      config: { deleteConfirmationPolicy: "never" },
      getHistoryAvailability: () => ({ canUndo: hub.canUndo, canRedo: hub.canRedo }),
    });

    // Step 1 (XR Grab): move spare-battery by +0.2 m along XR +X (Kinetra +X).
    grab.beginGrab({
      hand: "right",
      inputKind: "controller-grip",
      pointerStagePoseYUp: { position: { x: 0.9, y: 0.29, z: 0 }, orientation: IDENTITY_QUAT },
      instanceId: "spare-battery",
      timeMs: 100,
    });
    const grabOut = grab.releaseGrab(
      "right",
      { position: { x: 1.1, y: 0.29, z: 0 }, orientation: IDENTITY_QUAT },
      { timeMs: 200 },
    );
    expect(grabOut.status).toBe("committed");
    expect(grabOut.publish?.origin).toBe("xr");
    const afterGrabX = sharedScene.documentState.project!.design!.instances!.find(
      (i) => i.id === "spare-battery",
    )!.pose.position.x;
    expect(afterGrabX).toBeCloseTo(1.1, 6);

    // Step 2 (XR Duplicate): duplicate spare-battery -> spare-battery-copy at x = 1.35.
    actions.setSelection(["spare-battery"]);
    const dupOut = actions.duplicate({ timeMs: 500, inputSource: "wrist-menu" });
    expect(dupOut.status).toBe("emitted");
    const copyX = sharedScene.documentState.project!.design!.instances!.find(
      (i) => i.id === "spare-battery-copy",
    )!.pose.position.x;
    expect(copyX).toBeCloseTo(1.35, 6);

    // Step 3 (XR Delete): delete spare-battery-copy.
    actions.setSelection(["spare-battery-copy"]);
    const delOut = actions.requestDelete({ timeMs: 900, inputSource: "wrist-menu" });
    expect(delOut.status).toBe("emitted");
    expect(sharedScene.documentState.project!.design!.instances!.map((i) => i.id)).not.toContain(
      "spare-battery-copy",
    );

    // Undo Step 3 -> spare-battery-copy returns at x = 1.35.
    actions.undo({ timeMs: 1200, inputSource: "wrist-menu" });
    expect(sharedScene.documentState.project!.design!.instances!.map((i) => i.id)).toContain(
      "spare-battery-copy",
    );

    // Undo Step 2 -> spare-battery-copy removed, spare-battery still at x = 1.1.
    actions.undo({ timeMs: 1500, inputSource: "wrist-menu" });
    expect(sharedScene.documentState.project!.design!.instances!.map((i) => i.id)).not.toContain(
      "spare-battery-copy",
    );
    expect(
      sharedScene.documentState.project!.design!.instances!.find((i) => i.id === "spare-battery")!
        .pose.position.x,
    ).toBeCloseTo(1.1, 6);

    // Undo Step 1 (XR Grab) -> exact initial project state restored!
    actions.undo({ timeMs: 1800, inputSource: "wrist-menu" });
    expect(sharedScene.documentState.project).toEqual(initialSnapshot);
    expect(hub.canUndo).toBe(false);

    // Extra undo when history is empty is cleanly reported as noop (nothing_to_undo) without sending a request.
    const emptyUndo = actions.undo({ timeMs: 2100, inputSource: "wrist-menu" });
    expect(emptyUndo.status).toBe("noop");
    expect(emptyUndo.reason).toBe("nothing_to_undo");
    expect(emptyUndo.request).toBeNull();
  });

  it("pure command & gesture helpers handle untracked inputs, origin tagging, and palm orientation fallback", () => {
    const project = makeRoverFixture();
    const del = buildXrDeletePublish({
      project,
      instanceIds: ["arm-left"],
      commandId: "del-1",
      baseRevision: 4,
    });
    expect(del.publish?.origin).toBe("xr");
    expect(del.publish?.base_revision).toBe(4);

    const dup = buildXrDuplicatePublish({
      project,
      instanceIds: ["spare-battery"],
      commandId: "dup-1",
      baseRevision: 5,
      offsetM: { x: 0, y: 0.5, z: 0 },
    });
    expect(dup.publish?.origin).toBe("xr");
    expect(dup.createdInstances[0]?.pose.position.y).toBeCloseTo(0.5, 9);

    const req = buildXrHistoryRequest({ id: "req-1", action: "undo" });
    expect(req).toEqual({ type: "request", id: "req-1", action: "undo", origin: "xr" });

    // Untracked controller clears pressed state and emits zero edges.
    const untrackedBtn = resolveControllerButtonRisingEdges({
      sample: { hand: "right", tracked: false, buttons: { a: true } },
      previousPressed: new Set(["a"]),
    });
    expect(untrackedBtn.nextPressed.size).toBe(0);
    expect(untrackedBtn.triggered).toHaveLength(0);

    // Untracked hand clears active gestures and emits zero edges.
    const untrackedHand = resolveHandGestureRisingEdges({
      sample: { hand: "left", tracked: false, activeGestures: ["wrist-flick-undo"] },
      previousGestures: new Set(["wrist-flick-undo"]),
    });
    expect(untrackedHand.nextGestures.size).toBe(0);
    expect(untrackedHand.triggered).toHaveLength(0);

    // Identity wrist pose without viewerPose checks world +Y alignment (cos = 1.0 -> visible).
    const vis = evaluateWristMenuVisibility({
      wristPoseYUp: { position: { x: 0, y: 1, z: 0 }, orientation: IDENTITY_QUAT },
    });
    expect(vis.visible).toBe(true);
    expect(vis.palmAlignmentCos).toBeCloseTo(1, 6);
  });

  describe("XRWristActionMenu React component", () => {
    let container: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
      container = document.createElement("div");
      document.body.appendChild(container);
      root = createRoot(container);
    });

    afterEach(() => {
      act(() => {
        root.unmount();
      });
      container.remove();
    });

    it("renders wrist menu actions, walks through delete confirmation, duplicate, and undo/redo", () => {
      const initial = makeRoverFixture();
      const initialSnapshot = structuredClone(initial);
      const { sharedScene, hub } = createConnectedHarness(initial);

      const outcomes: XRActionOutcome[] = [];
      let fakeTime = 1000;
      const controller = new XRActionsController({
        sharedScene,
        getHistoryAvailability: () => ({ canUndo: hub.canUndo, canRedo: hub.canRedo }),
        onOutcome: (o) => outcomes.push(o),
      });
      controller.setSelection(["arm-left"]);

      act(() => {
        root.render(
          createElement(XRWristActionMenu, {
            controller,
            nowMs: () => {
              fakeTime += 500;
              return fakeTime;
            },
          }),
        );
      });

      const menu = container.querySelector('[data-testid="xr-wrist-action-menu"]');
      expect(menu).not.toBeNull();
      expect(menu?.getAttribute("data-pending-delete")).toBe("false");

      // Pin open toggle works.
      const pinBtn = container.querySelector('[data-testid="xr-wrist-menu-pin"]') as HTMLButtonElement;
      act(() => {
        pinBtn.click();
      });
      expect(menu?.getAttribute("data-wrist-visible")).toBe("true");

      // Click delete -> opens confirmation dialog summarizing affected joints/actuators/assumptions.
      const deleteBtn = container.querySelector('[data-testid="xr-action-delete"]') as HTMLButtonElement;
      act(() => {
        deleteBtn.click();
      });
      expect(menu?.getAttribute("data-pending-delete")).toBe("true");
      const summary = container.querySelector('[data-testid="xr-delete-confirmation-summary"]');
      expect(summary?.textContent).toContain("부품 1개");
      expect(summary?.textContent).toContain("결합 2개");

      // Click confirm -> emits delete Publish and closes confirmation dialog.
      const confirmBtn = container.querySelector(
        '[data-testid="xr-delete-confirm-btn"]',
      ) as HTMLButtonElement;
      act(() => {
        confirmBtn.click();
      });
      expect(menu?.getAttribute("data-pending-delete")).toBe("false");
      expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
        "arm-left",
      );

      // Click undo -> emits undo Request and restores initial project exactly.
      const undoBtn = container.querySelector('[data-testid="xr-action-undo"]') as HTMLButtonElement;
      act(() => {
        undoBtn.click();
      });
      expect(sharedScene.documentState.project).toEqual(initialSnapshot);
      expect(outcomes.some((o) => o.action === "undo" && o.request?.origin === "xr")).toBe(true);

      // Click redo -> re-applies delete.
      const redoBtn = container.querySelector('[data-testid="xr-action-redo"]') as HTMLButtonElement;
      act(() => {
        redoBtn.click();
      });
      expect(sharedScene.documentState.project?.design?.instances?.map((i) => i.id)).not.toContain(
        "arm-left",
      );
    });
  });
});
