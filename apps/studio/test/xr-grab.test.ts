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
  SnapPoint,
  WorldPosition,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { quatAngleBetween, quatFromAxisAngle } from "../src/gizmo/math.ts";
import { distance3, IDENTITY_QUAT, normalizeQuat, rotateVec3ByQuat } from "../src/viewport/math.ts";
import {
  buildXrGrabReleasePublish,
  computeGrabLocalOffsetKinetra,
  DEFAULT_XR_GRAB_CONFIG,
  evaluateGrabbedPoseKinetra,
  findDirectGrabCandidate,
  findRayGrabCandidate,
  resolveGrabInputPointer,
  XR_GRAB_DEFAULT_PROVENANCE,
  XRGrabController,
  type XRControllerGrabSample,
  type XRHandGrabSample,
} from "../src/xr/grab/index.ts";
import {
  SharedSceneAdapter,
  type SharedSceneSocketLike,
  type XRPoseTransform,
} from "../src/xr/index.ts";
import {
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  kinetraQuatToStageYUp,
  quatFromYawYUp,
  XRWorkbenchController,
  type WorkbenchTransform,
} from "../src/xr/workbench/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

const TEST_SOURCE = { ref: "unit test xr-grab fixture" };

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
    source: TEST_SOURCE,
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

function makePlatePart(id: string, kind = "face", accepts: string[] = ["face"]): PartDef {
  return {
    id,
    name: `판-${id}`,
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "top",
        kind,
        accepts,
        x: 0,
        y: 0,
        z: 0.05,
        orientation: IDENTITY_QUAT,
      }),
      makeSnap({
        id: "bottom",
        kind,
        accepts,
        x: 0,
        y: 0,
        z: -0.05,
        orientation: { x: 1, y: 0, z: 0, w: 0 },
      }),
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

function makeTwoPlateSnapProject(options: {
  readonly secondKind?: string;
  readonly secondAccepts?: string[];
  readonly secondPos?: WorldPosition;
  readonly withJoint?: boolean;
} = {}): Project {
  const base = loadFourWheelCarProject();
  const basePlate = makePlatePart("plate-base", "face", ["face"]);
  const movingPlate = makePlatePart(
    "plate-moving",
    options.secondKind ?? "face",
    options.secondAccepts ?? ["face"],
  );
  const secondPos = options.secondPos ?? { x: 0.6, y: 0, z: 0.15 };

  return {
    ...base,
    design: {
      ...base.design,
      parts: [basePlate, movingPlate],
      instances: [
        {
          id: "plate-a",
          part: basePlate.id,
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SOURCE,
            position: { x: 0, y: 0, z: 0.05 },
            orientation: IDENTITY_QUAT,
          },
        },
        {
          id: "plate-b",
          part: movingPlate.id,
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: TEST_SOURCE,
            position: secondPos,
            orientation: IDENTITY_QUAT,
          },
        },
      ],
      joints: options.withJoint
        ? [
            {
              id: "joint-existing",
              kind: "fixed",
              a: { instance: "plate-a", snap_point: "top" },
              b: { instance: "plate-b", snap_point: "bottom" },
            },
          ]
        : [],
      actuators: [],
    },
  };
}

function makeHandPinchSample(params: {
  readonly hand: "left" | "right";
  readonly centerYUp: { readonly x: number; readonly y: number; readonly z: number };
  readonly orientationYUp?: Quaternion;
  readonly tipGapM: number;
  readonly tracked?: boolean;
  readonly cancelPressed?: boolean;
  readonly targetRayYUp?: {
    readonly origin: { readonly x: number; readonly y: number; readonly z: number };
    readonly direction: { readonly x: number; readonly y: number; readonly z: number };
  };
}): XRHandGrabSample {
  const ori = params.orientationYUp ?? IDENTITY_QUAT;
  const half = params.tipGapM * 0.5;
  return {
    hand: params.hand,
    inputKind: "hand-pinch",
    tracked: params.tracked,
    thumbTipPoseYUp: {
      position: { x: params.centerYUp.x - half, y: params.centerYUp.y, z: params.centerYUp.z },
      orientation: ori,
    },
    indexTipPoseYUp: {
      position: { x: params.centerYUp.x + half, y: params.centerYUp.y, z: params.centerYUp.z },
      orientation: ori,
    },
    wristPoseYUp: {
      position: params.centerYUp,
      orientation: ori,
    },
    targetRayYUp: params.targetRayYUp,
    cancelPressed: params.cancelPressed,
  };
}

describe("XR-02a Grab & Release (Issue #209)", () => {
  describe("Input pointer resolution & hysteresis (hand pinch & controller grip)", () => {
    it("resolves hand-tracking thumb-index pinch with hysteresis and exposes ergonomic default provenance", () => {
      expect(XR_GRAB_DEFAULT_PROVENANCE.badge).toBe("default");
      expect(XR_GRAB_DEFAULT_PROVENANCE.source.ref).toContain("XR-02a");

      // Wide fingers (6 cm) -> disengaged.
      const open = resolveGrabInputPointer(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.1, y: 1.0, z: -0.5 },
          tipGapM: 0.06,
        }),
        false,
        DEFAULT_XR_GRAB_CONFIG,
      );
      expect(open.tracked).toBe(true);
      expect(open.engaged).toBe(false);
      expect(open.pinchDistanceM).toBeCloseTo(0.06, 9);

      // Pinched (1.8 cm <= 2.5 cm engage threshold) -> engages.
      const pinched = resolveGrabInputPointer(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.1, y: 1.0, z: -0.5 },
          tipGapM: 0.018,
        }),
        false,
        DEFAULT_XR_GRAB_CONFIG,
      );
      expect(pinched.engaged).toBe(true);

      // Hysteresis band (3.2 cm: > 2.5 cm engage, <= 4.0 cm release) -> stays engaged if already holding,
      // does NOT engage from idle.
      const midWhileHolding = resolveGrabInputPointer(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.1, y: 1.0, z: -0.5 },
          tipGapM: 0.032,
        }),
        true,
        DEFAULT_XR_GRAB_CONFIG,
      );
      expect(midWhileHolding.engaged).toBe(true);

      const midFromIdle = resolveGrabInputPointer(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.1, y: 1.0, z: -0.5 },
          tipGapM: 0.032,
        }),
        false,
        DEFAULT_XR_GRAB_CONFIG,
      );
      expect(midFromIdle.engaged).toBe(false);

      // Opened beyond 4.0 cm -> releases.
      const released = resolveGrabInputPointer(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.1, y: 1.0, z: -0.5 },
          tipGapM: 0.05,
        }),
        true,
        DEFAULT_XR_GRAB_CONFIG,
      );
      expect(released.engaged).toBe(false);
    });

    it("resolves controller squeeze and trigger inputs with hysteresis", () => {
      const baseSample: XRControllerGrabSample = {
        hand: "left",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0, y: 1, z: -0.5 }, orientation: IDENTITY_QUAT },
        squeeze: 0.7,
        trigger: 0,
      };
      expect(resolveGrabInputPointer(baseSample, false).engaged).toBe(true);
      // Inside hysteresis band (0.5: < 0.65 engage, >= 0.35 release)
      expect(resolveGrabInputPointer({ ...baseSample, squeeze: 0.5 }, true).engaged).toBe(true);
      expect(resolveGrabInputPointer({ ...baseSample, squeeze: 0.5 }, false).engaged).toBe(false);
      // Below release threshold
      expect(resolveGrabInputPointer({ ...baseSample, squeeze: 0.2 }, true).engaged).toBe(false);
      // Trigger fallback when allowed
      expect(
        resolveGrabInputPointer({ ...baseSample, squeeze: 0, trigger: 0.8 }, false).engaged,
      ).toBe(true);
    });
  });

  describe("Direct & ray grab with controller grip and hand pinch", () => {
    it("grabs a part directly with controller grip, tracks 6-DOF rigid pose, and emits one origin='xr' move_instance on release", () => {
      const project = makeTwoPlateSnapProject();
      const projectBeforeJson = JSON.stringify(project);
      const socket = new MockSocket();
      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-xr02a-ctrl",
        initialProject: project,
        initialRevision: 4,
        createSocket: () => socket,
      });
      sharedScene.connectCoreHub("ws://127.0.0.1:9999", "proj-xr02a-ctrl");

      const published: Publish[] = [];
      const controller = new XRGrabController({
        sharedScene,
        onPublish: (msg) => published.push(msg),
      });

      // plate-b starts at Kinetra (0.6, 0, 0.15) -> Y-up (0.6, 0.15, 0)
      const startHandPose: XRPoseTransform = {
        position: { x: 0.62, y: 0.16, z: 0.01 },
        orientation: IDENTITY_QUAT,
      };

      // Hover without squeeze: detects direct candidate, emits nothing.
      controller.stepInput(
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: startHandPose,
          squeeze: 0,
        },
        { timeMs: 10 },
      );
      expect(controller.currentState.hoveredByHand.right?.instanceId).toBe("plate-b");
      expect(controller.currentState.hoveredByHand.right?.mode).toBe("direct");
      expect(controller.currentState.activeByHand.right).toBeNull();
      expect(published).toHaveLength(0);

      // Squeeze to grab: zero jump on grab start, zero commands emitted.
      controller.stepInput(
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: startHandPose,
          squeeze: 1.0,
        },
        { timeMs: 20 },
      );
      const activeAtStart = controller.currentState.activeByHand.right!;
      expect(activeAtStart).not.toBeNull();
      expect(activeAtStart.instanceId).toBe("plate-b");
      expect(activeAtStart.mode).toBe("direct");
      expect(activeAtStart.inputKind).toBe("controller-grip");
      expect(distance3(activeAtStart.currentPoseKinetra.position, { x: 0.6, y: 0, z: 0.15 })).toBeLessThan(1e-12);
      expect(published).toHaveLength(0);

      // Move + rotate controller wrist by +90° around XR +Y (which corresponds to +90° yaw around Kinetra +Z).
      const movedPose: XRPoseTransform = {
        position: { x: 0.92, y: 0.36, z: -0.29 },
        orientation: quatFromYawYUp(Math.PI / 2),
      };
      controller.stepInput(
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: movedPose,
          squeeze: 1.0,
        },
        { timeMs: 40 },
      );
      // Zero commands emitted mid-drag (rule I4), Project snapshot never mutated (rule D1).
      expect(published).toHaveLength(0);
      expect(JSON.stringify(project)).toBe(projectBeforeJson);
      expect(controller.currentState.previewPosesKinetra["plate-b"]).toBeDefined();

      // Release grip -> emits exactly ONE Publish with origin="xr" and exact rigid SI pose.
      const outcome = controller.stepInput(
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: movedPose,
          squeeze: 0,
        },
        { timeMs: 60 },
      );

      expect(outcome).not.toBeNull();
      expect(outcome!.status).toBe("committed");
      expect(outcome!.instanceId).toBe("plate-b");
      expect(outcome!.snapped).toBe(false);
      expect(outcome!.publish).not.toBeNull();
      expect(published).toHaveLength(1);
      expect(socket.sent).toHaveLength(1);

      const pub = published[0]!;
      expect(pub.type).toBe("publish");
      expect(pub.origin).toBe("xr");
      expect(pub.base_revision).toBe(4);
      expect(pub.command.type).toBe("move_instance");

      const moveCmd = pub.command as MoveInstance;
      expect(moveCmd.id).toBe("plate-b");
      expect(moveCmd.pose.badge).toBe("declared");
      expect(moveCmd.pose.source.ref).toContain("controller-grip/direct");

      // Analytical rigid-body verification:
      // Grab offset in Kinetra space: obj(0.6, 0, 0.15) - ptr(0.62, -0.01, 0.16) = (-0.02, +0.01, -0.01)
      // Pointer moved to Kinetra (0.92, +0.29, 0.36) with +90° yaw around +Z:
      // R_z(+90°)(-0.02, +0.01, -0.01) = (-0.01, -0.02, -0.01)
      // Expected object position = (0.91, 0.27, 0.35)
      expect(moveCmd.pose.position.x).toBeCloseTo(0.91, 9);
      expect(moveCmd.pose.position.y).toBeCloseTo(0.27, 9);
      expect(moveCmd.pose.position.z).toBeCloseTo(0.35, 9);

      const expectedOri = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 2);
      expect(quatAngleBetween(moveCmd.pose.orientation, expectedOri)).toBeLessThan(1e-9);

      // Active state & local previews are cleared after release; Project remains unmutated (D1).
      expect(controller.currentState.activeByHand.right).toBeNull();
      expect(Object.keys(controller.currentState.previewPosesKinetra)).toHaveLength(0);
      expect(JSON.stringify(project)).toBe(projectBeforeJson);

      controller.dispose();
      sharedScene.dispose();
    });

    it("grabs and moves a part via hand-tracking thumb-index pinch and emits origin='xr' move_instance on open", () => {
      const project = makeTwoPlateSnapProject();
      const published: Publish[] = [];
      const controller = new XRGrabController({
        getProjectContext: () => ({ project, baseRevision: 9 }),
        onPublish: (msg) => published.push(msg),
      });

      // Pinch directly at plate-b center in Y-up (0.6, 0.15, 0).
      controller.stepInput(
        makeHandPinchSample({
          hand: "left",
          centerYUp: { x: 0.6, y: 0.15, z: 0 },
          tipGapM: 0.015,
        }),
        { timeMs: 100 },
      );
      expect(controller.currentState.activeByHand.left?.instanceId).toBe("plate-b");
      expect(controller.currentState.activeByHand.left?.inputKind).toBe("hand-pinch");
      expect(controller.currentState.activeByHand.left?.mode).toBe("direct");

      // Move hand +0.15 m in X, +0.25 m in Y (Kinetra +Z), -0.10 m in Z (Kinetra +Y) while staying inside hysteresis.
      controller.stepInput(
        makeHandPinchSample({
          hand: "left",
          centerYUp: { x: 0.75, y: 0.4, z: -0.1 },
          tipGapM: 0.032,
        }),
        { timeMs: 120 },
      );
      expect(controller.currentState.activeByHand.left).not.toBeNull();
      expect(published).toHaveLength(0);

      // Open fingers beyond release threshold -> commits move_instance.
      const outcome = controller.stepInput(
        makeHandPinchSample({
          hand: "left",
          centerYUp: { x: 0.75, y: 0.4, z: -0.1 },
          tipGapM: 0.055,
        }),
        { timeMs: 140 },
      );

      expect(outcome?.status).toBe("committed");
      expect(published).toHaveLength(1);
      const cmd = published[0]!.command as MoveInstance;
      expect(published[0]!.origin).toBe("xr");
      expect(published[0]!.base_revision).toBe(9);
      expect(cmd.type).toBe("move_instance");
      expect(cmd.id).toBe("plate-b");
      expect(cmd.pose.position.x).toBeCloseTo(0.75, 9);
      expect(cmd.pose.position.y).toBeCloseTo(0.1, 9);
      expect(cmd.pose.position.z).toBeCloseTo(0.4, 9);
      expect(cmd.pose.source.ref).toContain("hand-pinch/direct");
    });

    it("falls back to ray grab when pointing at a distant part outside direct reach", () => {
      const project = makeTwoPlateSnapProject();
      const published: Publish[] = [];
      const controller = new XRGrabController({
        getProjectContext: () => ({ project, baseRevision: 2 }),
        onPublish: (msg) => published.push(msg),
      });

      // Stand 1.5 m back along stage +Z aiming straight down -Z toward plate-b at Y-up (0.6, 0.15, 0).
      const startRayPose: XRPoseTransform = {
        position: { x: 0.6, y: 0.15, z: 1.5 },
        orientation: IDENTITY_QUAT,
      };
      controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: startRayPose,
        squeeze: 1.0,
      });

      const active = controller.currentState.activeByHand.right!;
      expect(active).not.toBeNull();
      expect(active.instanceId).toBe("plate-b");
      expect(active.mode).toBe("ray");

      // Sweep controller +0.20 m right (+X) and release -> part translates +0.20 m along Kinetra +X.
      const movedRayPose: XRPoseTransform = {
        position: { x: 0.8, y: 0.15, z: 1.5 },
        orientation: IDENTITY_QUAT,
      };
      controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: movedRayPose,
        squeeze: 1.0,
      });
      const outcome = controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: movedRayPose,
        squeeze: 0,
      });

      expect(outcome?.status).toBe("committed");
      expect(outcome?.mode).toBe("ray");
      expect(published).toHaveLength(1);
      const cmd = published[0]!.command as MoveInstance;
      expect(cmd.pose.position.x).toBeCloseTo(0.8, 9);
      expect(cmd.pose.position.y).toBeCloseTo(0, 9);
      expect(cmd.pose.position.z).toBeCloseTo(0.15, 9);
      expect(cmd.pose.source.ref).toContain("controller-grip/ray");
    });

    it("supports simultaneous independent two-hand grabbing without letting a second hand steal an already-held part", () => {
      const project = makeTwoPlateSnapProject();
      const published: Publish[] = [];
      const controller = new XRGrabController({
        getProjectContext: () => ({ project, baseRevision: 1 }),
        onPublish: (msg) => published.push(msg),
      });

      // Right hand grabs plate-b at Y-up (0.6, 0.15, 0).
      controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0.6, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
        squeeze: 1,
      });
      expect(controller.currentState.activeByHand.right?.instanceId).toBe("plate-b");

      // Left hand attempts to grab plate-b -> blocked because right hand holds it.
      controller.stepInput({
        hand: "left",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0.6, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
        squeeze: 1,
      });
      expect(controller.currentState.activeByHand.left).toBeNull();

      // Left hand releases, then grabs plate-a at Y-up (0, 0.05, 0).
      controller.stepInput({
        hand: "left",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0, y: 0.05, z: 0 }, orientation: IDENTITY_QUAT },
        squeeze: 0,
      });
      controller.stepInput({
        hand: "left",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0, y: 0.05, z: 0 }, orientation: IDENTITY_QUAT },
        squeeze: 1,
      });
      expect(controller.currentState.activeByHand.left?.instanceId).toBe("plate-a");
      expect(controller.currentState.activeByHand.right?.instanceId).toBe("plate-b");

      // Move both hands and release in one frame batch -> emits two distinct origin='xr' Publish messages.
      const outcomes = controller.stepFrame([
        {
          hand: "left",
          inputKind: "controller-grip",
          gripPoseYUp: { position: { x: -0.2, y: 0.05, z: 0 }, orientation: IDENTITY_QUAT },
          squeeze: 0,
        },
        {
          hand: "right",
          inputKind: "controller-grip",
          gripPoseYUp: { position: { x: 0.9, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
          squeeze: 0,
        },
      ]);

      expect(outcomes).toHaveLength(2);
      expect(published).toHaveLength(2);
      expect(published.map((m) => (m.command as MoveInstance).id)).toEqual(["plate-a", "plate-b"]);
    });
  });

  describe("Workbench-scale & yaw awareness (XR-01d integration)", () => {
    it("maps tabletop-scaled and yaw-rotated stage motions back to exact canonical Kinetra SI coordinates", () => {
      const project = loadFourWheelCarProject();
      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-car-scale",
        initialProject: project,
        initialRevision: 5,
      });

      const workbench = new XRWorkbenchController({
        sharedScene,
        initialMode: "tabletop",
        initialTransform: {
          positionYUp: { x: 0.3, y: 0.85, z: -0.75 },
          yawRad: Math.PI / 3, // +60 deg yaw
          scale: 0.25, // 1:4 tabletop scale
        },
      });

      const published: Publish[] = [];
      const grab = new XRGrabController({
        sharedScene,
        workbench,
        onPublish: (msg) => published.push(msg),
      });

      const targetNode = sharedScene.snapshot.nodes[0]!;
      const transform = workbench.currentState.transform;

      // Place hand right at the target's tabletop stage position.
      const startStagePose = kinetraPoseToStageYUp(
        targetNode.kinetraPosition,
        targetNode.kinetraOrientation,
        transform,
      );
      grab.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: startStagePose,
        squeeze: 1,
      });
      expect(grab.currentState.activeByHand.right?.instanceId).toBe(targetNode.instanceId);

      // Desired target pose in canonical Kinetra SI space (+0.40 m in X, -0.20 m in Y, +0.32 m in Z, +45° around Z).
      const desiredKinetraPos: WorldPosition = {
        x: targetNode.kinetraPosition.x + 0.4,
        y: targetNode.kinetraPosition.y - 0.2,
        z: targetNode.kinetraPosition.z + 0.32,
      };
      const deltaZRot = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, Math.PI / 4);
      const desiredKinetraQuat = normalizeQuat({
        x: deltaZRot.w * targetNode.kinetraOrientation.x + deltaZRot.x * targetNode.kinetraOrientation.w + deltaZRot.y * targetNode.kinetraOrientation.z - deltaZRot.z * targetNode.kinetraOrientation.y,
        y: deltaZRot.w * targetNode.kinetraOrientation.y - deltaZRot.x * targetNode.kinetraOrientation.z + deltaZRot.y * targetNode.kinetraOrientation.w + deltaZRot.z * targetNode.kinetraOrientation.x,
        z: deltaZRot.w * targetNode.kinetraOrientation.z + deltaZRot.x * targetNode.kinetraOrientation.y - deltaZRot.y * targetNode.kinetraOrientation.x + deltaZRot.z * targetNode.kinetraOrientation.w,
        w: deltaZRot.w * targetNode.kinetraOrientation.w - deltaZRot.x * targetNode.kinetraOrientation.x - deltaZRot.y * targetNode.kinetraOrientation.y - deltaZRot.z * targetNode.kinetraOrientation.z,
      });

      // Express that exact destination in scaled/yawed XR stage space (only 1/4 the stage travel).
      const endStagePose = kinetraPoseToStageYUp(desiredKinetraPos, desiredKinetraQuat, transform);
      const stageTravel = distance3(startStagePose.position, endStagePose.position);
      const siTravel = distance3(targetNode.kinetraPosition, desiredKinetraPos);
      expect(stageTravel).toBeCloseTo(siTravel * 0.25, 9);

      // Move and release in stage space -> published SI command must match desiredKinetraPos/Quat to machine precision.
      grab.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: endStagePose,
        squeeze: 1,
      });
      const outcome = grab.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: endStagePose,
        squeeze: 0,
      });

      expect(outcome?.status).toBe("committed");
      expect(published).toHaveLength(1);
      const cmd = published[0]!.command as MoveInstance;
      expect(distance3(cmd.pose.position, desiredKinetraPos)).toBeLessThan(1e-9);
      expect(quatAngleBetween(cmd.pose.orientation, desiredKinetraQuat)).toBeLessThan(1e-9);

      grab.dispose();
      workbench.dispose();
      sharedScene.dispose();
    });

    it("respects stage-space grab radius & ray reach at 4x magnification for tiny parts", () => {
      const project = makeTwoPlateSnapProject();
      const magnified: WorkbenchTransform = {
        positionYUp: { x: 0, y: 1.0, z: -0.5 },
        yawRad: 0.4,
        scale: 4.0,
      };
      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-mag",
        initialProject: project,
        initialRevision: 1,
      });
      const pickables = sharedScene.snapshot.nodes.map((n) => n.pickable);

      // A point 0.04 m above plate-a top face in stage space = 0.01 m in SI space (< 0.06 m stage radius).
      const nearTopStage = kinetraPointToStageYUp({ x: 0, y: 0, z: 0.1 + 0.01 }, magnified);
      const directHit = findDirectGrabCandidate({
        pointerStagePosYUp: nearTopStage,
        pickables,
        workbenchTransform: magnified,
      });
      expect(directHit?.instanceId).toBe("plate-a");
      expect(directHit?.distanceStageM).toBeCloseTo(0.04, 6);
      expect(directHit?.distanceKinetraM).toBeCloseTo(0.01, 6);

      // Ray from 2.0 m above plate-a in stage space pointing straight down (-Y) hits plate-a cleanly.
      const centerStage = kinetraPointToStageYUp({ x: 0, y: 0, z: 0.05 }, magnified);
      const rayHit = findRayGrabCandidate({
        rayStageYUp: {
          origin: { x: centerStage.x, y: centerStage.y + 2.0, z: centerStage.z },
          direction: { x: 0, y: -1, z: 0 },
        },
        pickables,
        workbenchTransform: magnified,
      });
      expect(rayHit?.instanceId).toBe("plate-a");
      expect(rayHit?.mode).toBe("ray");

      sharedScene.dispose();
    });
  });

  describe("Release with optional snap alignment & conflict rollback", () => {
    it("aligns to a compatible snap point on release and emits one atomic origin='xr' CommandBatch([move_instance, add_joint])", () => {
      const project = makeTwoPlateSnapProject();
      const published: Publish[] = [];
      const controller = new XRGrabController({
        config: { enableSnapOnRelease: true },
        getProjectContext: () => ({ project, baseRevision: 11 }),
        onPublish: (msg) => published.push(msg),
      });

      // Grab plate-b at Y-up (0.6, 0.15, 0) using hand pinch.
      controller.stepInput(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.6, y: 0.15, z: 0 },
          tipGapM: 0.015,
        }),
      );

      // Carry plate-b near plate-a's top snap (Kinetra z=0.10 -> plate-b center should snap to z=0.15, x=0, y=0).
      // Move slightly offset (0.03, 0.02, 0.17) in Kinetra -> Y-up (0.03, 0.17, -0.02).
      controller.stepInput(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.03, y: 0.17, z: -0.02 },
          tipGapM: 0.015,
        }),
      );

      const held = controller.currentState.activeByHand.right!;
      expect(held.snapPreview?.status).toBe("snapped");
      // Preview pose is already magnetically aligned to (0, 0, 0.15).
      expect(held.currentPoseKinetra.position.x).toBeCloseTo(0, 6);
      expect(held.currentPoseKinetra.position.y).toBeCloseTo(0, 6);
      expect(held.currentPoseKinetra.position.z).toBeCloseTo(0.15, 6);
      expect(published).toHaveLength(0);

      // Release pinch -> emits one atomic CommandBatch([move_instance, add_joint]) with origin='xr'.
      const outcome = controller.stepInput(
        makeHandPinchSample({
          hand: "right",
          centerYUp: { x: 0.03, y: 0.17, z: -0.02 },
          tipGapM: 0.06,
        }),
      );

      expect(outcome?.status).toBe("committed");
      expect(outcome?.snapped).toBe(true);
      expect(outcome?.snapCommit).not.toBeNull();
      expect(published).toHaveLength(1);

      const pub = published[0]!;
      expect(pub.origin).toBe("xr");
      expect(pub.base_revision).toBe(11);
      expect(pub.command.type).toBe("batch");

      const batch = pub.command as CommandBatch;
      expect(batch.commands).toHaveLength(2);
      expect(batch.commands[0]!.type).toBe("move_instance");
      expect(batch.commands[1]!.type).toBe("add_joint");

      const moved = batch.commands[0] as MoveInstance;
      expect(moved.id).toBe("plate-b");
      expect(moved.pose.position.x).toBeCloseTo(0, 6);
      expect(moved.pose.position.y).toBeCloseTo(0, 6);
      expect(moved.pose.position.z).toBeCloseTo(0.15, 6);
    });

    it("rolls back with rejection reason when rejectDropOnSnapConflict is true and snap is incompatible", () => {
      const project = makeTwoPlateSnapProject({
        secondKind: "shaft",
        secondAccepts: ["axle_mount"],
      });
      const published: Publish[] = [];
      const controller = new XRGrabController({
        config: {
          enableSnapOnRelease: true,
          rejectDropOnSnapConflict: true,
        },
        getProjectContext: () => ({ project, baseRevision: 3 }),
        onPublish: (msg) => published.push(msg),
      });

      controller.beginGrab({
        hand: "right",
        inputKind: "controller-grip",
        pointerStagePoseYUp: { position: { x: 0.6, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
        instanceId: "plate-b",
      });

      // Bring near incompatible face snap on plate-a and release.
      const outcome = controller.releaseGrab("right", {
        position: { x: 0.02, y: 0.17, z: 0 },
        orientation: IDENTITY_QUAT,
      });

      expect(outcome.status).toBe("rejected");
      expect(outcome.cancelReason).toBe("drop_rejected");
      expect(outcome.snapRejection?.code).toBe("kind_incompatible");
      expect(outcome.publish).toBeNull();
      expect(published).toHaveLength(0);
      expect(controller.currentState.cancelCount).toBe(1);
      // Rolled back to start pose
      expect(outcome.finalPoseKinetra?.position).toEqual({ x: 0.6, y: 0, z: 0.15 });
    });
  });

  describe("Cancel, tracking loss, no-op drop, and carried sub-assembly rollback/commit", () => {
    it("rolls back cleanly with zero emitted commands on cancelPressed, tracking loss, and cancelAll", () => {
      const project = makeTwoPlateSnapProject();
      const published: Publish[] = [];
      const controller = new XRGrabController({
        getProjectContext: () => ({ project, baseRevision: 2 }),
        onPublish: (msg) => published.push(msg),
      });

      // 1. User cancel button while holding
      controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0.6, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
        squeeze: 1,
      });
      controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 1.2, y: 0.5, z: -0.4 }, orientation: IDENTITY_QUAT },
        squeeze: 1,
      });
      expect(controller.currentState.previewPosesKinetra["plate-b"]?.position.x).toBeCloseTo(1.2, 6);

      const cancelOutcome = controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 1.2, y: 0.5, z: -0.4 }, orientation: IDENTITY_QUAT },
        squeeze: 1,
        cancelPressed: true,
      });
      expect(cancelOutcome?.status).toBe("cancelled");
      expect(cancelOutcome?.cancelReason).toBe("user_cancel");
      expect(cancelOutcome?.finalPoseKinetra?.position).toEqual({ x: 0.6, y: 0, z: 0.15 });
      expect(controller.currentState.activeByHand.right).toBeNull();
      expect(Object.keys(controller.currentState.previewPosesKinetra)).toHaveLength(0);
      expect(published).toHaveLength(0);

      // Release squeeze so rising edge can trigger next grab
      controller.stepInput({
        hand: "right",
        inputKind: "controller-grip",
        gripPoseYUp: { position: { x: 0.6, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
        squeeze: 0,
      });

      // 2. Tracking lost mid-hold rolls back without emitting commands
      controller.stepInput(
        makeHandPinchSample({
          hand: "left",
          centerYUp: { x: 0.6, y: 0.15, z: 0 },
          tipGapM: 0.015,
        }),
      );
      expect(controller.currentState.activeByHand.left?.instanceId).toBe("plate-b");

      const lostOutcome = controller.stepInput(
        makeHandPinchSample({
          hand: "left",
          centerYUp: { x: 0.9, y: 0.4, z: 0 },
          tipGapM: 0.015,
          tracked: false,
        }),
      );
      expect(lostOutcome?.status).toBe("cancelled");
      expect(lostOutcome?.cancelReason).toBe("tracking_lost");
      expect(published).toHaveLength(0);

      // 3. Session exit (`cancelAll`) rolls back all held parts
      controller.beginGrab({
        hand: "right",
        inputKind: "controller-grip",
        pointerStagePoseYUp: { position: { x: 0.6, y: 0.15, z: 0 }, orientation: IDENTITY_QUAT },
        instanceId: "plate-b",
      });
      const exitOutcomes = controller.cancelAll("session_ended");
      expect(exitOutcomes).toHaveLength(1);
      expect(exitOutcomes[0]!.cancelReason).toBe("session_ended");
      expect(controller.currentState.cancelCount).toBe(3);
      expect(published).toHaveLength(0);
    });

    it("treats grab-and-release without movement as a no-op emitting zero commands", () => {
      const project = makeTwoPlateSnapProject();
      const published: Publish[] = [];
      const controller = new XRGrabController({
        getProjectContext: () => ({ project, baseRevision: 1 }),
        onPublish: (msg) => published.push(msg),
      });

      const pose: XRPoseTransform = {
        position: { x: 0.6, y: 0.15, z: 0 },
        orientation: IDENTITY_QUAT,
      };
      controller.beginGrab({
        hand: "right",
        inputKind: "controller-grip",
        pointerStagePoseYUp: pose,
        instanceId: "plate-b",
      });
      const outcome = controller.releaseGrab("right", pose);
      expect(outcome.status).toBe("noop");
      expect(outcome.publish).toBeNull();
      expect(published).toHaveLength(0);
      expect(controller.currentState.commitCount).toBe(0);
    });

    it("carries joined sub-assembly members together in one atomic CommandBatch when moveConnectedAssembly is enabled", () => {
      const project = makeTwoPlateSnapProject({
        secondPos: { x: 0, y: 0, z: 0.15 },
        withJoint: true,
      });
      const published: Publish[] = [];
      const controller = new XRGrabController({
        config: { moveConnectedAssembly: true },
        getProjectContext: () => ({ project, baseRevision: 6 }),
        onPublish: (msg) => published.push(msg),
      });

      // Grab plate-a at Y-up (0, 0.05, 0) and move +0.5 m in X.
      controller.beginGrab({
        hand: "right",
        inputKind: "controller-grip",
        pointerStagePoseYUp: { position: { x: 0, y: 0.05, z: 0 }, orientation: IDENTITY_QUAT },
        instanceId: "plate-a",
      });
      controller.updateGrab("right", {
        position: { x: 0.5, y: 0.05, z: 0 },
        orientation: IDENTITY_QUAT,
      });

      expect(controller.currentState.previewPosesKinetra["plate-a"]?.position.x).toBeCloseTo(0.5, 9);
      expect(controller.currentState.previewPosesKinetra["plate-b"]?.position.x).toBeCloseTo(0.5, 9);

      const outcome = controller.releaseGrab("right");
      expect(outcome.status).toBe("committed");
      expect(outcome.movedInstanceIds).toEqual(["plate-a", "plate-b"]);
      expect(published).toHaveLength(1);

      const pub = published[0]!;
      expect(pub.origin).toBe("xr");
      expect(pub.command.type).toBe("batch");
      const batch = pub.command as CommandBatch;
      expect(batch.commands).toHaveLength(2);
      const moveA = batch.commands[0] as MoveInstance;
      const moveB = batch.commands[1] as MoveInstance;
      expect(moveA.pose.position).toEqual({ x: 0.5, y: 0, z: 0.05 });
      expect(moveB.pose.position).toEqual({ x: 0.5, y: 0, z: 0.15 });
    });

    it("preserves exact rigid attachment under arbitrary workbench transform and pointer rotation", () => {
      const transform: WorkbenchTransform = {
        positionYUp: { x: -0.4, y: 0.9, z: -0.8 },
        yawRad: -0.75,
        scale: 0.5,
      };
      const startObj = {
        position: { x: 0.35, y: -0.25, z: 0.42 },
        orientation: normalizeQuat({ x: 0.1, y: -0.2, z: 0.3, w: 0.93 }),
      };
      const startPtrKinetra = {
        position: { x: 0.2, y: -0.1, z: 0.5 },
        orientation: normalizeQuat({ x: -0.15, y: 0.25, z: -0.1, w: 0.95 }),
      };
      const { localOffsetPos, localOffsetQuat } = computeGrabLocalOffsetKinetra(
        startPtrKinetra,
        startObj,
      );

      // Zero-jump check at grab start pose in stage space.
      const startPtrStage = kinetraPoseToStageYUp(
        startPtrKinetra.position,
        startPtrKinetra.orientation,
        transform,
      );
      const evalStart = evaluateGrabbedPoseKinetra({
        pointerStagePoseYUp: startPtrStage,
        localOffsetPosKinetra: localOffsetPos,
        localOffsetQuatKinetra: localOffsetQuat,
        workbenchTransform: transform,
      });
      expect(distance3(evalStart.position, startObj.position)).toBeLessThan(1e-12);
      expect(quatAngleBetween(evalStart.orientation, startObj.orientation)).toBeLessThan(1e-12);

      // Rotating pointer around an arbitrary axis keeps distance from pointer to object constant (rigid body invariant).
      const movedPtrKinetraPos = { x: 0.9, y: 0.4, z: 0.85 };
      const movedPtrKinetraQuat = quatFromAxisAngle({ x: 1, y: 2, z: 3 }, 1.15);
      const movedPtrStage: XRPoseTransform = {
        position: kinetraPointToStageYUp(movedPtrKinetraPos, transform),
        orientation: kinetraQuatToStageYUp(movedPtrKinetraQuat, transform),
      };
      const evalMoved = evaluateGrabbedPoseKinetra({
        pointerStagePoseYUp: movedPtrStage,
        localOffsetPosKinetra: localOffsetPos,
        localOffsetQuatKinetra: localOffsetQuat,
        workbenchTransform: transform,
      });
      const initialLever = distance3(startPtrKinetra.position, startObj.position);
      const movedLever = distance3(movedPtrKinetraPos, evalMoved.position);
      expect(movedLever).toBeCloseTo(initialLever, 12);

      // Verify rigid offset vector rotated accurately by movedPtrKinetraQuat.
      const expectedOffset = rotateVec3ByQuat(localOffsetPos, movedPtrKinetraQuat);
      expect(evalMoved.position.x).toBeCloseTo(movedPtrKinetraPos.x + expectedOffset.x, 12);
      expect(evalMoved.position.y).toBeCloseTo(movedPtrKinetraPos.y + expectedOffset.y, 12);
      expect(evalMoved.position.z).toBeCloseTo(movedPtrKinetraPos.z + expectedOffset.z, 12);

      // Command builder returns null for empty list.
      expect(
        buildXrGrabReleasePublish({
          commandId: "empty-1",
          baseRevision: 0,
          posesByInstanceId: {},
          orderedInstanceIds: [],
          inputKind: "hand-pinch",
          mode: "direct",
        }),
      ).toBeNull();
    });
  });
});
