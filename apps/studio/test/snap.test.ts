import type {
  AddInstance,
  AddJoint,
  Applied,
  Command,
  CommandBatch,
  EditCommand,
  Joint,
  MoveInstance,
  Origin,
  PartDef,
  Project,
  ProjectChanges,
  Publish,
  Quaternion,
  SnapPoint,
  Snapshot,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { quatFromAxisAngle } from "../src/gizmo/index.ts";
import {
  buildAddJointCommand,
  buildJointAxis,
  buildSnapMoveAndJoinCommand,
  buildSnapPlacePartCommand,
  checkSnapKindCompatibility,
  commitSnapPreview,
  computeAlignedSnapPose,
  DEFAULT_SNAP_MATCH_CONFIG,
  evaluateAxisAlignment,
  evaluatePartWorldSnapFrames,
  evaluateSnapPreview,
  findSnapCandidates,
  nextUniqueJointId,
  resolveSnapFacingRule,
  SnapController,
  SnapOverlay,
  suggestJointKindForSnapPair,
  validateSnapPair,
} from "../src/snap/index.ts";
import {
  createDefaultCamera,
  createInitialDocumentState,
  distance3,
  dot3,
  IDENTITY_QUAT,
  reduceDocumentServerMessage,
  type ViewportSize,
} from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const VIEWPORT_960x600: ViewportSize = { width: 960, height: 600 };
const SOURCE = { ref: "unit test snap fixture" };
const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;

function makeSnap(params: {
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
    source: SOURCE,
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

/** Plate 0.4 x 0.4 x 0.04 m with top/bottom `face` snaps and side `edge` snaps. */
function makePlatePart(): PartDef {
  return {
    id: "plate",
    name: "알루미늄 판",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "top",
        kind: "face",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: 0.02,
        orientation: IDENTITY_QUAT,
      }),
      makeSnap({
        id: "bottom",
        kind: "face",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: -0.02,
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      }),
      makeSnap({
        id: "edge-xp",
        kind: "edge",
        accepts: ["end", "edge"],
        x: 0.2,
        y: 0,
        z: 0,
        orientation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      }),
    ],
    shape: {
      badge: "declared",
      source: SOURCE,
      components: [
        {
          id: "plate-body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.4, terms: [] },
            size_z: { offset: 0.04, terms: [] },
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

/** Beam 0.2 x 0.04 x 0.04 m with `end-a` (-X), `end-b` (+X), `top` (+Z), `bottom` (-Z). */
function makeBeamPart(): PartDef {
  return {
    id: "beam",
    name: "알루미늄 빔",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "end-a",
        kind: "end",
        accepts: ["end", "edge", "face"],
        x: -0.1,
        y: 0,
        z: 0,
        orientation: { x: 0, y: -Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      }),
      makeSnap({
        id: "end-b",
        kind: "end",
        accepts: ["end", "edge", "face"],
        x: 0.1,
        y: 0,
        z: 0,
        orientation: { x: 0, y: Math.SQRT1_2, z: 0, w: Math.SQRT1_2 },
      }),
      makeSnap({
        id: "top",
        kind: "face",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: 0.02,
        orientation: IDENTITY_QUAT,
      }),
      makeSnap({
        id: "bottom",
        kind: "face",
        accepts: ["face", "end"],
        x: 0,
        y: 0,
        z: -0.02,
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      }),
    ],
    shape: {
      badge: "declared",
      source: SOURCE,
      components: [
        {
          id: "beam-body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.2, terms: [] },
            size_y: { offset: 0.04, terms: [] },
            size_z: { offset: 0.04, terms: [] },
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

/** Chassis with axle mounts (`axle_mount` accepting `shaft`) and a payload bed (`payload_seat`). */
function makeChassisPart(): PartDef {
  return {
    id: "chassis",
    name: "차대",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "axle-fl",
        kind: "axle_mount",
        accepts: ["shaft"],
        x: 0.1,
        y: 0.12,
        z: 0.05,
        // +Z points along +Y (outward left)
        orientation: { x: -Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 },
      }),
      makeSnap({
        id: "bed",
        kind: "payload_seat",
        accepts: ["payload_base"],
        x: 0,
        y: 0,
        z: 0.1,
        orientation: IDENTITY_QUAT,
      }),
    ],
    shape: {
      badge: "declared",
      source: SOURCE,
      components: [
        {
          id: "chassis-body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.36, terms: [] },
            size_y: { offset: 0.24, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0.05, terms: [] },
          },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

/** Wheel cylinder (radius 0.05 m, width 0.03 m) with inner `mount` (`shaft` accepting `axle_mount`). */
function makeWheelPart(): PartDef {
  return {
    id: "wheel",
    name: "바퀴",
    role: "wheel",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "mount",
        kind: "shaft",
        accepts: ["axle_mount"],
        x: 0,
        y: -0.015,
        z: 0,
        // +Z points along -Y (inward toward chassis axle)
        orientation: { x: Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 },
      }),
    ],
    shape: {
      badge: "declared",
      source: SOURCE,
      components: [
        {
          id: "wheel-body",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.05, terms: [] },
            length: { offset: 0.03, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          // Cylinder axis along local +Y
          orientation: { x: -Math.SQRT1_2, y: 0, z: 0, w: Math.SQRT1_2 },
        },
      ],
    },
  };
}

/** Thruster with `mount` (`face`) and `nozzle` (`nozzle`, accepts nothing). */
function makeThrusterPart(): PartDef {
  return {
    id: "thruster",
    name: "추력기",
    role: "thruster",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "mount",
        kind: "face",
        accepts: ["face", "surface"],
        x: 0,
        y: 0,
        z: -0.04,
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      }),
      makeSnap({
        id: "nozzle",
        kind: "nozzle",
        accepts: [],
        x: 0,
        y: 0,
        z: 0.04,
        orientation: IDENTITY_QUAT,
      }),
    ],
    shape: {
      badge: "declared",
      source: SOURCE,
      components: [
        {
          id: "thruster-body",
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.025, terms: [] },
            length: { offset: 0.08, terms: [] },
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

/** Separator part (role: "separator") that only allows `fixed` joints (`designspec.py`). */
function makeSeparatorPart(): PartDef {
  return {
    id: "separator",
    name: "분리기",
    role: "separator",
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "face_a",
        kind: "surface",
        accepts: ["face", "surface"],
        x: 0,
        y: 0,
        z: 0.02,
        orientation: IDENTITY_QUAT,
      }),
      makeSnap({
        id: "face_b",
        kind: "surface",
        accepts: ["face", "surface"],
        x: 0,
        y: 0,
        z: -0.02,
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      }),
    ],
    shape: {
      badge: "declared",
      source: SOURCE,
      components: [
        {
          id: "sep-body",
          primitive: {
            kind: "box",
            size_x: { offset: 0.1, terms: [] },
            size_y: { offset: 0.1, terms: [] },
            size_z: { offset: 0.04, terms: [] },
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

function makeBaseProject(): Project {
  const plate = makePlatePart();
  const beam = makeBeamPart();
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [plate, beam],
      instances: [
        {
          id: "plate-1",
          part: "plate",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: SOURCE,
            // Plate height is 0.04 -> center z = 0.02 rests flush on ground z = 0; top snap at z = 0.04
            position: { x: 0, y: 0, z: 0.02 },
            orientation: IDENTITY_QUAT,
          },
        },
      ],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
  };
}

// --- Pure TypeScript Document/History harness matching kinetra_core.commands + validator contract ---

interface HarnessStep {
  readonly accepted: boolean;
  readonly reason?: string;
  readonly applied: Applied | null;
}

function validatePose(pose: MoveInstance["pose"]): void {
  if (!pose.source?.ref || pose.source.ref.trim().length === 0) {
    throw new Error("pose.source.ref must be non-empty");
  }
  const q = pose.orientation;
  const norm = Math.hypot(q.x, q.y, q.z, q.w);
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > QUAT_NORM_TOL) {
    throw new Error(`pose.orientation must be unit quaternion (norm=${norm})`);
  }
}

function applyEdit(
  project: Project,
  cmd: EditCommand,
): { readonly project: Project; readonly inverse: EditCommand } {
  const design = project.design ?? { parts: [], instances: [], joints: [] };
  const parts = [...(design.parts ?? [])];
  const instances = [...(design.instances ?? [])];
  const joints = [...(design.joints ?? [])];

  switch (cmd.type) {
    case "add_part_def": {
      if (!ID_PATTERN_RE.test(cmd.part.id)) throw new Error(`invalid part id ${cmd.part.id}`);
      if (parts.some((p) => p.id === cmd.part.id)) throw new Error(`duplicate part ${cmd.part.id}`);
      parts.splice(cmd.index ?? parts.length, 0, cmd.part);
      return {
        project: { ...project, design: { ...design, parts } },
        inverse: { type: "remove_part_def", id: cmd.part.id },
      };
    }
    case "remove_part_def": {
      const idx = parts.findIndex((p) => p.id === cmd.id);
      if (idx < 0) throw new Error(`unknown part ${cmd.id}`);
      const removed = parts[idx]!;
      parts.splice(idx, 1);
      return {
        project: { ...project, design: { ...design, parts } },
        inverse: { type: "add_part_def", part: removed, index: idx },
      };
    }
    case "add_instance": {
      if (!ID_PATTERN_RE.test(cmd.instance.id)) {
        throw new Error(`invalid instance id ${cmd.instance.id}`);
      }
      if (instances.some((i) => i.id === cmd.instance.id)) {
        throw new Error(`duplicate instance ${cmd.instance.id}`);
      }
      if (!parts.some((p) => p.id === cmd.instance.part)) {
        throw new Error(`unknown part ${cmd.instance.part}`);
      }
      validatePose(cmd.instance.pose);
      instances.splice(cmd.index ?? instances.length, 0, cmd.instance);
      return {
        project: { ...project, design: { ...design, instances } },
        inverse: { type: "remove_instance", id: cmd.instance.id },
      };
    }
    case "remove_instance": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      const removed = instances[idx]!;
      instances.splice(idx, 1);
      return {
        project: { ...project, design: { ...design, instances } },
        inverse: { type: "add_instance", instance: removed, index: idx },
      };
    }
    case "move_instance": {
      const idx = instances.findIndex((i) => i.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance ${cmd.id}`);
      validatePose(cmd.pose);
      const prev = instances[idx]!;
      instances[idx] = { ...prev, pose: cmd.pose };
      return {
        project: { ...project, design: { ...design, instances } },
        inverse: { type: "move_instance", id: prev.id, pose: prev.pose },
      };
    }
    case "add_joint": {
      if (!ID_PATTERN_RE.test(cmd.joint.id)) throw new Error(`invalid joint id ${cmd.joint.id}`);
      if (joints.some((j) => j.id === cmd.joint.id)) {
        throw new Error(`duplicate joint ${cmd.joint.id}`);
      }
      if (cmd.joint.a.instance === cmd.joint.b.instance) {
        throw new Error(`self joint on ${cmd.joint.a.instance}`);
      }
      if (cmd.joint.kind === "fixed" && cmd.joint.axis != null) {
        throw new Error("fixed joint cannot carry axis");
      }
      // Verify both snap points exist, are unused, mutually compatible, and coincide within 1e-6 m
      const instA = instances.find((i) => i.id === cmd.joint.a.instance);
      const instB = instances.find((i) => i.id === cmd.joint.b.instance);
      if (!instA || !instB) throw new Error("joint references unknown instance");
      const partA = parts.find((p) => p.id === instA.part);
      const partB = parts.find((p) => p.id === instB.part);
      if (!partA || !partB) throw new Error("joint references missing part def");
      const frameA = evaluatePartWorldSnapFrames({
        instanceId: instA.id,
        part: partA,
        position: instA.pose.position,
        orientation: instA.pose.orientation,
        instanceParameters: instA.parameters,
      }).find((f) => f.snap.id === cmd.joint.a.snap_point);
      const frameB = evaluatePartWorldSnapFrames({
        instanceId: instB.id,
        part: partB,
        position: instB.pose.position,
        orientation: instB.pose.orientation,
        instanceParameters: instB.parameters,
      }).find((f) => f.snap.id === cmd.joint.b.snap_point);
      if (!frameA || !frameB) throw new Error("joint references missing snap point");
      const occupied = joints.some(
        (j) =>
          (j.a.instance === cmd.joint.a.instance && j.a.snap_point === cmd.joint.a.snap_point) ||
          (j.b.instance === cmd.joint.a.instance && j.b.snap_point === cmd.joint.a.snap_point) ||
          (j.a.instance === cmd.joint.b.instance && j.a.snap_point === cmd.joint.b.snap_point) ||
          (j.b.instance === cmd.joint.b.instance && j.b.snap_point === cmd.joint.b.snap_point),
      );
      if (occupied) throw new Error("snap point already occupied");
      const kindErr = checkSnapKindCompatibility({
        movingSnap: frameB.snap,
        targetSnap: frameA.snap,
        movingRef: cmd.joint.b,
        targetRef: cmd.joint.a,
      });
      if (kindErr) throw new Error(kindErr.messageKo);
      const gap = distance3(frameA.worldPosition, frameB.worldPosition);
      if (gap > DEFAULT_SNAP_MATCH_CONFIG.placementToleranceM) {
        throw new Error(`snap points are ${gap} m apart (> 1e-6 m)`);
      }
      joints.splice(cmd.index ?? joints.length, 0, cmd.joint);
      return {
        project: { ...project, design: { ...design, joints } },
        inverse: { type: "remove_joint", id: cmd.joint.id },
      };
    }
    case "remove_joint": {
      const idx = joints.findIndex((j) => j.id === cmd.id);
      if (idx < 0) throw new Error(`unknown joint ${cmd.id}`);
      const removed = joints[idx]!;
      joints.splice(idx, 1);
      return {
        project: { ...project, design: { ...design, joints } },
        inverse: { type: "add_joint", joint: removed, index: idx },
      };
    }
    default:
      throw new Error(`unsupported harness command ${cmd.type}`);
  }
}

function runSnapProtocol(
  initial: Project,
  messages: readonly (Publish | { readonly type: "undo"; readonly id: string })[],
): {
  readonly snapshot: Snapshot;
  readonly steps: readonly HarnessStep[];
  readonly finalProject: Project;
} {
  let project = initial;
  let revision = 0;
  const stack: { readonly origin: Origin; readonly inverse: Command }[] = [];
  const snapshot: Snapshot = {
    type: "snapshot",
    project_id: "snap-test",
    epoch: "epoch-snap-1",
    revision: 0,
    verdict: "none",
    project: initial,
  };
  const steps: HarnessStep[] = [];

  for (const msg of messages) {
    if (msg.type === "undo") {
      const entry = stack.pop();
      if (!entry) {
        steps.push({ accepted: false, reason: "nothing to undo", applied: null });
        continue;
      }
      let cur = project;
      const cmds = entry.inverse.type === "batch" ? entry.inverse.commands : [entry.inverse];
      for (const sub of cmds) {
        cur = applyEdit(cur, sub).project;
      }
      const changes: ProjectChanges = {
        parts: cur.design?.parts ?? [],
        instances: cur.design?.instances ?? [],
        joints: cur.design?.joints ?? [],
      };
      revision += 1;
      project = cur;
      steps.push({
        accepted: true,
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
      continue;
    }

    try {
      let cur = project;
      const inverses: EditCommand[] = [];
      const cmds = msg.command.type === "batch" ? msg.command.commands : [msg.command];
      for (const sub of cmds) {
        const res = applyEdit(cur, sub);
        cur = res.project;
        inverses.push(res.inverse);
      }
      inverses.reverse();
      const inverse: Command =
        inverses.length === 1
          ? inverses[0]!
          : ({ type: "batch", commands: inverses } satisfies CommandBatch);
      const changes: ProjectChanges = {
        parts: cur.design?.parts ?? [],
        instances: cur.design?.instances ?? [],
        joints: cur.design?.joints ?? [],
      };
      revision += 1;
      project = cur;
      stack.push({ origin: msg.origin, inverse });
      steps.push({
        accepted: true,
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
      steps.push({ accepted: false, reason: String(err), applied: null });
    }
  }

  return { snapshot, steps, finalProject: project };
}

describe("snap rules, facing conventions, and pose alignment (B-04b)", () => {
  it("resolves canonical facing rules and default joint kinds deterministically", () => {
    expect(resolveSnapFacingRule("face", "face")).toBe("opposed");
    expect(resolveSnapFacingRule("end", "edge")).toBe("opposed");
    expect(resolveSnapFacingRule("payload_base", "payload_seat")).toBe("opposed");
    expect(resolveSnapFacingRule("shaft", "axle_mount")).toBe("either");
    expect(resolveSnapFacingRule("spring_end", "spring_end")).toBe("either");

    expect(suggestJointKindForSnapPair({ movingKind: "face", targetKind: "face" })).toBe("fixed");
    expect(suggestJointKindForSnapPair({ movingKind: "shaft", targetKind: "axle_mount" })).toBe(
      "hinge",
    );
    expect(
      suggestJointKindForSnapPair({
        movingKind: "spring_end",
        targetKind: "spring_end",
        movingRole: "spring_damper",
      }),
    ).toBe("slider");
    // Separator always forces fixed joint
    expect(
      suggestJointKindForSnapPair({
        movingKind: "surface",
        targetKind: "face",
        movingRole: "separator",
      }),
    ).toBe("fixed");
  });

  it("computes closed-form aligned pose with < 1e-12 m residual gap and antiparallel face normals", () => {
    const project = makeBaseProject();
    const plate = project.design!.parts![0]!;
    const beam = project.design!.parts![1]!;

    const plateTop = evaluatePartWorldSnapFrames({
      instanceId: "plate-1",
      part: plate,
      position: { x: 0, y: 0, z: 0.02 },
      orientation: IDENTITY_QUAT,
    }).find((f) => f.snap.id === "top")!;

    // Beam held slightly above and tilted 15 deg around X
    const tiltedQ = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI / 12);
    const beamBottom = evaluatePartWorldSnapFrames({
      instanceId: "beam-1",
      part: beam,
      position: { x: 0.03, y: -0.02, z: 0.09 },
      orientation: tiltedQ,
    }).find((f) => f.snap.id === "bottom")!;

    const axisEval = evaluateAxisAlignment(beamBottom.axisZ, plateTop.axisZ, "opposed");
    expect(axisEval.facing).toBe("opposed");
    expect(axisEval.axisErrorRad).toBeCloseTo(Math.PI / 12, 6);

    const aligned = computeAlignedSnapPose({
      movingSnap: beamBottom,
      targetSnap: plateTop,
      facing: "opposed",
      quantizeRoll: true,
      rollStepRad: Math.PI / 2,
    });

    // Beam bottom (local z = -0.02) meets plate top (world z = 0.04) => beam center at (0, 0, 0.06)
    expect(aligned.position.x).toBeCloseTo(0, 9);
    expect(aligned.position.y).toBeCloseTo(0, 9);
    expect(aligned.position.z).toBeCloseTo(0.06, 9);
    expect(distance3(aligned.matedSnapWorldPosition, plateTop.worldPosition)).toBeLessThan(1e-12);
    expect(dot3(aligned.matedSnapWorldAxisZ, plateTop.axisZ)).toBeCloseTo(-1, 9);
  });

  it("selects the nearest compatible snap candidate deterministically among multiple targets", () => {
    const project = makeBaseProject();
    const plate = project.design!.parts![0]!;
    const beam = project.design!.parts![1]!;

    // Add a second plate at x = 0.6 m
    const twoPlateProject: Project = {
      ...project,
      design: {
        ...project.design!,
        instances: [
          ...project.design!.instances!,
          {
            id: "plate-2",
            part: "plate",
            parameters: [],
            material: null,
            pose: {
              badge: "declared",
              source: SOURCE,
              position: { x: 0.6, y: 0, z: 0.02 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
      },
    };

    // Place beam closer to plate-2/top (0.6, 0, 0.04) than plate-1/top (0, 0, 0.04)
    const search = findSnapCandidates({
      moving: {
        instanceId: "beam-1",
        partDef: beam,
        position: { x: 0.57, y: 0.01, z: 0.08 },
        orientation: IDENTITY_QUAT,
      },
      project: twoPlateProject,
    });

    expect(plate.id).toBe("plate");
    expect(search.best).not.toBeNull();
    expect(search.best!.targetSnap.ref).toEqual({ instance: "plate-2", snap_point: "top" });
    expect(search.best!.movingSnap.ref).toEqual({ instance: "beam-1", snap_point: "bottom" });
    expect(search.best!.jointKind).toBe("fixed");
    expect(search.best!.alignedPose.position).toEqual({ x: 0.6, y: 0, z: 0.06 });
    expect(search.primaryRejection).toBeNull();
  });

  it("snaps a wheel onto a chassis axle_mount with a hinge joint and exact shaft alignment", () => {
    const chassis = makeChassisPart();
    const wheel = makeWheelPart();
    const project: Project = {
      world: { planet: "earth", terrain_props: [] },
      design: {
        materials: [],
        parts: [chassis, wheel],
        instances: [
          {
            id: "chassis-1",
            part: "chassis",
            parameters: [],
            material: null,
            pose: {
              badge: "declared",
              source: SOURCE,
              position: { x: 0, y: 0, z: 0 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
        joints: [],
        actuators: [],
        schedule: { entries: [] },
      },
    };

    // Hold wheel near axle-fl (0.1, 0.12, 0.05) -> wheel center should land at (0.1, 0.135, 0.05)
    const search = findSnapCandidates({
      moving: {
        instanceId: "wheel-fl",
        partDef: wheel,
        position: { x: 0.12, y: 0.18, z: 0.06 },
        orientation: IDENTITY_QUAT,
      },
      project,
    });

    expect(search.best).not.toBeNull();
    expect(search.best!.targetSnap.ref).toEqual({ instance: "chassis-1", snap_point: "axle-fl" });
    expect(search.best!.movingSnap.ref).toEqual({ instance: "wheel-fl", snap_point: "mount" });
    expect(search.best!.jointKind).toBe("hinge");
    expect(search.best!.alignedPose.position.x).toBeCloseTo(0.1, 9);
    expect(search.best!.alignedPose.position.y).toBeCloseTo(0.135, 9);
    expect(search.best!.alignedPose.position.z).toBeCloseTo(0.05, 9);
  });
});

describe("invalid snap rejections — DoD: 3+ distinct invalid joint rejection categories with Korean reasons (B-04b)", () => {
  it("rejection 1 (kind_incompatible): rejects incompatible snap kinds (wheel shaft on plate face, thruster nozzle) with clear Korean reason", () => {
    const project = makeBaseProject();
    const wheel = makeWheelPart();
    const thruster = makeThrusterPart();

    // Wheel `mount` (kind: shaft, accepts: [axle_mount]) brought close to plate-1 `top` (kind: face, accepts: [face, end])
    const wheelRes = validateSnapPair({
      moving: {
        instanceId: "wheel-1",
        partDef: wheel,
        position: { x: 0, y: 0, z: 0.07 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "mount",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project,
    });

    expect(wheelRes.valid).toBe(false);
    expect(wheelRes.candidate).toBeNull();
    expect(wheelRes.rejection?.code).toBe("kind_incompatible");
    expect(wheelRes.rejection?.messageKo).toContain("호환되지 않습니다");

    // Thruster `nozzle` (accepts: []) cannot mate with anything
    const nozzleRes = validateSnapPair({
      moving: {
        instanceId: "thruster-1",
        partDef: thruster,
        position: { x: 0, y: 0, z: 0.08 },
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      },
      movingSnapId: "nozzle",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project,
    });
    expect(nozzleRes.valid).toBe(false);
    expect(nozzleRes.rejection?.code).toBe("kind_incompatible");
    expect(nozzleRes.rejection?.messageKo).toContain("결합할 수 없는 스냅 포인트");
  });

  it("rejection 2 (axis_misaligned): rejects snap points whose axes exceed maxAxisDeviationRad with Korean angle message", () => {
    const project = makeBaseProject();
    const beam = project.design!.parts![1]!;

    // Flip beam upside down by 180 deg around X so beam `bottom` (+Z = +world Z) points the SAME way as plate `top` (+Z = +world Z)
    // Face-to-face mating requires opposed (+Z = -world Z), so axis error is 180 deg > 60 deg limit.
    const upsideDown = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI);
    const res = validateSnapPair({
      moving: {
        instanceId: "beam-1",
        partDef: beam,
        position: { x: 0, y: 0, z: 0.06 },
        orientation: upsideDown,
      },
      movingSnapId: "bottom",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project,
    });

    expect(res.valid).toBe(false);
    expect(res.rejection?.code).toBe("axis_misaligned");
    expect(res.rejection?.measured).toBeCloseTo(Math.PI, 6);
    expect(res.rejection?.messageKo).toContain("스냅 축 방향");
    expect(res.rejection?.messageKo).toContain("180°");
  });

  it("rejection 3 (distance_exceeded): rejects snap pairs outside captureRadiusM with Korean metre message", () => {
    const project = makeBaseProject();
    const beam = project.design!.parts![1]!;

    // Beam bottom at (0, 0, 0.28) vs plate top at (0, 0, 0.04) => 0.24 m > default 0.15 m capture radius
    const res = validateSnapPair({
      moving: {
        instanceId: "beam-1",
        partDef: beam,
        position: { x: 0, y: 0, z: 0.3 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "bottom",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project,
    });

    expect(res.valid).toBe(false);
    expect(res.rejection?.code).toBe("distance_exceeded");
    expect(res.rejection?.measured).toBeCloseTo(0.24, 6);
    expect(res.rejection?.limit).toBeCloseTo(0.15, 6);
    expect(res.rejection?.messageKo).toContain("허용 반경을 초과");
    expect(res.rejection?.messageKo).toContain("0.24 m");
  });

  it("rejection 4 (snap_occupied): rejects attaching a second joint onto an already-occupied snap point", () => {
    const project = makeBaseProject();
    const beam = project.design!.parts![1]!;
    const occupiedProject: Project = {
      ...project,
      design: {
        ...project.design!,
        instances: [
          ...project.design!.instances!,
          {
            id: "beam-1",
            part: "beam",
            parameters: [],
            material: null,
            pose: {
              badge: "sim",
              source: SOURCE,
              position: { x: 0, y: 0, z: 0.06 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
        joints: [
          {
            id: "joint-1",
            kind: "fixed",
            a: { instance: "plate-1", snap_point: "top" },
            b: { instance: "beam-1", snap_point: "bottom" },
          },
        ],
      },
    };

    const res = validateSnapPair({
      moving: {
        instanceId: "beam-2",
        partDef: beam,
        position: { x: 0, y: 0, z: 0.08 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "bottom",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project: occupiedProject,
    });

    expect(res.valid).toBe(false);
    expect(res.rejection?.code).toBe("snap_occupied");
    expect(res.rejection?.blockingJointId).toBe("joint-1");
    expect(res.rejection?.messageKo).toContain("이미 결합 'joint-1'에서 사용 중");
  });

  it("rejection 5 (joint_kind_incompatible): rejects hinge/slider joint on a separator part", () => {
    const project = makeBaseProject();
    const separator = makeSeparatorPart();
    // Make plate-1 top accept `surface` too so only the separator joint-kind rule triggers
    const plateWithSurface: PartDef = {
      ...project.design!.parts![0]!,
      snap_points: project.design!.parts![0]!.snap_points!.map((sp) =>
        sp.id === "top" ? { ...sp, accepts: ["face", "end", "surface"] } : sp,
      ),
    };
    const sepProject: Project = {
      ...project,
      design: {
        ...project.design!,
        parts: [plateWithSurface, separator],
      },
    };

    const res = validateSnapPair({
      moving: {
        instanceId: "sep-1",
        partDef: separator,
        position: { x: 0, y: 0, z: 0.08 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "face_b",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project: sepProject,
      jointKind: "hinge",
    });

    expect(res.valid).toBe(false);
    expect(res.rejection?.code).toBe("joint_kind_incompatible");
    expect(res.rejection?.messageKo).toContain("분리기(separator)");
    expect(res.rejection?.messageKo).toContain("고정(fixed)");
  });

  it("rejection 6 (below_ground & overlap & self_snap): rejects ground penetration, interpenetration, and self-snap", () => {
    const project = makeBaseProject();
    const beam = project.design!.parts![1]!;

    // Snapping beam `top` onto plate-1 `bottom` (z = 0) pushes the beam below ground z = 0
    const belowGround = validateSnapPair({
      moving: {
        instanceId: "beam-under",
        partDef: beam,
        position: { x: 0, y: 0, z: -0.02 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "top",
      targetInstanceId: "plate-1",
      targetSnapId: "bottom",
      project,
    });
    expect(belowGround.valid).toBe(false);
    expect(belowGround.rejection?.code).toBe("below_ground");
    expect(belowGround.rejection?.messageKo).toContain("지면");

    // Add an obstacle beam occupying (0, 0, 0.06) right above plate-1/top -> overlap rejection
    const blockedProject: Project = {
      ...project,
      design: {
        ...project.design!,
        instances: [
          ...project.design!.instances!,
          {
            id: "blocker-1",
            part: "beam",
            parameters: [],
            material: null,
            pose: {
              badge: "declared",
              source: SOURCE,
              position: { x: 0.02, y: 0, z: 0.06 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
      },
    };
    const overlapRes = validateSnapPair({
      moving: {
        instanceId: "beam-new",
        partDef: beam,
        position: { x: 0, y: 0, z: 0.08 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "bottom",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project: blockedProject,
    });
    expect(overlapRes.valid).toBe(false);
    expect(overlapRes.rejection?.code).toBe("overlap");
    expect(overlapRes.rejection?.collidingInstanceId).toBe("blocker-1");
    expect(overlapRes.rejection?.messageKo).toContain("blocker-1");
    expect(overlapRes.rejection?.messageKo).toContain("겹쳐");

    // Self-snap on the same instance
    const selfRes = validateSnapPair({
      moving: {
        instanceId: "plate-1",
        partDef: project.design!.parts![0]!,
        position: { x: 0, y: 0, z: 0.02 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "bottom",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project,
    });
    expect(selfRes.valid).toBe(false);
    expect(selfRes.rejection?.code).toBe("self_snap");
    expect(selfRes.rejection?.messageKo).toContain("같은 부품");
  });

  it("rejection 7 (closed_loop): rejects adding a joint between two instances already joined via another path", () => {
    const project = makeBaseProject();
    const beam = project.design!.parts![1]!;
    const joinedProject: Project = {
      ...project,
      design: {
        ...project.design!,
        instances: [
          ...project.design!.instances!,
          {
            id: "beam-1",
            part: "beam",
            parameters: [],
            material: null,
            pose: {
              badge: "sim",
              source: SOURCE,
              position: { x: 0.3, y: 0, z: 0.02 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
        joints: [
          {
            id: "joint-1",
            kind: "fixed",
            a: { instance: "plate-1", snap_point: "edge-xp" },
            b: { instance: "beam-1", snap_point: "end-a" },
          },
        ],
      },
    };

    // Try adding a second joint between plate-1/top and beam-1/bottom
    const loopRes = validateSnapPair({
      moving: {
        instanceId: "beam-1",
        partDef: beam,
        position: { x: 0, y: 0, z: 0.06 },
        orientation: IDENTITY_QUAT,
      },
      movingSnapId: "bottom",
      targetInstanceId: "plate-1",
      targetSnapId: "top",
      project: joinedProject,
    });
    expect(loopRes.valid).toBe(false);
    expect(loopRes.rejection?.code).toBe("closed_loop");
    expect(loopRes.rejection?.messageKo).toContain("닫힌 고리");
  });
});

describe("joint command emission, SnapController lifecycle, and Document/History round-trip (B-04b)", () => {
  it("generates deterministic ID_PATTERN joint IDs and builds valid AddJoint with optional axis", () => {
    const project = makeBaseProject();
    expect(nextUniqueJointId(project)).toBe("joint-1");
    expect(nextUniqueJointId(project, "Axle Hinge!")).toBe("axle-hinge-1");

    const axis = buildJointAxis({ x: 0, y: 0, z: 2 });
    expect(axis.z).toBeCloseTo(1, 9);
    expect(axis.badge).toBe("declared");

    const hingeJoint = buildAddJointCommand({
      id: "joint-1",
      kind: "hinge",
      a: { instance: "chassis-1", snap_point: "axle-fl" },
      b: { instance: "wheel-fl", snap_point: "mount" },
      axis,
    });
    expect(hingeJoint.type).toBe("add_joint");
    expect(hingeJoint.joint.axis).toEqual(axis);

    // Fixed joint omits axis even if passed (`Joint._consistent` contract)
    const fixedJoint = buildAddJointCommand({
      id: "joint-2",
      kind: "fixed",
      a: { instance: "plate-1", snap_point: "top" },
      b: { instance: "beam-1", snap_point: "bottom" },
      axis,
    });
    expect(fixedJoint.joint.axis).toBeUndefined();
  });

  it("emits zero commands during preview/rejection and ONE atomic CommandBatch on snap commit (place + move + undo)", () => {
    const initialProject = makeBaseProject();
    const beam = initialProject.design!.parts![1]!;
    const wheel = makeWheelPart();
    const outbound: Publish[] = [];

    const controller = new SnapController({
      origin: "mouse",
      onPublish: (msg) => outbound.push(msg),
    });

    // Step A: Bring incompatible wheel near plate-1 -> preview is rejected with Korean reason, 0 commands
    const rejectedPreview = controller.evaluate({
      instanceId: "wheel-1",
      partDef: wheel,
      position: { x: 0, y: 0, z: 0.08 },
      orientation: IDENTITY_QUAT,
      isNewInstance: true,
      project: initialProject,
    });
    expect(rejectedPreview.status).toBe("rejected");
    expect(rejectedPreview.rejection?.code).toBe("kind_incompatible");
    expect(rejectedPreview.rejection?.messageKo).toContain("호환되지 않습니다");
    const rejectedCommit = controller.commit({ project: initialProject, baseRevision: 0 });
    expect(rejectedCommit.committed).toBe(false);
    expect(rejectedCommit.result).toBeNull();
    expect(outbound).toHaveLength(0);

    // Step B: Bring compatible new beam near plate-1/top -> preview snaps (still 0 commands), commit emits 1 batch
    const snappedPreview = controller.evaluate({
      instanceId: "beam-1",
      partDef: beam,
      position: { x: 0.02, y: -0.01, z: 0.09 },
      orientation: IDENTITY_QUAT,
      isNewInstance: true,
      project: initialProject,
    });
    expect(snappedPreview.status).toBe("snapped");
    expect(snappedPreview.previewPosition).toEqual({ x: 0, y: 0, z: 0.06 });
    expect(outbound).toHaveLength(0);

    const committedPlace = controller.commit({ project: initialProject, baseRevision: 0 });
    expect(committedPlace.committed).toBe(true);
    expect(outbound).toHaveLength(1);
    const placeBatch = outbound[0]!.command as CommandBatch;
    expect(placeBatch.type).toBe("batch");
    expect(placeBatch.commands.map((c) => c.type)).toEqual(["add_instance", "add_joint"]);
    expect((placeBatch.commands[0] as AddInstance).instance.pose.badge).toBe("sim");
    expect((placeBatch.commands[1] as AddJoint).joint).toMatchObject({
      id: "joint-1",
      kind: "fixed",
      a: { instance: "plate-1", snap_point: "top" },
      b: { instance: "beam-1", snap_point: "bottom" },
    });

    // Apply Step B through Document/History harness, then snap an existing free beam onto plate-1/edge-xp
    const afterPlaceRun = runSnapProtocol(initialProject, [outbound[0]!]);
    expect(afterPlaceRun.steps[0]!.accepted).toBe(true);

    // Place a second free beam in the project, then move+join it onto beam-1/top
    const withFreeBeam: Project = {
      ...afterPlaceRun.finalProject,
      design: {
        ...afterPlaceRun.finalProject.design!,
        instances: [
          ...afterPlaceRun.finalProject.design!.instances!,
          {
            id: "beam-2",
            part: "beam",
            parameters: [],
            material: null,
            pose: {
              badge: "declared",
              source: SOURCE,
              position: { x: 0.03, y: 0.02, z: 0.14 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
      },
    };

    const moveSearch = findSnapCandidates({
      moving: {
        instanceId: "beam-2",
        partDef: beam,
        position: { x: 0.03, y: 0.02, z: 0.14 },
        orientation: IDENTITY_QUAT,
      },
      project: withFreeBeam,
    });
    expect(moveSearch.best).not.toBeNull();
    expect(moveSearch.best!.targetSnap.ref).toEqual({ instance: "beam-1", snap_point: "top" });

    const moveJoin = buildSnapMoveAndJoinCommand({
      candidate: moveSearch.best!,
      project: withFreeBeam,
      commandId: "snap-move-1",
      baseRevision: 1,
    });
    expect(moveJoin.command.commands.map((c) => c.type)).toEqual(["move_instance", "add_joint"]);
    expect(moveJoin.movedInstanceIds).toEqual(["beam-2"]);

    // Verify full round-trip + single-step undo through client DocumentChannel reducer
    const roundTrip = runSnapProtocol(withFreeBeam, [
      moveJoin.publish,
      { type: "undo", id: "undo-1" },
    ]);
    expect(roundTrip.steps[0]!.accepted).toBe(true);
    expect(roundTrip.steps[1]!.accepted).toBe(true);

    let client = createInitialDocumentState();
    client = reduceDocumentServerMessage(client, roundTrip.snapshot).state;
    expect(client.project?.design?.joints).toHaveLength(1);

    client = reduceDocumentServerMessage(client, roundTrip.steps[0]!.applied!).state;
    expect(client.project?.design?.joints).toHaveLength(2);
    const snappedBeam2 = client.project?.design?.instances?.find((i) => i.id === "beam-2");
    expect(snappedBeam2?.pose.position).toEqual({ x: 0, y: 0, z: 0.1 });

    // Single undo removes joint-2 and restores beam-2 to its pre-snap position (0.03, 0.02, 0.14)
    client = reduceDocumentServerMessage(client, roundTrip.steps[1]!.applied!).state;
    expect(client.project?.design?.joints).toHaveLength(1);
    const undoneBeam2 = client.project?.design?.instances?.find((i) => i.id === "beam-2");
    expect(undoneBeam2?.pose.position).toEqual({ x: 0.03, y: 0.02, z: 0.14 });
  });

  it("batches add_part_def + add_instance + add_joint when snapping an unregistered catalog part", () => {
    const project = makeBaseProject();
    const thruster = makeThrusterPart();

    const search = findSnapCandidates({
      moving: {
        instanceId: "thruster-1",
        partDef: thruster,
        position: { x: 0, y: 0, z: 0.1 },
        orientation: IDENTITY_QUAT,
      },
      project,
    });
    expect(search.best).not.toBeNull();
    expect(search.best!.movingSnap.snap.id).toBe("mount");
    expect(search.best!.targetSnap.snap.id).toBe("top");

    const placed = buildSnapPlacePartCommand({
      candidate: search.best!,
      project,
      partDef: thruster,
      commandId: "snap-place-thruster",
      baseRevision: 0,
    });
    expect(placed.command.commands.map((c) => c.type)).toEqual([
      "add_part_def",
      "add_instance",
      "add_joint",
    ]);

    const run = runSnapProtocol(project, [placed.publish, { type: "undo", id: "undo-thruster" }]);
    expect(run.steps[0]!.accepted).toBe(true);
    expect(run.steps[1]!.accepted).toBe(true);
    expect(run.finalProject.design?.parts?.some((p) => p.id === "thruster")).toBe(false);
    expect(run.finalProject.design?.joints).toHaveLength(0);
  });

  it("carries a connected sub-assembly rigidly when snapping one of its free snap points", () => {
    const base = makeBaseProject();
    const beam = base.design!.parts![1]!;

    // Two beams already joined together as a free sub-assembly (beam-a + beam-b stacked on top)
    const subAssemblyProject: Project = {
      ...base,
      design: {
        ...base.design!,
        instances: [
          ...base.design!.instances!,
          {
            id: "beam-a",
            part: "beam",
            parameters: [],
            material: null,
            pose: {
              badge: "declared",
              source: SOURCE,
              position: { x: 0.05, y: 0.04, z: 0.1 },
              orientation: IDENTITY_QUAT,
            },
          },
          {
            id: "beam-b",
            part: "beam",
            parameters: [],
            material: null,
            pose: {
              badge: "sim",
              source: SOURCE,
              position: { x: 0.05, y: 0.04, z: 0.14 },
              orientation: IDENTITY_QUAT,
            },
          },
        ],
        joints: [
          {
            id: "joint-ab",
            kind: "fixed",
            a: { instance: "beam-a", snap_point: "top" },
            b: { instance: "beam-b", snap_point: "bottom" },
          },
        ],
      },
    };

    const preview = evaluateSnapPreview({
      moving: {
        instanceId: "beam-a",
        partDef: beam,
        position: { x: 0.05, y: 0.04, z: 0.1 },
        orientation: IDENTITY_QUAT,
      },
      isNewInstance: false,
      project: subAssemblyProject,
      options: { excludedInstanceIds: ["beam-b"] },
    });
    expect(preview.status).toBe("snapped");

    const { outcome } = commitSnapPreview({
      state: preview,
      project: subAssemblyProject,
      commandId: "snap-subasm",
      baseRevision: 0,
    });
    expect(outcome.committed).toBe(true);
    expect(outcome.result!.movedInstanceIds).toEqual(["beam-a", "beam-b"]);
    expect(outcome.result!.command.commands.map((c) => c.type)).toEqual([
      "move_instance",
      "move_instance",
      "add_joint",
    ]);

    // Verify both beam-a (0,0,0.06) and carried beam-b (0,0,0.10) keep joint-ab meeting within 1e-12 m
    const run = runSnapProtocol(subAssemblyProject, [outcome.result!.publish]);
    expect(run.steps[0]!.accepted).toBe(true);
    const movedA = run.finalProject.design!.instances!.find((i) => i.id === "beam-a")!;
    const movedB = run.finalProject.design!.instances!.find((i) => i.id === "beam-b")!;
    expect(movedA.pose.position).toEqual({ x: 0, y: 0, z: 0.06 });
    expect(movedB.pose.position).toEqual({ x: 0, y: 0, z: 0.1 });
  });
});

describe("SnapOverlay React component (B-04b)", () => {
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

  it("renders valid snap marker + Korean joint label and explicit Korean rejection text (never colour alone)", () => {
    const project = makeBaseProject();
    const beam = project.design!.parts![1]!;
    const wheel = makeWheelPart();
    const camera = createDefaultCamera();

    const snappedPreview = evaluateSnapPreview({
      moving: {
        instanceId: "beam-1",
        partDef: beam,
        position: { x: 0.01, y: 0, z: 0.08 },
        orientation: IDENTITY_QUAT,
      },
      isNewInstance: true,
      project,
    });

    act(() => {
      root.render(
        createElement(
          "svg",
          { viewBox: "0 0 960 600" },
          createElement(SnapOverlay, {
            preview: snappedPreview,
            camera,
            viewport: VIEWPORT_960x600,
          }),
        ),
      );
    });

    const layer = container.querySelector('[data-layer="snap"]');
    expect(layer?.getAttribute("data-snap-status")).toBe("snapped");
    const acceptedLabel = container.querySelector('[data-snap-label="accepted"]')?.textContent;
    expect(acceptedLabel).toContain("top ↔ bottom");
    expect(acceptedLabel).toContain("고정(fixed)");

    const rejectedPreview = evaluateSnapPreview({
      moving: {
        instanceId: "wheel-1",
        partDef: wheel,
        position: { x: 0, y: 0, z: 0.08 },
        orientation: IDENTITY_QUAT,
      },
      isNewInstance: true,
      project,
    });

    act(() => {
      root.render(
        createElement(
          "svg",
          { viewBox: "0 0 960 600" },
          createElement(SnapOverlay, {
            preview: rejectedPreview,
            camera,
            viewport: VIEWPORT_960x600,
          }),
        ),
      );
    });

    const rejLayer = container.querySelector('[data-layer="snap"]');
    expect(rejLayer?.getAttribute("data-snap-status")).toBe("rejected");
    expect(rejLayer?.getAttribute("data-snap-rejection-code")).toBe("kind_incompatible");
    const rejText = container.querySelector('[data-snap-label="rejected"]')?.textContent;
    expect(rejText).toContain("호환되지 않습니다");
  });
});
