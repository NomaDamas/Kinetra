import type {
  Actuator,
  Applied,
  Assumption,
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
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { DEFAULT_DUPLICATE_OFFSET_M } from "../src/assembly/index.ts";
import { buildUndoRedoRequest, quatFromAxisAngle } from "../src/gizmo/index.ts";
import {
  allocateDeterministicNameKey,
  computeProjectMassSummary,
  planDuplicateSubtree,
  selectSubassembly,
  SubassemblyController,
} from "../src/subassembly/index.ts";
import {
  createInitialDocumentState,
  distance3,
  evaluateAxisExpr,
  IDENTITY_QUAT,
  reduceDocumentServerMessage,
  resolveParameterMap,
  transformPoint,
} from "../src/viewport/index.ts";

const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const NAME_PATTERN_RE = /^[a-z][a-z0-9_]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;
const PLACEMENT_TOL_M = 1e-6;

const DECLARED_SRC = {
  ref: "User-declared rover wheel assembly test fixture",
  declared_by: "studio-test-founder",
  declared_at: "2026-12-08T00:00:00Z",
} as const;

const CITED_SRC = {
  ref: "ASM Handbook Vol. 2: Properties and Selection (Aluminum 6061-T6)",
  locator: "Table 2, p. 102",
  license: "CC-BY-4.0",
} as const;

const DEFAULT_SRC = {
  ref: "Kinetra part definition default parameter",
} as const;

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
    source: DECLARED_SRC,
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
    id: "al-6061",
    name: "알루미늄 6061-T6",
    density: { badge: "cite", source: CITED_SRC, value: 2700, unit: "kg/m^3" },
    yield_strength: { badge: "cite", source: CITED_SRC, value: 2.76e8, unit: "Pa" },
    elastic_modulus: { badge: "cite", source: CITED_SRC, value: 6.89e10, unit: "Pa" },
    friction: { badge: "default", source: DEFAULT_SRC, value: 0.45, unit: "1" },
  };
}

function makeRubberMaterial(): Material {
  return {
    id: "tire-rubber",
    name: "타이어 고무",
    density: { badge: "declared", source: DECLARED_SRC, value: 1150, unit: "kg/m^3" },
    yield_strength: { badge: "declared", source: DECLARED_SRC, value: 1.5e7, unit: "Pa" },
    elastic_modulus: { badge: "declared", source: DECLARED_SRC, value: 5e7, unit: "Pa" },
    friction: { badge: "declared", source: DECLARED_SRC, value: 0.85, unit: "1" },
  };
}

/** Chassis plate at origin with 4 side/corner sockets (`front-yp`, `front-ym`, `rear-yp`, `rear-ym`) and `top`. */
function makeChassisPart(): PartDef {
  const qPosY = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2); // +Z -> +Y
  const qNegY = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI / 2); // +Z -> -Y
  return {
    id: "chassis",
    name: "로버 차체",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "front-yp", kind: "mount", accepts: ["mount", "end"], x: 0.3, y: 0.25, z: 0, orientation: qPosY }),
      makeSnapPoint({ id: "front-ym", kind: "mount", accepts: ["mount", "end"], x: 0.3, y: -0.25, z: 0, orientation: qNegY }),
      makeSnapPoint({ id: "rear-yp", kind: "mount", accepts: ["mount", "end"], x: -0.3, y: 0.25, z: 0, orientation: qPosY }),
      makeSnapPoint({ id: "rear-ym", kind: "mount", accepts: ["mount", "end"], x: -0.3, y: -0.25, z: 0, orientation: qNegY }),
      makeSnapPoint({ id: "top", kind: "face", accepts: ["face"], x: 0, y: 0, z: 0.05 }),
    ],
    shape: {
      badge: "declared",
      source: DECLARED_SRC,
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

/** Parametric suspension arm along local +X (`end-a` at `-length/2`, `end-b` at `+length/2`). */
function makeArmPart(): PartDef {
  const qNegX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, -Math.PI / 2); // +Z -> -X
  const qPosX = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, Math.PI / 2); // +Z -> +X
  return {
    id: "arm",
    name: "서스펜션 암",
    parameters: [
      {
        name: "length",
        unit: "m",
        default: { badge: "default", source: DEFAULT_SRC, value: 0.3, unit: "m" },
        min: { badge: "default", source: DEFAULT_SRC, value: 0.1, unit: "m" },
        max: { badge: "default", source: DEFAULT_SRC, value: 1.5, unit: "m" },
      },
    ],
    specs: [],
    snap_points: [
      {
        badge: "declared",
        source: DECLARED_SRC,
        id: "end-a",
        kind: "end",
        accepts: ["mount", "end"],
        position: {
          x: { offset: 0, terms: [{ param: "length", factor: -0.5 }] },
          y: { offset: 0, terms: [] },
          z: { offset: 0, terms: [] },
        },
        orientation: qNegX,
      },
      {
        badge: "declared",
        source: DECLARED_SRC,
        id: "end-b",
        kind: "end",
        accepts: ["mount", "end", "axle"],
        position: {
          x: { offset: 0, terms: [{ param: "length", factor: 0.5 }] },
          y: { offset: 0, terms: [] },
          z: { offset: 0, terms: [] },
        },
        orientation: qPosX,
      },
    ],
    shape: {
      badge: "declared",
      source: DECLARED_SRC,
      components: [
        {
          id: "beam",
          primitive: {
            kind: "box",
            size_x: { offset: 0, terms: [{ param: "length", factor: 1 }] },
            size_y: { offset: 0.06, terms: [] },
            size_z: { offset: 0.06, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Motor hub with declared `mass_parameter` (`mass` in kg). */
function makeMotorPart(): PartDef {
  return {
    id: "hub-motor",
    name: "허브 모터",
    role: "motor",
    mass_parameter: "mass",
    parameters: [
      {
        name: "mass",
        unit: "kg",
        default: { badge: "default", source: DEFAULT_SRC, value: 0.85, unit: "kg" },
        min: { badge: "default", source: DEFAULT_SRC, value: 0.1, unit: "kg" },
        max: { badge: "default", source: DEFAULT_SRC, value: 20, unit: "kg" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "mount", kind: "axle", accepts: ["end", "axle"], x: 0, y: 0, z: 0 }),
      makeSnapPoint({ id: "shaft", kind: "shaft", accepts: ["hub", "shaft"], x: 0, y: 0, z: 0.08 }),
    ],
    shape: {
      badge: "declared",
      source: DECLARED_SRC,
      components: [
        {
          id: "stator",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.045, terms: [] },
            length: { offset: 0.08, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0.04, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Cylindrical wheel with material-driven mass (rubber density * cylinder volume). */
function makeWheelPart(): PartDef {
  return {
    id: "rover-wheel",
    name: "로버 바퀴",
    role: "wheel",
    parameters: [
      {
        name: "radius",
        unit: "m",
        default: { badge: "default", source: DEFAULT_SRC, value: 0.12, unit: "m" },
        min: { badge: "default", source: DEFAULT_SRC, value: 0.04, unit: "m" },
        max: { badge: "default", source: DEFAULT_SRC, value: 0.6, unit: "m" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "hub", kind: "hub", accepts: ["shaft"], x: 0, y: 0, z: -0.04 }),
    ],
    shape: {
      badge: "declared",
      source: DECLARED_SRC,
      components: [
        {
          id: "tire",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0, terms: [{ param: "radius", factor: 1 }] },
            length: { offset: 0.08, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0, terms: [] } },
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
    mass_parameter: "mass",
    parameters: [
      {
        name: "mass",
        unit: "kg",
        default: { badge: "default", source: DEFAULT_SRC, value: 2.5, unit: "kg" },
        min: { badge: "default", source: DEFAULT_SRC, value: 0.2, unit: "kg" },
        max: { badge: "default", source: DEFAULT_SRC, value: 50, unit: "kg" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "bottom", kind: "face", accepts: ["face"], x: 0, y: 0, z: -0.04 }),
    ],
    shape: {
      badge: "declared",
      source: DECLARED_SRC,
      components: [
        {
          id: "cell",
          primitive: {
            kind: "box",
            size_x: { offset: 0.2, terms: [] },
            size_y: { offset: 0.14, terms: [] },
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

function makeThrusterPart(): PartDef {
  return {
    id: "rcs-thruster",
    name: "자세 추력기",
    role: "thruster",
    mass_parameter: "mass",
    parameters: [
      {
        name: "mass",
        unit: "kg",
        default: { badge: "default", source: DEFAULT_SRC, value: 0.3, unit: "kg" },
        min: { badge: "default", source: DEFAULT_SRC, value: 0.05, unit: "kg" },
        max: { badge: "default", source: DEFAULT_SRC, value: 5, unit: "kg" },
      },
    ],
    specs: [],
    snap_points: [
      makeSnapPoint({ id: "mount", kind: "axle", accepts: ["end", "axle"], x: 0, y: 0, z: 0 }),
    ],
    shape: {
      badge: "declared",
      source: DECLARED_SRC,
      components: [
        {
          id: "nozzle",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.025, terms: [] },
            length: { offset: 0.06, terms: [] },
          },
          operation: "add",
          position: { x: { offset: 0, terms: [] }, y: { offset: 0, terms: [] }, z: { offset: 0.03, terms: [] } },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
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
 * Rover project with a multi-level wheel sub-assembly attached to `chassis-1/front-yp`:
 *   chassis-1 (at (0, 0, 0.2))
 *     ├── (fixed, top<->bottom) battery-1 (at (0, 0, 0.29))
 *     └── (fixed, front-yp<->end-a) arm-fl (length=0.4 m, local +X -> +Y, at (0.3, 0.45, 0.2))
 *           └── (fixed, end-b<->mount) motor-fl (mass=1.2 kg declared, local +Z -> +Y, at (0.3, 0.65, 0.2))
 *                 └── (hinge, shaft<->hub) wheel-fl (radius=0.14 m declared, tire-rubber, local +Z -> +Y, at (0.3, 0.77, 0.2))
 *   Actuator:
 *     - drive-fl: motor on `motor-fl`, driving `joint-motor-wheel-fl`, supplied by `battery-1`
 *   Bound assumptions:
 *     - `fl_arm_length` (editable) -> `arm-fl.length`
 *     - `fl_motor_mass` (editable) -> `motor-fl.mass`
 *     - `chassis_fixed_note` (editable=false) -> not bound to wheel assembly
 */
function makeRoverWheelSubassemblyProject(): Project {
  const qArmPosY = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2); // local +X -> +Y
  const qAxisPosY = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, -Math.PI / 2); // local +Z -> +Y

  return {
    world: { planet: "mars", terrain_props: [] },
    design: {
      materials: [makeAluminumMaterial(), makeRubberMaterial()],
      parts: [
        makeChassisPart(),
        makeArmPart(),
        makeMotorPart(),
        makeWheelPart(),
        makeBatteryPart(),
        makeThrusterPart(),
      ],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: "al-6061",
          pose: { badge: "declared", source: DECLARED_SRC, position: { x: 0, y: 0, z: 0.2 }, orientation: IDENTITY_QUAT },
        },
        {
          id: "battery-1",
          part: "battery-pack",
          parameters: [
            { name: "mass", badge: "declared", source: DECLARED_SRC, value: 3.0, unit: "kg" },
          ],
          material: null,
          pose: { badge: "declared", source: DECLARED_SRC, position: { x: 0, y: 0, z: 0.29 }, orientation: IDENTITY_QUAT },
        },
        {
          id: "arm-fl",
          part: "arm",
          parameters: [
            { name: "length", badge: "declared", source: DECLARED_SRC, value: 0.4, unit: "m" },
          ],
          material: "al-6061",
          pose: { badge: "declared", source: DECLARED_SRC, position: { x: 0.3, y: 0.45, z: 0.2 }, orientation: qArmPosY },
        },
        {
          id: "motor-fl",
          part: "hub-motor",
          parameters: [
            { name: "mass", badge: "declared", source: DECLARED_SRC, value: 1.2, unit: "kg" },
          ],
          material: null,
          pose: { badge: "declared", source: DECLARED_SRC, position: { x: 0.3, y: 0.65, z: 0.2 }, orientation: qAxisPosY },
        },
        {
          id: "wheel-fl",
          part: "rover-wheel",
          parameters: [
            { name: "radius", badge: "declared", source: DECLARED_SRC, value: 0.14, unit: "m" },
          ],
          material: "tire-rubber",
          pose: { badge: "declared", source: DECLARED_SRC, position: { x: 0.3, y: 0.77, z: 0.2 }, orientation: qAxisPosY },
        },
      ],
      joints: [
        {
          id: "joint-chassis-battery",
          kind: "fixed",
          a: { instance: "chassis-1", snap_point: "top" },
          b: { instance: "battery-1", snap_point: "bottom" },
          axis: null,
          limits: null,
          break_threshold: null,
        },
        {
          id: "joint-chassis-arm-fl",
          kind: "fixed",
          a: { instance: "chassis-1", snap_point: "front-yp" },
          b: { instance: "arm-fl", snap_point: "end-a" },
          axis: null,
          limits: null,
          break_threshold: { badge: "declared", source: DECLARED_SRC, value: 600, unit: "N" },
        },
        {
          id: "joint-arm-motor-fl",
          kind: "fixed",
          a: { instance: "arm-fl", snap_point: "end-b" },
          b: { instance: "motor-fl", snap_point: "mount" },
          axis: null,
          limits: null,
          break_threshold: { badge: "declared", source: DECLARED_SRC, value: 450, unit: "N" },
        },
        {
          id: "joint-motor-wheel-fl",
          kind: "hinge",
          a: { instance: "motor-fl", snap_point: "shaft" },
          b: { instance: "wheel-fl", snap_point: "hub" },
          axis: { badge: "declared", source: DECLARED_SRC, x: 0, y: 0, z: 1 },
          limits: null,
          break_threshold: { badge: "declared", source: DECLARED_SRC, value: 320, unit: "N" },
        },
      ],
      actuators: [
        {
          id: "drive-fl",
          kind: "motor",
          instance: "motor-fl",
          joint: "joint-motor-wheel-fl",
          supply: "battery-1",
        },
      ],
      schedule: {
        entries: [
          {
            type: "actuate",
            id: "sched-drive-fl",
            badge: "declared",
            source: DECLARED_SRC,
            actuator: "drive-fl",
            start: 0,
            end: 4,
            command: 0.8,
          },
        ],
      },
    },
    assumptions: {
      assumptions: [
        {
          key: "fl_arm_length",
          label: "Front-left arm length",
          value: { badge: "declared", source: DECLARED_SRC, value: 0.4, unit: "m" },
          distribution: { kind: "fixed" },
          confidence: "high",
          editable: true,
          binding: { kind: "instance_parameter", instance: "arm-fl", parameter: "length" },
        },
        {
          key: "fl_motor_mass",
          label: "Front-left motor mass",
          value: { badge: "declared", source: DECLARED_SRC, value: 1.2, unit: "kg" },
          distribution: {
            kind: "uniform",
            badge: "declared",
            source: DECLARED_SRC,
            low: 1.1,
            high: 1.3,
          },
          confidence: "med",
          editable: true,
          binding: { kind: "instance_parameter", instance: "motor-fl", parameter: "mass" },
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
  const materials = new Map((project.design?.materials ?? []).map((m) => [m.id, m]));
  const instances = new Map<string, Instance>();

  for (const inst of project.design?.instances ?? []) {
    if (!ID_PATTERN_RE.test(inst.id)) throw new Error(`invalid instance id ${inst.id}`);
    if (instances.has(inst.id)) throw new Error(`duplicate instance id ${inst.id}`);
    if (!parts.has(inst.part)) throw new Error(`unknown part ${inst.part}`);
    if (inst.material != null && !materials.has(inst.material)) {
      throw new Error(`unknown material ${inst.material} on ${inst.id}`);
    }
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

  const seenKeys = new Set<string>();
  const seenBindings = new Set<string>();
  for (const assumption of project.assumptions?.assumptions ?? []) {
    if (!NAME_PATTERN_RE.test(assumption.key)) {
      throw new Error(`invalid assumption key ${assumption.key}`);
    }
    if (seenKeys.has(assumption.key)) throw new Error(`duplicate assumption key ${assumption.key}`);
    seenKeys.add(assumption.key);

    const binding = assumption.binding;
    if (binding?.kind === "instance_parameter") {
      const targetInst = instances.get(binding.instance);
      if (!targetInst) {
        throw new Error(`dangling assumption binding ${assumption.key} -> ${binding.instance}`);
      }
      const part = parts.get(targetInst.part)!;
      if (!(part.parameters ?? []).some((p) => p.name === binding.parameter)) {
        throw new Error(`unknown parameter ${binding.parameter} on ${part.id}`);
      }
      const bKey = `instance_parameter:${binding.instance}:${binding.parameter}`;
      if (seenBindings.has(bKey)) throw new Error(`duplicate assumption binding ${bKey}`);
      seenBindings.add(bKey);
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
      if (cmd.assumption.editable === false) {
        throw new Error(`cannot add non-editable assumption ${cmd.assumption.key}`);
      }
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
  readonly historyLength: number;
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
      cursor -= 1;
      revision += 1;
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
      cursor += 1;
      revision += 1;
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

  return { steps, finalProject: project, finalRevision: revision, historyLength: cursor };
}

// ---------------------------------------------------------------------------
// Tests (`B-12`, issue #444) — `pnpm --filter studio test -- duplicate-subtree`
// ---------------------------------------------------------------------------

describe("subassembly closure & duplicate-subtree (B-12)", () => {
  it("selectSubassembly (descendants) collects the root + all descendant parts, internal joints & actuators, while cleanly excluding external parent boundary joints", () => {
    const project = makeRoverWheelSubassemblyProject();
    const sel = selectSubassembly({
      project,
      rootInstanceId: "arm-fl",
    });

    expect(sel.mode).toBe("descendants");
    expect(sel.rootInstanceIds).toEqual(["arm-fl"]);
    expect(sel.instanceIds).toEqual(["arm-fl", "motor-fl", "wheel-fl"]);
    expect(sel.internalJoints.map((j) => j.id)).toEqual([
      "joint-arm-motor-fl",
      "joint-motor-wheel-fl",
    ]);
    expect(sel.externalBoundaryJoints).toHaveLength(1);
    expect(sel.externalBoundaryJoints[0]).toMatchObject({
      joint: { id: "joint-chassis-arm-fl" },
      insideEnd: "b",
      insideInstanceId: "arm-fl",
      insideSnapPointId: "end-a",
      outsideInstanceId: "chassis-1",
      outsideSnapPointId: "front-yp",
    });
    expect(sel.internalActuators.map((a) => a.id)).toEqual(["drive-fl"]);
    expect(sel.excludedBoundaryActuators).toEqual([]);
    expect(sel.boundAssumptions.map((a) => a.key)).toEqual(["fl_arm_length", "fl_motor_mass"]);
  });

  it("selectSubassembly supports connected, explicit, stopAtInstanceIds, and excludeJointIds cut modes", () => {
    const project = makeRoverWheelSubassemblyProject();

    const connected = selectSubassembly({
      project,
      rootInstanceId: "wheel-fl",
      mode: "connected",
    });
    expect(connected.instanceIds).toEqual([
      "chassis-1",
      "battery-1",
      "arm-fl",
      "motor-fl",
      "wheel-fl",
    ]);
    expect(connected.externalBoundaryJoints).toEqual([]);

    const stoppedAtChassis = selectSubassembly({
      project,
      rootInstanceId: "wheel-fl",
      mode: "connected",
      stopAtInstanceIds: ["chassis-1"],
    });
    expect(stoppedAtChassis.instanceIds).toEqual(["arm-fl", "motor-fl", "wheel-fl"]);
    expect(stoppedAtChassis.externalBoundaryJoints.map((b) => b.joint.id)).toEqual([
      "joint-chassis-arm-fl",
    ]);

    // Cutting `joint-motor-wheel-fl` excludes `wheel-fl` and cleanly excludes the boundary motor actuator.
    const cutMotor = selectSubassembly({
      project,
      rootInstanceId: "arm-fl",
      excludeJointIds: ["joint-motor-wheel-fl"],
    });
    expect(cutMotor.instanceIds).toEqual(["arm-fl", "motor-fl"]);
    expect(cutMotor.internalJoints.map((j) => j.id)).toEqual(["joint-arm-motor-fl"]);
    expect(cutMotor.externalBoundaryJoints.map((b) => b.joint.id)).toEqual([
      "joint-chassis-arm-fl",
      "joint-motor-wheel-fl",
    ]);
    expect(cutMotor.internalActuators).toEqual([]);
    expect(cutMotor.excludedBoundaryActuators.map((a) => a.id)).toEqual(["drive-fl"]);

    const explicit = selectSubassembly({
      project,
      seedInstanceIds: ["motor-fl", "wheel-fl"],
      mode: "explicit",
    });
    expect(explicit.instanceIds).toEqual(["motor-fl", "wheel-fl"]);
    expect(explicit.internalJoints.map((j) => j.id)).toEqual(["joint-motor-wheel-fl"]);
    expect(explicit.externalBoundaryJoints.map((b) => b.joint.id)).toEqual(["joint-arm-motor-fl"]);
    expect(explicit.internalActuators.map((a) => a.id)).toEqual(["drive-fl"]);
  });

  it("duplicate-subtree clones parts, internal joints, actuators, materials, and declared-value badges with exact joint-count and total-mass increase, and reverses completely in one undo", () => {
    const project = makeRoverWheelSubassemblyProject();
    const massBefore = computeProjectMassSummary(project);
    const jointsBefore = project.design?.joints?.length ?? 0;

    // Analytic check of source wheel sub-assembly mass:
    //   arm-fl:   al-6061 (2700 kg/m^3) * (0.4 * 0.06 * 0.06 m^3) = 3.888 kg
    //   motor-fl: declared mass_parameter = 1.2 kg
    //   wheel-fl: tire-rubber (1150 kg/m^3) * (pi * 0.14^2 * 0.08 m^3)
    const expectedSubtreeMassKg =
      2700 * (0.4 * 0.06 * 0.06) + 1.2 + 1150 * (Math.PI * 0.14 * 0.14 * 0.08);

    const plan = planDuplicateSubtree({
      project,
      rootInstanceId: "arm-fl",
      offsetM: { x: -0.6, y: 0, z: 0 },
      commandId: "cmd-dup-subtree-1",
      baseRevision: 0,
      origin: "mouse",
    });

    expect(plan.sourceMass.complete).toBe(true);
    expect(plan.sourceMass.totalMassKg).toBeCloseTo(expectedSubtreeMassKg, 10);

    // Must be ONE atomic CommandBatch.
    expect(plan.command?.type).toBe("batch");
    expect(plan.commands.map((c) => c.type)).toEqual([
      "add_instance",
      "add_instance",
      "add_instance",
      "add_joint",
      "add_joint",
      "add_actuator",
      "add_assumption",
      "add_assumption",
    ]);

    // Deterministic unique IDs & NAME_PATTERN keys.
    expect(plan.instanceIdMap).toEqual({
      "arm-fl": "arm-fl-copy",
      "motor-fl": "motor-fl-copy",
      "wheel-fl": "wheel-fl-copy",
    });
    expect(plan.jointIdMap).toEqual({
      "joint-arm-motor-fl": "joint-arm-motor-fl-copy",
      "joint-motor-wheel-fl": "joint-motor-wheel-fl-copy",
    });
    expect(plan.actuatorIdMap).toEqual({
      "drive-fl": "drive-fl-copy",
    });
    expect(plan.assumptionKeyMap).toEqual({
      fl_arm_length: "fl_arm_length_copy",
      fl_motor_mass: "fl_motor_mass_copy",
    });

    // Materials, parameter overrides, and V5 declared-value badges & sources are preserved verbatim.
    const clonedArm = plan.createdInstances.find((i) => i.id === "arm-fl-copy")!;
    const clonedMotor = plan.createdInstances.find((i) => i.id === "motor-fl-copy")!;
    const clonedWheel = plan.createdInstances.find((i) => i.id === "wheel-fl-copy")!;

    expect(clonedArm.material).toBe("al-6061");
    expect(clonedArm.parameters).toEqual([
      { name: "length", badge: "declared", source: DECLARED_SRC, value: 0.4, unit: "m" },
    ]);
    expect(clonedArm.pose.badge).toBe("declared");
    expect(clonedArm.pose.source.declared_by).toBe("studio-test-founder");
    expect(clonedArm.pose.source.declared_at).toBe("2026-12-08T00:00:00Z");

    expect(clonedMotor.material).toBeNull();
    expect(clonedMotor.parameters).toEqual([
      { name: "mass", badge: "declared", source: DECLARED_SRC, value: 1.2, unit: "kg" },
    ]);
    expect(clonedWheel.material).toBe("tire-rubber");
    expect(clonedWheel.parameters).toEqual([
      { name: "radius", badge: "declared", source: DECLARED_SRC, value: 0.14, unit: "m" },
    ]);

    // Internal joints preserve kind, axis, break_threshold + badges, and exclude boundary joint to chassis-1.
    const clonedHinge = plan.createdInternalJoints.find((j) => j.id === "joint-motor-wheel-fl-copy")!;
    expect(clonedHinge.kind).toBe("hinge");
    expect(clonedHinge.a).toEqual({ instance: "motor-fl-copy", snap_point: "shaft" });
    expect(clonedHinge.b).toEqual({ instance: "wheel-fl-copy", snap_point: "hub" });
    expect(clonedHinge.axis).toEqual({ badge: "declared", source: DECLARED_SRC, x: 0, y: 0, z: 1 });
    expect(clonedHinge.break_threshold).toEqual({
      badge: "declared",
      source: DECLARED_SRC,
      value: 320,
      unit: "N",
    });

    // Actuator points to cloned motor & cloned hinge joint, and shares external battery-1.
    expect(plan.createdActuators).toEqual([
      {
        id: "drive-fl-copy",
        kind: "motor",
        instance: "motor-fl-copy",
        joint: "joint-motor-wheel-fl-copy",
        supply: "battery-1",
      },
    ]);

    // Bound editable assumptions preserve badge, source, distribution, and rebind to cloned instances.
    expect(plan.createdAssumptions).toHaveLength(2);
    expect(plan.createdAssumptions[1]).toMatchObject({
      key: "fl_motor_mass_copy",
      value: { badge: "declared", source: DECLARED_SRC, value: 1.2, unit: "kg" },
      distribution: { kind: "uniform", badge: "declared", source: DECLARED_SRC, low: 1.1, high: 1.3 },
      binding: { kind: "instance_parameter", instance: "motor-fl-copy", parameter: "mass" },
    });

    // Apply via document protocol -> verify joint count delta, mass delta, and snap coincidence.
    const appliedRun = runDocumentProtocol(project, [plan.publish!]);
    expect(appliedRun.steps[0]?.reply.type).toBe("accepted");
    expect(appliedRun.historyLength).toBe(1);

    const afterClone = appliedRun.finalProject;
    const jointsAfter = afterClone.design?.joints?.length ?? 0;
    const massAfter = computeProjectMassSummary(afterClone);

    // DoD assertion: joint count increase equals internal joint count of source sub-assembly (2),
    // and total mass increase equals source sub-assembly mass.
    expect(jointsAfter - jointsBefore).toBe(plan.selection.internalJoints.length);
    expect(massAfter.complete).toBe(true);
    expect(massAfter.totalMassKg - massBefore.totalMassKg).toBeCloseTo(expectedSubtreeMassKg, 10);

    // Every internal joint snap pair on the clone coincides within PLACEMENT_TOL_M.
    for (const j of plan.createdInternalJoints) {
      const pA = snapWorldPos(afterClone, j.a.instance, j.a.snap_point);
      const pB = snapWorldPos(afterClone, j.b.instance, j.b.snap_point);
      expect(distance3(pA, pB)).toBeLessThanOrEqual(PLACEMENT_TOL_M);
    }

    // DoD assertion: ONE single undo completely removes every cloned part, joint, actuator, and assumption.
    const undoReq = buildUndoRedoRequest({ id: "req-undo-subtree-1", action: "undo" });
    const roundTrip = runDocumentProtocol(project, [plan.publish!, undoReq]);
    expect(roundTrip.steps[0]?.reply.type).toBe("accepted");
    expect(roundTrip.steps[1]?.reply.type).toBe("accepted");
    expect(roundTrip.historyLength).toBe(0);
    expect(roundTrip.finalProject).toEqual(project);
  });

  it("duplicate-subtree attaches rigidly onto another chassis socket (with rotation!) in one atomic CommandBatch and undoes in one step", () => {
    const project = makeRoverWheelSubassemblyProject();
    const massBefore = computeProjectMassSummary(project);
    const jointsBefore = project.design?.joints?.length ?? 0;

    // Attach the front-left (+Y) wheel assembly onto the rear-right (-Y) socket `chassis-1/rear-ym`.
    // The rigid transform rotates the entire 3-part assembly 180 deg so arm, motor, and wheel all
    // extend cleanly along -Y while keeping every internal snap point coincident to < 1e-12 m.
    const plan = planDuplicateSubtree({
      project,
      rootInstanceId: "arm-fl",
      attach: {
        target: { instance: "chassis-1", snap_point: "rear-ym" },
        jointKind: "fixed",
        breakThreshold: { badge: "declared", source: DECLARED_SRC, value: 600, unit: "N" },
      },
      idSuffix: "rr",
      commandId: "cmd-attach-rr",
      baseRevision: 0,
      origin: "mouse",
    });

    expect(plan.attachmentJoint).not.toBeNull();
    expect(plan.attachmentJoint?.a).toEqual({ instance: "chassis-1", snap_point: "rear-ym" });
    expect(plan.attachmentJoint?.b).toEqual({ instance: "arm-fl-rr", snap_point: "end-a" });
    expect(plan.createdInternalJoints).toHaveLength(2);
    expect(plan.createdJoints).toHaveLength(3);
    expect(plan.command?.type).toBe("batch");

    const appliedRun = runDocumentProtocol(project, [plan.publish!]);
    expect(appliedRun.steps[0]?.reply.type).toBe("accepted");
    const afterAttach = appliedRun.finalProject;

    // Joint increase = 2 internal joints + 1 new attachment joint = 3.
    expect((afterAttach.design?.joints?.length ?? 0) - jointsBefore).toBe(3);

    // Total mass increase equals source sub-assembly mass.
    const massAfter = computeProjectMassSummary(afterAttach);
    expect(massAfter.totalMassKg - massBefore.totalMassKg).toBeCloseTo(
      plan.sourceMass.totalMassKg,
      10,
    );

    // Rigid geometry check: arm extends along -Y from (-0.3, -0.25, 0.2), motor at y=-0.65, wheel at y=-0.77.
    const rrArm = afterAttach.design!.instances!.find((i) => i.id === "arm-fl-rr")!;
    const rrMotor = afterAttach.design!.instances!.find((i) => i.id === "motor-fl-rr")!;
    const rrWheel = afterAttach.design!.instances!.find((i) => i.id === "wheel-fl-rr")!;

    expect(rrArm.pose.position.x).toBeCloseTo(-0.3, 6);
    expect(rrArm.pose.position.y).toBeCloseTo(-0.45, 6);
    expect(rrArm.pose.position.z).toBeCloseTo(0.2, 6);

    expect(rrMotor.pose.position.x).toBeCloseTo(-0.3, 6);
    expect(rrMotor.pose.position.y).toBeCloseTo(-0.65, 6);
    expect(rrMotor.pose.position.z).toBeCloseTo(0.2, 6);

    expect(rrWheel.pose.position.x).toBeCloseTo(-0.3, 6);
    expect(rrWheel.pose.position.y).toBeCloseTo(-0.77, 6);
    expect(rrWheel.pose.position.z).toBeCloseTo(0.2, 6);

    // All 3 created joints (attachment + 2 internal) coincide within PLACEMENT_TOL_M.
    for (const j of plan.createdJoints) {
      const pA = snapWorldPos(afterAttach, j.a.instance, j.a.snap_point);
      const pB = snapWorldPos(afterAttach, j.b.instance, j.b.snap_point);
      expect(distance3(pA, pB)).toBeLessThanOrEqual(PLACEMENT_TOL_M);
    }

    // Single undo removes the entire attached clone including its attachment joint.
    const undoReq = buildUndoRedoRequest({ id: "undo-attach-rr", action: "undo" });
    const roundTrip = runDocumentProtocol(project, [plan.publish!, undoReq]);
    expect(roundTrip.steps[1]?.reply.type).toBe("accepted");
    expect(roundTrip.finalProject).toEqual(project);
  });

  it("duplicate-subtree emits the exact same CommandBatch across all input origins (mouse, agent, voice, xr, mcp)", () => {
    const project = makeRoverWheelSubassemblyProject();
    const origins: readonly Origin[] = ["mouse", "agent", "voice", "xr", "mcp"];

    const results = origins.map((origin) =>
      planDuplicateSubtree({
        project,
        rootInstanceId: "arm-fl",
        offsetM: { x: -0.6, y: 0, z: 0 },
        commandId: `cmd-${origin}`,
        baseRevision: 3,
        origin,
      }),
    );

    const baselineCommand = results[0]!.command;
    expect(baselineCommand).not.toBeNull();
    expect(baselineCommand?.type).toBe("batch");

    for (let i = 0; i < origins.length; i += 1) {
      const res = results[i]!;
      expect(res.command).toEqual(baselineCommand);
      expect(res.publish).toEqual({
        type: "publish",
        id: `cmd-${origins[i]}`,
        base_revision: 3,
        command: baselineCommand,
        origin: origins[i],
      });
    }
  });

  it("duplicate-subtree remaps internal supply when battery is inside the cloned subtree and optionally clones schedule entries", () => {
    const project = makeRoverWheelSubassemblyProject();

    // Clone the entire connected rover (`chassis-1` root): battery-1 IS inside the cloned subtree.
    const plan = planDuplicateSubtree({
      project,
      rootInstanceId: "chassis-1",
      offsetM: { x: 2.0, y: 0, z: 0 },
      cloneScheduleEntries: true,
      commandId: "cmd-full-rover",
      baseRevision: 0,
    });

    expect(plan.selection.instanceIds).toEqual([
      "chassis-1",
      "battery-1",
      "arm-fl",
      "motor-fl",
      "wheel-fl",
    ]);
    expect(plan.selection.externalBoundaryJoints).toEqual([]);
    expect(plan.createdInternalJoints).toHaveLength(4);
    expect(plan.createdActuators).toEqual([
      {
        id: "drive-fl-copy",
        kind: "motor",
        instance: "motor-fl-copy",
        joint: "joint-motor-wheel-fl-copy",
        // Supply is remapped to the cloned battery because `battery-1` was cloned too!
        supply: "battery-1-copy",
      },
    ]);
    expect(plan.createdScheduleEntries).toHaveLength(1);
    expect(plan.createdScheduleEntries[0]).toMatchObject({
      type: "actuate",
      id: "sched-drive-fl-copy",
      actuator: "drive-fl-copy",
      badge: "declared",
      source: DECLARED_SRC,
      start: 0,
      end: 4,
      command: 0.8,
    });

    const applied = runDocumentProtocol(project, [plan.publish!]);
    expect(applied.steps[0]?.reply.type).toBe("accepted");
    const afterMass = computeProjectMassSummary(applied.finalProject);
    const beforeMass = computeProjectMassSummary(project);
    expect(afterMass.totalMassKg).toBeCloseTo(beforeMass.totalMassKg * 2, 10);
    expect(applied.finalProject.design?.joints?.length).toBe(
      (project.design?.joints?.length ?? 0) * 2,
    );

    const undoReq = buildUndoRedoRequest({ id: "undo-full", action: "undo" });
    const undone = runDocumentProtocol(project, [plan.publish!, undoReq]);
    expect(undone.finalProject).toEqual(project);
  });

  it("duplicate-subtree clones thrusters without joints, supports repeated collision-free clones, and skips non-editable assumptions", () => {
    const base = makeRoverWheelSubassemblyProject();
    const project: Project = {
      ...base,
      design: {
        ...base.design!,
        instances: [
          ...base.design!.instances!,
          {
            id: "thruster-fl",
            part: "rcs-thruster",
            parameters: [{ name: "mass", badge: "declared", source: DECLARED_SRC, value: 0.35, unit: "kg" }],
            material: null,
            pose: { badge: "declared", source: DECLARED_SRC, position: { x: 0.3, y: 0.65, z: 0.2 }, orientation: IDENTITY_QUAT },
          },
        ],
        actuators: [
          ...base.design!.actuators!,
          {
            id: "rcs-fl",
            kind: "thruster",
            instance: "thruster-fl",
            joint: null,
            supply: null,
          },
        ],
      },
      assumptions: {
        assumptions: [
          ...base.assumptions!.assumptions!,
          {
            key: "locked_arm_length",
            label: "System locked note",
            value: { badge: "default", source: DEFAULT_SRC, value: 0.4, unit: "m" },
            distribution: { kind: "fixed" },
            confidence: "high",
            editable: false,
            binding: { kind: "instance_parameter", instance: "arm-fl", parameter: "length" },
          },
        ],
      },
    };

    // Thruster alone: single seed with 1 thruster actuator -> batch([add_instance, add_actuator]).
    const thrusterPlan = planDuplicateSubtree({
      project,
      rootInstanceId: "thruster-fl",
      offsetM: { x: 0, y: 0.5, z: 0 },
      commandId: "dup-thruster",
    });
    expect(thrusterPlan.createdInstances.map((i) => i.id)).toEqual(["thruster-fl-copy"]);
    expect(thrusterPlan.createdActuators).toEqual([
      { id: "rcs-fl-copy", kind: "thruster", instance: "thruster-fl-copy", joint: null, supply: null },
    ]);

    // Non-editable assumption is tracked in skippedNonEditableAssumptions and NOT emitted via add_assumption.
    const armSel = selectSubassembly({ project, rootInstanceId: "arm-fl" });
    expect(armSel.skippedNonEditableAssumptions.map((a) => a.key)).toEqual(["locked_arm_length"]);

    // Repeated clones of `arm-fl` on the evolving project produce collision-free IDs (`-copy`, `-copy-2`).
    const first = planDuplicateSubtree({
      project: base,
      rootInstanceId: "arm-fl",
      offsetM: { x: -0.6, y: 0, z: 0 },
      commandId: "dup-1",
    });
    const afterFirst = runDocumentProtocol(base, [first.publish!]).finalProject;
    const second = planDuplicateSubtree({
      project: afterFirst,
      rootInstanceId: "arm-fl",
      offsetM: { x: -1.2, y: 0, z: 0 },
      commandId: "dup-2",
    });

    expect(second.instanceIdMap).toEqual({
      "arm-fl": "arm-fl-copy-2",
      "motor-fl": "motor-fl-copy-2",
      "wheel-fl": "wheel-fl-copy-2",
    });
    expect(second.jointIdMap).toEqual({
      "joint-arm-motor-fl": "joint-arm-motor-fl-copy-2",
      "joint-motor-wheel-fl": "joint-motor-wheel-fl-copy-2",
    });
    expect(second.assumptionKeyMap).toEqual({
      fl_arm_length: "fl_arm_length_copy_2",
      fl_motor_mass: "fl_motor_mass_copy_2",
    });

    const afterSecond = runDocumentProtocol(afterFirst, [second.publish!]);
    expect(afterSecond.steps[0]?.reply.type).toBe("accepted");
    for (const id of Object.values(second.instanceIdMap)) {
      expect(ID_PATTERN_RE.test(id)).toBe(true);
    }
    for (const key of Object.values(second.assumptionKeyMap)) {
      expect(NAME_PATTERN_RE.test(key)).toBe(true);
    }
  });

  it("duplicate-subtree validates attachment errors (occupied snap, incompatible snap, unknown target) and returns null for empty/unknown root", () => {
    const project = makeRoverWheelSubassemblyProject();

    // Unknown root -> empty no-op.
    const empty = planDuplicateSubtree({
      project,
      rootInstanceId: "nonexistent-part",
      commandId: "dup-empty",
    });
    expect(empty.command).toBeNull();
    expect(empty.publish).toBeNull();
    expect(empty.createdInstances).toEqual([]);

    // Default offset is DEFAULT_DUPLICATE_OFFSET_M when offsetM and attach are omitted.
    const singleLeaf = planDuplicateSubtree({
      project,
      rootInstanceId: "wheel-fl",
      cloneBoundAssumptions: false,
      commandId: "dup-leaf",
    });
    expect(singleLeaf.command?.type).toBe("add_instance");
    expect(singleLeaf.createdInstances[0]!.pose.position).toEqual({
      x: 0.3 + DEFAULT_DUPLICATE_OFFSET_M.x,
      y: 0.77 + DEFAULT_DUPLICATE_OFFSET_M.y,
      z: 0.2 + DEFAULT_DUPLICATE_OFFSET_M.z,
    });

    // Occupied target snap (`chassis-1/front-yp` is already joined to `arm-fl`).
    expect(() =>
      planDuplicateSubtree({
        project,
        rootInstanceId: "arm-fl",
        attach: { target: { instance: "chassis-1", snap_point: "front-yp" } },
      }),
    ).toThrow(/already occupied/i);

    // Incompatible snap (`chassis-1/top` is `face`, whereas `arm-fl/end-a` is `end` accepting `mount`/`end`).
    const projFreeTop: Project = {
      ...project,
      design: {
        ...project.design!,
        joints: project.design!.joints!.filter((j) => j.id !== "joint-chassis-battery"),
      },
    };
    expect(() =>
      planDuplicateSubtree({
        project: projFreeTop,
        rootInstanceId: "arm-fl",
        attach: { target: { instance: "chassis-1", snap_point: "top" } },
      }),
    ).toThrow(/incompatible/i);

    // `allocateDeterministicNameKey` enforces `NAME_PATTERN` even on hyphenated / long keys.
    const takenKeys = new Set<string>(["my_key_copy"]);
    const k1 = allocateDeterministicNameKey("My-Key!!", "copy", takenKeys);
    expect(k1).toBe("my_key_copy_2");
    expect(NAME_PATTERN_RE.test(k1)).toBe(true);
    const longKey = allocateDeterministicNameKey("a".repeat(64), "copy", new Set());
    expect(longKey.length).toBeLessThanOrEqual(64);
    expect(NAME_PATTERN_RE.test(longKey)).toBe(true);
  });

  it("SubassemblyController synchronizes cleanly with client DocumentChannel state across clone, undo, and redo", () => {
    const project = makeRoverWheelSubassemblyProject();
    const published: Publish[] = [];
    const controller = new SubassemblyController({
      origin: "xr",
      onPublish: (msg) => published.push(msg),
    });

    const cloneRes = controller.duplicateSubtree({
      project,
      rootInstanceId: "arm-fl",
      baseRevision: 0,
      attach: { target: { instance: "chassis-1", snap_point: "rear-yp" } },
    });

    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
    expect(cloneRes.publish).toEqual(published[0]);

    const undoReq = buildUndoRedoRequest({ id: "undo-xr-1", action: "undo", origin: "xr" });
    const redoReq = buildUndoRedoRequest({ id: "redo-xr-1", action: "redo", origin: "xr" });
    const run = runDocumentProtocol(project, [published[0]!, undoReq, redoReq]);

    expect(run.steps.every((s) => s.reply.type === "accepted")).toBe(true);

    // Feed initial snapshot + all 3 Applied diffs through the real studio document reducer.
    let docState = createInitialDocumentState();
    docState = reduceDocumentServerMessage(docState, {
      type: "snapshot",
      project_id: "rover-b12",
      epoch: "epoch-b12",
      revision: 0,
      project,
      verdict: "none",
    }).state;

    // 1. After clone applied -> 5 + 3 = 8 instances, 4 + 3 = 7 joints.
    docState = reduceDocumentServerMessage(docState, run.steps[0]!.applied!).state;
    expect(docState.project?.design?.instances).toHaveLength(8);
    expect(docState.project?.design?.joints).toHaveLength(7);
    expect(docState.project?.design?.actuators).toHaveLength(2);

    // 2. After single undo applied -> exact original project restored.
    docState = reduceDocumentServerMessage(docState, run.steps[1]!.applied!).state;
    expect(docState.project).toEqual(project);

    // 3. After single redo applied -> entire attached sub-assembly returns identically.
    docState = reduceDocumentServerMessage(docState, run.steps[2]!.applied!).state;
    expect(docState.project?.design?.instances).toHaveLength(8);
    expect(docState.project?.design?.joints).toHaveLength(7);
    expect(docState.project?.design?.actuators).toHaveLength(2);
  });
});
