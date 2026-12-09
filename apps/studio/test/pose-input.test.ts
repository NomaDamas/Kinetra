import type {
  Instance,
  Joint,
  MoveInstance,
  PartDef,
  Pose,
  Project,
  Publish,
  Quaternion,
  RampProp,
  Request,
  SnapPoint,
  StepProp,
  TerrainProp,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  computeInstancePoseDofProfile,
  computeSnapAxisRotatedPose,
  createDeclaredPoseInputProvenance,
  eulerDegToQuaternion,
  FORBIDDEN_POSE_INPUT_TERMS,
  formatPoseDegrees,
  formatPoseFieldWithUnit,
  formatPoseMeters,
  GIMBAL_LOCK_SIN_THRESHOLD,
  IDENTITY_QUAT,
  invalidateVerdictOnPoseChange,
  numericPoseFromValues,
  parseNumericFieldText,
  planNumericPoseEdit,
  POSE_ANGLE_SNAP_NOTE,
  POSE_FIELD_KEYS,
  POSE_FIELD_LABELS_KO,
  POSE_FIELD_UNITS,
  POSE_INPUT_SOURCE_REF,
  POSE_LOCKED_BY_MULTI_SNAP_LABEL,
  POSE_LOCKED_BY_SNAP_LABEL,
  POSE_VERDICT_INVALIDATED_LABEL,
  POSE_WORLD_FRAME_LABEL,
  PoseInputController,
  poseToNumericPose,
  POSITION_UNIT,
  quaternionToEulerDeg,
  ROTATION_UNIT,
  validateCandidatePose,
  wrapAngleDeg,
} from "../src/assembly/pose-input.ts";
import { quatAngleBetween, quatFromAxisAngle } from "../src/gizmo/math.ts";
import { evaluateWorldSnapFrame } from "../src/snap/alignment.ts";
import { distance3, rotateVec3ByQuat } from "../src/viewport/index.ts";

const SRC = { ref: "unit test pose-input fixture" } as const;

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

function makeBoxPart(params: {
  id: string;
  name: string;
  sx: number;
  sy: number;
  sz: number;
  snaps?: SnapPoint[];
}): PartDef {
  return {
    id: params.id,
    name: params.name,
    parameters: [],
    specs: [],
    snap_points: params.snaps ?? [],
    shape: {
      badge: "declared",
      source: SRC,
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: params.sx, terms: [] },
            size_y: { offset: params.sy, terms: [] },
            size_z: { offset: params.sz, terms: [] },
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

function makePose(
  position: WorldPosition,
  orientation: Quaternion = IDENTITY_QUAT,
  badge: Pose["badge"] = "default",
): Pose {
  return {
    badge,
    source: SRC,
    position,
    orientation,
  };
}

function makeProject(params: {
  parts: PartDef[];
  instances: Instance[];
  joints?: Joint[];
  terrainProps?: TerrainProp[];
}): Project {
  return {
    world: {
      planet: "earth",
      terrain_props: params.terrainProps ?? [],
    },
    design: {
      materials: [],
      parts: params.parts,
      instances: params.instances,
      joints: params.joints ?? [],
      actuators: [],
    },
    assumptions: {
      assumptions: [],
    },
  };
}

/** Apply a `MoveInstance` command to a cloned `Project` snapshot (test harness helper). */
function applyMoveCommand(project: Project, cmd: MoveInstance): Project {
  return {
    ...project,
    design: {
      ...project.design,
      instances: (project.design?.instances ?? []).map((inst) =>
        inst.id === cmd.id ? { ...inst, pose: cmd.pose } : inst,
      ),
    },
  };
}

function getInstance(project: Project, id: string): Instance {
  const found = (project.design?.instances ?? []).find((i) => i.id === id);
  if (!found) throw new Error(`Missing instance ${id}`);
  return found;
}

function getPart(project: Project, id: string): PartDef {
  const found = (project.design?.parts ?? []).find((p) => p.id === id);
  if (!found) throw new Error(`Missing part ${id}`);
  return found;
}

describe("B-10 numeric pose input: Euler [°] <-> unit quaternion conversion", () => {
  it("round-trips general roll/pitch/yaw angles to normalized unit quaternion with w >= 0", () => {
    const cases = [
      { roll: 0, pitch: 0, yaw: 0 },
      { roll: 30, pitch: -20, yaw: 45 },
      { roll: -135, pitch: 42.5, yaw: 120 },
      { roll: 180, pitch: 0, yaw: -90 },
      { roll: -15, pitch: 75, yaw: -165 },
    ];

    for (const angles of cases) {
      const q = eulerDegToQuaternion(angles);
      const norm = Math.hypot(q.x, q.y, q.z, q.w);
      expect(norm).toBeCloseTo(1, 10);
      expect(q.w).toBeGreaterThanOrEqual(0);

      const back = quaternionToEulerDeg(q);
      expect(back.gimbalLock).toBe(false);
      const qBack = eulerDegToQuaternion(back);
      expect(quatAngleBetween(q, qBack)).toBeLessThan(1e-7);

      // Verify identical 3D vector rotation action
      const v = { x: 0.7, y: -1.2, z: 0.4 };
      const r1 = rotateVec3ByQuat(v, q);
      const r2 = rotateVec3ByQuat(v, qBack);
      expect(distance3(r1, r2)).toBeLessThan(1e-9);
    }
  });

  it("handles gimbal lock at pitch = +90° and -90° safely without NaN or rotation drift", () => {
    const testCases = [
      { roll: 0, pitch: 90, yaw: 0 },
      { roll: 25, pitch: 90, yaw: 60 },
      { roll: -40, pitch: -90, yaw: 110 },
      { roll: 130, pitch: 89.99999, yaw: -45 },
      { roll: -15, pitch: -89.99999, yaw: 170 },
    ];

    for (const input of testCases) {
      const q = eulerDegToQuaternion(input);
      expect(Math.hypot(q.x, q.y, q.z, q.w)).toBeCloseTo(1, 10);

      const extracted = quaternionToEulerDeg(q);
      expect(Number.isFinite(extracted.roll)).toBe(true);
      expect(Number.isFinite(extracted.pitch)).toBe(true);
      expect(Number.isFinite(extracted.yaw)).toBe(true);
      expect(extracted.gimbalLock).toBe(true);
      expect(extracted.roll).toBe(0);
      expect(Math.abs(extracted.pitch)).toBe(90);

      // Re-encoding the gimbal-locked Euler angles must produce the exact same SO(3) rotation
      const qReencoded = eulerDegToQuaternion(extracted);
      expect(quatAngleBetween(q, qReencoded)).toBeLessThan(1e-4);

      const probe = { x: 1.0, y: 2.0, z: -0.5 };
      expect(distance3(rotateVec3ByQuat(probe, q), rotateVec3ByQuat(probe, qReencoded))).toBeLessThan(
        1e-4,
      );
    }

    expect(GIMBAL_LOCK_SIN_THRESHOLD).toBeLessThan(1);
    expect(GIMBAL_LOCK_SIN_THRESHOLD).toBeGreaterThan(0.9999);
  });

  it("wraps arbitrary degree inputs cleanly and rejects invalid/non-finite numeric text", () => {
    expect(wrapAngleDeg(0)).toBe(0);
    expect(wrapAngleDeg(-0)).toBe(0);
    expect(wrapAngleDeg(360)).toBe(0);
    expect(wrapAngleDeg(270)).toBe(-90);
    expect(wrapAngleDeg(-180)).toBe(180);
    expect(wrapAngleDeg(540)).toBe(180);

    expect(formatPoseMeters(0.4)).toBe("0.4");
    expect(formatPoseMeters(-0)).toBe("0");
    expect(formatPoseDegrees(90)).toBe("90");
    expect(formatPoseFieldWithUnit("x", 0.4)).toBe("0.4 m");
    expect(formatPoseFieldWithUnit("yaw", 90)).toBe("90 °");

    expect(parseNumericFieldText("", "x").valid).toBe(false);
    expect(parseNumericFieldText("   ", "z").valid).toBe(false);
    expect(parseNumericFieldText("abc", "yaw").valid).toBe(false);
    expect(parseNumericFieldText("NaN", "pitch").valid).toBe(false);
    expect(parseNumericFieldText("Infinity", "y").valid).toBe(false);

    const ok = parseNumericFieldText("  -0.25 ", "y");
    expect(ok.valid).toBe(true);
    if (ok.valid) expect(ok.value).toBe(-0.25);
  });

  it("exposes SI units [m] and [°], SC-15 labels, and contains zero forbidden V1 terms", () => {
    expect(POSITION_UNIT).toBe("m");
    expect(ROTATION_UNIT).toBe("°");
    expect(POSE_FIELD_UNITS).toEqual({
      x: "m",
      y: "m",
      z: "m",
      roll: "°",
      pitch: "°",
      yaw: "°",
    });
    expect(POSE_FIELD_KEYS).toEqual(["x", "y", "z", "roll", "pitch", "yaw"]);

    const copyBundle = [
      POSE_WORLD_FRAME_LABEL,
      POSE_ANGLE_SNAP_NOTE,
      POSE_LOCKED_BY_SNAP_LABEL,
      POSE_LOCKED_BY_MULTI_SNAP_LABEL,
      POSE_VERDICT_INVALIDATED_LABEL,
      POSE_INPUT_SOURCE_REF,
      ...Object.values(POSE_FIELD_LABELS_KO),
    ].join(" ");
    for (const forbidden of FORBIDDEN_POSE_INPUT_TERMS) {
      expect(copyBundle).not.toContain(forbidden);
    }
  });
});

describe("B-10 numeric pose input: inspector-pose command, V5 badge, undo/redo, verdict invalidation", () => {
  it("emits MoveInstance command with V5 declared badge, invalidates valid verdict, and supports undo/redo", () => {
    const beamPart = makeBoxPart({ id: "beam", name: "빔", sx: 0.4, sy: 0.1, sz: 0.1 });
    let project = makeProject({
      parts: [beamPart],
      instances: [
        {
          id: "beam-1",
          part: "beam",
          parameters: [],
          material: null,
          pose: makePose({ x: 0.4, y: 0, z: 0.62 }, IDENTITY_QUAT, "default"),
        },
      ],
    });

    const published: Publish[] = [];
    const requests: Request[] = [];
    const invalidations: string[] = [];

    const controller = new PoseInputController({
      origin: "mouse",
      initialVerdict: "valid",
      provenance: { declaredBy: "founder", declaredAt: "2026-12-09T12:00:00Z" },
      onPublish: (msg) => published.push(msg),
      onRequest: (req) => requests.push(req),
      onVerdictInvalidated: (v) => {
        if (v.invalidationLabelKo) invalidations.push(v.invalidationLabelKo);
      },
    });

    // Editing before commit must NOT change badge or emit commands (SC-15 S12d-1)
    controller.beginFieldEdit("x", "0.4");
    controller.updateFieldDraft("x", "0.55");
    const editingVm = controller.buildViewModel(project, "beam-1")!;
    expect(editingVm.badge).toBe("default");
    expect(editingVm.fieldsByKey.x.isEditing).toBe(true);
    expect(editingVm.fieldsByKey.x.draftText).toBe("0.55");
    expect(published).toHaveLength(0);

    // Commit valid position x edit -> emits MoveInstance command (same as gizmo)
    const commit1 = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "x",
      baseRevision: 3,
    });

    expect(commit1.accepted).toBe(true);
    expect(commit1.changed).toBe(true);
    expect(commit1.command?.type).toBe("move_instance");
    expect(commit1.command?.id).toBe("beam-1");
    expect(commit1.command?.pose.position).toEqual({ x: 0.55, y: 0, z: 0.62 });
    expect(commit1.command?.pose.badge).toBe("declared");
    expect(commit1.command?.pose.source.ref).toBe(POSE_INPUT_SOURCE_REF);
    expect(commit1.command?.pose.source.declared_by).toBe("founder");
    expect(commit1.command?.pose.source.declared_at).toBe("2026-12-09T12:00:00Z");

    expect(commit1.publish).toEqual({
      type: "publish",
      id: "pose-1",
      base_revision: 3,
      command: commit1.command,
      origin: "mouse",
    });
    expect(published).toHaveLength(1);

    // Verdict invalidated on design edit (V1 / D5)
    expect(commit1.verdict.verdictState).toBe("invalid");
    expect(commit1.verdict.verdictInvalidated).toBe(true);
    expect(commit1.verdict.invalidationReason).toBe("design_changed");
    expect(commit1.verdict.invalidationLabelKo).toBe(POSE_VERDICT_INVALIDATED_LABEL);
    expect(invalidations).toEqual([POSE_VERDICT_INVALIDATED_LABEL]);

    // SC-15 S12d-2 change notice: previous -> next with undo
    expect(commit1.changeNotice).toMatchObject({
      field: "x",
      labelKo: "위치 x",
      previousText: "0.4 m",
      nextText: "0.55 m",
      canUndo: true,
    });

    // Apply command to project snapshot, then edit yaw to 90 deg
    project = applyMoveCommand(project, commit1.command!);
    const vmAfterX = controller.buildViewModel(project, "beam-1")!;
    expect(vmAfterX.badge).toBe("declared");
    expect(vmAfterX.pose.position.x).toBeCloseTo(0.55, 9);

    const commit2 = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "yaw",
      rawText: "90",
      baseRevision: 4,
    });
    expect(commit2.accepted).toBe(true);
    expect(commit2.changed).toBe(true);
    expect(commit2.command?.pose.badge).toBe("declared");
    const expectedYaw90 = eulerDegToQuaternion({ roll: 0, pitch: 0, yaw: 90 });
    expect(quatAngleBetween(commit2.command!.pose.orientation, expectedYaw90)).toBeLessThan(1e-9);
    expect(published).toHaveLength(2);

    project = applyMoveCommand(project, commit2.command!);
    expect(poseToNumericPose(getInstance(project, "beam-1").pose).rotationDeg.yaw).toBeCloseTo(90, 6);

    // Undo yaw edit -> emits wire Request(action: "undo") and restores previous pose
    expect(controller.canUndo).toBe(true);
    const undo1 = controller.undo();
    expect(undo1.performed).toBe(true);
    expect(undo1.request).toMatchObject({ type: "request", action: "undo", origin: "mouse" });
    expect(undo1.restoredCommand?.pose.position).toEqual({ x: 0.55, y: 0, z: 0.62 });
    expect(quatAngleBetween(undo1.restoredCommand!.pose.orientation, IDENTITY_QUAT)).toBeLessThan(1e-9);

    project = applyMoveCommand(project, undo1.restoredCommand!);
    expect(poseToNumericPose(getInstance(project, "beam-1").pose).rotationDeg.yaw).toBeCloseTo(0, 6);

    // Undo position edit -> restores original x = 0.4 m
    const undo2 = controller.undo();
    expect(undo2.performed).toBe(true);
    project = applyMoveCommand(project, undo2.restoredCommand!);
    expect(getInstance(project, "beam-1").pose.position.x).toBeCloseTo(0.4, 9);
    expect(controller.canUndo).toBe(false);
    expect(controller.canRedo).toBe(true);

    // Redo -> re-applies x = 0.55 m and emits wire Request(action: "redo")
    const redo1 = controller.redo();
    expect(redo1.performed).toBe(true);
    expect(redo1.request).toMatchObject({ type: "request", action: "redo", origin: "mouse" });
    project = applyMoveCommand(project, redo1.restoredCommand!);
    expect(getInstance(project, "beam-1").pose.position.x).toBeCloseTo(0.55, 9);
    expect(requests.map((r) => r.action)).toEqual(["undo", "undo", "redo"]);
  });

  it("cancels edit on Esc without emitting any command and skips no-op commits", () => {
    const beamPart = makeBoxPart({ id: "beam", name: "빔", sx: 0.4, sy: 0.1, sz: 0.1 });
    const project = makeProject({
      parts: [beamPart],
      instances: [
        {
          id: "beam-1",
          part: "beam",
          parameters: [],
          material: null,
          pose: makePose({ x: 0.4, y: 0, z: 0.5 }, IDENTITY_QUAT, "default"),
        },
      ],
    });

    const published: Publish[] = [];
    const controller = new PoseInputController({ onPublish: (m) => published.push(m) });

    controller.beginFieldEdit("x", "0.4");
    controller.updateFieldDraft("x", "9.99");
    controller.cancelFieldEdit("x");

    const vm = controller.buildViewModel(project, "beam-1")!;
    expect(vm.fieldsByKey.x.isEditing).toBe(false);
    expect(vm.fieldsByKey.x.draftText).toBe("0.4");
    expect(published).toHaveLength(0);

    // Submitting unchanged value must not emit an empty undo step
    const noop = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "x",
      rawText: "0.4",
      baseRevision: 1,
    });
    expect(noop.accepted).toBe(true);
    expect(noop.changed).toBe(false);
    expect(noop.command).toBeNull();
    expect(noop.publish).toBeNull();
    expect(published).toHaveLength(0);
    expect(controller.canUndo).toBe(false);
  });
});

describe("B-10 numeric pose input: overlap, ground, and terrain-prop rejection (DoD 2 & 3)", () => {
  it("rejects overlapping poses with Korean field reason and never saves or emits commands", () => {
    const chassis = makeBoxPart({ id: "chassis", name: "차체", sx: 0.8, sy: 0.5, sz: 0.2 });
    const beam = makeBoxPart({ id: "beam", name: "빔", sx: 0.4, sy: 0.1, sz: 0.1 });

    const project = makeProject({
      parts: [chassis, beam],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: makePose({ x: 0, y: 0, z: 0.1 }, IDENTITY_QUAT, "declared"),
        },
        {
          id: "beam-1",
          part: "beam",
          parameters: [],
          material: null,
          pose: makePose({ x: 0, y: 0, z: 0.62 }, IDENTITY_QUAT, "declared"),
        },
      ],
    });

    const published: Publish[] = [];
    const controller = new PoseInputController({
      initialVerdict: "valid",
      onPublish: (msg) => published.push(msg),
    });

    // Move beam-1 down to z = 0.10 m -> penetrates chassis-1 ([0, 0.20] m in Z)
    const rejected = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "z",
      rawText: "0.10",
      baseRevision: 5,
    });

    expect(rejected.accepted).toBe(false);
    expect(rejected.changed).toBe(false);
    expect(rejected.command).toBeNull();
    expect(rejected.publish).toBeNull();
    expect(published).toHaveLength(0);

    expect(rejected.validation.valid).toBe(false);
    expect(rejected.validation.primaryIssue?.code).toBe("overlap_instance");
    expect(rejected.validation.primaryIssue?.collidingInstanceId).toBe("chassis-1");
    expect(rejected.validation.fieldErrors.z).toContain("차체");
    expect(rejected.validation.fieldErrors.z).toContain("겹쳐");
    expect(rejected.validation.fieldErrors.z).toContain("저장하지 않았습니다");

    // Stored project pose and verdict remain untouched
    expect(getInstance(project, "beam-1").pose.position.z).toBe(0.62);
    expect(controller.verdict.verdictState).toBe("valid");

    const vm = controller.buildViewModel(project, "beam-1")!;
    expect(vm.fieldsByKey.z.errorKo).toContain("차체");
    expect(vm.fieldsByKey.z.draftText).toBe("0.10");
    expect(vm.fieldsByKey.z.value).toBe(0.62);

    // Flush contact (beam bottom at z = 0.20 m -> center at z = 0.25 m) IS allowed (touching != overlap)
    const flushOk = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "z",
      rawText: "0.25",
      baseRevision: 5,
    });
    expect(flushOk.accepted).toBe(true);
    expect(flushOk.changed).toBe(true);
    expect(published).toHaveLength(1);
  });

  it("rejects below-ground poses and terrain prop interpenetration", () => {
    const beam = makeBoxPart({ id: "beam", name: "빔", sx: 0.4, sy: 0.2, sz: 0.2 });
    const stepProp: StepProp = {
      kind: "step",
      id: "step-1",
      length: { value: 1.0, unit: "m", badge: "declared", source: SRC },
      width: { value: 1.0, unit: "m", badge: "declared", source: SRC },
      height: { value: 0.5, unit: "m", badge: "declared", source: SRC },
      placement: { x: 2.0, y: 0, yaw: 0, badge: "declared", source: SRC },
    };
    const rampProp: RampProp = {
      kind: "ramp",
      id: "ramp-1",
      length: { value: 2.0, unit: "m", badge: "declared", source: SRC },
      width: { value: 1.0, unit: "m", badge: "declared", source: SRC },
      incline: { value: 0.35, unit: "rad", badge: "declared", source: SRC },
      placement: { x: -3.0, y: 0, yaw: 0, badge: "declared", source: SRC },
    };

    const project = makeProject({
      parts: [beam],
      instances: [
        {
          id: "beam-1",
          part: "beam",
          parameters: [],
          material: null,
          pose: makePose({ x: 0, y: 0, z: 0.3 }, IDENTITY_QUAT, "declared"),
        },
      ],
      terrainProps: [stepProp, rampProp],
    });

    // z = 0.05 -> lowest Z is -0.05 m < 0 -> rejected as below_ground
    const underground = planNumericPoseEdit({
      project,
      instanceId: "beam-1",
      patch: { z: 0.05 },
      commandId: "cmd-ground",
      baseRevision: 1,
    });
    expect(underground.accepted).toBe(false);
    expect(underground.validation.primaryIssue?.code).toBe("below_ground");
    expect(underground.validation.fieldErrors.z).toContain("지면");
    expect(underground.command).toBeNull();

    // Move into step-1 (x in [1.5, 2.5], z in [0, 0.5])
    const intoStep = planNumericPoseEdit({
      project,
      instanceId: "beam-1",
      patch: { x: 2.0, z: 0.25 },
      commandId: "cmd-step",
      baseRevision: 1,
    });
    expect(intoStep.accepted).toBe(false);
    expect(intoStep.validation.primaryIssue?.code).toBe("overlap_terrain_prop");
    expect(intoStep.validation.primaryIssue?.collidingPropId).toBe("step-1");

    // Move inside ramp-1 wedge (at x = -2.2 -> local x = +0.8, slope height ≈ 1.8 * tan(0.35) ≈ 0.657 m)
    const intoRamp = planNumericPoseEdit({
      project,
      instanceId: "beam-1",
      patch: { x: -2.2, z: 0.2 },
      commandId: "cmd-ramp",
      baseRevision: 1,
    });
    expect(intoRamp.accepted).toBe(false);
    expect(intoRamp.validation.primaryIssue?.code).toBe("overlap_terrain_prop");
    expect(intoRamp.validation.primaryIssue?.collidingPropId).toBe("ramp-1");

    // Above ramp slope at x = -2.2, z = 1.2 m is valid
    const aboveRamp = planNumericPoseEdit({
      project,
      instanceId: "beam-1",
      patch: { x: -2.2, z: 1.2 },
      commandId: "cmd-above-ramp",
      baseRevision: 1,
    });
    expect(aboveRamp.accepted).toBe(true);
    expect(aboveRamp.command?.pose.position).toEqual({ x: -2.2, y: 0, z: 1.2 });
  });
});

describe("B-10 numeric pose input: snap-joined DOF locking (DoD 1 & SC-15 S12c)", () => {
  function makeSnappedBeamProject(): Project {
    const qFlipX = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI); // +Z -> -Z
    const chassis = makeBoxPart({
      id: "chassis",
      name: "차체",
      sx: 0.8,
      sy: 0.5,
      sz: 0.2,
      snaps: [
        makeSnapPoint({
          id: "top",
          kind: "face",
          accepts: ["face"],
          x: 0,
          y: 0,
          z: 0.1,
          orientation: IDENTITY_QUAT,
        }),
      ],
    });
    const beam = makeBoxPart({
      id: "beam",
      name: "빔",
      sx: 0.4,
      sy: 0.1,
      sz: 0.2,
      snaps: [
        makeSnapPoint({
          id: "bottom",
          kind: "face",
          accepts: ["face"],
          x: 0,
          y: 0,
          z: -0.1,
          orientation: qFlipX,
        }),
      ],
    });

    const joint: Joint = {
      id: "j-top",
      kind: "fixed",
      a: { instance: "chassis-1", snap_point: "top" },
      b: { instance: "beam-1", snap_point: "bottom" },
      axis: null,
      limits: null,
      break_threshold: null,
    };

    return makeProject({
      parts: [chassis, beam],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: makePose({ x: 0, y: 0, z: 0.1 }, IDENTITY_QUAT, "declared"),
        },
        {
          id: "beam-1",
          part: "beam",
          parameters: [],
          material: null,
          pose: makePose({ x: 0, y: 0, z: 0.3 }, IDENTITY_QUAT, "sim"),
        },
      ],
      joints: [joint],
    });
  }

  it("locks non-permitted DOFs on a snap-joined part and allows rotation about the snap axis", () => {
    const project = makeSnappedBeamProject();

    const profile = computeInstancePoseDofProfile(project, "beam-1");
    expect(profile.isSnapJoined).toBe(true);
    expect(profile.connectedJointIds).toEqual(["j-top"]);
    expect(profile.attachmentSummaryKo).toContain("차체");
    expect(profile.allowsSnapAxisRotation).toBe(true);
    expect(profile.editableFields).toEqual(["yaw"]);
    expect(profile.lockedFields).toEqual(["x", "y", "z", "roll", "pitch"]);
    expect(profile.fields.x.lockReasonKo).toBe(POSE_LOCKED_BY_SNAP_LABEL);
    expect(profile.lockedValuesBadge).toBe("sim");

    const controller = new PoseInputController();
    const vm = controller.buildViewModel(project, "beam-1")!;
    expect(vm.fieldsByKey.x.editable).toBe(false);
    expect(vm.fieldsByKey.x.badge).toBe("sim");
    expect(vm.fieldsByKey.yaw.editable).toBe(true);

    // Attempting to edit a locked translation field is refused
    const lockedAttempt = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "x",
      rawText: "0.5",
      baseRevision: 2,
    });
    expect(lockedAttempt.accepted).toBe(false);
    expect(lockedAttempt.validation.primaryIssue?.code).toBe("locked_dof");
    expect(lockedAttempt.validation.fieldErrors.x).toContain(POSE_LOCKED_BY_SNAP_LABEL);
    expect(lockedAttempt.command).toBeNull();

    // Editing the permitted snap-axis rotation (yaw = 90°) succeeds and keeps snap gap = 0 m
    const allowedAttempt = controller.commitFieldEdit({
      project,
      instanceId: "beam-1",
      field: "yaw",
      rawText: "90",
      baseRevision: 2,
    });
    expect(allowedAttempt.accepted).toBe(true);
    expect(allowedAttempt.changed).toBe(true);
    expect(allowedAttempt.command?.pose.badge).toBe("declared");

    const beamPart = getPart(project, "beam");
    const chassisPart = getPart(project, "chassis");
    const chassisInst = getInstance(project, "chassis-1");
    const rotatedSnap = evaluateWorldSnapFrame({
      instanceId: "beam-1",
      part: beamPart,
      snap: beamPart.snap_points![0]!,
      position: allowedAttempt.command!.pose.position,
      orientation: allowedAttempt.command!.pose.orientation,
    });
    const chassisSnap = evaluateWorldSnapFrame({
      instanceId: "chassis-1",
      part: chassisPart,
      snap: chassisPart.snap_points![0]!,
      position: chassisInst.pose.position,
      orientation: chassisInst.pose.orientation,
    });
    expect(distance3(rotatedSnap.worldPosition, chassisSnap.worldPosition)).toBeLessThan(1e-12);
  });

  it("locks all 6 DOFs when an instance is joined to two or more snap points", () => {
    const base = makeSnappedBeamProject();
    const extraJoint: Joint = {
      id: "j-extra",
      kind: "fixed",
      a: { instance: "beam-1", snap_point: "bottom" },
      b: { instance: "chassis-1", snap_point: "top" },
      axis: null,
      limits: null,
      break_threshold: null,
    };
    const multiProject: Project = {
      ...base,
      design: {
        ...base.design,
        joints: [...(base.design?.joints ?? []), extraJoint],
      },
    };

    const profile = computeInstancePoseDofProfile(multiProject, "beam-1");
    expect(profile.editableFields).toEqual([]);
    expect(profile.lockedFields).toHaveLength(6);
    expect(profile.fields.yaw.lockReasonKo).toBe(POSE_LOCKED_BY_MULTI_SNAP_LABEL);

    const rotated = computeSnapAxisRotatedPose({
      project: multiProject,
      instanceId: "beam-1",
      deltaAngleDeg: 45,
    });
    expect(rotated).toBeNull();
  });

  it("detects snap separation directly in validateCandidatePose when a joined part is displaced", () => {
    const project = makeSnappedBeamProject();
    const res = validateCandidatePose({
      project,
      instanceId: "beam-1",
      position: { x: 0.5, y: 0, z: 0.3 },
      orientation: IDENTITY_QUAT,
      editedField: "x",
    });
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.code === "snap_separated")).toBe(true);
    expect(res.fieldErrors.x).toContain("j-top");
  });

  it("helpers: numericPoseFromValues, createDeclaredPoseInputProvenance, invalidateVerdictOnPoseChange", () => {
    const np = numericPoseFromValues({ x: 1, y: -2, z: 3, roll: 0, pitch: 0, yaw: 90 });
    expect(np.position).toEqual({ x: 1, y: -2, z: 3 });
    expect(np.rotationDeg.yaw).toBeCloseTo(90, 6);

    const prov = createDeclaredPoseInputProvenance({ declaredBy: "tester" });
    expect(prov.badge).toBe("declared");
    expect(prov.source?.declared_by).toBe("tester");

    expect(invalidateVerdictOnPoseChange("none").verdictState).toBe("none");
    expect(invalidateVerdictOnPoseChange("valid").verdictState).toBe("invalid");
    expect(invalidateVerdictOnPoseChange("valid").invalidationReason).toBe("design_changed");
  });
});
