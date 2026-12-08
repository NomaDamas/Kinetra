import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  CommandBatch,
  MoveInstance,
  PartDef,
  Project,
  Publish,
  Quaternion,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { quatAngleBetween, quatFromAxisAngle } from "../src/gizmo/math.ts";
import { distance3, IDENTITY_QUAT, rotateVec3ByQuat } from "../src/viewport/math.ts";
import {
  SharedSceneAdapter,
  type SharedSceneSocketLike,
  type XRPoseTransform,
} from "../src/xr/index.ts";
import {
  applyRotationConstraintsAndSnap,
  buildXrRotatePublish,
  computeTwoHandRotationDeltaKinetra,
  computeWristTwistDeltaKinetra,
  DEFAULT_XR_ROTATE_CONFIG,
  degToRad,
  extractTwistAngleAroundAxis,
  quatToAxisAngle,
  radToDeg,
  shortestArcQuat,
  XR_ROTATE_DEFAULT_PROVENANCE,
  XR_ROTATE_SNAP_PRESETS_DEG,
  XRRotateController,
  type XRRotateInputSample,
} from "../src/xr/rotate/index.ts";
import {
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  kinetraQuatToStageYUp,
  type WorkbenchTransform,
} from "../src/xr/workbench/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

const TEST_SOURCE = { ref: "unit test xr-rotate fixture" };

function loadFourWheelCarProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

class MockSocket implements SharedSceneSocketLike {
  readyState = 1;
  readonly sent: string[] = [];

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
  }

  addEventListener(): void {
    // No-op stub for outbound verification.
  }
}

function makeBlockPart(id: string): PartDef {
  return {
    id,
    name: `블록-${id}`,
    parameters: [],
    specs: [],
    snap_points: [
      {
        badge: "declared",
        source: TEST_SOURCE,
        id: "right",
        kind: "face",
        accepts: ["face"],
        position: {
          x: { offset: 0.1, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: 0, terms: [] },
        },
        orientation: IDENTITY_QUAT,
      },
      {
        badge: "declared",
        source: TEST_SOURCE,
        id: "left",
        kind: "face",
        accepts: ["face"],
        position: {
          x: { offset: -0.1, terms: [] },
          y: { offset: 0, terms: [] },
          z: { offset: 0, terms: [] },
        },
        orientation: IDENTITY_QUAT,
      },
    ],
    shape: {
      badge: "declared",
      source: TEST_SOURCE,
      components: [
        {
          id: "body",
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
            size_y: { offset: 0.2, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };
}

function makeTwoBlockAssemblyProject(withJoint = false): Project {
  const base = loadFourWheelCarProject();
  const partA = makeBlockPart("block-a");
  const partB = makeBlockPart("block-b");
  const posA: WorldPosition = { x: 0.2, y: 0.1, z: 0.5 };
  const posB: WorldPosition = { x: 0.5, y: 0.1, z: 0.5 };

  return {
    ...base,
    design: {
      ...base.design,
      parts: [partA, partB],
      instances: [
        {
          id: "inst-a",
          part: partA.id,
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SOURCE,
            position: posA,
            orientation: IDENTITY_QUAT,
          },
        },
        {
          id: "inst-b",
          part: partB.id,
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SOURCE,
            position: posB,
            orientation: IDENTITY_QUAT,
          },
        },
      ],
      joints: withJoint
        ? [
            {
              id: "joint-ab",
              kind: "fixed",
              a: { instance: "inst-a", snap_point: "right" },
              b: { instance: "inst-b", snap_point: "left" },
            },
          ]
        : [],
      actuators: [],
    },
  };
}

function getInstancePose(project: Project, index: number) {
  const inst = project.design?.instances?.[index];
  if (!inst) throw new Error(`Missing test instance at index ${index}`);
  return inst.pose;
}

function stagePoseFromKinetra(
  position: WorldPosition,
  orientation: Quaternion = IDENTITY_QUAT,
  transform?: WorkbenchTransform,
): XRPoseTransform {
  return kinetraPoseToStageYUp(
    position,
    orientation,
    transform ?? { positionYUp: { x: 0, y: 0, z: 0 }, yawRad: 0, scale: 1 },
  );
}

describe("XR-02b Rotation math (wrist twist, two-hand, angle snapping)", () => {
  it("records V5 default provenance and standard 15/45/90 degree snap presets", () => {
    expect(XR_ROTATE_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(XR_ROTATE_DEFAULT_PROVENANCE.source.ref.length).toBeGreaterThan(10);
    expect(XR_ROTATE_SNAP_PRESETS_DEG).toEqual([15, 45, 90]);
    expect(DEFAULT_XR_ROTATE_CONFIG.snap.stepDeg).toBe(15);
    expect(DEFAULT_XR_ROTATE_CONFIG.snap.enabled).toBe(false);
  });

  it("computes exact one-hand wrist twist delta in Kinetra +Z-up without Euler gimbal lock", () => {
    const startHand = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, degToRad(30));
    const twistZ = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(60));
    const currHand: Quaternion = {
      x: twistZ.w * startHand.x + twistZ.x * startHand.w + twistZ.y * startHand.z - twistZ.z * startHand.y,
      y: twistZ.w * startHand.y - twistZ.x * startHand.z + twistZ.y * startHand.w + twistZ.z * startHand.x,
      z: twistZ.w * startHand.z + twistZ.x * startHand.y - twistZ.y * startHand.x + twistZ.z * startHand.w,
      w: twistZ.w * startHand.w - twistZ.x * startHand.x - twistZ.y * startHand.y - twistZ.z * startHand.z,
    };

    const delta = computeWristTwistDeltaKinetra({
      startHandQuatKinetra: startHand,
      currentHandQuatKinetra: currHand,
    });

    expect(delta.angleSnapped).toBe(false);
    expect(quatAngleBetween(delta.appliedDeltaQuat, twistZ)).toBeLessThan(1e-6);
    expect(Math.abs(delta.appliedAngleDeg - 60)).toBeLessThan(1e-5);
  });

  it("snaps rotation deltas cleanly to 15°, 45°, and 90° presets in free and axis-locked modes", () => {
    const raw37Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(37));

    const snap15 = applyRotationConstraintsAndSnap({
      rawDeltaQuat: raw37Z,
      snap: { enabled: true, stepDeg: 15 },
    });
    expect(snap15.angleSnapped).toBe(true);
    expect(snap15.snapStepDeg).toBe(15);
    expect(Math.abs(snap15.appliedAngleDeg - 30)).toBeLessThan(1e-5);
    expect(
      quatAngleBetween(snap15.appliedDeltaQuat, quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(30))),
    ).toBeLessThan(1e-6);

    const snap45 = applyRotationConstraintsAndSnap({
      rawDeltaQuat: raw37Z,
      snap: { enabled: true, stepDeg: 45 },
    });
    expect(snap45.snapStepDeg).toBe(45);
    expect(Math.abs(snap45.appliedAngleDeg - 45)).toBeLessThan(1e-5);

    const raw70Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(70));
    const snap90 = applyRotationConstraintsAndSnap({
      rawDeltaQuat: raw70Z,
      snap: { enabled: true, stepDeg: 90 },
    });
    expect(snap90.snapStepDeg).toBe(90);
    expect(Math.abs(snap90.appliedAngleDeg - 90)).toBeLessThan(1e-5);

    // Axis-locked signed twist snapping: -38 deg around Y snaps to -45 deg at 45° step.
    const rawNeg38Y = quatFromAxisAngle({ x: 0, y: 1, z: 0 }, degToRad(-38));
    const lockedSnap45 = applyRotationConstraintsAndSnap({
      rawDeltaQuat: rawNeg38Y,
      snap: { enabled: true, stepDeg: 45 },
      axisLock: "y",
    });
    expect(Math.abs(lockedSnap45.appliedAngleDeg - -45)).toBeLessThan(1e-5);
    expect(
      Math.abs(extractTwistAngleAroundAxis(lockedSnap45.appliedDeltaQuat, { x: 0, y: 1, z: 0 }) - degToRad(-45)),
    ).toBeLessThan(1e-6);
  });

  it("computes two-hand inter-hand baseline swing and optional axial roll accurately", () => {
    const swingOnly = computeTwoHandRotationDeltaKinetra({
      startPrimaryKinetra: { position: { x: -0.2, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
      startSecondaryKinetra: { position: { x: 0.2, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
      currentPrimaryKinetra: { position: { x: 0, y: -0.2, z: 0.5 }, orientation: IDENTITY_QUAT },
      currentSecondaryKinetra: { position: { x: 0, y: 0.2, z: 0.5 }, orientation: IDENTITY_QUAT },
      includeTwoHandRoll: false,
    });

    expect(swingOnly).not.toBeNull();
    const expected90Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(90));
    expect(quatAngleBetween(swingOnly!.appliedDeltaQuat, expected90Z)).toBeLessThan(1e-6);

    const roll45X = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, degToRad(45));
    const rollOnly = computeTwoHandRotationDeltaKinetra({
      startPrimaryKinetra: { position: { x: -0.2, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
      startSecondaryKinetra: { position: { x: 0.2, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
      currentPrimaryKinetra: { position: { x: -0.2, y: 0, z: 0.5 }, orientation: roll45X },
      currentSecondaryKinetra: { position: { x: 0.2, y: 0, z: 0.5 }, orientation: roll45X },
      includeTwoHandRoll: true,
    });

    expect(rollOnly).not.toBeNull();
    expect(quatAngleBetween(rollOnly!.appliedDeltaQuat, roll45X)).toBeLessThan(1e-6);
    expect(Math.abs(rollOnly!.appliedAngleDeg - 45)).toBeLessThan(1e-5);
  });

  it("handles antiparallel 180° two-hand swing and degenerate short hand span safely", () => {
    const q180 = shortestArcQuat({ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 });
    const { angleRad } = quatToAxisAngle(q180);
    expect(Math.abs(radToDeg(angleRad) - 180)).toBeLessThan(1e-5);
    const rotated = rotateVec3ByQuat({ x: 1, y: 0, z: 0 }, q180);
    expect(distance3(rotated, { x: -1, y: 0, z: 0 })).toBeLessThan(1e-6);

    const tooClose = computeTwoHandRotationDeltaKinetra({
      startPrimaryKinetra: { position: { x: 0, y: 0, z: 0 }, orientation: IDENTITY_QUAT },
      startSecondaryKinetra: { position: { x: 0.001, y: 0, z: 0 }, orientation: IDENTITY_QUAT },
      currentPrimaryKinetra: { position: { x: 0, y: 0, z: 0 }, orientation: IDENTITY_QUAT },
      currentSecondaryKinetra: { position: { x: 0.001, y: 0, z: 0 }, orientation: IDENTITY_QUAT },
      minSeparationKinetraM: 0.04,
    });
    expect(tooClose).toBeNull();
  });
});

describe("XRRotateController lifecycle & Core Hub Publish emission", () => {
  it("executes one-hand wrist twist with zero mid-drag commands and emits one atomic origin='xr' move_instance Publish on release", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const initialPose = getInstancePose(project, 0);
    const originalOrientation = { ...initialPose.orientation };
    const originalPosition = { ...initialPose.position };

    const socket = new MockSocket();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr02b-wrist",
      initialProject: project,
      initialRevision: 7,
      createSocket: () => socket,
    });
    sharedScene.connectCoreHub("ws://127.0.0.1:9999", "proj-xr02b-wrist");

    const published: Publish[] = [];
    const controller = new XRRotateController({
      sharedScene,
      onPublish: (msg) => published.push(msg),
    });

    const targetPos = initialPose.position;
    const startHandStage = stagePoseFromKinetra(targetPos, IDENTITY_QUAT);

    // Frame 1: rising edge pinch engages wrist-twist on inst-a
    const f1: XRRotateInputSample = {
      hand: "right",
      inputKind: "hand-pinch",
      pinchPoseYUp: startHandStage,
      pinching: true,
    };
    expect(controller.stepFrame([f1], { timeMs: 16 })).toBeNull();
    expect(controller.currentState.active?.mode).toBe("wrist-twist");
    expect(controller.currentState.active?.instanceId).toBe("inst-a");
    expect(published).toHaveLength(0);
    expect(socket.sent).toHaveLength(0);

    // Frame 2: twist wrist +45° around Kinetra +Z
    const q45Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(45));
    const twistedStage = stagePoseFromKinetra(targetPos, q45Z);
    expect(
      controller.stepFrame(
        [{ hand: "right", inputKind: "hand-pinch", pinchPoseYUp: twistedStage, pinching: true }],
        { timeMs: 32 },
      ),
    ).toBeNull();

    // Still zero commands mid-gesture and Project untouched (D1 & I4)
    expect(published).toHaveLength(0);
    expect(socket.sent).toHaveLength(0);
    expect(getInstancePose(project, 0).orientation).toEqual(originalOrientation);
    expect(getInstancePose(project, 0).position).toEqual(originalPosition);

    const livePreview = controller.currentState.previewPosesKinetra["inst-a"]!;
    expect(quatAngleBetween(livePreview.orientation, q45Z)).toBeLessThan(1e-6);
    expect(distance3(livePreview.position, targetPos)).toBeLessThan(1e-6);

    // Frame 3: release pinch -> emits exactly ONE atomic Publish with origin: "xr"
    const outcome = controller.stepFrame(
      [{ hand: "right", inputKind: "hand-pinch", pinchPoseYUp: twistedStage, pinching: false }],
      { timeMs: 48 },
    );

    expect(outcome).not.toBeNull();
    expect(outcome!.status).toBe("committed");
    expect(outcome!.mode).toBe("wrist-twist");
    expect(outcome!.instanceId).toBe("inst-a");
    expect(outcome!.movedInstanceIds).toEqual(["inst-a"]);
    expect(Math.abs(outcome!.totalAngleDeg - 45)).toBeLessThan(1e-4);

    expect(published).toHaveLength(1);
    expect(socket.sent).toHaveLength(1);

    const wire = JSON.parse(socket.sent[0]!) as Publish;
    expect(wire.type).toBe("publish");
    expect(wire.origin).toBe("xr");
    expect(wire.base_revision).toBe(7);
    expect(wire.command.type).toBe("move_instance");

    const moveCmd = wire.command as MoveInstance;
    expect(moveCmd.id).toBe("inst-a");
    expect(moveCmd.pose.badge).toBe("declared");
    expect(moveCmd.pose.source.ref).toContain("wrist-twist");
    expect(distance3(moveCmd.pose.position, targetPos)).toBeLessThan(1e-6);
    expect(quatAngleBetween(moveCmd.pose.orientation, q45Z)).toBeLessThan(1e-6);

    // Preview map cleared after commit
    expect(controller.currentState.active).toBeNull();
    expect(controller.currentState.previewPosesKinetra).toEqual({});
    expect(controller.currentState.commitCount).toBe(1);
  });

  it("supports two-hand rotation around part-origin and two-hand-midpoint pivots and emits origin='xr' move_instance", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const published: Publish[] = [];
    const controller = new XRRotateController({
      config: { twoHandPivotMode: "two-hand-midpoint", includeTwoHandRoll: false },
      getProjectContext: () => ({ project, baseRevision: 3 }),
      onPublish: (msg) => published.push(msg),
    });

    const leftStart = stagePoseFromKinetra({ x: -0.2, y: 0.1, z: 0.5 });
    const rightStart = stagePoseFromKinetra({ x: 0.2, y: 0.1, z: 0.5 });

    const session = controller.beginTwoHandRotate({
      primaryHand: "left",
      secondaryHand: "right",
      inputKind: "controller-grip",
      primaryStagePoseYUp: leftStart,
      secondaryStagePoseYUp: rightStart,
      instanceId: "inst-a",
      timeMs: 10,
    });
    expect(session).not.toBeNull();
    expect(session!.mode).toBe("two-hand");
    expect(distance3(session!.pivotKinetra, { x: 0, y: 0.1, z: 0.5 })).toBeLessThan(1e-6);

    const leftRotated = stagePoseFromKinetra({ x: 0, y: -0.1, z: 0.5 });
    const rightRotated = stagePoseFromKinetra({ x: 0, y: 0.3, z: 0.5 });

    const updated = controller.updateTwoHandRotate(leftRotated, rightRotated, { timeMs: 26 });
    expect(updated).not.toBeNull();

    const expectedPos: WorldPosition = { x: 0, y: 0.3, z: 0.5 };
    const expectedQuat = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(90));
    expect(distance3(updated!.currentPoseKinetra.position, expectedPos)).toBeLessThan(1e-6);
    expect(quatAngleBetween(updated!.currentPoseKinetra.orientation, expectedQuat)).toBeLessThan(1e-6);

    const outcome = controller.commitRotation({ timeMs: 42 });
    expect(outcome.status).toBe("committed");
    expect(outcome.mode).toBe("two-hand");
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");
    const cmd = published[0]!.command as MoveInstance;
    expect(cmd.type).toBe("move_instance");
    expect(distance3(cmd.pose.position, expectedPos)).toBeLessThan(1e-6);
    expect(quatAngleBetween(cmd.pose.orientation, expectedQuat)).toBeLessThan(1e-6);
  });

  it("promotes 1-hand wrist twist to 2-hand rotation and demotes back with zero orientation jump", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const published: Publish[] = [];
    const controller = new XRRotateController({
      config: { twoHandPivotMode: "part-origin", includeTwoHandRoll: false },
      getProjectContext: () => ({ project, baseRevision: 4 }),
      onPublish: (msg) => published.push(msg),
    });

    const targetPos = getInstancePose(project, 0).position;
    const rStart = stagePoseFromKinetra(targetPos, IDENTITY_QUAT);
    const lIdle = stagePoseFromKinetra({ x: -0.2, y: 0.1, z: 0.5 }, IDENTITY_QUAT);

    // Step 1: Right hand engages -> 1-hand wrist twist
    controller.stepFrame(
      [
        { hand: "right", inputKind: "controller-grip", gripPoseYUp: rStart, squeeze: 1 },
        { hand: "left", inputKind: "controller-grip", gripPoseYUp: lIdle, squeeze: 0 },
      ],
      { timeMs: 10 },
    );
    expect(controller.currentState.active?.mode).toBe("wrist-twist");

    // Step 2: Right hand twists +30° around +Z
    const q30Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(30));
    const rTwist30 = stagePoseFromKinetra(targetPos, q30Z);
    controller.stepFrame(
      [
        { hand: "right", inputKind: "controller-grip", gripPoseYUp: rTwist30, squeeze: 1 },
        { hand: "left", inputKind: "controller-grip", gripPoseYUp: lIdle, squeeze: 0 },
      ],
      { timeMs: 20 },
    );
    const poseBeforePromote = controller.currentState.active!.currentPoseKinetra;
    expect(quatAngleBetween(poseBeforePromote.orientation, q30Z)).toBeLessThan(1e-6);

    // Step 3: Left hand engages -> seamless promotion to two-hand, zero jump
    controller.stepFrame(
      [
        { hand: "right", inputKind: "controller-grip", gripPoseYUp: rTwist30, squeeze: 1 },
        { hand: "left", inputKind: "controller-grip", gripPoseYUp: lIdle, squeeze: 1 },
      ],
      { timeMs: 30 },
    );
    expect(controller.currentState.active?.mode).toBe("two-hand");
    expect(
      quatAngleBetween(controller.currentState.active!.currentPoseKinetra.orientation, poseBeforePromote.orientation),
    ).toBeLessThan(1e-6);

    // Step 4: Two-hand swing +60° around +Z -> total orientation becomes +90° around +Z
    const c60 = Math.cos(degToRad(60));
    const s60 = Math.sin(degToRad(60));
    const rSwing = stagePoseFromKinetra({ x: 0.2 * c60, y: 0.1 + 0.2 * s60, z: 0.5 }, q30Z);
    const lSwing = stagePoseFromKinetra({ x: -0.2 * c60, y: 0.1 - 0.2 * s60, z: 0.5 }, IDENTITY_QUAT);
    controller.stepFrame(
      [
        { hand: "right", inputKind: "controller-grip", gripPoseYUp: rSwing, squeeze: 1 },
        { hand: "left", inputKind: "controller-grip", gripPoseYUp: lSwing, squeeze: 1 },
      ],
      { timeMs: 40 },
    );
    const q90Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(90));
    expect(quatAngleBetween(controller.currentState.active!.currentPoseKinetra.orientation, q90Z)).toBeLessThan(1e-5);

    // Step 5: Left hand releases while right stays held -> seamless demotion back to wrist-twist, zero jump
    controller.stepFrame(
      [
        { hand: "right", inputKind: "controller-grip", gripPoseYUp: rSwing, squeeze: 1 },
        { hand: "left", inputKind: "controller-grip", gripPoseYUp: lSwing, squeeze: 0 },
      ],
      { timeMs: 50 },
    );
    expect(controller.currentState.active?.mode).toBe("wrist-twist");
    expect(quatAngleBetween(controller.currentState.active!.currentPoseKinetra.orientation, q90Z)).toBeLessThan(1e-5);
    expect(published).toHaveLength(0);

    // Step 6: Right hand releases -> ONE atomic Publish with total +90° Z orientation
    const outcome = controller.stepFrame(
      [
        { hand: "right", inputKind: "controller-grip", gripPoseYUp: rSwing, squeeze: 0 },
        { hand: "left", inputKind: "controller-grip", gripPoseYUp: lSwing, squeeze: 0 },
      ],
      { timeMs: 60 },
    );
    expect(outcome?.status).toBe("committed");
    expect(published).toHaveLength(1);
    const move = published[0]!.command as MoveInstance;
    expect(quatAngleBetween(move.pose.orientation, q90Z)).toBeLessThan(1e-5);
  });

  it("applies 15°, 45°, and 90° angle snapping via controller config and per-frame snapModifierPressed", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const published: Publish[] = [];
    const controller = new XRRotateController({
      config: { snap: { enabled: false, stepDeg: 45 } },
      getProjectContext: () => ({ project, baseRevision: 1 }),
      onPublish: (msg) => published.push(msg),
    });

    const targetPos = getInstancePose(project, 0).position;

    // 1. Hold snapModifierPressed while twisting 38° -> snaps to 45°
    controller.stepFrame(
      [
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: stagePoseFromKinetra(targetPos, IDENTITY_QUAT),
          squeeze: 1,
        },
      ],
      { timeMs: 10 },
    );
    const q38Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(38));
    controller.stepFrame(
      [
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: stagePoseFromKinetra(targetPos, q38Z),
          squeeze: 1,
          snapModifierPressed: true,
        },
      ],
      { timeMs: 20 },
    );

    const q45Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(45));
    expect(controller.currentState.active!.lastDelta.angleSnapped).toBe(true);
    expect(controller.currentState.active!.lastDelta.snapStepDeg).toBe(45);
    expect(quatAngleBetween(controller.currentState.active!.currentPoseKinetra.orientation, q45Z)).toBeLessThan(1e-6);

    const outcome = controller.stepFrame(
      [
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: stagePoseFromKinetra(targetPos, q38Z),
          squeeze: 0,
          snapModifierPressed: true,
        },
      ],
      { timeMs: 30 },
    );
    expect(outcome?.status).toBe("committed");
    expect(outcome?.angleSnapped).toBe(true);
    expect(outcome?.snapStepDeg).toBe(45);
    expect((published[0]!.command as MoveInstance).pose.source.ref).toContain("snap=45deg");

    // 2. Switch to 90° snap via setAngleSnap and twist 110° -> snaps to 90°
    controller.setAngleSnap({ enabled: true, stepDeg: 90 });
    expect(controller.currentState.snap).toEqual({ enabled: true, stepDeg: 90 });

    controller.beginWristTwist({
      hand: "left",
      inputKind: "hand-pinch",
      handStagePoseYUp: stagePoseFromKinetra(targetPos, IDENTITY_QUAT),
      instanceId: "inst-a",
      timeMs: 40,
    });
    controller.updateWristTwist(
      stagePoseFromKinetra(targetPos, quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(110))),
      { timeMs: 50 },
    );
    const out90 = controller.commitRotation({ timeMs: 60 });
    expect(out90.status).toBe("committed");
    expect(Math.abs(out90.totalAngleDeg - 90)).toBeLessThan(1e-5);
    expect(
      quatAngleBetween(
        (out90.command as MoveInstance).pose.orientation,
        quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(90)),
      ),
    ).toBeLessThan(1e-6);
  });

  it("stays exact under scaled (0.25x) and yaw-rotated (90°) XR workbench transforms", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const workbenchTransform: WorkbenchTransform = {
      positionYUp: { x: 0.4, y: 0.9, z: -0.6 },
      yawRad: degToRad(90),
      scale: 0.25,
    };

    const published: Publish[] = [];
    const controller = new XRRotateController({
      getProjectContext: () => ({ project, baseRevision: 11 }),
      getWorkbenchTransform: () => workbenchTransform,
      onPublish: (msg) => published.push(msg),
    });

    const targetPos = getInstancePose(project, 0).position;
    const startStage: XRPoseTransform = {
      position: kinetraPointToStageYUp(targetPos, workbenchTransform),
      orientation: kinetraQuatToStageYUp(IDENTITY_QUAT, workbenchTransform),
    };
    const expectedRot = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, degToRad(60));
    const endStage: XRPoseTransform = {
      position: kinetraPointToStageYUp(targetPos, workbenchTransform),
      orientation: kinetraQuatToStageYUp(expectedRot, workbenchTransform),
    };

    controller.beginWristTwist({
      hand: "right",
      inputKind: "controller-grip",
      handStagePoseYUp: startStage,
      instanceId: "inst-a",
    });
    controller.updateWristTwist(endStage);
    const outcome = controller.commitRotation();

    expect(outcome.status).toBe("committed");
    expect(published).toHaveLength(1);
    const move = published[0]!.command as MoveInstance;
    expect(distance3(move.pose.position, targetPos)).toBeLessThan(1e-6);
    expect(quatAngleBetween(move.pose.orientation, expectedRot)).toBeLessThan(1e-6);
  });

  it("rolls back cleanly on user cancel, tracking loss, target removal, and dispose with zero emitted commands", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const published: Publish[] = [];
    const controller = new XRRotateController({
      getProjectContext: () => ({ project, baseRevision: 2 }),
      onPublish: (msg) => published.push(msg),
    });

    const targetPos = getInstancePose(project, 0).position;
    const startStage = stagePoseFromKinetra(targetPos, IDENTITY_QUAT);
    const rotatedStage = stagePoseFromKinetra(
      targetPos,
      quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(75)),
    );

    // Case A: user cancel via cancelPressed
    controller.stepFrame([{ hand: "right", inputKind: "controller-grip", gripPoseYUp: startStage, squeeze: 1 }]);
    controller.stepFrame([{ hand: "right", inputKind: "controller-grip", gripPoseYUp: rotatedStage, squeeze: 1 }]);
    const cancelOutcome = controller.stepFrame([
      { hand: "right", inputKind: "controller-grip", gripPoseYUp: rotatedStage, squeeze: 1, cancelPressed: true },
    ]);
    expect(cancelOutcome?.status).toBe("cancelled");
    expect(cancelOutcome?.cancelReason).toBe("user_cancel");
    expect(cancelOutcome?.publish).toBeNull();
    expect(quatAngleBetween(cancelOutcome!.finalPoseKinetra!.orientation, IDENTITY_QUAT)).toBeLessThan(1e-6);
    expect(controller.currentState.active).toBeNull();
    expect(controller.currentState.previewPosesKinetra).toEqual({});

    // Case B: tracking lost mid-rotation
    controller.beginWristTwist({
      hand: "left",
      inputKind: "hand-pinch",
      handStagePoseYUp: startStage,
      instanceId: "inst-a",
    });
    controller.updateWristTwist(rotatedStage);
    const lostOutcome = controller.stepFrame([
      { hand: "left", inputKind: "hand-pinch", tracked: false, pinchPoseYUp: rotatedStage, pinching: true },
    ]);
    expect(lostOutcome?.status).toBe("cancelled");
    expect(lostOutcome?.cancelReason).toBe("tracking_lost");
    expect(lostOutcome?.publish).toBeNull();

    // Case C: target removed from project snapshot mid-rotation
    controller.beginWristTwist({
      hand: "right",
      inputKind: "controller-grip",
      handStagePoseYUp: startStage,
      instanceId: "inst-a",
    });
    const prunedProject: Project = {
      ...project,
      design: {
        ...project.design,
        instances: (project.design?.instances ?? []).filter((i) => i.id !== "inst-a"),
      },
    };
    const removedOutcome = controller.stepFrame(
      [{ hand: "right", inputKind: "controller-grip", gripPoseYUp: rotatedStage, squeeze: 1 }],
      { project: prunedProject },
    );
    expect(removedOutcome?.status).toBe("cancelled");
    expect(removedOutcome?.cancelReason).toBe("target_removed");

    // Case D: dispose rolls back active session
    controller.beginWristTwist({
      hand: "right",
      inputKind: "controller-grip",
      handStagePoseYUp: startStage,
      instanceId: "inst-a",
    });
    controller.updateWristTwist(rotatedStage);
    controller.dispose();
    expect(controller.currentState.active).toBeNull();
    expect(controller.currentState.lastOutcome?.cancelReason).toBe("session_ended");

    expect(published).toHaveLength(0);
    expect(controller.currentState.commitCount).toBe(0);
    expect(controller.currentState.cancelCount).toBe(4);
  });

  it("returns status='noop' and emits zero commands when released without net rotation", () => {
    const project = makeTwoBlockAssemblyProject(false);
    const published: Publish[] = [];
    const controller = new XRRotateController({
      getProjectContext: () => ({ project, baseRevision: 5 }),
      onPublish: (msg) => published.push(msg),
    });

    const targetPos = getInstancePose(project, 0).position;
    const startStage = stagePoseFromKinetra(targetPos, IDENTITY_QUAT);
    controller.beginWristTwist({
      hand: "right",
      inputKind: "controller-grip",
      handStagePoseYUp: startStage,
      instanceId: "inst-a",
    });
    const outcome = controller.commitRotation();

    expect(outcome.status).toBe("noop");
    expect(outcome.command).toBeNull();
    expect(outcome.publish).toBeNull();
    expect(published).toHaveLength(0);
  });

  it("emits ONE atomic CommandBatch of move_instance commands when rotating a joint-connected assembly", () => {
    const project = makeTwoBlockAssemblyProject(true);
    const published: Publish[] = [];
    const controller = new XRRotateController({
      config: { rotateConnectedAssembly: true },
      getProjectContext: () => ({ project, baseRevision: 9 }),
      onPublish: (msg) => published.push(msg),
    });

    const posA = getInstancePose(project, 0).position;
    const posB = getInstancePose(project, 1).position;

    controller.beginWristTwist({
      hand: "right",
      inputKind: "controller-grip",
      handStagePoseYUp: stagePoseFromKinetra(posA, IDENTITY_QUAT),
      instanceId: "inst-a",
    });
    const q90Z = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(90));
    controller.updateWristTwist(stagePoseFromKinetra(posA, q90Z));

    const outcome = controller.commitRotation();
    expect(outcome.status).toBe("committed");
    expect(outcome.movedInstanceIds).toEqual(["inst-a", "inst-b"]);
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("xr");

    const batch = published[0]!.command as CommandBatch;
    expect(batch.type).toBe("batch");
    expect(batch.commands).toHaveLength(2);

    const moveA = batch.commands[0] as MoveInstance;
    const moveB = batch.commands[1] as MoveInstance;
    expect(moveA.type).toBe("move_instance");
    expect(moveB.type).toBe("move_instance");
    expect(moveA.id).toBe("inst-a");
    expect(moveB.id).toBe("inst-b");

    expect(distance3(moveA.pose.position, posA)).toBeLessThan(1e-6);
    expect(distance3(moveB.pose.position, { x: 0.2, y: 0.4, z: 0.5 })).toBeLessThan(1e-6);
    expect(
      Math.abs(distance3(moveA.pose.position, moveB.pose.position) - distance3(posA, posB)),
    ).toBeLessThan(1e-6);
    expect(quatAngleBetween(moveA.pose.orientation, q90Z)).toBeLessThan(1e-6);
    expect(quatAngleBetween(moveB.pose.orientation, q90Z)).toBeLessThan(1e-6);
  });

  it("buildXrRotatePublish produces valid origin='xr' Publish messages directly", () => {
    const built = buildXrRotatePublish({
      commandId: "xr-rot-direct-1",
      baseRevision: 12,
      posesByInstanceId: {
        "inst-a": {
          position: { x: 0.2, y: 0.1, z: 0.5 },
          orientation: quatFromAxisAngle({ x: 0, y: 0, z: 1 }, degToRad(15)),
        },
      },
      orderedInstanceIds: ["inst-a"],
      mode: "wrist-twist",
      inputKind: "hand-pinch",
      angleSnapped: true,
      snapStepDeg: 15,
    });

    expect(built).not.toBeNull();
    expect(built!.publish.type).toBe("publish");
    expect(built!.publish.origin).toBe("xr");
    expect(built!.publish.base_revision).toBe(12);
    expect(built!.command.type).toBe("move_instance");
    expect((built!.command as MoveInstance).pose.badge).toBe("declared");
    expect((built!.command as MoveInstance).pose.source.ref).toContain("snap=15deg");
  });
});
