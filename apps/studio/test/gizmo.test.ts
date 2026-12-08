import type {
  Applied,
  Command,
  CommandBatch,
  EditCommand,
  MoveInstance,
  Origin,
  PartDef,
  Project,
  ProjectChanges,
  Publish,
  Request,
  Snapshot,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  applyRotationAroundPivot,
  beginGizmoDragFromRay,
  beginLibraryPlacement,
  buildGizmoFrame,
  buildMoveInstanceCommand,
  buildPlacePartCommand,
  buildPublishMessage,
  buildRotateInstanceCommand,
  buildUndoRedoRequest,
  cancelGizmoInteraction,
  commitGizmoDrag,
  commitLibraryPlacement,
  computeAxisRotationDelta,
  computeAxisTranslationDelta,
  computeGroundSeatZ,
  computePlaneTranslationDelta,
  computeSelectionGizmoFrame,
  createInitialGizmoState,
  DEFAULT_SNAP_CONFIG,
  getDragPreviewPoseMap,
  GizmoController,
  GizmoOverlay,
  intersectRayPlane,
  nextUniqueInstanceId,
  pickGizmoHandleAtScreenPoint,
  quatAngleBetween,
  quatFromAxisAngle,
  resolveGroundDropPositionFromScreen,
  snapAngleRad,
  snapGroundXY,
  snapScalar,
  snapWorldPosition,
  updateGizmoDragFromRay,
  updateLibraryPlacement,
} from "../src/gizmo/index.ts";
import {
  add3,
  createDefaultCamera,
  createInitialDocumentState,
  IDENTITY_QUAT,
  projectWorldToScreen,
  reduceDocumentServerMessage,
  rotateVec3ByQuat,
  scale3,
  screenPointToRay,
  type Ray3,
  type ViewportSize,
} from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const VIEWPORT_960x600: ViewportSize = { width: 960, height: 600 };
const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;
const QUAT_NORM_TOL = 1e-6;

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [],
    snap_points: [],
    specs: [],
    shape: {
      badge: "declared",
      source: { ref: "unit test box geometry" },
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: sx, terms: [] },
            size_y: { offset: sy, terms: [] },
            size_z: { offset: sz, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      ],
    },
  };
}

function makeTestProject(): Project {
  const source = { ref: "unit test workbench fixture" };
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [makeBoxPart("beam", "알루미늄 빔", 0.4, 0.2, 0.2)],
      instances: [
        {
          id: "beam-1",
          part: "beam",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0, y: 0, z: 0.1 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "beam-2",
          part: "beam",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 1.0, y: 0, z: 0.1 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
      ],
      joints: [],
      actuators: [],
      schedule: { entries: [] },
    },
  };
}

function rayAimedAt(
  eye: { x: number; y: number; z: number },
  target: { x: number; y: number; z: number },
): Ray3 {
  const dx = target.x - eye.x;
  const dy = target.y - eye.y;
  const dz = target.z - eye.z;
  const len = Math.hypot(dx, dy, dz);
  return {
    origin: eye,
    direction: { x: dx / len, y: dy / len, z: dz / len },
  };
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

interface HistoryEntry {
  readonly origin: Origin;
  readonly command: Command;
  readonly inverse: Command;
}

function validatePoseContract(pose: MoveInstance["pose"]): string | null {
  if (!pose.source?.ref || pose.source.ref.trim().length === 0) {
    return "pose.source.ref must be non-empty";
  }
  const { x, y, z } = pose.position;
  if (![x, y, z].every((n) => Number.isFinite(n))) {
    return "pose.position must have finite numbers";
  }
  const q = pose.orientation;
  const norm = Math.hypot(q.x, q.y, q.z, q.w);
  if (!Number.isFinite(norm) || Math.abs(norm - 1) > QUAT_NORM_TOL) {
    return `pose.orientation must be unit quaternion (norm=${norm})`;
  }
  return null;
}

function applySingleEdit(
  project: Project,
  cmd: EditCommand,
): { readonly project: Project; readonly inverse: EditCommand } {
  const design = project.design ?? { parts: [], instances: [] };
  const parts = [...(design.parts ?? [])];
  const instances = [...(design.instances ?? [])];

  switch (cmd.type) {
    case "add_part_def": {
      if (!ID_PATTERN_RE.test(cmd.part.id)) {
        throw new Error(`invalid part id ${cmd.part.id}`);
      }
      if (parts.some((p) => p.id === cmd.part.id)) {
        throw new Error(`duplicate part id ${cmd.part.id}`);
      }
      const at = cmd.index ?? parts.length;
      parts.splice(at, 0, cmd.part);
      return {
        project: { ...project, design: { ...design, parts } },
        inverse: { type: "remove_part_def", id: cmd.part.id },
      };
    }

    case "remove_part_def": {
      const idx = parts.findIndex((p) => p.id === cmd.id);
      if (idx < 0) throw new Error(`unknown part id ${cmd.id}`);
      if (instances.some((inst) => inst.part === cmd.id)) {
        throw new Error(`part ${cmd.id} is still referenced by an instance`);
      }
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
      if (instances.some((inst) => inst.id === cmd.instance.id)) {
        throw new Error(`duplicate instance id ${cmd.instance.id}`);
      }
      if (!parts.some((p) => p.id === cmd.instance.part)) {
        throw new Error(`unknown part id ${cmd.instance.part}`);
      }
      const poseErr = validatePoseContract(cmd.instance.pose);
      if (poseErr) throw new Error(poseErr);
      const at = cmd.index ?? instances.length;
      instances.splice(at, 0, cmd.instance);
      return {
        project: { ...project, design: { ...design, instances } },
        inverse: { type: "remove_instance", id: cmd.instance.id },
      };
    }

    case "remove_instance": {
      const idx = instances.findIndex((inst) => inst.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance id ${cmd.id}`);
      const removed = instances[idx]!;
      instances.splice(idx, 1);
      return {
        project: { ...project, design: { ...design, instances } },
        inverse: { type: "add_instance", instance: removed, index: idx },
      };
    }

    case "move_instance": {
      const idx = instances.findIndex((inst) => inst.id === cmd.id);
      if (idx < 0) throw new Error(`unknown instance id ${cmd.id}`);
      const poseErr = validatePoseContract(cmd.pose);
      if (poseErr) throw new Error(poseErr);
      const prev = instances[idx]!;
      instances[idx] = { ...prev, pose: cmd.pose };
      return {
        project: { ...project, design: { ...design, instances } },
        inverse: { type: "move_instance", id: prev.id, pose: prev.pose },
      };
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
    const inverses: EditCommand[] = [];
    for (const sub of command.commands) {
      const step = applySingleEdit(cur, sub);
      cur = step.project;
      inverses.push(step.inverse);
    }
    inverses.reverse();
    return {
      project: cur,
      inverse:
        inverses.length === 1
          ? inverses[0]!
          : ({ type: "batch", commands: inverses } satisfies CommandBatch),
    };
  }
  return applySingleEdit(project, command);
}

function diffProjectChanges(before: Project, after: Project): ProjectChanges {
  const changes: ProjectChanges = {};
  if (JSON.stringify(before.design?.parts) !== JSON.stringify(after.design?.parts)) {
    changes.parts = after.design?.parts ?? [];
  }
  if (JSON.stringify(before.design?.instances) !== JSON.stringify(after.design?.instances)) {
    changes.instances = after.design?.instances ?? [];
  }
  return changes;
}

/**
 * Pure TypeScript deterministic implementation of the `kinetra_core.History` +
 * `kinetra_engine.protocol.Document` protocol contract (C1/C2/C5/D2/D3) for Node-only CI runners.
 * Mirrors `apply_command`, exact inverse computation, revision monotonicity, and `Applied` section diffs.
 */
function runDocumentHistoryProtocol(
  initialProject: Project,
  messages: readonly (Publish | Request)[],
): {
  readonly snapshot: Snapshot;
  readonly steps: readonly CoreStepResult[];
  readonly finalProject: Project;
  readonly finalRevision: number;
} {
  let project = initialProject;
  let revision = 0;
  let entries: HistoryEntry[] = [];
  let cursor = 0;

  const snapshot: Snapshot = {
    type: "snapshot",
    project_id: "gizmo-test",
    epoch: "epoch-deterministic-1",
    revision: 0,
    verdict: "none",
    project: initialProject,
  };

  const steps: CoreStepResult[] = [];

  for (const msg of messages) {
    if (msg.type === "publish") {
      if (msg.base_revision > revision) {
        steps.push({
          reply: {
            type: "rejected",
            id: msg.id,
            reasons: [{ code: "invalid_command", message: "base_revision ahead of document" }],
          },
          applied: null,
        });
        continue;
      }
      try {
        const { project: nextProject, inverse } = applyCommandWithInverse(project, msg.command);
        if (JSON.stringify(nextProject) === JSON.stringify(project)) {
          steps.push({
            reply: { type: "accepted", id: msg.id, revision },
            applied: null,
          });
          continue;
        }
        const changes = diffProjectChanges(project, nextProject);
        revision += 1;
        entries = [...entries.slice(0, cursor), { origin: msg.origin, command: msg.command, inverse }];
        cursor += 1;
        project = nextProject;
        const applied: Applied = {
          type: "applied",
          revision,
          id: msg.id,
          cause: "publish",
          origin: msg.origin,
          command: msg.command,
          changes,
          verdict: "none",
        };
        steps.push({
          reply: { type: "accepted", id: msg.id, revision },
          applied,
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

    // Request: undo / redo
    if (msg.action === "undo") {
      if (cursor === 0) {
        steps.push({
          reply: {
            type: "rejected",
            id: msg.id,
            reasons: [{ code: "nothing_to_undo", message: "There is nothing to undo." }],
          },
          applied: null,
        });
        continue;
      }
      const entry = entries[cursor - 1]!;
      const { project: nextProject } = applyCommandWithInverse(project, entry.inverse);
      const changes = diffProjectChanges(project, nextProject);
      revision += 1;
      cursor -= 1;
      project = nextProject;
      const applied: Applied = {
        type: "applied",
        revision,
        id: msg.id,
        cause: "undo",
        origin: entry.origin,
        command: entry.inverse,
        changes,
        verdict: "none",
      };
      steps.push({
        reply: { type: "accepted", id: msg.id, revision },
        applied,
      });
    } else {
      if (cursor >= entries.length) {
        steps.push({
          reply: {
            type: "rejected",
            id: msg.id,
            reasons: [{ code: "nothing_to_redo", message: "There is nothing to redo." }],
          },
          applied: null,
        });
        continue;
      }
      const entry = entries[cursor]!;
      const { project: nextProject } = applyCommandWithInverse(project, entry.command);
      const changes = diffProjectChanges(project, nextProject);
      revision += 1;
      cursor += 1;
      project = nextProject;
      const applied: Applied = {
        type: "applied",
        revision,
        id: msg.id,
        cause: "redo",
        origin: entry.origin,
        command: entry.command,
        changes,
        verdict: "none",
      };
      steps.push({
        reply: { type: "accepted", id: msg.id, revision },
        applied,
      });
    }
  }

  return {
    snapshot,
    steps,
    finalProject: project,
    finalRevision: revision,
  };
}

describe("gizmo math and snapping (B-05b)", () => {
  it("snaps scalars, positions, ground XY, and angles deterministically", () => {
    expect(snapScalar(0.13, 0.05, true)).toBeCloseTo(0.15, 9);
    expect(snapScalar(-0.13, 0.05, true)).toBeCloseTo(-0.15, 9);
    expect(snapScalar(0.13, 0.05, false)).toBeCloseTo(0.13, 9);

    expect(
      snapWorldPosition({ x: 0.13, y: -0.22, z: 0.09 }, { gridEnabled: true, gridStepM: 0.05 }),
    ).toEqual({ x: 0.15, y: -0.2, z: 0.1 });

    expect(
      snapGroundXY({ x: 0.13, y: -0.22, z: 0.1234 }, { gridEnabled: true, gridStepM: 0.05 }),
    ).toEqual({ x: 0.15, y: -0.2, z: 0.1234 });

    // 20 degrees snapped to 15-degree increments -> 15 degrees (pi / 12)
    const snapped = snapAngleRad((20 * Math.PI) / 180, {
      angleEnabled: true,
      angleStepRad: Math.PI / 12,
    });
    expect(snapped).toBeCloseTo(Math.PI / 12, 9);
  });

  it("computes exact axis and plane translation deltas with and without grid snapping", () => {
    const frame = buildGizmoFrame({ x: 0, y: 0, z: 0.1 }, IDENTITY_QUAT, "world");
    const eye = { x: 0, y: -3, z: 2 };

    const r0 = rayAimedAt(eye, { x: 0.2, y: 0, z: 0.1 });
    const r1 = rayAimedAt(eye, { x: 0.63, y: 0, z: 0.1 });

    const freeDelta = computeAxisTranslationDelta(frame, "x", r0, r1, {
      gridEnabled: false,
      gridStepM: 0.05,
    });
    expect(freeDelta).not.toBeNull();
    expect(freeDelta!.x).toBeCloseTo(0.43, 6);
    expect(freeDelta!.y).toBeCloseTo(0, 9);
    expect(freeDelta!.z).toBeCloseTo(0, 9);

    const snappedDelta = computeAxisTranslationDelta(frame, "x", r0, r1, {
      gridEnabled: true,
      gridStepM: 0.1,
    });
    expect(snappedDelta).toEqual({ x: 0.4, y: 0, z: 0 });

    // XY plane translation preserves Z = 0 delta
    const p0 = rayAimedAt(eye, { x: 0.1, y: 0.1, z: 0.1 });
    const p1 = rayAimedAt(eye, { x: 0.62, y: -0.38, z: 0.1 });
    const planeDelta = computePlaneTranslationDelta(frame, "xy", p0, p1, {
      gridEnabled: true,
      gridStepM: 0.05,
    });
    expect(planeDelta).not.toBeNull();
    expect(planeDelta!.x).toBeCloseTo(0.5, 6);
    expect(planeDelta!.y).toBeCloseTo(-0.5, 6);
    expect(planeDelta!.z).toBe(0);
  });

  it("respects local gizmo frame orientation during translation", () => {
    const yaw90 = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
    const localFrame = buildGizmoFrame({ x: 0, y: 0, z: 0.1 }, yaw90, "local");
    // Local +X points along world +Y when rotated +90 deg about +Z
    expect(localFrame.axisX.x).toBeCloseTo(0, 6);
    expect(localFrame.axisX.y).toBeCloseTo(1, 6);
    expect(localFrame.axisX.z).toBeCloseTo(0, 6);

    const eye = { x: 3, y: 0, z: 2 };
    const r0 = rayAimedAt(eye, { x: 0, y: 0, z: 0.1 });
    const r1 = rayAimedAt(eye, { x: 0, y: 0.5, z: 0.1 });
    const delta = computeAxisTranslationDelta(localFrame, "x", r0, r1, DEFAULT_SNAP_CONFIG);
    expect(delta).not.toBeNull();
    expect(delta!.x).toBeCloseTo(0, 6);
    expect(delta!.y).toBeCloseTo(0.5, 6);
    expect(delta!.z).toBeCloseTo(0, 6);
  });

  it("computes right-handed rotation angles and snaps around +Z, +X, +Y axes", () => {
    const frame = buildGizmoFrame({ x: 0, y: 0, z: 0.1 }, IDENTITY_QUAT, "world");
    const eye = { x: 0, y: 0, z: 4 };

    // Rotate from +X (0 deg) toward +Y by 42 deg; with 15 deg snap -> 45 deg (pi/4)
    const r0 = rayAimedAt(eye, { x: 1, y: 0, z: 0.1 });
    const rad42 = (42 * Math.PI) / 180;
    const r1 = rayAimedAt(eye, { x: Math.cos(rad42), y: Math.sin(rad42), z: 0.1 });

    const freeRot = computeAxisRotationDelta(frame, "z", r0, r1, {
      angleEnabled: false,
      angleStepRad: Math.PI / 12,
    });
    expect(freeRot).not.toBeNull();
    expect(freeRot!.angleRad).toBeCloseTo(rad42, 6);

    const snappedRot = computeAxisRotationDelta(frame, "z", r0, r1, {
      angleEnabled: true,
      angleStepRad: Math.PI / 12,
    });
    expect(snappedRot).not.toBeNull();
    expect(snappedRot!.angleRad).toBeCloseTo(Math.PI / 4, 6);

    // Check right-handed +Z rotation maps +X to (cos45, sin45, 0)
    const rotated = rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, snappedRot!.rotation);
    expect(rotated.x).toBeCloseTo(Math.SQRT1_2, 6);
    expect(rotated.y).toBeCloseTo(Math.SQRT1_2, 6);
    expect(rotated.z).toBeCloseTo(0, 6);
  });

  it("rotates off-pivot positions cleanly around a shared selection pivot", () => {
    const pivot = { x: 0.5, y: 0, z: 0.1 };
    const deltaQ = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
    const out = applyRotationAroundPivot({ x: 1.0, y: 0, z: 0.1 }, IDENTITY_QUAT, pivot, deltaQ);
    expect(out.position.x).toBeCloseTo(0.5, 6);
    expect(out.position.y).toBeCloseTo(0.5, 6);
    expect(out.position.z).toBeCloseTo(0.1, 6);
    expect(quatAngleBetween(out.orientation, deltaQ)).toBeCloseTo(0, 6);
  });

  it("hit-tests translate axis arrows and rotate rings in screen space", () => {
    const camera = createDefaultCamera();
    const frame = buildGizmoFrame({ x: 0, y: 0, z: 0.1 }, IDENTITY_QUAT, "world");
    const radiusM = 0.5;

    const xTip = projectWorldToScreen(
      add3(frame.origin, scale3(frame.axisX, radiusM)),
      camera,
      VIEWPORT_960x600,
    );
    const hitX = pickGizmoHandleAtScreenPoint(
      { x: xTip.x, y: xTip.y },
      frame,
      "translate",
      camera,
      VIEWPORT_960x600,
      { radiusM, thresholdPx: 14 },
    );
    expect(hitX?.handle).toBe("x");

    const zTip = projectWorldToScreen(
      add3(frame.origin, scale3(frame.axisZ, radiusM)),
      camera,
      VIEWPORT_960x600,
    );
    const hitZ = pickGizmoHandleAtScreenPoint(
      { x: zTip.x, y: zTip.y },
      frame,
      "translate",
      camera,
      VIEWPORT_960x600,
      { radiusM, thresholdPx: 14 },
    );
    expect(hitZ?.handle).toBe("z");

    // Pick Z rotation ring at angle 45 deg in XY plane
    const ringPt = projectWorldToScreen(
      {
        x: frame.origin.x + Math.cos(Math.PI / 4) * radiusM,
        y: frame.origin.y + Math.sin(Math.PI / 4) * radiusM,
        z: frame.origin.z,
      },
      camera,
      VIEWPORT_960x600,
    );
    const hitRingZ = pickGizmoHandleAtScreenPoint(
      { x: ringPt.x, y: ringPt.y },
      frame,
      "rotate",
      camera,
      VIEWPORT_960x600,
      { radiusM, thresholdPx: 14 },
    );
    expect(hitRingZ?.handle).toBe("z");
  });

  it("rejects parallel or behind-camera plane intersections", () => {
    const parallelRay: Ray3 = { origin: { x: 0, y: 0, z: 1 }, direction: { x: 1, y: 0, z: 0 } };
    expect(intersectRayPlane(parallelRay, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 })).toBeNull();

    const awayRay: Ray3 = { origin: { x: 0, y: 0, z: 1 }, direction: { x: 0, y: 0, z: 1 } };
    expect(intersectRayPlane(awayRay, { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 1 })).toBeNull();
  });
});

describe("library drag-and-drop placement (B-05b)", () => {
  it("seats dropped parts flush onto z = 0 and snaps XY to the metric grid", () => {
    const plate = makeBoxPart("plate", "강판", 0.5, 0.5, 0.12);
    expect(computeGroundSeatZ(plate, IDENTITY_QUAT, 0)).toBeCloseTo(0.06, 9);

    const camera = createDefaultCamera();
    const dropWorld = { x: 0.37, y: -0.48, z: 0 };
    const dropScreen = projectWorldToScreen(dropWorld, camera, VIEWPORT_960x600);
    const snappedPos = resolveGroundDropPositionFromScreen({
      screen: { x: dropScreen.x, y: dropScreen.y },
      camera,
      viewport: VIEWPORT_960x600,
      partDef: plate,
      snap: { gridEnabled: true, gridStepM: 0.1 },
    });
    expect(snappedPos).not.toBeNull();
    expect(snappedPos!.x).toBeCloseTo(0.4, 6);
    expect(snappedPos!.y).toBeCloseTo(-0.5, 6);
    expect(snappedPos!.z).toBeCloseTo(0.06, 6);
  });

  it("generates unique ID_PATTERN-compliant IDs and batches add_part_def + add_instance for new catalog parts", () => {
    const project = makeTestProject();
    expect(nextUniqueInstanceId("beam", project)).toBe("beam-3");
    expect(nextUniqueInstanceId("Motor 37D!", project)).toBe("motor-37d-1");

    const newPart = makeBoxPart("plate", "알루미늄 판", 0.3, 0.3, 0.08);
    const batchCmd = buildPlacePartCommand({
      project,
      instanceId: "plate-1",
      partId: newPart.id,
      partDef: newPart,
      position: { x: 0, y: 1.0, z: 0.04 },
    });
    expect(batchCmd.type).toBe("batch");
    const batch = batchCmd as CommandBatch;
    expect(batch.commands.map((c) => c.type)).toEqual(["add_part_def", "add_instance"]);

    const existingCmd = buildPlacePartCommand({
      project,
      instanceId: "beam-3",
      partId: "beam",
      position: { x: 0, y: 1.0, z: 0.1 },
    });
    expect(existingCmd.type).toBe("add_instance");
  });

  it("emits zero commands during ghost hover/update and one Publish on drop", () => {
    const project = makeTestProject();
    const camera = createDefaultCamera();
    const plate = makeBoxPart("plate", "강판", 0.3, 0.3, 0.1);

    let ghost = beginLibraryPlacement({
      payload: { partId: plate.id, partDef: plate },
      project,
    });
    expect(ghost.instanceId).toBe("plate-1");
    expect(ghost.position.z).toBeCloseTo(0.05, 9);

    const targetScreen = projectWorldToScreen({ x: 0.5, y: 0.8, z: 0 }, camera, VIEWPORT_960x600);
    ghost = updateLibraryPlacement({
      ghost,
      project,
      screen: { x: targetScreen.x, y: targetScreen.y },
      camera,
      viewport: VIEWPORT_960x600,
      snap: { gridEnabled: true, gridStepM: 0.1 },
    });
    expect(ghost.valid).toBe(true);
    expect(ghost.position.x).toBeCloseTo(0.5, 6);
    expect(ghost.position.y).toBeCloseTo(0.8, 6);
    expect(ghost.position.z).toBeCloseTo(0.05, 6);

    const committed = commitLibraryPlacement({
      ghost,
      project,
      commandId: "place-1",
      baseRevision: 0,
    });
    expect(committed).not.toBeNull();
    expect(committed!.publish.type).toBe("publish");
    expect(committed!.publish.origin).toBe("mouse");
    expect(committed!.publish.base_revision).toBe(0);
    expect(committed!.command.type).toBe("batch");
  });
});

describe("undo-safe drag lifecycle (B-05b)", () => {
  it("keeps drag preview local (0 commands while dragging), supports cancel, and emits 1 Publish on drop", () => {
    const project = makeTestProject();
    const published: Publish[] = [];
    const controller = new GizmoController({
      initialState: {
        mode: "translate",
        space: "world",
        snap: { gridEnabled: true, gridStepM: 0.25 },
      },
      onPublish: (msg) => published.push(msg),
    });

    const eye = { x: 0, y: -3, z: 2 };
    const startRay = rayAimedAt(eye, { x: 0, y: 0, z: 0.1 });

    // Start dragging beam-1 along +X
    controller.beginDragFromRay({
      project,
      selectedIds: ["beam-1"],
      primaryId: "beam-1",
      handle: "x",
      startRay,
    });
    expect(published).toHaveLength(0);

    // Move multiple intermediate frames -> preview moves, zero commands emitted (rule I4)
    controller.updateDragFromRay(rayAimedAt(eye, { x: 0.2, y: 0, z: 0.1 }));
    controller.updateDragFromRay(rayAimedAt(eye, { x: 0.48, y: 0, z: 0.1 }));
    expect(published).toHaveLength(0);
    const preview = getDragPreviewPoseMap(controller.state).get("beam-1");
    expect(preview?.position.x).toBeCloseTo(0.5, 6);
    // Original read-only project is untouched (rule D1)
    expect(project.design!.instances![0]!.pose.position.x).toBe(0);

    // Escape/cancel discards preview and emits zero commands
    controller.cancel();
    expect(controller.state.activeDrag).toBeNull();
    expect(published).toHaveLength(0);

    // Drag again and commit -> exactly ONE Publish carrying MoveInstance
    controller.beginDragFromRay({
      project,
      selectedIds: ["beam-1"],
      primaryId: "beam-1",
      handle: "x",
      startRay,
    });
    controller.updateDragFromRay(rayAimedAt(eye, { x: -0.52, y: 0, z: 0.1 }));
    const commit = controller.commitDrag(0);
    expect(commit.changed).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0]!.command.type).toBe("move_instance");
    const move = published[0]!.command as MoveInstance;
    expect(move.id).toBe("beam-1");
    expect(move.pose.position.x).toBeCloseTo(-0.5, 6);
    expect(move.pose.badge).toBe("declared");
  });

  it("emits zero commands when a drag commits back at the start pose (no-op click)", () => {
    const project = makeTestProject();
    let state = createInitialGizmoState({
      mode: "translate",
      snap: { gridEnabled: true, gridStepM: 0.5 },
    });
    const eye = { x: 0, y: -3, z: 2 };
    const startRay = rayAimedAt(eye, { x: 0, y: 0, z: 0.1 });

    state = beginGizmoDragFromRay({
      state,
      project,
      selectedIds: ["beam-1"],
      handle: "x",
      startRay,
    });
    // Tiny jitter snapped back to 0 delta
    state = updateGizmoDragFromRay(state, rayAimedAt(eye, { x: 0.05, y: 0, z: 0.1 }));
    const committed = commitGizmoDrag({
      state,
      commandId: "noop-1",
      baseRevision: 0,
    });
    expect(committed.result.changed).toBe(false);
    expect(committed.result.command).toBeNull();
    expect(committed.result.publish).toBeNull();
    expect(committed.state.activeDrag).toBeNull();
  });

  it("emits a single CommandBatch for multi-instance translate and rotate drags", () => {
    const project = makeTestProject();
    const eye = { x: 0, y: 0, z: 4 };
    const frame = computeSelectionGizmoFrame(project, ["beam-1", "beam-2"], "beam-1", "world");
    expect(frame).not.toBeNull();
    expect(frame!.origin).toEqual({ x: 0.5, y: 0, z: 0.1 });

    let state = createInitialGizmoState({
      mode: "rotate",
      snap: { angleEnabled: true, angleStepRad: Math.PI / 2 },
    });
    state = beginGizmoDragFromRay({
      state,
      project,
      selectedIds: ["beam-1", "beam-2"],
      primaryId: "beam-1",
      handle: "z",
      startRay: rayAimedAt(eye, { x: 1.5, y: 0, z: 0.1 }),
    });
    state = updateGizmoDragFromRay(state, rayAimedAt(eye, { x: 0.5, y: 1.0, z: 0.1 }));
    const { result } = commitGizmoDrag({
      state,
      commandId: "rot-batch-1",
      baseRevision: 2,
    });

    expect(result.changed).toBe(true);
    expect(result.command?.type).toBe("batch");
    const batch = result.command as CommandBatch;
    expect(batch.commands).toHaveLength(2);
    expect(batch.commands.map((c) => c.type)).toEqual(["move_instance", "move_instance"]);
    const m1 = batch.commands[0] as MoveInstance;
    const m2 = batch.commands[1] as MoveInstance;
    expect(m1.pose.position.x).toBeCloseTo(0.5, 6);
    expect(m1.pose.position.y).toBeCloseTo(-0.5, 6);
    expect(m2.pose.position.x).toBeCloseTo(0.5, 6);
    expect(m2.pose.position.y).toBeCloseTo(0.5, 6);

    // Cancel after no active drag is a safe no-op
    expect(cancelGizmoInteraction(createInitialGizmoState()).activeDrag).toBeNull();
  });

  it("builds valid RotateInstance, MoveInstance, Publish, and Undo/Redo Request payloads", () => {
    const q90 = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
    const rotCmd = buildRotateInstanceCommand({
      id: "beam-1",
      position: { x: 0, y: 0, z: 0.1 },
      orientation: q90,
    });
    expect(rotCmd.type).toBe("move_instance");
    expect(rotCmd.pose.orientation.w).toBeCloseTo(Math.SQRT1_2, 6);
    expect(rotCmd.pose.orientation.z).toBeCloseTo(Math.SQRT1_2, 6);

    const moveCmd = buildMoveInstanceCommand({
      id: "beam-1",
      position: { x: -0.5, y: 0, z: 0.1 },
      orientation: IDENTITY_QUAT,
    });
    const pub = buildPublishMessage({
      id: "cmd-1",
      baseRevision: 0,
      command: moveCmd,
    });
    expect(pub.origin).toBe("mouse");
    expect(pub.base_revision).toBe(0);

    const undoReq = buildUndoRedoRequest({ id: "req-undo-1", action: "undo" });
    expect(undoReq).toEqual({
      type: "request",
      id: "req-undo-1",
      action: "undo",
      origin: "mouse",
    });
  });
});

describe("end-to-end manipulation -> Command -> History -> undo/redo (B-05b DoD)", () => {
  it("executes library placement, translate drag, rotate drag, and full undo/redo through Document/History protocol", () => {
    const initialProject = makeTestProject();
    const camera = createDefaultCamera();
    const plate = makeBoxPart("plate", "강판", 0.3, 0.3, 0.1);

    const outbound: (Publish | Request)[] = [];
    const controller = new GizmoController({
      initialState: {
        mode: "translate",
        space: "world",
        snap: { gridEnabled: true, gridStepM: 0.25, angleEnabled: true, angleStepRad: Math.PI / 4 },
      },
      onPublish: (msg) => outbound.push(msg),
      onRequest: (msg) => outbound.push(msg),
    });

    // Step 1: Drag-and-drop new catalog part `plate` from library onto ground at (0, 1.0, 0)
    const dropScreen = projectWorldToScreen({ x: 0.02, y: 1.01, z: 0 }, camera, VIEWPORT_960x600);
    controller.beginPlacement({
      payload: { partId: plate.id, partDef: plate },
      project: initialProject,
      screen: { x: dropScreen.x, y: dropScreen.y },
      camera,
      viewport: VIEWPORT_960x600,
    });
    const placed = controller.commitPlacement(initialProject, 0);
    expect(placed).not.toBeNull();
    expect(placed!.instanceId).toBe("plate-1");

    // Step 2: Translate `beam-1` along -X by 0.5 m (stays on ground z = 0.1, no overlap with beam-2 at x = 1.0)
    const eye = { x: 0, y: -3, z: 2 };
    controller.beginDragFromRay({
      project: initialProject,
      selectedIds: ["beam-1"],
      primaryId: "beam-1",
      handle: "x",
      startRay: rayAimedAt(eye, { x: 0, y: 0, z: 0.1 }),
    });
    controller.updateDragFromRay(rayAimedAt(eye, { x: -0.49, y: 0, z: 0.1 }));
    const moved = controller.commitDrag(1);
    expect(moved.changed).toBe(true);

    // Step 3: Rotate `beam-1` by +45 deg around +Z (keep x = -0.5, z = 0.1)
    const projectAfterMove: Project = {
      ...initialProject,
      design: {
        ...initialProject.design!,
        instances: [
          {
            ...initialProject.design!.instances![0]!,
            pose: {
              ...initialProject.design!.instances![0]!.pose,
              position: { x: -0.5, y: 0, z: 0.1 },
            },
          },
          initialProject.design!.instances![1]!,
        ],
      },
    };
    const topEye = { x: -0.5, y: 0, z: 4 };
    controller.setMode("rotate");
    controller.beginDragFromRay({
      project: projectAfterMove,
      selectedIds: ["beam-1"],
      primaryId: "beam-1",
      handle: "z",
      startRay: rayAimedAt(topEye, { x: 0.5, y: 0, z: 0.1 }),
    });
    controller.updateDragFromRay(
      rayAimedAt(topEye, { x: -0.5 + Math.SQRT1_2, y: Math.SQRT1_2, z: 0.1 }),
    );
    const rotated = controller.commitDrag(2);
    expect(rotated.changed).toBe(true);

    // Step 4..6: Undo rotate -> Undo translate -> Undo placement
    controller.requestUndo();
    controller.requestUndo();
    controller.requestUndo();

    // Step 7: Redo placement
    controller.requestRedo();

    expect(outbound).toHaveLength(7);

    // Verify exact wire payload shapes before feeding into the Document/History state machine
    expect(outbound[0]!.type).toBe("publish");
    expect((outbound[0] as Publish).command.type).toBe("batch");
    expect(outbound[1]!.type).toBe("publish");
    expect((outbound[1] as Publish).command.type).toBe("move_instance");
    expect(outbound[2]!.type).toBe("publish");
    expect((outbound[2] as Publish).command.type).toBe("move_instance");
    expect(outbound[3]).toMatchObject({ type: "request", action: "undo", origin: "mouse" });
    expect(outbound[4]).toMatchObject({ type: "request", action: "undo", origin: "mouse" });
    expect(outbound[5]).toMatchObject({ type: "request", action: "undo", origin: "mouse" });
    expect(outbound[6]).toMatchObject({ type: "request", action: "redo", origin: "mouse" });

    // Execute every emitted message through the deterministic Document/History protocol harness
    const run = runDocumentHistoryProtocol(initialProject, outbound);

    // Every step must be accepted with a corresponding Applied broadcast
    for (const [idx, step] of run.steps.entries()) {
      expect(step.reply.type, `step ${idx}: ${JSON.stringify(step.reply)}`).toBe("accepted");
      expect(step.applied).not.toBeNull();
    }

    // Mirror every server message through the client DocumentChannel reducer (D1/D2/D3)
    let clientState = createInitialDocumentState();
    clientState = reduceDocumentServerMessage(clientState, run.snapshot).state;
    expect(clientState.revision).toBe(0);
    expect(clientState.project?.design?.instances).toHaveLength(2);

    // After step 1 (place plate-1): revision 1, 3 instances, plate-1 at (0, 1.0, 0.05)
    clientState = reduceDocumentServerMessage(clientState, run.steps[0]!.applied!).state;
    expect(clientState.revision).toBe(1);
    expect(clientState.project?.design?.instances).toHaveLength(3);
    const placedInst = clientState.project?.design?.instances?.find((i) => i.id === "plate-1");
    expect(placedInst?.pose.position.x).toBeCloseTo(0, 6);
    expect(placedInst?.pose.position.y).toBeCloseTo(1.0, 6);
    expect(placedInst?.pose.position.z).toBeCloseTo(0.05, 6);

    // After step 2 (translate beam-1): revision 2, beam-1 at x = -0.5
    clientState = reduceDocumentServerMessage(clientState, run.steps[1]!.applied!).state;
    expect(clientState.revision).toBe(2);
    const movedInst = clientState.project?.design?.instances?.find((i) => i.id === "beam-1");
    expect(movedInst?.pose.position.x).toBeCloseTo(-0.5, 6);

    // After step 3 (rotate beam-1): revision 3, beam-1 rotated +45 deg around +Z
    clientState = reduceDocumentServerMessage(clientState, run.steps[2]!.applied!).state;
    expect(clientState.revision).toBe(3);
    const rotatedInst = clientState.project?.design?.instances?.find((i) => i.id === "beam-1");
    expect(
      quatAngleBetween(
        rotatedInst!.pose.orientation,
        quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 4),
      ),
    ).toBeCloseTo(0, 6);

    // After step 4 (undo rotate): orientation restored to identity, x still -0.5
    clientState = reduceDocumentServerMessage(clientState, run.steps[3]!.applied!).state;
    expect(clientState.revision).toBe(4);
    expect(clientState.lastApplied?.cause).toBe("undo");
    const afterUndoRot = clientState.project?.design?.instances?.find((i) => i.id === "beam-1");
    expect(quatAngleBetween(afterUndoRot!.pose.orientation, IDENTITY_QUAT)).toBeCloseTo(0, 6);
    expect(afterUndoRot!.pose.position.x).toBeCloseTo(-0.5, 6);

    // After step 5 (undo translate): beam-1 restored to x = 0
    clientState = reduceDocumentServerMessage(clientState, run.steps[4]!.applied!).state;
    expect(clientState.revision).toBe(5);
    const afterUndoMove = clientState.project?.design?.instances?.find((i) => i.id === "beam-1");
    expect(afterUndoMove!.pose.position.x).toBeCloseTo(0, 6);

    // After step 6 (undo placement): plate-1 and plate partDef both removed cleanly in 1 step
    clientState = reduceDocumentServerMessage(clientState, run.steps[5]!.applied!).state;
    expect(clientState.revision).toBe(6);
    expect(clientState.project?.design?.instances).toHaveLength(2);
    expect(clientState.project?.design?.parts?.map((p) => p.id)).toEqual(["beam"]);

    // After step 7 (redo placement): plate-1 restored
    clientState = reduceDocumentServerMessage(clientState, run.steps[6]!.applied!).state;
    expect(clientState.revision).toBe(7);
    expect(clientState.lastApplied?.cause).toBe("redo");
    expect(clientState.project?.design?.instances).toHaveLength(3);
    expect(clientState.project?.design?.instances?.some((i) => i.id === "plate-1")).toBe(true);
  });
});

describe("GizmoOverlay React component", () => {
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

  it("renders translate handles and rotate rings and dispatches pointer-down callbacks", () => {
    const camera = createDefaultCamera();
    const frame = buildGizmoFrame({ x: 0, y: 0, z: 0.1 }, IDENTITY_QUAT, "world");
    const clickedHandles: string[] = [];

    act(() => {
      root.render(
        createElement(
          "svg",
          { viewBox: "0 0 960 600" },
          createElement(GizmoOverlay, {
            frame,
            mode: "translate",
            camera,
            viewport: VIEWPORT_960x600,
            hoveredHandle: "x",
            onHandlePointerDown: (h) => clickedHandles.push(h),
          }),
        ),
      );
    });

    const layer = container.querySelector('[data-layer="gizmo"]');
    expect(layer?.getAttribute("data-gizmo-mode")).toBe("translate");
    expect(container.querySelectorAll("[data-gizmo-handle]").length).toBe(6);

    const xHandle = container.querySelector('[data-gizmo-handle="x"]');
    expect(xHandle).not.toBeNull();
    act(() => {
      xHandle!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(clickedHandles).toEqual(["x"]);

    // Switch to rotate mode -> 3 rings (x, y, z)
    act(() => {
      root.render(
        createElement(
          "svg",
          { viewBox: "0 0 960 600" },
          createElement(GizmoOverlay, {
            frame,
            mode: "rotate",
            camera,
            viewport: VIEWPORT_960x600,
            activeHandle: "z",
            onHandlePointerDown: (h) => clickedHandles.push(h),
          }),
        ),
      );
    });

    expect(container.querySelector('[data-layer="gizmo"]')?.getAttribute("data-gizmo-mode")).toBe(
      "rotate",
    );
    expect(container.querySelectorAll("[data-gizmo-handle]").length).toBe(3);

    // Screen-to-ray helper sanity check for viewport integration
    const ray = screenPointToRay({ x: 480, y: 300 }, camera, VIEWPORT_960x600);
    expect(Math.hypot(ray.direction.x, ray.direction.y, ray.direction.z)).toBeCloseTo(1, 6);
  });
});
