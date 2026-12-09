import type {
  Actuator,
  Applied,
  Assumption,
  Command,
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
  Rejected,
  Request,
  ScheduleEntry,
  SnapPoint,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  breakSymmetryGroup,
  computePartLocalCoM,
  computeRadialAngleStepDeg,
  computeRadialAngleStepRad,
  computeRadialCopyAngleRad,
  computeRadialRotationQuat,
  createPlanarSymmetryGroupRecord,
  createRadialSymmetryConfig,
  createRadialSymmetryGroupRecord,
  DEFAULT_RADIAL_SYMMETRY_CONFIG,
  DEFAULT_RADIAL_SYMMETRY_MAX_COUNT,
  FORBIDDEN_RADIAL_SYMMETRY_TERMS,
  mapServerRejectionToBundleReport,
  planDeleteSymmetryGroup,
  planRadialSymmetry,
  planValidatedPlanarMirror,
  RADIAL_SYMMETRY_EVIDENCE_LEVEL,
  RADIAL_SYMMETRY_MIN_COUNT,
  RadialSymmetryController,
  resolveRadialSymmetryAxis,
  resolveSymmetryMemberEdit,
  rotateJointAxisToTargetSnapFrame,
  rotatePointAroundRadialAxis,
  rotatePoseAroundRadialAxis,
  unlinkInstanceFromSymmetryGroup,
  validateRadialSymmetryCount,
  verifyRadialCoMOnAxis,
} from "../src/assembly/radial-symmetry.ts";
import { detMat3Cols, IDENTITY_QUAT, quatToMat3Cols } from "../src/assembly/math.ts";
import {
  buildUndoRedoRequest,
  quatAngleBetween,
  quatFromAxisAngle,
} from "../src/gizmo/index.ts";
import {
  distance3,
  dot3,
  evaluateAxisExpr,
  multiplyQuat,
  normalizeQuat,
  resolveParameterMap,
  rotateVec3ByQuat,
  sub3,
  transformPoint,
  type Vec3,
} from "../src/viewport/index.ts";

const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;
const PLACEMENT_TOL_M = 1e-6;
const SRC = { ref: "unit test radial symmetry fixture" } as const;

// ---------------------------------------------------------------------------
// Fixture builders (zero hardcoded gravity / liquid density literals)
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

function makeAluminumMaterial(): Material {
  return {
    id: "al-alloy",
    name: "알루미늄 합금(테스트)",
    density: { badge: "declared", source: SRC, value: 2700, unit: "kg/m^3" },
    elastic_modulus: { badge: "declared", source: SRC, value: 69e9, unit: "Pa" },
    yield_strength: { badge: "declared", source: SRC, value: 276e6, unit: "Pa" },
    friction: { badge: "declared", source: SRC, value: 0.45, unit: "1" },
  };
}

/**
 * Cylindrical central core (`radius = 0.25 m`, `length = 1.0 m`) with:
 * - `axis-top` snap point at `(0, 0, +0.5)` with `+Z` along the core's longitudinal axis
 * - `n` evenly spaced radial mount sockets around the perimeter at `(R cos θ_k, R sin θ_k, 0)`
 */
function makeRadialCorePart(socketCount: number, radius = 0.25, length = 1.0): PartDef {
  const snaps: SnapPoint[] = [
    makeSnapPoint({
      id: "axis-top",
      kind: "face",
      accepts: ["face"],
      x: 0,
      y: 0,
      z: length / 2,
      orientation: IDENTITY_QUAT,
    }),
  ];
  for (let k = 0; k < socketCount; k += 1) {
    const theta = (2 * Math.PI * k) / socketCount;
    // Rotate +Z outward along radial direction (cos θ, sin θ, 0).
    const qRadial = multiplyQuat(
      quatFromAxisAngle({ x: 0, y: 0, z: 1 }, theta),
      quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2),
    );
    snaps.push(
      makeSnapPoint({
        id: `radial-${k}`,
        kind: "mount",
        accepts: ["mount", "end"],
        x: radius * Math.cos(theta),
        y: radius * Math.sin(theta),
        z: 0,
        orientation: normalizeQuat(qRadial),
      }),
    );
  }
  return {
    id: "rocket-core",
    name: "중심 동체",
    parameters: [],
    specs: [],
    snap_points: snaps,
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "hull",
          primitive: {
            kind: "cylinder",
            radius: { offset: radius, terms: [] },
            length: { offset: length, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Radial strut arm (`0.20 m x 0.06 m x 0.06 m` box along local X, `end-in` at `-0.10`, `end-out` at `+0.10`). */
function makeStrutPart(): PartDef {
  const qNegX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, -Math.PI / 2);
  const qPosX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2);
  return {
    id: "strut",
    name: "지지대",
    parameters: [
      {
        name: "strut_mass",
        unit: "kg",
        default: { badge: "default", source: SRC, value: 2.0, unit: "kg" },
        min: { badge: "default", source: SRC, value: 0.2, unit: "kg" },
        max: { badge: "default", source: SRC, value: 20.0, unit: "kg" },
      },
    ],
    mass_parameter: "strut_mass",
    specs: [],
    snap_points: [
      makeSnapPoint({
        id: "end-in",
        kind: "end",
        accepts: ["mount", "end"],
        x: -0.1,
        y: 0,
        z: 0,
        orientation: qNegX,
      }),
      makeSnapPoint({
        id: "end-out",
        kind: "end",
        accepts: ["mount", "end", "axle"],
        x: 0.1,
        y: 0,
        z: 0,
        orientation: qPosX,
      }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "beam",
          primitive: {
            kind: "box",
            size_x: { offset: 0.2, terms: [] },
            size_y: { offset: 0.06, terms: [] },
            size_z: { offset: 0.06, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Booster/thruster pod mounted on `strut/end-out` (`radius = 0.05 m`, `length = 0.20 m`, mass = `3.0 kg`). */
function makeBoosterPodPart(): PartDef {
  return {
    id: "booster-pod",
    name: "보조 추력기",
    role: "thruster",
    parameters: [
      {
        name: "pod_mass",
        unit: "kg",
        default: { badge: "default", source: SRC, value: 3.0, unit: "kg" },
        min: { badge: "default", source: SRC, value: 0.5, unit: "kg" },
        max: { badge: "default", source: SRC, value: 50.0, unit: "kg" },
      },
    ],
    mass_parameter: "pod_mass",
    specs: [],
    snap_points: [
      makeSnapPoint({
        id: "mount-in",
        kind: "mount",
        accepts: ["end", "mount"],
        x: -0.05,
        y: 0,
        z: 0,
        orientation: quatFromAxisAngle({ x: 0, y: 1, z: 0 }, -Math.PI / 2),
      }),
    ],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "nozzle-body",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.05, terms: [] },
            length: { offset: 0.2, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Wide block obstacle used to trigger single-copy overlap or inter-copy collision tests. */
function makeObstaclePart(size = 0.2): PartDef {
  return {
    id: "obstacle-block",
    name: "장애물",
    parameters: [
      {
        name: "obs_mass",
        unit: "kg",
        default: { badge: "default", source: SRC, value: 1.0, unit: "kg" },
        min: { badge: "default", source: SRC, value: 0.1, unit: "kg" },
        max: { badge: "default", source: SRC, value: 10.0, unit: "kg" },
      },
    ],
    mass_parameter: "obs_mass",
    specs: [],
    snap_points: [],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "block",
          primitive: {
            kind: "box",
            size_x: { offset: size, terms: [] },
            size_y: { offset: size, terms: [] },
            size_z: { offset: size, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/**
 * Rocket core standing on the ground (`z_center = 0.50 m`, bottom at `z = 0.0 m`) with
 * one radial arm (`strut-0` + `pod-0`) mounted at `core-1/radial-0` (`+X` side):
 * - `core-1` at `(0, 0, 0.5)`, `radius = 0.25`, `length = 1.0`, material `al-alloy`
 * - `strut-0` at `(0.35, 0, 0.5)` (`end-in` at `(0.25, 0, 0.5)` joined to `core-1/radial-0`)
 * - `pod-0` at `(0.50, 0, 0.5)` (`mount-in` at `(0.45, 0, 0.5)` joined via hinge to `strut-0/end-out`)
 * - `thruster-0` actuator on `pod-0`, `motor-0` actuator driving `joint-strut-pod`
 * - Editable assumption `strut_mass_assumption` bound to `strut-0/strut_mass`
 */
function makeRocketRadialProject(params: {
  socketCount: number;
  coreOrientation?: Quaternion;
  corePosition?: WorldPosition;
  extraInstances?: readonly Instance[];
  extraParts?: readonly PartDef[];
  extraJoints?: readonly Joint[];
} = { socketCount: 12 }): Project {
  const corePos = params.corePosition ?? { x: 0, y: 0, z: 0.5 };
  const coreQuat = normalizeQuat(params.coreOrientation ?? IDENTITY_QUAT);

  const strutLocalPos: Vec3 = { x: 0.35, y: 0, z: 0 };
  const podLocalPos: Vec3 = { x: 0.5, y: 0, z: 0 };

  const strutWorldPos = transformPoint(strutLocalPos, corePos, coreQuat);
  const podWorldPos = transformPoint(podLocalPos, corePos, coreQuat);

  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [makeAluminumMaterial()],
      parts: [
        makeRadialCorePart(params.socketCount),
        makeStrutPart(),
        makeBoosterPodPart(),
        ...(params.extraParts ?? []),
      ],
      instances: [
        {
          id: "core-1",
          part: "rocket-core",
          parameters: [],
          material: "al-alloy",
          pose: { badge: "declared", source: SRC, position: corePos, orientation: coreQuat },
        },
        {
          id: "strut-0",
          part: "strut",
          parameters: [{ name: "strut_mass", badge: "declared", source: SRC, value: 2.0, unit: "kg" }],
          material: null,
          pose: { badge: "declared", source: SRC, position: strutWorldPos, orientation: coreQuat },
        },
        {
          id: "pod-0",
          part: "booster-pod",
          parameters: [{ name: "pod_mass", badge: "declared", source: SRC, value: 3.0, unit: "kg" }],
          material: null,
          pose: { badge: "declared", source: SRC, position: podWorldPos, orientation: coreQuat },
        },
        ...(params.extraInstances ?? []),
      ],
      joints: [
        {
          id: "joint-core-strut",
          kind: "fixed",
          a: { instance: "core-1", snap_point: "radial-0" },
          b: { instance: "strut-0", snap_point: "end-in" },
          axis: null,
          limits: null,
          break_threshold: { badge: "declared", source: SRC, value: 1200, unit: "N" },
        },
        {
          id: "joint-strut-pod",
          kind: "hinge",
          a: { instance: "strut-0", snap_point: "end-out" },
          b: { instance: "pod-0", snap_point: "mount-in" },
          axis: { badge: "declared", source: SRC, x: 0, y: 0, z: 1 },
          limits: {
            lower: { badge: "declared", source: SRC, value: -0.5, unit: "rad" },
            upper: { badge: "declared", source: SRC, value: 0.5, unit: "rad" },
          },
          break_threshold: null,
        },
        ...(params.extraJoints ?? []),
      ],
      actuators: [
        {
          id: "thruster-0",
          kind: "thruster",
          instance: "pod-0",
          joint: null,
          supply: null,
        },
        {
          id: "gimbal-0",
          kind: "motor",
          instance: "pod-0",
          joint: "joint-strut-pod",
          supply: null,
        },
      ],
      schedule: { entries: [] },
    },
    assumptions: {
      assumptions: [
        {
          key: "strut_mass_var",
          label: "Strut mass",
          value: { badge: "declared", source: SRC, value: 2.0, unit: "kg" },
          distribution: { kind: "fixed" },
          confidence: "high",
          editable: true,
          binding: { kind: "instance_parameter", instance: "strut-0", parameter: "strut_mass" },
        },
      ],
    },
  };
}

// ---------------------------------------------------------------------------
// Deterministic pure-TS core protocol & history harness (validates every step)
// ---------------------------------------------------------------------------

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
    const instA = instances.get(joint.a.instance)!;
    const instB = instances.get(joint.b.instance)!;
    const snapA = (parts.get(instA.part)?.snap_points ?? []).find((s) => s.id === joint.a.snap_point)!;
    const snapB = (parts.get(instB.part)?.snap_points ?? []).find((s) => s.id === joint.b.snap_point)!;
    if (!(snapA.accepts ?? []).includes(snapB.kind) || !(snapB.accepts ?? []).includes(snapA.kind)) {
      throw new Error(`incompatible snaps on joint ${joint.id}`);
    }
    const gap = distance3(
      snapWorldPos(project, joint.a.instance, joint.a.snap_point),
      snapWorldPos(project, joint.b.instance, joint.b.snap_point),
    );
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
    if (act.kind === "motor") {
      if (!act.joint || !joints.has(act.joint)) throw new Error(`motor ${act.id}: missing joint`);
    }
    actuators.set(act.id, act);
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
  const assumptions: Assumption[] = [...(project.assumptions?.assumptions ?? [])];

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

      const removedJoints: Joint[] = [];
      const keptJoints: Joint[] = [];
      for (const j of joints) {
        if (j.a.instance === cmd.id || j.b.instance === cmd.id) removedJoints.push(j);
        else keptJoints.push(j);
      }
      const removedJointIds = new Set(removedJoints.map((j) => j.id));

      const removedActs: Actuator[] = [];
      const keptActs: Actuator[] = [];
      for (const a of actuators) {
        if (a.instance === cmd.id || a.supply === cmd.id || (a.joint != null && removedJointIds.has(a.joint))) {
          removedActs.push(a);
        } else {
          keptActs.push(a);
        }
      }
      const keptAssumptions = assumptions.filter(
        (a) => !(a.binding?.kind === "instance_parameter" && a.binding.instance === cmd.id),
      );
      const next: Project = {
        ...project,
        design: {
          ...design,
          instances,
          joints: keptJoints,
          actuators: keptActs,
          schedule: { entries },
        },
        assumptions: { assumptions: keptAssumptions },
      };
      validateProjectInvariants(next);
      const inv: EditCommand[] = [
        { type: "add_instance", instance: removedInst, index: idx },
        ...removedJoints.map((joint): EditCommand => ({ type: "add_joint", joint })),
        ...removedActs.map((actuator): EditCommand => ({ type: "add_actuator", actuator })),
      ];
      return { project: next, inverse: inv };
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
      const removedActs = actuators.filter((a) => a.joint === cmd.id);
      const keptActs = actuators.filter((a) => a.joint !== cmd.id);
      const next: Project = { ...project, design: { ...design, joints, actuators: keptActs } };
      validateProjectInvariants(next);
      return {
        project: next,
        inverse: [
          { type: "add_joint", joint: removed, index: idx },
          ...removedActs.map((actuator): EditCommand => ({ type: "add_actuator", actuator })),
        ],
      };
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
      return { project: next, inverse: [{ type: "add_assumption", assumption: removed, index: idx }] };
    }
    default:
      throw new Error(`unsupported test command: ${cmd.type}`);
  }
}

function applyCommand(
  project: Project,
  command: Command,
): { readonly project: Project; readonly inverse: Command } {
  if (command.type !== "batch") {
    const res = applySingleEdit(project, command);
    const inverse: Command =
      res.inverse.length === 1 ? res.inverse[0]! : { type: "batch", commands: [...res.inverse] };
    return { project: res.project, inverse };
  }
  let cur = project;
  const invParts: EditCommand[][] = [];
  for (const sub of command.commands) {
    const step = applySingleEdit(cur, sub);
    cur = step.project;
    invParts.push([...step.inverse]);
  }
  const flatInv = invParts.reverse().flat();
  const inverse: Command =
    flatInv.length === 1 ? flatInv[0]! : { type: "batch", commands: flatInv };
  return { project: cur, inverse };
}

function runDocumentProtocol(
  initial: Project,
  messages: readonly (Publish | Request)[],
): {
  readonly finalProject: Project;
  readonly revision: number;
  readonly undoStackDepth: number;
  readonly replies: readonly { readonly type: "accepted" | "rejected"; readonly id: string; readonly error?: string }[];
  readonly applied: readonly Applied[];
} {
  let project = structuredClone(initial);
  let revision = 0;
  const undoStack: { readonly origin: Origin; readonly command: Command; readonly inverse: Command }[] = [];
  const redoStack: { readonly origin: Origin; readonly command: Command; readonly inverse: Command }[] = [];
  const replies: { readonly type: "accepted" | "rejected"; readonly id: string; readonly error?: string }[] = [];
  const applied: Applied[] = [];

  for (const msg of messages) {
    if (msg.type === "publish") {
      try {
        const res = applyCommand(project, msg.command);
        project = res.project;
        revision += 1;
        undoStack.push({ origin: msg.origin ?? "mouse", command: msg.command, inverse: res.inverse });
        redoStack.length = 0;
        replies.push({ type: "accepted", id: msg.id });
        applied.push({
          type: "applied",
          revision,
          id: msg.id,
          cause: "publish",
          origin: msg.origin ?? "mouse",
          command: msg.command,
          changes: {} as ProjectChanges,
          verdict: "invalid",
        });
      } catch (err) {
        replies.push({
          type: "rejected",
          id: msg.id,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    } else if (msg.action === "undo") {
      const entry = undoStack.pop();
      if (!entry) {
        replies.push({ type: "rejected", id: msg.id, error: "nothing_to_undo" });
        continue;
      }
      const res = applyCommand(project, entry.inverse);
      project = res.project;
      revision += 1;
      redoStack.push(entry);
      replies.push({ type: "accepted", id: msg.id });
    } else if (msg.action === "redo") {
      const entry = redoStack.pop();
      if (!entry) {
        replies.push({ type: "rejected", id: msg.id, error: "nothing_to_redo" });
        continue;
      }
      const res = applyCommand(project, entry.command);
      project = res.project;
      revision += 1;
      undoStack.push(entry);
      replies.push({ type: "accepted", id: msg.id });
    }
  }

  return { finalProject: project, revision, undoStackDepth: undoStack.length, replies, applied };
}

// ---------------------------------------------------------------------------
// 1. Deterministic Radial Quaternion & Transform Math
// ---------------------------------------------------------------------------

describe("radial symmetry math & deterministic SO(3) transforms (B-11)", () => {
  it("computes exact angular steps for n = 2..12 and proper SO(3) unit quaternions", () => {
    const axis = {
      origin: { x: 0.3, y: -0.2, z: 0.5 },
      direction: normalize3Like({ x: 1, y: 2, z: 3 }),
    };

    for (let n = RADIAL_SYMMETRY_MIN_COUNT; n <= DEFAULT_RADIAL_SYMMETRY_MAX_COUNT; n += 1) {
      expect(computeRadialAngleStepDeg(n)).toBeCloseTo(360 / n, 12);
      expect(computeRadialAngleStepRad(n)).toBeCloseTo((2 * Math.PI) / n, 12);

      for (let k = 1; k < n; k += 1) {
        const angle = computeRadialCopyAngleRad(n, k);
        const q = computeRadialRotationQuat(axis, angle);
        const norm = Math.hypot(q.x, q.y, q.z, q.w);
        expect(Math.abs(norm - 1)).toBeLessThan(QUAT_NORM_TOL);

        // Proper right-handed rotation matrix (det = +1, orthonormal columns).
        const cols = quatToMat3Cols(q);
        expect(detMat3Cols(cols)).toBeCloseTo(1, 9);
        expect(Math.abs(dot3(cols.cx, cols.cy))).toBeLessThan(1e-9);
        expect(Math.abs(dot3(cols.cy, cols.cz))).toBeLessThan(1e-9);
        expect(Math.abs(dot3(cols.cz, cols.cx))).toBeLessThan(1e-9);

        // Exact determinism across repeated calls.
        expect(computeRadialRotationQuat(axis, angle)).toEqual(q);
      }

      // Rotating a point around the axis n times returns to the exact starting point.
      const startPt: WorldPosition = { x: 1.2, y: 0.4, z: 0.7 };
      let p = startPt;
      const step = computeRadialAngleStepRad(n);
      for (let k = 0; k < n; k += 1) {
        p = rotatePointAroundRadialAxis(p, axis, step);
      }
      expect(distance3(p, startPt)).toBeLessThan(1e-10);
    }
  });

  it("preserves pose orientation and joint axis transformation under arbitrary tilted axes", () => {
    const tiltAxis = {
      origin: { x: 0, y: 0, z: 1.0 },
      direction: normalize3Like({ x: 0, y: 1, z: 1 }),
    };
    const pose0 = {
      position: { x: 0.5, y: 0, z: 1.0 },
      orientation: quatFromAxisAngle({ x: 0, y: 0, z: 1 }, 0.3),
    };
    const rot120 = rotatePoseAroundRadialAxis(
      pose0.position,
      pose0.orientation,
      tiltAxis,
      (2 * Math.PI) / 3,
    );
    // Distance from axis origin is preserved by rigid rotation.
    expect(distance3(rot120.position, tiltAxis.origin)).toBeCloseTo(
      distance3(pose0.position, tiltAxis.origin),
      12,
    );
    // Applying 120° three times returns to the original orientation.
    const rot240 = rotatePoseAroundRadialAxis(
      rot120.position,
      rot120.orientation,
      tiltAxis,
      (2 * Math.PI) / 3,
    );
    const rot360 = rotatePoseAroundRadialAxis(
      rot240.position,
      rot240.orientation,
      tiltAxis,
      (2 * Math.PI) / 3,
    );
    expect(distance3(rot360.position, pose0.position)).toBeLessThan(1e-10);
    expect(quatAngleBetween(rot360.orientation, pose0.orientation)).toBeLessThan(1e-10);

    // Joint axis rotation across snap frames preserves exact rotated world axis.
    const qDelta = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
    const axisInTarget = rotateJointAxisToTargetSnapFrame({
      sourceAxisLocal: { x: 1, y: 0, z: 0 },
      sourceSnapWorldOrientation: IDENTITY_QUAT,
      targetSnapWorldOrientation: qDelta,
      deltaQuat: qDelta,
    });
    expect(distance3(axisInTarget, { x: 1, y: 0, z: 0 })).toBeLessThan(1e-12);
  });
});

function normalize3Like(v: Vec3): Vec3 {
  const len = Math.hypot(v.x, v.y, v.z);
  return { x: v.x / len, y: v.y / len, z: v.z / len };
}

// ---------------------------------------------------------------------------
// 2. Count Validation & Parent Snap Axis Resolution (SC-15 S10)
// ---------------------------------------------------------------------------

describe("radial count bounds, default badge, and parent snap axis resolution (B-11 / SC-15 S10)", () => {
  it("marks default upper limit with V5 `default` badge and validates n = 2..maxCount", () => {
    expect(DEFAULT_RADIAL_SYMMETRY_CONFIG.maxCount.value).toBe(12);
    expect(DEFAULT_RADIAL_SYMMETRY_CONFIG.maxCount.badge).toBe("default");
    expect(DEFAULT_RADIAL_SYMMETRY_CONFIG.maxCount.source.ref.length).toBeGreaterThan(0);

    // Below minimum (SC-15 S10(b))
    for (const bad of [1, 0, -3]) {
      const r = validateRadialSymmetryCount(bad);
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.code).toBe("below_minimum");
        expect(r.messageKo).toContain("2 이상이어야 합니다");
      }
    }

    // Non-integer
    const nonInt = validateRadialSymmetryCount(3.5);
    expect(nonInt.ok).toBe(false);
    if (!nonInt.ok) expect(nonInt.code).toBe("not_an_integer");

    // Exceeds default max (12)
    const tooHigh = validateRadialSymmetryCount(13);
    expect(tooHigh.ok).toBe(false);
    if (!tooHigh.ok) {
      expect(tooHigh.code).toBe("exceeds_maximum");
      expect(tooHigh.maxCount.badge).toBe("default");
      expect(tooHigh.messageKo).toContain("상한 12을 넘습니다");
    }

    // Configurable upper limit (e.g. maxCount = 8 -> user-declared badge)
    const customConfig = createRadialSymmetryConfig({ maxCount: 8 });
    expect(customConfig.maxCount.value).toBe(8);
    expect(customConfig.maxCount.badge).toBe("declared");
    expect(validateRadialSymmetryCount(8, customConfig).ok).toBe(true);
    const overCustom = validateRadialSymmetryCount(9, customConfig);
    expect(overCustom.ok).toBe(false);
    if (!overCustom.ok) expect(overCustom.messageKo).toContain("상한 8을 넘습니다");

    // Valid range n = 2..12
    for (let n = 2; n <= 12; n += 1) {
      const ok = validateRadialSymmetryCount(n);
      expect(ok.ok).toBe(true);
      if (ok.ok) {
        expect(ok.copyCount).toBe(n - 1);
        expect(ok.angleStepDeg).toBeCloseTo(360 / n, 12);
      }
    }
  });

  it("disables radial symmetry with SC-15 S10(c) message when no parent snap point exists", () => {
    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [],
        parts: [makeStrutPart()],
        instances: [
          {
            id: "free-strut",
            part: "strut",
            parameters: [],
            material: null,
            pose: { badge: "declared", source: SRC, position: { x: 0.5, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
          },
        ],
        joints: [],
        actuators: [],
      },
    };

    const res = planRadialSymmetry({
      project,
      rootInstanceId: "free-strut",
      count: 3,
      commandId: "rad-no-parent",
    });
    expect(res.accepted).toBe(false);
    expect(res.command).toBeNull();
    expect(res.publish).toBeNull();
    expect(res.inputError?.code).toBe("no_parent_snap_point");
    expect(res.inputError?.messageKo).toBe("방사: 부모 스냅 포인트가 없어 쓸 수 없습니다");

    const ctrl = new RadialSymmetryController();
    const toolbar = ctrl.buildToolbarState({ project, rootInstanceId: "free-strut" });
    expect(toolbar.radialEnabled).toBe(false);
    expect(toolbar.radialDisabledReasonKo).toBe("방사: 부모 스냅 포인트가 없어 쓸 수 없습니다");
  });

  it("resolves the axis directly from the parent snap point (+Z of parent snap frame)", () => {
    const project = makeRocketRadialProject({ socketCount: 6 });
    const axisRes = resolveRadialSymmetryAxis({
      project,
      selection: {
        mode: "descendants",
        rootInstanceIds: ["strut-0"],
        instances: project.design!.instances!.filter((i) => i.id !== "core-1"),
        instanceIds: ["strut-0", "pod-0"],
        internalJoints: [project.design!.joints![1]!],
        externalBoundaryJoints: [
          {
            joint: project.design!.joints![0]!,
            insideEnd: "b",
            insideInstanceId: "strut-0",
            insideSnapPointId: "end-in",
            outsideInstanceId: "core-1",
            outsideSnapPointId: "radial-0",
          },
        ],
        internalActuators: [],
        excludedBoundaryActuators: [],
        internalScheduleEntries: [],
        boundAssumptions: [],
        skippedNonEditableAssumptions: [],
      },
      axisSnapPointId: "axis-top",
    });

    expect(axisRes.ok).toBe(true);
    if (axisRes.ok) {
      expect(axisRes.axis.source).toBe("parent_snap_point");
      expect(axisRes.axis.parentInstanceId).toBe("core-1");
      expect(axisRes.axis.parentSnapPointId).toBe("axis-top");
      expect(axisRes.axis.origin).toEqual({ x: 0, y: 0, z: 1 });
      expect(axisRes.axis.direction).toEqual({ x: 0, y: 0, z: 1 });
      expect(axisRes.axis.labelKo).toBe("부모 스냅 포인트의 축");
    }
  });
});

// ---------------------------------------------------------------------------
// 3. DoD Core: n = 3, 4, 6 angular spacing, joint preservation, CoM on axis,
//    atomic CommandBatch, and single-step undo
// ---------------------------------------------------------------------------

describe("radial symmetry end-to-end for n = 3, 4, 6 with joint preservation, CoM-on-axis, and atomic undo (B-11 DoD)", () => {
  for (const n of [3, 4, 6] as const) {
    it(`places n = ${n} radial copies (${360 / n}° spacing), preserves boundary & internal joints/actuators/assumptions, places CoM on axis, and reverts in 1 undo`, () => {
      const project = makeRocketRadialProject({ socketCount: 12 });

      const plan = planRadialSymmetry({
        project,
        rootInstanceId: "strut-0",
        count: n,
        axisSnapPointId: "axis-top",
        commandId: `radial-n${n}`,
        baseRevision: 0,
      });

      expect(plan.accepted).toBe(true);
      expect(plan.inputError).toBeNull();
      expect(plan.bundleRejection).toBeNull();
      expect(plan.angleStepDeg).toBeCloseTo(360 / n, 12);
      expect(plan.angleStepRad).toBeCloseTo((2 * Math.PI) / n, 12);
      expect(plan.copies.length).toBe(n - 1);

      // Must emit ONE atomic CommandBatch (no nested batches).
      expect(plan.command?.type).toBe("batch");
      if (plan.command?.type === "batch") {
        expect(plan.command.commands.length).toBe(plan.commands.length);
      }
      expect(plan.publish?.type).toBe("publish");

      // Expected counts: (n - 1) copies of (strut + pod), (n - 1) * 2 joints, (n - 1) * 2 actuators, (n - 1) assumptions.
      expect(plan.createdInstances.length).toBe((n - 1) * 2);
      expect(plan.createdJoints.length).toBe((n - 1) * 2);
      expect(plan.createdActuators.length).toBe((n - 1) * 2);
      expect(plan.createdAssumptions.length).toBe(n - 1);

      // Apply through deterministic protocol & verify every intermediate + final invariant.
      const run = runDocumentProtocol(project, [plan.publish!]);
      expect(run.replies[0]).toEqual({ type: "accepted", id: `radial-n${n}` });
      expect(run.undoStackDepth).toBe(1);

      const after = run.finalProject;
      expect(after.design?.instances?.length).toBe(1 + 2 * n); // core-1 + n * (strut + pod)
      expect(after.design?.joints?.length).toBe(2 * n);
      expect(after.design?.actuators?.length).toBe(2 * n);
      expect(after.assumptions?.assumptions?.length).toBe(n);

      // Verify exact angular spacing 2π/n between consecutive struts and pods around axis (0,0,z).
      const strutAngles: number[] = [];
      const podAngles: number[] = [];
      const allStrutIds = ["strut-0", ...plan.copies.map((c) => c.instanceIdMap["strut-0"]!)];
      const allPodIds = ["pod-0", ...plan.copies.map((c) => c.instanceIdMap["pod-0"]!)];

      for (const sid of allStrutIds) {
        const inst = after.design!.instances!.find((i) => i.id === sid)!;
        const r = Math.hypot(inst.pose.position.x, inst.pose.position.y);
        expect(r).toBeCloseTo(0.35, 10);
        expect(inst.pose.position.z).toBeCloseTo(0.5, 10);
        let theta = Math.atan2(inst.pose.position.y, inst.pose.position.x);
        if (theta < -1e-9) theta += 2 * Math.PI;
        strutAngles.push(theta);
      }
      for (const pid of allPodIds) {
        const inst = after.design!.instances!.find((i) => i.id === pid)!;
        const r = Math.hypot(inst.pose.position.x, inst.pose.position.y);
        expect(r).toBeCloseTo(0.5, 10);
        expect(inst.pose.position.z).toBeCloseTo(0.5, 10);
        let theta = Math.atan2(inst.pose.position.y, inst.pose.position.x);
        if (theta < -1e-9) theta += 2 * Math.PI;
        podAngles.push(theta);
      }

      const expectedStep = (2 * Math.PI) / n;
      for (let k = 0; k < n; k += 1) {
        expect(strutAngles[k]!).toBeCloseTo(k * expectedStep, 10);
        expect(podAngles[k]!).toBeCloseTo(k * expectedStep, 10);
      }

      // Verify boundary joints connect each cloned strut to the exact corresponding parent socket `radial-(k * 12 / n)`.
      const socketStride = 12 / n;
      for (let k = 1; k < n; k += 1) {
        const copy = plan.copies[k - 1]!;
        expect(copy.boundaryJoints.length).toBe(1);
        const bj = copy.boundaryJoints[0]!;
        expect(bj.kind).toBe("fixed");
        expect(bj.a).toEqual({ instance: "core-1", snap_point: `radial-${k * socketStride}` });
        expect(bj.b).toEqual({ instance: copy.instanceIdMap["strut-0"]!, snap_point: "end-in" });
        expect(bj.break_threshold?.value).toBe(1200);

        expect(copy.internalJoints.length).toBe(1);
        const ij = copy.internalJoints[0]!;
        expect(ij.kind).toBe("hinge");
        expect(ij.a).toEqual({ instance: copy.instanceIdMap["strut-0"]!, snap_point: "end-out" });
        expect(ij.b).toEqual({ instance: copy.instanceIdMap["pod-0"]!, snap_point: "mount-in" });
        expect(ij.limits?.lower.value).toBe(-0.5);
        expect(ij.limits?.upper.value).toBe(0.5);
      }

      // Hand-calculation CoM cross-check (수계산 대조):
      // - Core mass: rho * pi * r^2 * L = 2700 * pi * 0.25^2 * 1.0 kg, CoM at (0, 0, 0.5)
      // - Each radial limb: strut (2.0 kg at r=0.35) + pod (3.0 kg at r=0.50), all at z = 0.5
      // - By n-fold symmetry, sum_{k=0}^{n-1} cos(2πk/n) = 0 and sum_{k=0}^{n-1} sin(2πk/n) = 0,
      //   so exact analytic whole-assembly CoM is (0, 0, 0.5) with radialOffsetM = 0!
      const expectedCoreMass = 2700 * Math.PI * 0.25 * 0.25 * 1.0;
      const expectedTotalMass = expectedCoreMass + n * (2.0 + 3.0);

      // Before radial placement (asymmetric single arm), CoM is OFF the axis!
      const beforeCoM = verifyRadialCoMOnAxis({
        project,
        axis: plan.axis!,
      });
      expect(beforeCoM.onAxis).toBe(false);
      const expectedBeforeX = (2.0 * 0.35 + 3.0 * 0.5) / (expectedCoreMass + 5.0);
      expect(beforeCoM.centerOfMass.x).toBeCloseTo(expectedBeforeX, 10);
      expect(beforeCoM.radialOffsetM).toBeCloseTo(expectedBeforeX, 10);

      // After radial placement, whole-assembly CoM lies strictly on the symmetry axis!
      const afterCoM = verifyRadialCoMOnAxis({
        project: after,
        axis: plan.axis!,
      });
      expect(afterCoM.evidenceLevel).toBe(RADIAL_SYMMETRY_EVIDENCE_LEVEL);
      expect(afterCoM.complete).toBe(true);
      expect(afterCoM.onAxis).toBe(true);
      expect(afterCoM.totalMassKg).toBeCloseTo(expectedTotalMass, 9);
      expect(afterCoM.centerOfMass.x).toBeCloseTo(0, 10);
      expect(afterCoM.centerOfMass.y).toBeCloseTo(0, 10);
      expect(afterCoM.centerOfMass.z).toBeCloseTo(0.5, 10);
      expect(afterCoM.radialOffsetM).toBeLessThan(1e-12);

      // Also verify subset CoM of ONLY the n replicated limbs lies strictly on the axis.
      const limbsCoM = verifyRadialCoMOnAxis({
        project: after,
        axis: plan.axis!,
        instanceIds: [...allStrutIds, ...allPodIds],
      });
      expect(limbsCoM.onAxis).toBe(true);
      expect(limbsCoM.totalMassKg).toBeCloseTo(5.0 * n, 10);
      expect(limbsCoM.radialOffsetM).toBeLessThan(1e-12);

      // Single `undo` reverts the ENTIRE radial symmetry bundle cleanly!
      const undoRun = runDocumentProtocol(project, [
        plan.publish!,
        buildUndoRedoRequest({ id: `undo-radial-n${n}`, action: "undo" }),
      ]);
      expect(undoRun.replies[1]).toEqual({ type: "accepted", id: `undo-radial-n${n}` });
      expect(undoRun.undoStackDepth).toBe(0);
      expect(undoRun.finalProject).toEqual(project);
    });
  }

  it("maintains CoM on a tilted (non-Z) parent snap axis for n = 3", () => {
    const tiltQuat = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 6); // 30° tilt around Y
    const corePos: WorldPosition = { x: 0.2, y: -0.3, z: 1.2 };
    const project = makeRocketRadialProject({
      socketCount: 6,
      coreOrientation: tiltQuat,
      corePosition: corePos,
    });

    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 3,
      axisSnapPointId: "axis-top",
      commandId: "radial-tilted-3",
      baseRevision: 0,
    });

    expect(plan.accepted).toBe(true);
    const run = runDocumentProtocol(project, [plan.publish!]);
    expect(run.replies[0]?.type).toBe("accepted");

    const com = verifyRadialCoMOnAxis({
      project: run.finalProject,
      axis: plan.axis!,
    });
    expect(com.onAxis).toBe(true);
    expect(com.radialOffsetM).toBeLessThan(1e-11);
    expect(distance3(com.centerOfMass, corePos)).toBeLessThan(1e-11);
  });

  it("supports n = 2 through n = 12 when geometry has sufficient clearance", () => {
    // Small radius cylinder core (`r = 0.6 m`) with 12 sockets and slim pods so n = 12 fits cleanly.
    const slimStrut: PartDef = {
      ...makeStrutPart(),
      shape: {
        badge: "declared",
        source: SRC,
        components: [
          {
            id: "slim-beam",
            primitive: {
              kind: "box",
              size_x: { offset: 0.2, terms: [] },
              size_y: { offset: 0.02, terms: [] },
              size_z: { offset: 0.02, terms: [] },
            },
            operation: "add",
            position: {
              x: { offset: 0, terms: [] },
              y: { offset: 0, terms: [] },
              z: { offset: 0, terms: [] },
            },
            orientation: IDENTITY_QUAT,
          },
        ],
      },
    };
    const core12 = makeRadialCorePart(12, 0.6, 1.0);
    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [makeAluminumMaterial()],
        parts: [core12, slimStrut],
        instances: [
          {
            id: "core-1",
            part: "rocket-core",
            parameters: [],
            material: "al-alloy",
            pose: { badge: "declared", source: SRC, position: { x: 0, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
          },
          {
            id: "strut-0",
            part: "strut",
            parameters: [],
            material: null,
            pose: { badge: "declared", source: SRC, position: { x: 0.7, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
          },
        ],
        joints: [
          {
            id: "joint-core-strut",
            kind: "fixed",
            a: { instance: "core-1", snap_point: "radial-0" },
            b: { instance: "strut-0", snap_point: "end-in" },
            axis: null,
            limits: null,
            break_threshold: null,
          },
        ],
        actuators: [],
      },
    };

    const plan12 = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 12,
      axisSnapPointId: "axis-top",
      commandId: "radial-12",
    });
    expect(plan12.accepted).toBe(true);
    expect(plan12.copies.length).toBe(11);
    expect(plan12.angleStepDeg).toBeCloseTo(30, 12);

    const run = runDocumentProtocol(project, [plan12.publish!]);
    expect(run.replies[0]?.type).toBe("accepted");
    expect(verifyRadialCoMOnAxis({ project: run.finalProject, axis: plan12.axis! }).onAxis).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. All-or-Nothing Bundle Rejection (Client Pre-Check & Server Validator)
// ---------------------------------------------------------------------------

describe("all-or-nothing symmetry bundle rejection rules (B-11 DoD / SC-15 S11(a))", () => {
  it("rejects the ENTIRE radial bundle when copy 2 of n = 4 overlaps an obstacle, reporting copy 2 and clean copies 1, 3", () => {
    // Copy 2 of n = 4 sits at 180° -> (-0.50, 0, 0.50). Place an obstacle right there.
    const obstacle: Instance = {
      id: "wheel-obstacle",
      part: "obstacle-block",
      parameters: [],
      material: null,
      pose: {
        badge: "declared",
        source: SRC,
        position: { x: -0.5, y: 0, z: 0.5 },
        orientation: IDENTITY_QUAT,
      },
    };
    const project = makeRocketRadialProject({
      socketCount: 12,
      extraParts: [makeObstaclePart(0.18)],
      extraInstances: [obstacle],
    });

    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 4,
      axisSnapPointId: "axis-top",
      commandId: "radial-overlap-test",
    });

    expect(plan.accepted).toBe(false);
    expect(plan.command).toBeNull();
    expect(plan.publish).toBeNull();
    expect(plan.createdInstances).toEqual([]);
    expect(plan.createdJoints).toEqual([]);
    expect(plan.bundleRejection).not.toBeNull();

    const report = plan.bundleRejection!;
    expect(report.kind).toBe("radial");
    expect(report.totalCopies).toBe(3);
    expect(report.failedCopyIndices).toEqual([2]);
    expect(report.cleanCopyIndices).toEqual([1, 3]);
    expect(report.summaryKo).toBe(
      "복제 3개 중 1개가 규칙에 걸려 전체를 놓지 않았습니다. 원본은 그대로입니다",
    );
    expect(report.cleanCopiesLineKo).toBe("복제본 1, 3: 걸린 규칙 없음(함께 놓지 않음)");
    expect(report.violations.some((v) => v.copyIndex === 2 && v.code === "overlap")).toBe(true);
    expect(report.violations[0]?.lineKo).toContain("복제본 2 · 겹침");
    expect(report.violations[0]?.lineKo).toContain("wheel-obstacle");
  });

  it("rejects the entire bundle when adjacent copies overlap each other (inter-copy overlap)", () => {
    // Wide pod (`radius = 0.30 m`) on `core` (`r = 0.25 m`) overlaps neighbors at `n = 6`.
    const widePod: PartDef = {
      ...makeBoosterPodPart(),
      id: "booster-pod",
      shape: {
        badge: "declared",
        source: SRC,
        components: [
          {
            id: "wide-body",
            primitive: {
              kind: "cylinder",
              radius: { offset: 0.30, terms: [] },
              length: { offset: 0.2, terms: [] },
            },
            operation: "add",
            position: {
              x: { offset: 0, terms: [] },
              y: { offset: 0, terms: [] },
              z: { offset: 0, terms: [] },
            },
            orientation: IDENTITY_QUAT,
          },
        ],
      },
    };
    const base = makeRocketRadialProject({ socketCount: 6 });
    const project: Project = {
      ...base,
      design: {
        ...base.design!,
        parts: base.design!.parts!.map((p) => (p.id === "booster-pod" ? widePod : p)),
      },
    };

    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 6,
      axisSnapPointId: "axis-top",
    });

    expect(plan.accepted).toBe(false);
    expect(plan.command).toBeNull();
    expect(plan.bundleRejection?.violations.every((v) => v.code === "overlap")).toBe(true);
    expect(plan.bundleRejection?.failedCopyIndices.length).toBeGreaterThan(0);
  });

  it("rejects the entire bundle when a rotated copy penetrates below the ground plane (z < 0)", () => {
    // Horizontal axis along +Y at z = 0.35 m: original strut sits at +Z (z = 0.70 m),
    // so copy 1 of n = 2 rotates 180° to z = 0.0 m and pod extends below ground (z < 0)!
    const tilt90 = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI / 2);
    const project = makeRocketRadialProject({
      socketCount: 4,
      coreOrientation: tilt90,
      corePosition: { x: 0, y: 0, z: 0.35 },
    });

    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 4,
      axisSnapPointId: "axis-top",
    });

    expect(plan.accepted).toBe(false);
    expect(plan.command).toBeNull();
    expect(plan.bundleRejection?.violations.some((v) => v.code === "below_ground")).toBe(true);
  });

  it("rejects the entire bundle when one copy lacks a matching free parent snap point", () => {
    // Core only has 3 sockets (`0°, 120°, 240°`), so `n = 4` (`90°, 180°, 270°`) fails snap match.
    const project = makeRocketRadialProject({ socketCount: 3 });

    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 4,
      axisSnapPointId: "axis-top",
    });

    expect(plan.accepted).toBe(false);
    expect(plan.command).toBeNull();
    expect(plan.bundleRejection?.failedCopyIndices).toEqual([1, 2, 3]);
    expect(plan.bundleRejection?.violations.every((v) => v.code === "invalid_snap")).toBe(true);
  });

  it("rejects the entire bundle when an unattached copy would be floating in mid-air", () => {
    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [],
        parts: [makeStrutPart()],
        instances: [
          {
            id: "strut-air",
            part: "strut",
            parameters: [],
            material: null,
            pose: { badge: "declared", source: SRC, position: { x: 0.4, y: 0, z: 1.5 }, orientation: IDENTITY_QUAT },
          },
        ],
        joints: [],
        actuators: [],
      },
    };

    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-air",
      count: 3,
      axis: { origin: { x: 0, y: 0, z: 1.5 }, direction: { x: 0, y: 0, z: 1 } },
    });

    expect(plan.accepted).toBe(false);
    expect(plan.command).toBeNull();
    expect(plan.bundleRejection?.violations.every((v) => v.code === "floating")).toBe(true);
  });

  it("maps server validator `Rejected` reasons onto exact offending copy index & rolls back controller state", () => {
    const published: Publish[] = [];
    const ctrl = new RadialSymmetryController({
      onPublish: (msg) => published.push(msg),
    });
    const project = makeRocketRadialProject({ socketCount: 12 });

    const { result, group } = ctrl.applyRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 4,
      axisSnapPointId: "axis-top",
      baseRevision: 0,
    });
    expect(result.accepted).toBe(true);
    expect(group).not.toBeNull();
    expect(published.length).toBe(1);
    expect(ctrl.getAppliedToast()?.titleKo).toBe("방사 대칭 3개 적용");

    const copy2PodId = result.copies[1]!.instanceIdMap["pod-0"]!;
    const serverRejected: Rejected = {
      type: "rejected",
      id: published[0]!.id,
      reasons: [
        {
          code: "overlap",
          message: `instance ${copy2PodId} overlaps terrain prop ramp-1`,
          ids: [{ kind: "instance", id: copy2PodId }],
        },
      ],
    };

    const report = ctrl.handleServerRejected(serverRejected);
    expect(report).not.toBeNull();
    expect(report!.failedCopyIndices).toEqual([2]);
    expect(report!.cleanCopyIndices).toEqual([1, 3]);
    expect(report!.summaryKo).toBe(
      "복제 3개 중 1개가 규칙에 걸려 전체를 놓지 않았습니다. 원본은 그대로입니다",
    );
    expect(report!.violations[0]?.lineKo).toContain("복제본 2 · 겹침");
    expect(ctrl.getAppliedToast()).toBeNull();
    expect(ctrl.listGroups().length).toBe(0);

    // Direct standalone mapper test with `commands[i]` fallback when `ids` is empty.
    const fallbackReport = mapServerRejectionToBundleReport({
      kind: "radial",
      rejected: {
        reasons: [
          {
            code: "invalid_snap",
            message: "commands[0] (add_instance): snap mismatch",
            ids: [],
          },
        ],
      },
      copyInstanceIds: new Map([
        [1, ["a-1"]],
        [2, ["a-2"]],
      ]),
      commands: [{ type: "add_instance", instance: { ...project.design!.instances![1]!, id: "a-1" } }],
    });
    expect(fallbackReport.failedCopyIndices).toEqual([1]);
    expect(fallbackReport.cleanCopyIndices).toEqual([2]);
  });

  it("enforces all-or-nothing bundle rejection & single-step undo for planar mirror symmetry as well", () => {
    const project = makeRocketRadialProject({ socketCount: 4 });
    // Mirror `strut-0` + `pod-0` across X=0 onto `-X` socket (`radial-2`).
    const okMirror = planValidatedPlanarMirror({
      project,
      instanceIds: ["strut-0", "pod-0"],
      plane: { axis: "x", offsetM: 0 },
      commandId: "planar-ok",
      baseRevision: 0,
    });
    expect(okMirror.accepted).toBe(true);
    expect(okMirror.command?.type).toBe("batch");

    const undoRun = runDocumentProtocol(project, [
      okMirror.publish!,
      buildUndoRedoRequest({ id: "undo-planar", action: "undo" }),
    ]);
    expect(undoRun.replies[0]?.type).toBe("accepted");
    expect(undoRun.replies[1]?.type).toBe("accepted");
    expect(undoRun.finalProject).toEqual(project);

    // Now place an obstacle at `(-0.5, 0, 0.5)` so planar mirror overlaps -> whole bundle rejected.
    const blockedProject = makeRocketRadialProject({
      socketCount: 4,
      extraParts: [makeObstaclePart(0.18)],
      extraInstances: [
        {
          id: "blocker-1",
          part: "obstacle-block",
          parameters: [],
          material: null,
          pose: { badge: "declared", source: SRC, position: { x: -0.5, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
        },
      ],
    });

    const rejectedMirror = planValidatedPlanarMirror({
      project: blockedProject,
      instanceIds: ["strut-0", "pod-0"],
      plane: { axis: "x", offsetM: 0 },
      commandId: "planar-blocked",
      baseRevision: 0,
    });
    expect(rejectedMirror.accepted).toBe(false);
    expect(rejectedMirror.command).toBeNull();
    expect(rejectedMirror.publish).toBeNull();
    expect(rejectedMirror.bundleRejection?.kind).toBe("planar");
    expect(rejectedMirror.bundleRejection?.violations[0]?.code).toBe("overlap");
  });
});

// ---------------------------------------------------------------------------
// 5. Symmetry Group Metadata: Edit (No Propagation), Unlink, Break, Delete
// ---------------------------------------------------------------------------

describe("symmetry group edit, unlink, break, and atomic delete rules (B-11)", () => {
  it("never propagates post-placement edits to siblings, unlinks edited member, and breaks when < 2 linked remain", () => {
    const project = makeRocketRadialProject({ socketCount: 12 });
    const plan = planRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      count: 3,
      axisSnapPointId: "axis-top",
      commandId: "rad-3-group",
    });
    const group0 = createRadialSymmetryGroupRecord(plan, "sym-1")!;
    expect(group0.status).toBe("active");
    expect(group0.linkageMode).toBe("independent");
    expect(group0.copies.length).toBe(3);

    // Edit copy 1's strut -> never propagates to siblings, copy 1 unlinked, copies 0 & 2 remain active.
    const copy1Strut = plan.copies[0]!.instanceIdMap["strut-0"]!;
    const edit1 = resolveSymmetryMemberEdit(group0, copy1Strut);
    expect(edit1.propagatedToSiblings).toBe(false);
    expect(edit1.unlinkedInstanceId).toBe(copy1Strut);
    expect(edit1.groupBroken).toBe(false);
    expect(edit1.group.status).toBe("active");
    expect(edit1.group.copies[1]!.unlinked).toBe(true);
    expect(edit1.group.copies[0]!.unlinked).toBe(false);
    expect(edit1.group.copies[2]!.unlinked).toBe(false);

    // Edit copy 2 -> only 1 linked copy remains (< 2), so group transitions to `broken`.
    const copy2Strut = plan.copies[1]!.instanceIdMap["strut-0"]!;
    const edit2 = resolveSymmetryMemberEdit(edit1.group, copy2Strut);
    expect(edit2.propagatedToSiblings).toBe(false);
    expect(edit2.groupBroken).toBe(true);
    expect(edit2.group.status).toBe("broken");
    expect(edit2.group.brokenReasonKo).toContain("2개 미만");

    // Explicit break on a fresh planar group transitions immediately to `broken`.
    const mirror = planValidatedPlanarMirror({
      project: makeRocketRadialProject({ socketCount: 4 }),
      instanceIds: ["strut-0", "pod-0"],
      plane: { axis: "x", offsetM: 0 },
      commandId: "planar-group",
    });
    const planarGroup = createPlanarSymmetryGroupRecord(mirror.mirror, "sym-planar")!;
    expect(planarGroup.status).toBe("active");
    const unlinkedPlanar = unlinkInstanceFromSymmetryGroup(planarGroup, "strut-0");
    expect(unlinkedPlanar.status).toBe("broken");

    const brokenDirect = breakSymmetryGroup(group0);
    expect(brokenDirect.status).toBe("broken");
    expect(brokenDirect.copies.every((c) => c.unlinked)).toBe(true);
  });

  it("supports controller lifecycle (toolbar, apply, toast, atomic undo, notifyMemberEdited, atomic group delete)", () => {
    const published: Publish[] = [];
    const requests: Request[] = [];
    const ctrl = new RadialSymmetryController({
      onPublish: (m) => published.push(m),
      onRequest: (r) => requests.push(r),
    });
    const project = makeRocketRadialProject({ socketCount: 12 });

    ctrl.setMode("radial");
    ctrl.setCount(4);
    const toolbar = ctrl.buildToolbarState({
      project,
      rootInstanceId: "strut-0",
      axisSnapPointId: "axis-top",
    });
    expect(toolbar.mode).toBe("radial");
    expect(toolbar.radialEnabled).toBe(true);
    expect(toolbar.angleStepDeg).toBe(90);
    expect(toolbar.axisLabelKo).toBe("부모 스냅 포인트의 축");
    expect(toolbar.maxCount.badge).toBe("default");
    expect(toolbar.undoHintKo).toBe("복제는 한 번에 되돌립니다");

    const { result, group } = ctrl.applyRadialSymmetry({
      project,
      rootInstanceId: "strut-0",
      axisSnapPointId: "axis-top",
      baseRevision: 0,
    });
    expect(result.accepted).toBe(true);
    expect(group).not.toBeNull();
    expect(published.length).toBe(1);
    expect(ctrl.getAppliedToast()?.titleKo).toBe("방사 대칭 3개 적용");
    expect(ctrl.getAppliedToast()?.undoLabelKo).toBe("되돌리기");

    // Verify atomic delete of generated copies leaves only original + core.
    const afterApply = runDocumentProtocol(project, [published[0]!]).finalProject;
    const delPlan = planDeleteSymmetryGroup({
      project: afterApply,
      group: group!,
      copiesOnly: true,
      commandId: "del-copies",
      baseRevision: 1,
    });
    expect(delPlan.deletedInstanceIds.length).toBe(6);
    const afterDelete = runDocumentProtocol(afterApply, [delPlan.publish!]).finalProject;
    expect(afterDelete.design?.instances?.map((i) => i.id)).toEqual(["core-1", "strut-0", "pod-0"]);

    // Verify member edit notification enforces no-propagation rule.
    const copy1Id = result.copies[0]!.instanceIdMap["strut-0"]!;
    const resolutions = ctrl.notifyMemberEdited(copy1Id);
    expect(resolutions.length).toBe(1);
    expect(resolutions[0]!.propagatedToSiblings).toBe(false);
    expect(ctrl.getGroup(group!.groupId)?.copies[1]?.unlinked).toBe(true);

    // One-click undo request clears toast and removes group.
    const undoReq = ctrl.requestUndo();
    expect(undoReq.action).toBe("undo");
    expect(requests.length).toBe(1);
    expect(ctrl.getAppliedToast()).toBeNull();

    // Honesty check: no SC-15 forbidden wording appears in any generated labels or messages.
    const emittedText = [
      toolbar.axisLabelKo ?? "",
      toolbar.undoHintKo,
      resolutions[0]!.noticeKo,
    ].join(" ");
    for (const term of FORBIDDEN_RADIAL_SYMMETRY_TERMS) {
      expect(emittedText).not.toContain(term);
    }

    // Sanity check computePartLocalCoM for symmetric primitives returns exact origin.
    const corePart = project.design!.parts![0]!;
    const coreInst = project.design!.instances![0]!;
    expect(computePartLocalCoM(corePart, coreInst)).toEqual({ x: 0, y: 0, z: 0 });
  });
});
