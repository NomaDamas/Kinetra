import type {
  Actuator,
  Applied,
  Command,
  CommandBatch,
  EditCommand,
  Instance,
  Joint,
  Material,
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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  buildProposalAcceptPlan,
  buildProposalDependencyGraph,
  closeSelectionWithPrerequisites,
  createProposalActionState,
  evaluateAcceptGate,
  getTransitiveDependents,
  getTransitivePrerequisites,
  ProposalActionController,
  proposalActionReducer,
  ProposalActionsPanel,
  toggleItemWithDependencies,
  validateSelectionDependencies,
} from "../src/proposal-actions/index.ts";
import {
  PROPOSAL_EXPLANATION_LABEL,
  type AgentProposal,
  type OutOfCatalogFinding,
} from "../src/proposal/index.ts";
import {
  createInitialDocumentState,
  distance3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  normalizeQuat,
  reduceDocumentServerMessage,
  resolveParameterMap,
  transformPoint,
} from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;
const PLACEMENT_TOL_M = 1e-6;
const SRC = { ref: "Kinetra G-03c deterministic unit test fixture" } as const;
const DECLARED_SRC = {
  ref: "User request in G-03c test fixture",
  declared_by: "test-user",
} as const;

// ---------------------------------------------------------------------------
// Deterministic test fixtures (zero hardcoded gravity literals)
// ---------------------------------------------------------------------------

function makeMaterial(id: string, densityKgPerM3: number, badge: "cite" | "declared" = "cite"): Material {
  const source = badge === "cite" ? { ...SRC, locator: `fixture:${id}` } : DECLARED_SRC;
  return {
    id,
    name: id,
    density: { badge, source, value: densityKgPerM3, unit: "kg/m^3" },
    yield_strength: { badge, source, value: 2.76e8, unit: "Pa" },
    elastic_modulus: { badge, source, value: 6.89e10, unit: "Pa" },
    friction: { badge: "default", source: { ref: "default friction" }, value: 0.5, unit: "1" },
  };
}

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

function makeChassisPart(): PartDef {
  return {
    id: "chassis",
    name: "차체",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "mount-top", kind: "mount", accepts: ["mount", "end"], x: 0, y: 0, z: 0.1 }),
      makeSnapPoint({ id: "mount-front", kind: "mount", accepts: ["mount", "end"], x: 0.25, y: 0, z: 0 }),
      makeSnapPoint({ id: "mount-rear", kind: "mount", accepts: ["mount", "end"], x: -0.25, y: 0, z: 0 }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "deck",
          primitive: {
            kind: "box",
            size_x: { offset: 0.5, terms: [] },
            size_y: { offset: 0.3, terms: [] },
            size_z: { offset: 0.2, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

function makeWheelMotorPart(): PartDef {
  return {
    id: "wheel-motor",
    name: "구동 휠 모듈",
    role: "motor",
    parameters: [
      {
        name: "radius",
        unit: "m",
        default: { badge: "default", source: SRC, value: 0.1, unit: "m" },
        min: { badge: "default", source: SRC, value: 0.04, unit: "m" },
        max: { badge: "default", source: SRC, value: 0.5, unit: "m" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "hub", kind: "end", accepts: ["mount", "end"], x: -0.1, y: 0, z: 0 }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "hub-body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.2, terms: [] },
            size_y: { offset: 0.1, terms: [] },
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

function makeThrusterPart(): PartDef {
  return {
    id: "thruster",
    name: "추력기",
    role: "thruster",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "base", kind: "end", accepts: ["mount", "end"], x: 0, y: 0, z: -0.05 }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "nozzle",
          primitive: {
            kind: "box",
            size_x: { offset: 0.1, terms: [] },
            size_y: { offset: 0.1, terms: [] },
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

function makeBaseProject(): Project {
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [makeMaterial("al6061", 2700, "cite")],
      parts: [makeChassisPart()],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: "al6061",
          pose: {
            badge: "declared",
            source: SRC,
            position: { x: 0, y: 0, z: 0.1 },
            orientation: IDENTITY_QUAT,
          },
        },
      ],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
    assumptions: { assumptions: [] },
  };
}

// ---------------------------------------------------------------------------
// Pure-TS core invariant validator & command applier harness (Node-only CI safe)
// Mirrors `kinetra_core.commands.apply_command` + `DesignSpec`/`Project` invariants.
// ---------------------------------------------------------------------------

function snapWorldPos(project: Project, instanceId: string, snapPointId: string) {
  const inst = (project.design?.instances ?? []).find((i) => i.id === instanceId)!;
  const part = (project.design?.parts ?? []).find((p) => p.id === inst.part)!;
  const snap = (part.snap_points ?? []).find((s) => s.id === snapPointId)!;
  const params = resolveParameterMap(part, inst.parameters);
  const local = {
    x: evaluateAxisExpr(snap.position.x, params),
    y: evaluateAxisExpr(snap.position.y, params),
    z: evaluateAxisExpr(snap.position.z, params),
  };
  return transformPoint(local, inst.pose.position, normalizeQuat(inst.pose.orientation));
}

function validateProjectInvariants(project: Project): void {
  const materials = new Map<string, Material>();
  for (const m of project.design?.materials ?? []) {
    if (!ID_PATTERN_RE.test(m.id)) throw new Error(`invalid material id ${m.id}`);
    if (materials.has(m.id)) throw new Error(`duplicate material id ${m.id}`);
    materials.set(m.id, m);
  }

  const parts = new Map<string, PartDef>();
  for (const p of project.design?.parts ?? []) {
    if (!ID_PATTERN_RE.test(p.id)) throw new Error(`invalid part id ${p.id}`);
    if (parts.has(p.id)) throw new Error(`duplicate part id ${p.id}`);
    parts.set(p.id, p);
  }

  const instances = new Map<string, Instance>();
  for (const inst of project.design?.instances ?? []) {
    if (!ID_PATTERN_RE.test(inst.id)) throw new Error(`invalid instance id ${inst.id}`);
    if (instances.has(inst.id)) throw new Error(`duplicate instance id ${inst.id}`);
    const part = parts.get(inst.part);
    if (!part) throw new Error(`dangling part_def reference ${inst.part} on instance ${inst.id}`);
    if (inst.material != null && !materials.has(inst.material)) {
      throw new Error(`dangling material reference ${inst.material} on instance ${inst.id}`);
    }
    for (const pv of inst.parameters ?? []) {
      const def = (part.parameters ?? []).find((d) => d.name === pv.name);
      if (!def) throw new Error(`unknown parameter ${pv.name} on instance ${inst.id}`);
      if (pv.value < def.min.value || pv.value > def.max.value) {
        throw new Error(`parameter ${pv.name} out of range on ${inst.id}`);
      }
    }
    const q = inst.pose.orientation;
    const norm = Math.hypot(q.x, q.y, q.z, q.w);
    if (!Number.isFinite(norm) || Math.abs(norm - 1) > QUAT_NORM_TOL) {
      throw new Error(`non-unit quaternion on ${inst.id}`);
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
      if (usedSnaps.has(key)) throw new Error(`snap point ${key} used twice`);
      usedSnaps.add(key);
    }
    const posA = snapWorldPos(project, joint.a.instance, joint.a.snap_point);
    const posB = snapWorldPos(project, joint.b.instance, joint.b.snap_point);
    const gap = distance3(posA, posB);
    if (gap > PLACEMENT_TOL_M) {
      throw new Error(`joint ${joint.id}: snap gap ${gap} m exceeds tolerance`);
    }
    joints.set(joint.id, joint);
  }

  const actuators = new Map<string, Actuator>();
  for (const act of project.design?.actuators ?? []) {
    if (!ID_PATTERN_RE.test(act.id)) throw new Error(`invalid actuator id ${act.id}`);
    if (actuators.has(act.id)) throw new Error(`duplicate actuator id ${act.id}`);
    if (!instances.has(act.instance)) throw new Error(`actuator ${act.id}: dangling instance ${act.instance}`);
    if (act.supply != null && !instances.has(act.supply)) {
      throw new Error(`actuator ${act.id}: dangling supply ${act.supply}`);
    }
    if (act.kind === "motor") {
      if (!act.joint || !joints.has(act.joint)) {
        throw new Error(`motor ${act.id}: dangling joint ${act.joint}`);
      }
      const j = joints.get(act.joint)!;
      if (j.kind === "fixed") throw new Error(`motor ${act.id}: cannot drive fixed joint ${j.id}`);
      if (j.a.instance !== act.instance && j.b.instance !== act.instance) {
        throw new Error(`motor ${act.id}: instance ${act.instance} not at joint ${j.id} end`);
      }
    }
    actuators.set(act.id, act);
  }

  const entryIds = new Set<string>();
  const intervalsByActuator = new Map<string, Array<{ start: number; end: number }>>();
  for (const entry of project.design?.schedule?.entries ?? []) {
    if (entryIds.has(entry.id)) throw new Error(`duplicate schedule entry ${entry.id}`);
    entryIds.add(entry.id);
    if (entry.type === "actuate") {
      if (!actuators.has(entry.actuator)) {
        throw new Error(`schedule entry ${entry.id}: dangling actuator ${entry.actuator}`);
      }
      const list = intervalsByActuator.get(entry.actuator) ?? [];
      for (const prev of list) {
        if (prev.start < entry.end && entry.start < prev.end) {
          throw new Error(`overlapping schedule entries on actuator ${entry.actuator}`);
        }
      }
      list.push({ start: entry.start, end: entry.end });
      intervalsByActuator.set(entry.actuator, list);
    } else if (!instances.has(entry.separator)) {
      throw new Error(`separate entry ${entry.id}: dangling separator ${entry.separator}`);
    }
  }

  for (const prop of project.world.terrain_props ?? []) {
    if (prop.material != null && !materials.has(prop.material)) {
      throw new Error(`prop ${prop.id}: dangling material ${prop.material}`);
    }
  }

  const boundKeys = new Set<string>();
  for (const assumption of project.assumptions?.assumptions ?? []) {
    const b = assumption.binding;
    if (!b) continue;
    let ident: string;
    if (b.kind === "instance_parameter") {
      if (!instances.has(b.instance)) {
        throw new Error(`assumption ${assumption.key}: dangling instance ${b.instance}`);
      }
      ident = `instance_parameter:${b.instance}:${b.parameter}`;
    } else if (b.kind === "material_property") {
      if (!materials.has(b.material)) {
        throw new Error(`assumption ${assumption.key}: dangling material ${b.material}`);
      }
      ident = `material_property:${b.material}:${b.property}`;
    } else {
      if (!parts.has(b.part)) {
        throw new Error(`assumption ${assumption.key}: dangling part ${b.part}`);
      }
      ident = `part_spec:${b.part}:${b.spec}`;
    }
    if (boundKeys.has(ident)) {
      throw new Error(`duplicate assumption binding ${ident}`);
    }
    boundKeys.add(ident);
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
  const materials = [...(design.materials ?? [])];
  const parts = [...(design.parts ?? [])];
  const instances = [...(design.instances ?? [])];
  const joints = [...(design.joints ?? [])];
  const actuators = [...(design.actuators ?? [])];
  const entries: ScheduleEntry[] = [...(design.schedule?.entries ?? [])];
  const assumptions = [...(project.assumptions?.assumptions ?? [])];
  const terrainProps = [...(project.world.terrain_props ?? [])];

  switch (cmd.type) {
    case "add_part_def": {
      const at = cmd.index ?? parts.length;
      parts.splice(at, 0, cmd.part);
      const next: Project = { ...project, design: { ...design, parts } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_part_def", id: cmd.part.id }] };
    }
    case "remove_part_def": {
      const idx = parts.findIndex((p) => p.id === cmd.id);
      if (idx < 0) throw new Error(`unknown part ${cmd.id}`);
      if (instances.some((i) => i.part === cmd.id) && !cmd.unlink) {
        throw new Error(`part ${cmd.id} in use`);
      }
      const removed = parts[idx]!;
      parts.splice(idx, 1);
      const next: Project = { ...project, design: { ...design, parts } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "add_part_def", part: removed, index: idx }] };
    }
    case "add_material_def": {
      const at = cmd.index ?? materials.length;
      materials.splice(at, 0, cmd.material);
      const next: Project = { ...project, design: { ...design, materials } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "remove_material_def", id: cmd.material.id }] };
    }
    case "remove_material_def": {
      const idx = materials.findIndex((m) => m.id === cmd.id);
      if (idx < 0) throw new Error(`unknown material ${cmd.id}`);
      if (
        (instances.some((i) => i.material === cmd.id) ||
          terrainProps.some((p) => p.material === cmd.id)) &&
        !cmd.unlink
      ) {
        throw new Error(`material ${cmd.id} in use`);
      }
      const removed = materials[idx]!;
      materials.splice(idx, 1);
      const next: Project = { ...project, design: { ...design, materials } };
      validateProjectInvariants(next);
      return {
        project: next,
        inverse: [{ type: "add_material_def", material: removed, index: idx }],
      };
    }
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
      const remJoints: Array<{ idx: number; joint: Joint }> = [];
      const keptJoints: Joint[] = [];
      joints.forEach((j, n) => {
        if (j.a.instance === cmd.id || j.b.instance === cmd.id) remJoints.push({ idx: n, joint: j });
        else keptJoints.push(j);
      });
      const remJointIds = new Set(remJoints.map((x) => x.joint.id));
      const remActs: Array<{ idx: number; act: Actuator }> = [];
      const keptActs: Actuator[] = [];
      actuators.forEach((a, n) => {
        if (a.instance === cmd.id || a.supply === cmd.id || (a.joint != null && remJointIds.has(a.joint))) {
          remActs.push({ idx: n, act: a });
        } else {
          keptActs.push(a);
        }
      });
      const remActIds = new Set(remActs.map((x) => x.act.id));
      const remEntries: Array<{ idx: number; entry: ScheduleEntry }> = [];
      const keptEntries: ScheduleEntry[] = [];
      entries.forEach((e, n) => {
        if (
          (e.type === "actuate" && remActIds.has(e.actuator)) ||
          (e.type === "separate" && e.separator === cmd.id)
        ) {
          remEntries.push({ idx: n, entry: e });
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
      return {
        project: next,
        inverse: [
          { type: "add_instance", instance: removedInst, index: idx },
          ...remJoints.map((x): EditCommand => ({ type: "add_joint", joint: x.joint, index: x.idx })),
          ...remActs.map((x): EditCommand => ({ type: "add_actuator", actuator: x.act, index: x.idx })),
          ...remEntries.map(
            (x): EditCommand => ({ type: "add_control_entry", entry: x.entry, index: x.idx }),
          ),
        ],
      };
    }
    case "move_instance": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      const prevPose = instances[idx]!.pose;
      instances[idx] = { ...instances[idx]!, pose: cmd.pose };
      const next: Project = { ...project, design: { ...design, instances } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "move_instance", id: cmd.id, pose: prevPose }] };
    }
    case "set_parameter": {
      const idx = instances.findIndex((i) => i.id === cmd.instance);
      if (idx < 0) throw new Error(`unknown instance ${cmd.instance}`);
      const inst = instances[idx]!;
      const params = [...(inst.parameters ?? [])];
      const existingIdx = params.findIndex((p) => p.name === cmd.parameter.name);
      let inv: EditCommand;
      if (existingIdx >= 0) {
        inv = { type: "set_parameter", instance: cmd.instance, parameter: params[existingIdx]! };
        params[existingIdx] = cmd.parameter;
      } else {
        inv = { type: "clear_parameter", instance: cmd.instance, name: cmd.parameter.name };
        params.splice(cmd.index ?? params.length, 0, cmd.parameter);
      }
      instances[idx] = { ...inst, parameters: params };
      const next: Project = { ...project, design: { ...design, instances } };
      validateProjectInvariants(next);
      return { project: next, inverse: [inv] };
    }
    case "clear_parameter": {
      const idx = instances.findIndex((i) => i.id === cmd.instance);
      if (idx < 0) throw new Error(`unknown instance ${cmd.instance}`);
      const inst = instances[idx]!;
      const params = [...(inst.parameters ?? [])];
      const pIdx = params.findIndex((p) => p.name === cmd.name);
      if (pIdx < 0) throw new Error(`unknown parameter ${cmd.name}`);
      const removed = params[pIdx]!;
      params.splice(pIdx, 1);
      instances[idx] = { ...inst, parameters: params };
      const next: Project = { ...project, design: { ...design, instances } };
      validateProjectInvariants(next);
      return {
        project: next,
        inverse: [{ type: "set_parameter", instance: cmd.instance, parameter: removed, index: pIdx }],
      };
    }
    case "set_instance_material": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      const prevMat = instances[idx]!.material ?? null;
      instances[idx] = { ...instances[idx]!, material: cmd.material };
      const next: Project = { ...project, design: { ...design, instances } };
      validateProjectInvariants(next);
      return {
        project: next,
        inverse: [{ type: "set_instance_material", id: cmd.id, material: prevMat }],
      };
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
      const removed = joints[idx]!;
      joints.splice(idx, 1);
      const next: Project = { ...project, design: { ...design, joints } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "add_joint", joint: removed, index: idx }] };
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
      const removed = actuators[idx]!;
      actuators.splice(idx, 1);
      const next: Project = { ...project, design: { ...design, actuators } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "add_actuator", actuator: removed, index: idx }] };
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
      if (idx < 0) throw new Error(`unknown schedule entry ${cmd.id}`);
      const removed = entries[idx]!;
      entries.splice(idx, 1);
      const next: Project = { ...project, design: { ...design, schedule: { entries } } };
      validateProjectInvariants(next);
      return {
        project: next,
        inverse: [{ type: "add_control_entry", entry: removed, index: idx }],
      };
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
      assumptions.splice(idx, 1);
      const next: Project = { ...project, assumptions: { assumptions } };
      validateProjectInvariants(next);
      return {
        project: next,
        inverse: [{ type: "add_assumption", assumption: removed, index: idx }],
      };
    }
    case "select_planet": {
      const prevPlanet = project.world.planet;
      const next: Project = { ...project, world: { ...project.world, planet: cmd.planet } };
      validateProjectInvariants(next);
      return { project: next, inverse: [{ type: "select_planet", planet: prevPlanet }] };
    }
    default:
      throw new Error(`unhandled test harness command: ${cmd.type}`);
  }
}

function applyCommand(
  project: Project,
  command: Command,
): { readonly project: Project; readonly inverse: Command } {
  if (command.type !== "batch") {
    const res = applySingleEdit(project, command);
    const inv: Command =
      res.inverse.length === 1 ? res.inverse[0]! : { type: "batch", commands: [...res.inverse] };
    return { project: res.project, inverse: inv };
  }
  let curr = project;
  let invEdits: EditCommand[] = [];
  for (const edit of command.commands) {
    const res = applySingleEdit(curr, edit);
    curr = res.project;
    invEdits = [...res.inverse, ...invEdits];
  }
  const inverse: Command =
    invEdits.length === 1 ? invEdits[0]! : { type: "batch", commands: invEdits };
  return { project: curr, inverse };
}

class LocalProtocolDocumentHarness {
  private project: Project;
  private revision = 0;
  private readonly undoStack: Array<{ readonly command: Command; readonly inverse: Command }> = [];

  constructor(initial: Project) {
    this.project = structuredClone(initial);
    validateProjectInvariants(this.project);
  }

  get currentProject(): Project {
    return this.project;
  }

  get currentRevision(): number {
    return this.revision;
  }

  get historyDepth(): number {
    return this.undoStack.length;
  }

  handlePublish(msg: Publish): { readonly ok: boolean; readonly applied: Applied | null; readonly error?: string } {
    try {
      const { project: next, inverse } = applyCommand(this.project, msg.command);
      this.revision += 1;
      const changes: ProjectChanges = {
        materials: next.design?.materials ?? null,
        parts: next.design?.parts ?? null,
        instances: next.design?.instances ?? null,
        joints: next.design?.joints ?? null,
        actuators: next.design?.actuators ?? null,
        schedule: next.design?.schedule ?? null,
        world: next.world,
        assumptions: next.assumptions ?? null,
      };
      this.project = next;
      this.undoStack.push({ command: msg.command, inverse });
      const applied: Applied = {
        type: "applied",
        revision: this.revision,
        id: msg.id,
        cause: "publish",
        origin: msg.origin,
        command: msg.command,
        changes,
        verdict: "invalid",
      };
      return { ok: true, applied };
    } catch (err) {
      return { ok: false, applied: null, error: String(err) };
    }
  }

  handleUndo(req: Request): { readonly ok: boolean; readonly applied: Applied | null } {
    if (req.action !== "undo" || this.undoStack.length === 0) {
      return { ok: false, applied: null };
    }
    const entry = this.undoStack.pop()!;
    const { project: next } = applyCommand(this.project, entry.inverse);
    this.revision += 1;
    this.project = next;
    const applied: Applied = {
      type: "applied",
      revision: this.revision,
      id: req.id,
      cause: "undo",
      origin: req.origin,
      command: entry.inverse,
      changes: {
        materials: next.design?.materials ?? null,
        parts: next.design?.parts ?? null,
        instances: next.design?.instances ?? null,
        joints: next.design?.joints ?? null,
        actuators: next.design?.actuators ?? null,
        schedule: next.design?.schedule ?? null,
        world: next.world,
        assumptions: next.assumptions ?? null,
      },
      verdict: "invalid",
    };
    return { ok: true, applied };
  }
}

/**
 * Build a multi-branch agent proposal containing:
 * Chain A (causal chain):
 *   item-1: add_part_def("wheel-motor")
 *   item-2: add_material_def("steel")
 *   item-3: add_instance("wheel-1", part="wheel-motor", material="steel")
 *   item-4: add_joint("j-wheel-1", hinge chassis-1/mount-front <-> wheel-1/hub)
 *   item-5: add_actuator("motor-1", motor on wheel-1 driving j-wheel-1)
 *   item-6: add_control_entry("sched-1", actuate motor-1 [0, 3])
 * Chain B (independent branch with optional out-of-catalog finding):
 *   item-7: add_part_def("thruster")
 *   item-8: add_instance("thruster-1", part="thruster", material="al6061") [+ optional OOC]
 *   item-9: add_joint("j-thruster-1", fixed chassis-1/mount-top <-> thruster-1/base)
 * Independent item C:
 *   item-10: select_planet("mars")
 */
function makeMultiChainProposal(options: { readonly withOoc?: boolean } = {}): AgentProposal {
  const baseProject = makeBaseProject();
  const wheelPart = makeWheelMotorPart();
  const thrusterPart = makeThrusterPart();
  const steelMat = makeMaterial("steel", 7850, "declared");

  const wheelInst: Instance = {
    id: "wheel-1",
    part: "wheel-motor",
    material: "steel",
    parameters: [],
    pose: {
      badge: "sim",
      source: { ref: "closed-form snap pose chassis-1/mount-front <-> wheel-1/hub" },
      // chassis-1 at (0,0,0.1), mount-front at (0.25,0,0) -> world (0.25,0,0.1)
      // wheel-1 hub at (-0.1,0,0) -> wheel-1 position = (0.35, 0, 0.1)
      position: { x: 0.35, y: 0, z: 0.1 },
      orientation: IDENTITY_QUAT,
    },
  };

  const wheelJoint: Joint = {
    id: "j-wheel-1",
    kind: "hinge",
    a: { instance: "chassis-1", snap_point: "mount-front" },
    b: { instance: "wheel-1", snap_point: "hub" },
    axis: { badge: "declared", source: SRC, x: 0, y: 1, z: 0 },
    limits: null,
    break_threshold: null,
  };

  const wheelActuator: Actuator = {
    id: "motor-1",
    kind: "motor",
    instance: "wheel-1",
    joint: "j-wheel-1",
    supply: null,
  };

  const schedEntry: ScheduleEntry = {
    type: "actuate",
    id: "sched-1",
    badge: "declared",
    source: DECLARED_SRC,
    actuator: "motor-1",
    start: 0,
    end: 3,
    command: 0.8,
  };

  const thrusterInst: Instance = {
    id: "thruster-1",
    part: "thruster",
    material: "al6061",
    parameters: [],
    pose: {
      badge: "sim",
      source: { ref: "closed-form snap pose chassis-1/mount-top <-> thruster-1/base" },
      // chassis-1 mount-top at world (0,0,0.2); thruster base at local (0,0,-0.05) -> (0,0,0.25)
      position: { x: 0, y: 0, z: 0.25 },
      orientation: IDENTITY_QUAT,
    },
  };

  const thrusterJoint: Joint = {
    id: "j-thruster-1",
    kind: "fixed",
    a: { instance: "chassis-1", snap_point: "mount-top" },
    b: { instance: "thruster-1", snap_point: "base" },
    axis: null,
    limits: null,
    break_threshold: null,
  };

  const edits: EditCommand[] = [
    { type: "add_part_def", part: wheelPart },
    { type: "add_material_def", material: steelMat },
    { type: "add_instance", instance: wheelInst },
    { type: "add_joint", joint: wheelJoint },
    { type: "add_actuator", actuator: wheelActuator },
    { type: "add_control_entry", entry: schedEntry },
    { type: "add_part_def", part: thrusterPart },
    { type: "add_instance", instance: thrusterInst },
    { type: "add_joint", joint: thrusterJoint },
    { type: "select_planet", planet: "mars" },
  ];

  const batch: CommandBatch = { type: "batch", commands: edits };
  const { project: previewProject } = applyCommand(baseProject, batch);

  const ooc: OutOfCatalogFinding[] = options.withOoc
    ? [
        {
          id: "ooc-thruster-8kn",
          kind: "thrust",
          instance: "thruster-1",
          definition: "thruster",
          definition_hash: "deadbeef",
          field: "rated_thrust",
          label: "카탈로그 밖 · 사용자 선언",
          message: "추력기 정격 추력이 카탈로그 범위를 벗어났습니다",
        },
      ]
    : [];

  return {
    id: "prop-chain",
    title: "구동 휠 + 상단 추력기 + 화성 전환",
    request: "앞쪽 구동 휠과 상단 추력기를 달고 화성으로 전환해 줘",
    baseRevision: 0,
    baseProject,
    previewProject,
    command: batch,
    calls: [
      { tool: "add_part_def", summary: "구동 휠 정의 추가", command: edits[0]! },
      { tool: "add_material_def", summary: "강철 재질 정의 추가", command: edits[1]! },
      { tool: "add_instance", summary: "구동 휠 인스턴스 배치", command: edits[2]! },
      { tool: "add_joint", summary: "구동 휠 힌지 결합", command: edits[3]! },
      { tool: "add_actuator", summary: "구동 휠 모터 추가", command: edits[4]! },
      { tool: "add_control_entry", summary: "모터 0~3초 구동 스케줄", command: edits[5]! },
      { tool: "add_part_def", summary: "추력기 정의 추가", command: edits[6]! },
      { tool: "add_instance", summary: "상단 추력기 배치", command: edits[7]!, out_of_catalog: ooc },
      { tool: "add_joint", summary: "상단 추력기 고정 결합", command: edits[8]! },
      { tool: "select_planet", summary: "행성을 화성으로 전환", command: edits[9]! },
    ],
    explanation: {
      by: "agent",
      is_verdict: false,
      label: PROPOSAL_EXPLANATION_LABEL,
      text: "앞쪽 구동 휠과 모터 스케줄, 상단 추력기를 추가하고 화성으로 전환하는 변경안입니다.",
    },
  };
}

// ---------------------------------------------------------------------------
// Tests (note: describe/it names include `accept` so `vitest -- accept` runs them)
// ---------------------------------------------------------------------------

describe("G-03c proposal accept, dependency-safe partial accept, reject, and single-step undo", () => {
  it("full accept emits one atomic CommandBatch Publish and single-step undo restores base project exactly", () => {
    const proposal = makeMultiChainProposal();
    const baseSnapshotJson = JSON.stringify(proposal.baseProject);
    const harness = new LocalProtocolDocumentHarness(proposal.baseProject);
    const published: Publish[] = [];
    const undone: Request[] = [];

    const controller = new ProposalActionController(proposal, {
      onPublish: (msg) => published.push(msg),
      onUndo: (req) => undone.push(req),
    });

    // No auto-accept on creation
    expect(controller.state.status).toBe("pending");
    expect(controller.state.emittedPublish).toBeNull();
    expect(published).toHaveLength(0);

    // Explicit full accept -> single atomic CommandBatch Publish
    const acceptRes = controller.acceptAll();
    expect(acceptRes.ok).toBe(true);
    expect(acceptRes.state.status).toBe("accepted_all");
    expect(acceptRes.publish).not.toBeNull();
    expect(acceptRes.publish!.type).toBe("publish");
    expect(acceptRes.publish!.origin).toBe("agent");
    expect(acceptRes.publish!.command.type).toBe("batch");
    if (acceptRes.publish!.command.type === "batch") {
      expect(acceptRes.publish!.command.commands).toHaveLength(10);
    }
    expect(published).toHaveLength(1);

    // Original proposal.baseProject was never mutated (D1)
    expect(JSON.stringify(proposal.baseProject)).toBe(baseSnapshotJson);

    // Apply via document harness -> valid project, 1 history entry
    const step = harness.handlePublish(acceptRes.publish!);
    expect(step.ok).toBe(true);
    expect(harness.historyDepth).toBe(1);
    expect(harness.currentRevision).toBe(1);
    expect(harness.currentProject.world.planet).toBe("mars");
    expect(harness.currentProject.design?.instances?.map((i) => i.id)).toEqual([
      "chassis-1",
      "wheel-1",
      "thruster-1",
    ]);

    // Single-step undo reverses the entire accepted batch in one request
    const undoRes = controller.undo();
    expect(undoRes.ok).toBe(true);
    expect(undoRes.state.status).toBe("undone");
    expect(undoRes.request).not.toBeNull();
    expect(undoRes.request!.action).toBe("undo");
    expect(undone).toHaveLength(1);

    const undoStep = harness.handleUndo(undoRes.request!);
    expect(undoStep.ok).toBe(true);
    expect(harness.historyDepth).toBe(0);
    expect(harness.currentRevision).toBe(2);
    expect(JSON.stringify(harness.currentProject)).toBe(baseSnapshotJson);
  });

  it("analyzes causal dependency chains (part_def & material_def -> instance -> joint -> actuator -> schedule)", () => {
    const proposal = makeMultiChainProposal();
    const graph = buildProposalDependencyGraph(proposal);

    expect(graph.items).toHaveLength(10);
    // wheel-1 (item-3) requires wheel-motor part_def (item-1) and steel material_def (item-2)
    expect(graph.prerequisites["item-3"]).toEqual(["item-1", "item-2"]);
    // j-wheel-1 (item-4) requires wheel-1 (item-3)
    expect(graph.prerequisites["item-4"]).toEqual(["item-3"]);
    // motor-1 (item-5) requires wheel-1 (item-3) and j-wheel-1 (item-4)
    expect(graph.prerequisites["item-5"]).toEqual(["item-3", "item-4"]);
    // sched-1 (item-6) requires motor-1 (item-5)
    expect(graph.prerequisites["item-6"]).toEqual(["item-5"]);

    // Transitive prerequisites of sched-1 pull in the entire wheel chain
    expect(getTransitivePrerequisites(graph, "item-6")).toEqual([
      "item-1",
      "item-2",
      "item-3",
      "item-4",
      "item-5",
    ]);
    // Transitive dependents of wheel-motor part_def cover wheel-1, j-wheel-1, motor-1, sched-1
    expect(getTransitiveDependents(graph, "item-1")).toEqual([
      "item-3",
      "item-4",
      "item-5",
      "item-6",
    ]);

    // Independent thruster chain (item-7 -> item-8 -> item-9) has zero overlap with wheel chain
    expect(getTransitivePrerequisites(graph, "item-9")).toEqual(["item-7", "item-8"]);
    // Planet change (item-10) is completely independent
    expect(graph.prerequisites["item-10"]).toEqual([]);
    expect(graph.dependents["item-10"]).toEqual([]);
  });

  it("partial accept toggling enforces causal closure (enabling pulls prerequisites, disabling cascades dependents) and yields a valid project", () => {
    const proposal = makeMultiChainProposal();
    const graph = buildProposalDependencyGraph(proposal);

    // Start empty and enable only item-6 (schedule entry) -> auto-enables items 1..5
    const enableSched = toggleItemWithDependencies(graph, [], "item-6", true);
    expect(enableSched.selectedItemIds).toEqual([
      "item-1",
      "item-2",
      "item-3",
      "item-4",
      "item-5",
      "item-6",
    ]);
    expect(enableSched.autoAffectedIds).toEqual([
      "item-1",
      "item-2",
      "item-3",
      "item-4",
      "item-5",
    ]);

    // Disable item-4 (joint) -> auto-disables item-5 (motor) and item-6 (schedule), leaving part_def + material_def + instance
    const disableJoint = toggleItemWithDependencies(graph, enableSched.selectedItemIds, "item-4", false);
    expect(disableJoint.selectedItemIds).toEqual(["item-1", "item-2", "item-3"]);
    expect(disableJoint.autoAffectedIds).toEqual(["item-5", "item-6"]);

    // Disable item-1 (part_def) -> auto-disables item-3 (instance), leaving only steel material_def (item-2)
    const disablePartDef = toggleItemWithDependencies(graph, disableJoint.selectedItemIds, "item-1", false);
    expect(disablePartDef.selectedItemIds).toEqual(["item-2"]);
    expect(disablePartDef.autoAffectedIds).toEqual(["item-3"]);

    // Now test EVERY dependency-closed subset produced by choosing any single card (or pair)
    // and verify the resulting partial accept CommandBatch validates cleanly against baseProject!
    const testSubsets: readonly (readonly string[])[] = [
      ["item-3"], // wheel instance only (auto-includes part_def + material_def)
      ["item-4"], // wheel + hinge joint
      ["item-5"], // wheel + hinge joint + motor
      ["item-6"], // full wheel chain with schedule
      ["item-9"], // thruster chain only (skips wheel chain & planet)
      ["item-10"], // planet switch only
      ["item-4", "item-10"], // wheel+joint + mars, without motor/schedule/thruster
      ["item-8", "item-10"], // thruster instance without joint + mars
    ];

    for (const requested of testSubsets) {
      const closed = closeSelectionWithPrerequisites(graph, requested);
      expect(validateSelectionDependencies(graph, closed).valid).toBe(true);

      const plan = buildProposalAcceptPlan({
        graph,
        selectedItemIds: closed,
        baseRevision: 0,
        commandId: `partial-${requested.join("-")}`,
        forceBatch: true,
      });
      expect(plan.mode).toBe("partial");
      expect(plan.publish).not.toBeNull();

      const harness = new LocalProtocolDocumentHarness(proposal.baseProject);
      const res = harness.handlePublish(plan.publish!);
      expect(res.ok, `partial subset [${closed.join(",")}] failed: ${res.error}`).toBe(true);

      // Single-step undo on partial accept restores baseProject identically
      const undoStep = harness.handleUndo({
        type: "request",
        id: `undo-${requested.join("-")}`,
        action: "undo",
        origin: "mouse",
      });
      expect(undoStep.ok).toBe(true);
      expect(JSON.stringify(harness.currentProject)).toBe(JSON.stringify(proposal.baseProject));
    }
  });

  it("refuses building a partial accept batch if a caller bypasses toggling and omits a causal prerequisite", () => {
    const proposal = makeMultiChainProposal();
    const graph = buildProposalDependencyGraph(proposal);

    // Selecting joint (item-4) without wheel instance (item-3) is invalid
    const check = validateSelectionDependencies(graph, ["item-1", "item-2", "item-4"]);
    expect(check.valid).toBe(false);
    expect(check.missingPrerequisites.some((e) => e.prerequisiteId === "item-3" && e.dependentId === "item-4")).toBe(
      true,
    );

    expect(() =>
      buildProposalAcceptPlan({
        graph,
        selectedItemIds: ["item-4"],
        baseRevision: 0,
        commandId: "bad-partial",
      }),
    ).toThrow(/requires prerequisite/);
  });

  it("reject transitions cleanly with zero wire commands and zero project mutation", () => {
    const proposal = makeMultiChainProposal();
    const baseBefore = JSON.stringify(proposal.baseProject);
    const previewBefore = JSON.stringify(proposal.previewProject);
    const onPublish = vi.fn();
    const onReject = vi.fn();

    const controller = new ProposalActionController(proposal, {
      onPublish,
      onReject,
    });

    const rejected = controller.reject();
    expect(rejected.status).toBe("rejected");
    expect(rejected.emittedPublish).toBeNull();
    expect(rejected.emittedUndo).toBeNull();
    expect(onPublish).not.toHaveBeenCalled();
    expect(onReject).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(proposal.baseProject)).toBe(baseBefore);
    expect(JSON.stringify(proposal.previewProject)).toBe(previewBefore);

    // Calling accept or undo after reject is a no-op
    const blockedAccept = controller.acceptAll();
    expect(blockedAccept.ok).toBe(false);
    expect(blockedAccept.publish).toBeNull();
    expect(controller.undo().ok).toBe(false);
    expect(onPublish).not.toHaveBeenCalled();

    // Reopening returns to pending without emitting anything
    const reopened = controller.reopen();
    expect(reopened.status).toBe("pending");
    expect(reopened.emittedPublish).toBeNull();
  });

  it("partial accept skips unconfirmed out-of-catalog findings when their card is deselected, and gates when selected", () => {
    const proposal = makeMultiChainProposal({ withOoc: true });
    const controller = new ProposalActionController(proposal);

    // Full accept is blocked until the out-of-catalog thruster finding is confirmed
    const blockedAll = controller.acceptAll();
    expect(blockedAll.ok).toBe(false);
    expect(blockedAll.gate.unconfirmedOutOfCatalog).toHaveLength(1);
    expect(blockedAll.gate.unconfirmedOutOfCatalog[0]!.id).toBe("ooc-thruster-8kn");

    // Deselect thruster-1 (item-8 -> cascades j-thruster-1 item-9): partial accept of remaining items is ALLOWED!
    controller.toggleItem("item-8", false);
    expect(controller.state.selectedItemIds).not.toContain("item-8");
    expect(controller.state.selectedItemIds).not.toContain("item-9");

    const partialRes = controller.acceptPartial();
    expect(partialRes.ok).toBe(true);
    expect(partialRes.state.status).toBe("accepted_partial");
    expect(partialRes.plan!.outOfCatalog).toHaveLength(0);

    // Apply partial batch to harness -> valid project without thruster-1
    const harness = new LocalProtocolDocumentHarness(proposal.baseProject);
    const step = harness.handlePublish(partialRes.publish!);
    expect(step.ok).toBe(true);
    expect(harness.currentProject.design?.instances?.map((i) => i.id)).toEqual([
      "chassis-1",
      "wheel-1",
    ]);
  });

  it("enforces bound-assumption cleanup before remove_instance and gates removal confirmation only when removal is selected", () => {
    const base = makeBaseProject();
    const wheelPart = makeWheelMotorPart();
    const baseWithWheel: Project = {
      ...base,
      design: {
        ...base.design!,
        parts: [...base.design!.parts!, wheelPart],
        instances: [
          ...base.design!.instances!,
          {
            id: "wheel-old",
            part: "wheel-motor",
            material: "al6061",
            parameters: [
              { name: "radius", badge: "declared", source: DECLARED_SRC, value: 0.12, unit: "m" },
            ],
            pose: {
              badge: "declared",
              source: SRC,
              position: { x: 0.35, y: 0, z: 0.1 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
      },
      assumptions: {
        assumptions: [
          {
            key: "old_wheel_radius",
            label: "Old wheel radius",
            value: { badge: "declared", source: DECLARED_SRC, value: 0.12, unit: "m" },
            distribution: { kind: "fixed" },
            confidence: "high",
            editable: true,
            binding: { kind: "instance_parameter", instance: "wheel-old", parameter: "radius" },
          },
        ],
      },
    };

    const edits: EditCommand[] = [
      { type: "remove_assumption", key: "old_wheel_radius" },
      { type: "remove_instance", id: "wheel-old" },
      { type: "remove_part_def", id: "wheel-motor" },
      { type: "select_planet", planet: "moon" },
    ];
    const batch: CommandBatch = { type: "batch", commands: edits };
    const { project: previewProject } = applyCommand(baseWithWheel, batch);

    const proposal: AgentProposal = {
      id: "prop-cleanup",
      title: "구형 휠 제거 및 달 전환",
      request: "구형 휠을 지우고 달로 전환해 줘",
      baseRevision: 3,
      baseProject: baseWithWheel,
      previewProject,
      command: batch,
      calls: [], // exercises flat CommandBatch decomposition fallback
    };

    const graph = buildProposalDependencyGraph(proposal);
    // remove_instance (item-2) depends on remove_assumption (item-1)
    expect(graph.prerequisites["item-2"]).toEqual(["item-1"]);
    // remove_part_def (item-3) depends on remove_instance (item-2)
    expect(graph.prerequisites["item-3"]).toEqual(["item-2"]);

    // Selecting only item-3 (remove_part_def) auto-includes item-1 and item-2 so baseWithWheel stays valid
    const closedCleanup = closeSelectionWithPrerequisites(graph, ["item-3"]);
    expect(closedCleanup).toEqual(["item-1", "item-2", "item-3"]);

    const ctrl = new ProposalActionController(proposal, {
      initialSelectedItemIds: ["item-3"],
    });
    // Blocked because item-2 deletes wheel-old
    const blocked = ctrl.acceptPartial();
    expect(blocked.ok).toBe(false);
    expect(blocked.gate.needsRemovalConfirmation).toBe(true);

    // Confirm removal -> succeeds and validates cleanly
    ctrl.confirmRemovals(true);
    const accepted = ctrl.acceptPartial();
    expect(accepted.ok).toBe(true);

    const harness = new LocalProtocolDocumentHarness(baseWithWheel);
    const applied = harness.handlePublish(accepted.publish!);
    expect(applied.ok, applied.error).toBe(true);
    expect(harness.currentProject.design?.instances?.map((i) => i.id)).toEqual(["chassis-1"]);
    expect(harness.currentProject.design?.parts?.map((p) => p.id)).toEqual(["chassis"]);
    expect(harness.currentProject.world.planet).toBe("earth"); // item-4 skipped
  });

  it("enforces snap-slot release -> reuse and schedule-interval release -> reuse dependencies", () => {
    const base = makeBaseProject();
    const wheelPart = makeWheelMotorPart();
    const baseWithJointAndSched: Project = {
      ...base,
      design: {
        ...base.design!,
        parts: [...base.design!.parts!, wheelPart],
        instances: [
          ...base.design!.instances!,
          {
            id: "wheel-a",
            part: "wheel-motor",
            material: "al6061",
            parameters: [],
            pose: {
              badge: "declared",
              source: SRC,
              position: { x: 0.35, y: 0, z: 0.1 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
        joints: [
          {
            id: "j-old",
            kind: "hinge",
            a: { instance: "chassis-1", snap_point: "mount-front" },
            b: { instance: "wheel-a", snap_point: "hub" },
            axis: { badge: "declared", source: SRC, x: 0, y: 1, z: 0 },
            limits: null,
            break_threshold: null,
          },
        ],
        actuators: [
          {
            id: "act-a",
            kind: "motor",
            instance: "wheel-a",
            joint: "j-old",
            supply: null,
          },
        ],
        schedule: {
          entries: [
            {
              type: "actuate",
              id: "sched-old",
              badge: "declared",
              source: DECLARED_SRC,
              actuator: "act-a",
              start: 0,
              end: 4,
              command: 0.5,
            },
          ],
        },
      },
    };

    const edits: EditCommand[] = [
      { type: "remove_control_entry", id: "sched-old" },
      {
        type: "add_control_entry",
        entry: {
          type: "actuate",
          id: "sched-new",
          badge: "declared",
          source: DECLARED_SRC,
          actuator: "act-a",
          start: 1,
          end: 5,
          command: 0.9,
        },
      },
    ];
    const batch: CommandBatch = { type: "batch", commands: edits };
    const { project: previewProject } = applyCommand(baseWithJointAndSched, batch);

    const proposal: AgentProposal = {
      id: "prop-sched-swap",
      title: "제어 스케줄 구간 교체",
      request: "기존 구동 스케줄을 1~5초 0.9로 바꿔 줘",
      baseRevision: 1,
      baseProject: baseWithJointAndSched,
      previewProject,
      command: batch,
      calls: [],
    };

    const graph = buildProposalDependencyGraph(proposal);
    // Overlapping sched-new (item-2) must depend on remove_control_entry sched-old (item-1)
    expect(graph.prerequisites["item-2"]).toEqual(["item-1"]);

    // Enabling item-2 automatically pulls in item-1 so intermediate state has no overlapping schedule
    const toggled = toggleItemWithDependencies(graph, [], "item-2", true);
    expect(toggled.selectedItemIds).toEqual(["item-1", "item-2"]);
    const plan = buildProposalAcceptPlan({
      graph,
      selectedItemIds: toggled.selectedItemIds,
      baseRevision: 1,
      commandId: "sched-swap-1",
    });
    const harness = new LocalProtocolDocumentHarness(baseWithJointAndSched);
    const res = harness.handlePublish(plan.publish!);
    expect(res.ok, res.error).toBe(true);
    expect(harness.currentProject.design?.schedule?.entries?.map((e) => e.id)).toEqual(["sched-new"]);
  });

  it("integrates partial accept + single-step undo with DocumentChannelState via reduceDocumentServerMessage", () => {
    const proposal = makeMultiChainProposal();
    const harness = new LocalProtocolDocumentHarness(proposal.baseProject);

    let docState = createInitialDocumentState();
    docState = reduceDocumentServerMessage(docState, {
      type: "snapshot",
      project_id: "rover-demo",
      epoch: "ep-1",
      revision: 0,
      verdict: "valid",
      project: harness.currentProject,
    }).state;

    const controller = new ProposalActionController(proposal, {
      initialSelectedItemIds: ["item-4", "item-10"], // wheel+joint + mars
    });

    const partial = controller.acceptPartial();
    expect(partial.ok).toBe(true);
    const appliedRes = harness.handlePublish(partial.publish!);
    expect(appliedRes.ok).toBe(true);

    docState = reduceDocumentServerMessage(docState, appliedRes.applied!).state;
    expect(docState.revision).toBe(1);
    expect(docState.verdict).toBe("invalid");
    expect(docState.project?.world.planet).toBe("mars");
    expect(docState.project?.design?.instances?.map((i) => i.id)).toEqual(["chassis-1", "wheel-1"]);
    expect(docState.project?.design?.joints?.map((j) => j.id)).toEqual(["j-wheel-1"]);

    // Single-step undo syncs back to baseProject
    const undo = controller.undo();
    expect(undo.ok).toBe(true);
    const undoApplied = harness.handleUndo(undo.request!);
    expect(undoApplied.ok).toBe(true);

    docState = reduceDocumentServerMessage(docState, undoApplied.applied!).state;
    expect(docState.revision).toBe(2);
    expect(docState.project?.world.planet).toBe("earth");
    expect(docState.project?.design?.instances?.map((i) => i.id)).toEqual(["chassis-1"]);
    expect(docState.project?.design?.joints).toEqual([]);
  });

  it("reducer evaluates empty selection and post-action states deterministically", () => {
    const proposal = makeMultiChainProposal();
    let state = createProposalActionState(proposal);

    state = proposalActionReducer(state, { type: "deselect_all" });
    expect(state.selectedItemIds).toEqual([]);
    const gate = evaluateAcceptGate(state, "partial");
    expect(gate.allowed).toBe(false);
    expect(gate.reason).toContain("하나 이상");

    // Attempting partial accept with 0 selected items stays pending and emits no Publish
    state = proposalActionReducer(state, { type: "accept_partial", commandId: "noop" });
    expect(state.status).toBe("pending");
    expect(state.emittedPublish).toBeNull();
    expect(state.lastGateError).not.toBeNull();
  });
});

describe("G-03c ProposalActionsPanel UI (accept, partial accept, reject, undo)", () => {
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

  it("renders card checkboxes with dependency hints, supports dependency-safe partial accept and single-step undo", () => {
    const proposal = makeMultiChainProposal();
    const onAccept = vi.fn();
    const onUndo = vi.fn();

    act(() => {
      root.render(
        createElement(ProposalActionsPanel, {
          proposal,
          onAccept,
          onUndo,
        }),
      );
    });

    // No auto-accept on mount
    expect(onAccept).not.toHaveBeenCalled();
    const rootEl = container.querySelector("[data-proposal-actions]")!;
    expect(rootEl.getAttribute("data-proposal-action-status")).toBe("pending");
    expect(rootEl.getAttribute("data-selected-count")).toBe("10");

    // Agent explanation carries non-verdict structural marker (V1)
    expect(container.querySelector("[data-proposal-explanation]")?.getAttribute("data-is-verdict")).toBe(
      "false",
    );
    expect(container.querySelector("[data-explanation-label]")?.textContent).toBe(
      PROPOSAL_EXPLANATION_LABEL,
    );

    // Partial accept button disabled while all items selected; accept-all enabled
    const acceptAllBtn = container.querySelector(
      '[data-action-ctl="accept-all"]',
    ) as HTMLButtonElement;
    const acceptPartialBtn = container.querySelector(
      '[data-action-ctl="accept-partial"]',
    ) as HTMLButtonElement;
    expect(acceptAllBtn.disabled).toBe(false);
    expect(acceptPartialBtn.disabled).toBe(true);

    // Uncheck item-1 (wheel-motor part_def) -> cascades off item-3, item-4, item-5, item-6 (5 items left)
    const toggleItem1 = container.querySelector('[data-change-toggle="item-1"]') as HTMLInputElement;
    act(() => {
      toggleItem1.click();
    });

    expect(rootEl.getAttribute("data-selected-count")).toBe("5");
    expect(
      container.querySelector('[data-change-item="item-6"]')?.getAttribute("data-change-selected"),
    ).toBe("false");
    expect(acceptPartialBtn.disabled).toBe(false);

    // Click partial accept -> emits atomic CommandBatch Publish for the 5 remaining items
    act(() => {
      acceptPartialBtn.click();
    });

    expect(onAccept).toHaveBeenCalledTimes(1);
    const [publish, plan] = onAccept.mock.calls[0]!;
    expect(publish.command.type).toBe("batch");
    expect(plan.mode).toBe("partial");
    expect(plan.selectedItemIds).toEqual(["item-2", "item-7", "item-8", "item-9", "item-10"]);
    expect(rootEl.getAttribute("data-proposal-action-status")).toBe("accepted_partial");

    // Validate the emitted partial batch against baseProject
    const harness = new LocalProtocolDocumentHarness(proposal.baseProject);
    expect(harness.handlePublish(publish).ok).toBe(true);

    // Single-step undo button appears and emits Request(undo)
    const undoBtn = container.querySelector('[data-action-ctl="undo"]') as HTMLButtonElement;
    expect(undoBtn).not.toBeNull();
    act(() => {
      undoBtn.click();
    });

    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onUndo.mock.calls[0]![0].action).toBe("undo");
    expect(rootEl.getAttribute("data-proposal-action-status")).toBe("undone");
  });

  it("renders reject flow with zero mutations and allows reopening", () => {
    const proposal = makeMultiChainProposal();
    const onAccept = vi.fn();
    const onReject = vi.fn();

    act(() => {
      root.render(
        createElement(ProposalActionsPanel, {
          proposal,
          onAccept,
          onReject,
        }),
      );
    });

    const rejectBtn = container.querySelector('[data-action-ctl="reject"]') as HTMLButtonElement;
    act(() => {
      rejectBtn.click();
    });

    expect(onReject).toHaveBeenCalledTimes(1);
    expect(onAccept).not.toHaveBeenCalled();
    expect(container.querySelector("[data-action-rejected-note]")).not.toBeNull();

    const reopenBtn = container.querySelector('[data-action-ctl="reopen"]') as HTMLButtonElement;
    act(() => {
      reopenBtn.click();
    });
    expect(
      container.querySelector("[data-proposal-actions]")?.getAttribute("data-proposal-action-status"),
    ).toBe("pending");
  });
});
