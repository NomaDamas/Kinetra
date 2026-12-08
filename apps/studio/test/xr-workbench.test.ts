import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Frame, Project, RunStarted } from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  aabbCenter,
  aabbSize,
  IDENTITY_QUAT,
  normalizeQuat,
  transformVec4,
  type Aabb3,
} from "../src/viewport/math.ts";
import { buildPickableInstances, raycastInstances } from "../src/viewport/picking.ts";
import {
  SharedSceneAdapter,
  type SharedSceneSocketLike,
  type XRPoseTransform,
} from "../src/xr/index.ts";
import {
  buildWorkbenchMatrixYUp,
  clampWorkbenchTransform,
  computeErgonomicTabletopScale,
  computeRecenteredTransform,
  createWorkbenchMoveInstanceCommand,
  DEFAULT_WORKBENCH_CONSTRAINTS,
  extractYawFromYUpQuat,
  formatWorkbenchScaleLabel,
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  kinetraQuatToStageYUp,
  normalizeYawRad,
  poseDistanceKinetraM,
  projectSharedSceneToWorkbenchStage,
  quatFromYawYUp,
  scaleTransformAroundStagePivot,
  stageDeltaYUpToKinetraDelta,
  stagePointYUpToKinetra,
  stagePoseYUpToKinetra,
  stageQuatYUpToKinetra,
  stageRayYUpToKinetraRay,
  stepScaleStop,
  WORKBENCH_ERGONOMIC_DEFAULT_PROVENANCE,
  WORKBENCH_VIEW_ONLY_NOTICE,
  XRWorkbenchController,
  XRWorkbenchControls,
  type WorkbenchTransform,
} from "../src/xr/workbench/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadFourWheelCarProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

function makeRunStarted(project: Project, runId: string, instanceId: string): RunStarted {
  return {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: "proj-run",
    revision: 1,
    definition_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
    planet: project.world.planet,
    seed: 42,
    timestep_s: 0.002,
    frame_every_ticks: 9,
    bodies: [{ id: "body-0", instances: [instanceId] }],
    model_labels: ["근사: 단순 강체 접촉"],
    platform: {
      os: { kind: "linux", kernel_release: "6.8.0" },
      cpu: { architecture: "x86_64", model: "reference-cpu" },
      image_digest: null,
      engine: {
        name: "mujoco",
        version: "4.0.0",
        distribution: "wheel",
        artifact_hash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      },
      runtime: { python: "3.12.0", numpy: "2.5.4" },
      core_build: { commit: "07a8ea6" },
      compute: {
        integrator: "implicitfast",
        timestep_s: 0.002,
        substeps_per_tick: 1,
        solver: { iterations: 50 },
      },
      threads: { physics: 1, solver: 1 },
    },
  };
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
    // No-op stub for outbound command verification.
  }
}

describe("XR-01d Workbench Scale & Relocation (Issue #207)", () => {
  describe("Invertible coordinate & matrix pipeline (Kinetra +Z-up ↔ XR Stage +Y-up)", () => {
    it("round-trips arbitrary Kinetra poses across tabletop, 1:1, and magnified scales with yaw and offset", () => {
      const transforms: readonly WorkbenchTransform[] = [
        { positionYUp: { x: 0.4, y: 0.85, z: -0.75 }, yawRad: 0.55, scale: 0.25 },
        { positionYUp: { x: -1.2, y: 0, z: -2.5 }, yawRad: -1.35, scale: 1.0 },
        { positionYUp: { x: 0.1, y: 1.1, z: -0.5 }, yawRad: Math.PI * 0.75, scale: 4.0 },
        { positionYUp: { x: 2.0, y: 0.6, z: 1.5 }, yawRad: -Math.PI * 0.9, scale: 0.05 },
      ];

      const samplePos = { x: 0.42, y: -0.31, z: 0.19 };
      const sampleQuat = normalizeQuat({ x: 0.2, y: -0.35, z: 0.5, w: 0.76 });

      for (const transform of transforms) {
        const stagePose = kinetraPoseToStageYUp(samplePos, sampleQuat, transform);
        const restored = stagePoseYUpToKinetra(stagePose, transform);

        expect(poseDistanceKinetraM(restored.position, samplePos)).toBeLessThan(1e-12);

        // Quaternion sign equivalence (q and -q represent the same rotation).
        const dot =
          restored.orientation.x * sampleQuat.x +
          restored.orientation.y * sampleQuat.y +
          restored.orientation.z * sampleQuat.z +
          restored.orientation.w * sampleQuat.w;
        expect(Math.abs(dot)).toBeCloseTo(1.0, 12);

        // Standalone point & quat helpers agree with full pose helpers.
        const stagePoint = kinetraPointToStageYUp(samplePos, transform);
        const restoredPoint = stagePointYUpToKinetra(stagePoint, transform);
        expect(poseDistanceKinetraM(restoredPoint, samplePos)).toBeLessThan(1e-12);

        const stageQuat = kinetraQuatToStageYUp(sampleQuat, transform);
        const restoredQuat = stageQuatYUpToKinetra(stageQuat, transform);
        const qDot =
          restoredQuat.x * sampleQuat.x +
          restoredQuat.y * sampleQuat.y +
          restoredQuat.z * sampleQuat.z +
          restoredQuat.w * sampleQuat.w;
        expect(Math.abs(qDot)).toBeCloseTo(1.0, 12);
      }
    });

    it("produces a column-major 4x4 TRS matrix matching projectYUpPointToStage exactly", () => {
      const transform: WorkbenchTransform = {
        positionYUp: { x: 0.35, y: 0.9, z: -0.8 },
        yawRad: 0.82,
        scale: 0.25,
      };
      const matrix = buildWorkbenchMatrixYUp(transform);
      const kinetraP = { x: 0.6, y: 0.4, z: 0.25 };
      const stageP = kinetraPointToStageYUp(kinetraP, transform);

      // Project-Y-up of (x, y, z) is (x, z, -y).
      const [mx, my, mz, mw] = transformVec4(matrix, kinetraP.x, kinetraP.z, -kinetraP.y, 1);
      expect(mw).toBeCloseTo(1, 12);
      expect(mx).toBeCloseTo(stageP.x, 12);
      expect(my).toBeCloseTo(stageP.y, 12);
      expect(mz).toBeCloseTo(stageP.z, 12);
    });

    it("unprojects stage rays into canonical Kinetra rays so picking hits the exact same instance at any scale", () => {
      const project = loadFourWheelCarProject();
      const pickables = buildPickableInstances(project);
      expect(pickables.length).toBeGreaterThan(0);

      const target = pickables[0]!;
      const targetCenterZUp = aabbCenter(target.bounds);

      for (const scale of [0.1, 0.25, 1.0, 5.0]) {
        const transform: WorkbenchTransform = {
          positionYUp: { x: -0.3, y: 0.85, z: -0.9 },
          yawRad: 0.7,
          scale,
        };

        const targetStageYUp = kinetraPointToStageYUp(targetCenterZUp, transform);
        const rayOriginStageYUp = {
          x: targetStageYUp.x,
          y: targetStageYUp.y + 1.5,
          z: targetStageYUp.z,
        };
        const kinetraRay = stageRayYUpToKinetraRay(
          { origin: rayOriginStageYUp, direction: { x: 0, y: -1, z: 0 } },
          transform,
        );

        const hits = raycastInstances(kinetraRay, pickables);
        expect(hits.some((h) => h.instanceId === target.id)).toBe(true);
      }
    });

    it("maps stage translation deltas back to SI deltas inversely proportional to scale", () => {
      const tabletop: WorkbenchTransform = {
        positionYUp: { x: 0, y: 0.85, z: -0.75 },
        yawRad: Math.PI / 2,
        scale: 0.25,
      };
      // Moving +0.10 m along stage +Y (vertical up) at 1:4 scale = +0.40 m along Kinetra +Z.
      const deltaZ = stageDeltaYUpToKinetraDelta({ x: 0, y: 0.1, z: 0 }, tabletop);
      expect(deltaZ.x).toBeCloseTo(0, 12);
      expect(deltaZ.y).toBeCloseTo(0, 12);
      expect(deltaZ.z).toBeCloseTo(0.4, 12);

      // At yaw = +90 deg around +Y, R_y(-90°) maps stage +X -> project-Y-up +Z -> Kinetra -Y.
      const deltaHoriz = stageDeltaYUpToKinetraDelta({ x: 0.1, y: 0, z: 0 }, tabletop);
      expect(deltaHoriz.x).toBeCloseTo(0, 12);
      expect(deltaHoriz.y).toBeCloseTo(-0.4, 12);
      expect(deltaHoriz.z).toBeCloseTo(0, 12);
      // Verify forward/inverse consistency with kinetraPointToStageYUp:
      const p0 = kinetraPointToStageYUp({ x: 0, y: 0, z: 0 }, tabletop);
      const p1 = kinetraPointToStageYUp(deltaHoriz, tabletop);
      expect(p1.x - p0.x).toBeCloseTo(0.1, 12);
      expect(p1.y - p0.y).toBeCloseTo(0, 12);
      expect(p1.z - p0.z).toBeCloseTo(0, 12);
    });

    it("extracts yaw accurately from Y-up quaternions and clamps extreme transforms", () => {
      for (const yaw of [-2.5, -Math.PI / 2, 0, 0.75, 2.8]) {
        const q = quatFromYawYUp(yaw);
        expect(extractYawFromYUpQuat(q)).toBeCloseTo(normalizeYawRad(yaw), 10);
      }

      const clamped = clampWorkbenchTransform({
        positionYUp: { x: 50, y: -3, z: 0 },
        yawRad: 5 * Math.PI,
        scale: 999,
      });
      expect(clamped.scale).toBe(DEFAULT_WORKBENCH_CONSTRAINTS.maxScale);
      expect(clamped.positionYUp.y).toBe(DEFAULT_WORKBENCH_CONSTRAINTS.minStageY);
      expect(Math.hypot(clamped.positionYUp.x, clamped.positionYUp.z)).toBeCloseTo(
        DEFAULT_WORKBENCH_CONSTRAINTS.maxStageRadiusM,
        9,
      );
      expect(Math.abs(clamped.yawRad)).toBeLessThanOrEqual(Math.PI + 1e-12);
    });
  });

  describe("Ergonomic tabletop sizing, 1:1 switching & view-only SI immutability", () => {
    it("scales large assemblies down to arm-reach tabletop span and scales tiny parts up so they are grabbable", () => {
      const largeRocketBounds: Aabb3 = {
        min: { x: -1, y: -1, z: 0 },
        max: { x: 1, y: 1, z: 8 },
      };
      const largeScale = computeErgonomicTabletopScale(largeRocketBounds);
      expect(largeScale).toBeCloseTo(0.1, 6); // 0.8 m / 8 m = 0.1 (1:10)

      const tinyGearBounds: Aabb3 = {
        min: { x: -0.02, y: -0.02, z: 0 },
        max: { x: 0.02, y: 0.02, z: 0.04 },
      };
      const tinyScale = computeErgonomicTabletopScale(tinyGearBounds);
      expect(tinyScale).toBe(DEFAULT_WORKBENCH_CONSTRAINTS.tabletopMaxAutoScale); // 5x magnification

      const emptyScale = computeErgonomicTabletopScale(null);
      expect(emptyScale).toBe(DEFAULT_WORKBENCH_CONSTRAINTS.defaultTabletopScale);
    });

    it("switches cleanly between tabletop scale and 1:1 real-world scale without mutating Project SI dimensions", () => {
      const project = loadFourWheelCarProject();
      const projectBeforeJson = JSON.stringify(project);

      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-car",
        initialProject: project,
        initialRevision: 7,
      });

      const controller = new XRWorkbenchController({
        sharedScene,
        initialMode: "tabletop",
        initialTransform: {
          positionYUp: { x: 0, y: 0.85, z: -0.75 },
          yawRad: 0,
          scale: 0.25,
        },
      });

      const tabletopStage = controller.projectBoundScene()!;
      expect(tabletopStage.mode).toBe("tabletop");
      expect(tabletopStage.transform.scale).toBeCloseTo(0.25, 12);
      expect(tabletopStage.projectDimensionsMutated).toBe(false);
      expect(tabletopStage.physicsDuplicated).toBe(false);

      const projectSizeBefore = aabbSize(tabletopStage.projectBoundsZUp!);
      const tabletopStageSize = aabbSize(tabletopStage.stageBoundsYUp!);
      // Stage X corresponds to Project X; stage Y corresponds to Project Z.
      expect(tabletopStageSize.x).toBeCloseTo(projectSizeBefore.x * 0.25, 9);
      expect(tabletopStageSize.y).toBeCloseTo(projectSizeBefore.z * 0.25, 9);

      // Toggle to 1:1 real-world scale
      const realState = controller.toggleMode();
      expect(realState.mode).toBe("real-world");
      expect(realState.isRealWorldScale).toBe(true);
      expect(realState.transform.scale).toBeCloseTo(1.0, 12);
      expect(realState.scaleLabel).toBe("1:1 (실물)");

      const realStage = controller.projectBoundScene()!;
      const realStageSize = aabbSize(realStage.stageBoundsYUp!);
      expect(realStageSize.x).toBeCloseTo(projectSizeBefore.x, 9);
      expect(realStageSize.y).toBeCloseTo(projectSizeBefore.z, 9);
      // Lowest point rests cleanly on floor y = 0 in 1:1 real-world mode.
      expect(realStage.stageBoundsYUp!.min.y).toBeCloseTo(0, 9);

      // Project JSON & every node's canonical SI pose are completely untouched.
      expect(JSON.stringify(project)).toBe(projectBeforeJson);
      expect(JSON.stringify(sharedScene.documentState.project)).toBe(projectBeforeJson);
      for (const node of realStage.nodes) {
        const orig = sharedScene.snapshot.nodeById[node.instanceId]!;
        expect(node.kinetraPosition).toEqual(orig.kinetraPosition);
        expect(node.kinetraOrientation).toEqual(orig.kinetraOrientation);
      }

      // Toggle back to tabletop restores previous tabletop placement & scale.
      const backToTabletop = controller.toggleMode();
      expect(backToTabletop.mode).toBe("tabletop");
      expect(backToTabletop.transform.scale).toBeCloseTo(0.25, 12);
      expect(backToTabletop.transform.positionYUp).toEqual({ x: 0, y: 0.85, z: -0.75 });

      controller.dispose();
      sharedScene.dispose();
    });

    it("preserves live Core run poses verbatim in SI metres while projecting them through tabletop/1:1 scale", () => {
      const project = loadFourWheelCarProject();
      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-run",
        initialProject: project,
        initialRevision: 1,
      });

      const firstInst = sharedScene.snapshot.nodes[0]!;
      sharedScene.applyRunStarted(makeRunStarted(project, "run-xr-scale-1", firstInst.instanceId));

      const frame: Frame = {
        type: "frame",
        run_id: "run-xr-scale-1",
        tick: 12,
        sim_time_s: 0.2,
        poses: [
          {
            body: "body-0",
            position: { x: 2.0, y: 1.0, z: 0.5 },
            orientation: IDENTITY_QUAT,
          },
        ],
        events: [],
      };
      sharedScene.applyFrame(frame);

      const tabletopT: WorkbenchTransform = {
        positionYUp: { x: 0, y: 0.8, z: -1.0 },
        yawRad: 0,
        scale: 0.2,
      };
      const projected = projectSharedSceneToWorkbenchStage(
        sharedScene.snapshot,
        tabletopT,
        "tabletop",
      );
      const node = projected.nodeById[firstInst.instanceId]!;
      expect(node.poseSource).toBe("live_run");
      // Canonical SI pose matches Core frame exactly (unscaled).
      expect(node.kinetraPosition).toEqual({ x: 2.0, y: 1.0, z: 0.5 });
      // Stage pose is scaled 0.2x and translated into tabletop space: (0 + 0.4, 0.8 + 0.1, -1.0 - 0.2).
      expect(node.stagePositionYUp.x).toBeCloseTo(0.4, 12);
      expect(node.stagePositionYUp.y).toBeCloseTo(0.9, 12);
      expect(node.stagePositionYUp.z).toBeCloseTo(-1.2, 12);
      expect(node.stageScale).toBeCloseTo(0.2, 12);

      sharedScene.dispose();
    });

    it("emits exact SI move_instance commands through SharedSceneAdapter regardless of tabletop/magnified scale", () => {
      const project = loadFourWheelCarProject();
      const socket = new MockSocket();
      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-cmd",
        initialProject: project,
        initialRevision: 3,
        createSocket: () => socket,
      });
      sharedScene.connectCoreHub("ws://127.0.0.1:9999", "proj-cmd");

      const controller = new XRWorkbenchController({
        sharedScene,
        initialMode: "tabletop",
        initialTransform: {
          positionYUp: { x: 0.2, y: 0.9, z: -0.6 },
          yawRad: Math.PI / 4,
          scale: 4.0, // 4x magnified for tiny part precision
        },
      });

      const desiredKinetraPos = { x: 0.15, y: -0.08, z: 0.22 };
      const desiredKinetraQuat = normalizeQuat({ x: 0, y: 0, z: Math.sin(0.3), w: Math.cos(0.3) });
      const stageTarget = controller.kinetraPoseToStage(desiredKinetraPos, desiredKinetraQuat);

      const moveCmd = createWorkbenchMoveInstanceCommand({
        instanceId: "inst-chassis",
        stagePoseYUp: stageTarget,
        transform: controller.currentState.transform,
      });
      expect(poseDistanceKinetraM(moveCmd.pose.position, desiredKinetraPos)).toBeLessThan(1e-12);

      const published = controller.publishStageMoveInstance("inst-chassis", stageTarget, "xr-wb-1");
      expect(published.type).toBe("publish");
      expect(published.origin).toBe("xr");
      expect(published.base_revision).toBe(3);
      expect(published.command.type).toBe("move_instance");
      if (published.command.type === "move_instance") {
        expect(
          poseDistanceKinetraM(published.command.pose.position, desiredKinetraPos),
        ).toBeLessThan(1e-12);
      }
      expect(socket.sent.length).toBeGreaterThanOrEqual(1);

      controller.dispose();
      sharedScene.dispose();
    });
  });

  describe("Workbench relocation: single-hand drag, two-hand grab, recenter & cancellation", () => {
    it("relocates the workbench with single-hand drag while keeping the grabbed point glued to the hand", () => {
      const controller = new XRWorkbenchController({
        initialMode: "tabletop",
        initialTransform: {
          positionYUp: { x: 0, y: 0.85, z: -0.75 },
          yawRad: 0,
          scale: 0.25,
        },
      });

      const startHand: XRPoseTransform = {
        position: { x: 0.15, y: 0.9, z: -0.65 },
        orientation: IDENTITY_QUAT,
      };
      // Record which canonical Project point sits directly under the hand at grab start.
      const grabbedProjectPoint = controller.stagePointToKinetra(startHand.position);

      controller.beginDrag(startHand, { followHandYaw: true });
      expect(controller.currentState.interaction.kind).toBe("single-hand-drag");

      const movedHand: XRPoseTransform = {
        position: { x: 0.55, y: 1.05, z: -0.35 },
        orientation: quatFromYawYUp(Math.PI / 3),
      };
      const updated = controller.updateDrag(movedHand);
      expect(updated.transform.yawRad).toBeCloseTo(Math.PI / 3, 10);
      expect(updated.transform.scale).toBeCloseTo(0.25, 12);

      // The exact same Project point must now sit at `movedHand.position` (zero slip).
      const relocatedProjectPoint = controller.stagePointToKinetra(movedHand.position);
      expect(poseDistanceKinetraM(relocatedProjectPoint, grabbedProjectPoint)).toBeLessThan(1e-12);

      const committed = controller.endDrag();
      expect(committed.interaction.kind).toBe("idle");
      expect(committed.transform.yawRad).toBeCloseTo(Math.PI / 3, 10);
    });

    it("supports two-hand grab for simultaneous relocation, horizontal yaw rotation, and pinch scaling", () => {
      const controller = new XRWorkbenchController({
        initialMode: "tabletop",
        initialTransform: {
          positionYUp: { x: 0, y: 0.85, z: -0.75 },
          yawRad: 0,
          scale: 0.25,
        },
      });

      const leftStart: XRPoseTransform = {
        position: { x: -0.2, y: 0.95, z: -0.75 },
        orientation: IDENTITY_QUAT,
      };
      const rightStart: XRPoseTransform = {
        position: { x: 0.2, y: 0.95, z: -0.75 },
        orientation: IDENTITY_QUAT,
      };
      const midStart = { x: 0, y: 0.95, z: -0.75 };
      const grabbedMidProject = controller.stagePointToKinetra(midStart);

      controller.beginTwoHandGrab(leftStart, rightStart);
      expect(controller.currentState.interaction.kind).toBe("two-hand-grab");

      // Double the hand separation (0.4 m -> 0.8 m), rotate 90° around +Y, and shift midpoint to (0.3, 1.1, -0.5).
      const leftNow: XRPoseTransform = {
        position: { x: 0.3, y: 1.1, z: -0.9 },
        orientation: IDENTITY_QUAT,
      };
      const rightNow: XRPoseTransform = {
        position: { x: 0.3, y: 1.1, z: -0.1 },
        orientation: IDENTITY_QUAT,
      };
      const midNow = { x: 0.3, y: 1.1, z: -0.5 };

      const updated = controller.updateTwoHandGrab(leftNow, rightNow);
      expect(updated.transform.scale).toBeCloseTo(0.5, 9);
      expect(Math.abs(updated.transform.yawRad)).toBeCloseTo(Math.PI / 2, 9);

      // Midpoint project coordinate remains locked between the two hands.
      const midProjectNow = controller.stagePointToKinetra(midNow);
      expect(poseDistanceKinetraM(midProjectNow, grabbedMidProject)).toBeLessThan(1e-12);

      // Cancelling restores the exact pre-grab transform.
      const cancelled = controller.cancelInteraction();
      expect(cancelled.interaction.kind).toBe("idle");
      expect(cancelled.transform.scale).toBeCloseTo(0.25, 12);
      expect(cancelled.transform.yawRad).toBeCloseTo(0, 12);
      expect(cancelled.transform.positionYUp).toEqual({ x: 0, y: 0.85, z: -0.75 });
    });

    it("recenters ergonomically in front of a rotated viewer in both tabletop and 1:1 real-world modes", () => {
      const bounds: Aabb3 = {
        min: { x: -1.5, y: -1.0, z: 0 },
        max: { x: 1.5, y: 1.0, z: 1.2 },
      };
      // Viewer standing at (1, 1.65, 2) looking toward +X (yaw = -π/2 around +Y).
      const viewerPose: XRPoseTransform = {
        position: { x: 1.0, y: 1.65, z: 2.0 },
        orientation: quatFromYawYUp(-Math.PI / 2),
      };

      const tabletopT = computeRecenteredTransform({
        mode: "tabletop",
        viewerPoseYUp: viewerPose,
        boundsZUp: bounds,
      });
      // Center-bottom of assembly should land 0.75 m along +X from viewer at desk height 0.85 m.
      const anchorTabletop = kinetraPointToStageYUp({ x: 0, y: 0, z: 0 }, tabletopT);
      expect(anchorTabletop.x).toBeCloseTo(1.0 + DEFAULT_WORKBENCH_CONSTRAINTS.tabletopDistanceM, 6);
      expect(anchorTabletop.y).toBeCloseTo(DEFAULT_WORKBENCH_CONSTRAINTS.tabletopHeightM, 6);
      expect(anchorTabletop.z).toBeCloseTo(2.0, 6);

      const realT = computeRecenteredTransform({
        mode: "real-world",
        viewerPoseYUp: viewerPose,
        boundsZUp: bounds,
      });
      const anchorReal = kinetraPointToStageYUp({ x: 0, y: 0, z: 0 }, realT);
      const expectedRadius = 0.5 * Math.hypot(3.0, 2.0);
      const expectedDist = Math.max(
        DEFAULT_WORKBENCH_CONSTRAINTS.realWorldMinDistanceM,
        expectedRadius + DEFAULT_WORKBENCH_CONSTRAINTS.realWorldClearanceM,
      );
      expect(realT.scale).toBeCloseTo(1.0, 12);
      expect(anchorReal.x).toBeCloseTo(1.0 + expectedDist, 6);
      expect(anchorReal.y).toBeCloseTo(0, 6);
      expect(anchorReal.z).toBeCloseTo(2.0, 6);
    });

    it("keeps a stage pivot fixed when scaling via setScale or scaleTransformAroundStagePivot", () => {
      const start: WorkbenchTransform = {
        positionYUp: { x: 0.2, y: 0.85, z: -0.75 },
        yawRad: 0.4,
        scale: 0.25,
      };
      const pivot = { x: 0.35, y: 0.92, z: -0.6 };
      const projectBefore = stagePointYUpToKinetra(pivot, start);
      const scaled = scaleTransformAroundStagePivot(start, 2.0, pivot);
      const projectAfter = stagePointYUpToKinetra(pivot, scaled);

      expect(scaled.scale).toBeCloseTo(2.0, 12);
      expect(poseDistanceKinetraM(projectAfter, projectBefore)).toBeLessThan(1e-12);
    });

    it("steps cleanly through discrete ergonomic scale stops and formats readable labels", () => {
      expect(stepScaleStop(0.25, 1)).toBe(0.5);
      expect(stepScaleStop(0.5, 1)).toBe(1.0);
      expect(stepScaleStop(1.0, 1)).toBe(2.0);
      expect(stepScaleStop(0.25, -1)).toBe(0.2);
      expect(stepScaleStop(10.0, 1)).toBe(10.0);
      expect(stepScaleStop(0.05, -1)).toBe(0.05);

      expect(formatWorkbenchScaleLabel(1.0)).toBe("1:1 (실물)");
      expect(formatWorkbenchScaleLabel(0.25)).toBe("1:4 (25%)");
      expect(formatWorkbenchScaleLabel(4.0)).toBe("4:1 (4x)");
      expect(WORKBENCH_ERGONOMIC_DEFAULT_PROVENANCE.badge).toBe("default");
    });
  });

  describe("XRWorkbenchControls React component", () => {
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

    it("switches tabletop ↔ 1:1, steps scale, recenters, and displays the view-only honesty notice", () => {
      const project = loadFourWheelCarProject();
      const sharedScene = new SharedSceneAdapter({
        projectId: "proj-ui",
        initialProject: project,
        initialRevision: 1,
      });
      const controller = new XRWorkbenchController({
        sharedScene,
        initialMode: "tabletop",
        initialTransform: {
          positionYUp: { x: 0, y: 0.85, z: -0.75 },
          yawRad: 0,
          scale: 0.25,
        },
      });
      const viewerPose: XRPoseTransform = {
        position: { x: 0.5, y: 1.65, z: 0.2 },
        orientation: IDENTITY_QUAT,
      };

      act(() => {
        root.render(
          createElement(XRWorkbenchControls, {
            controller,
            getViewerPoseYUp: () => viewerPose,
          }),
        );
      });

      const rootEl = container.querySelector('[data-testid="xr-workbench-controls"]') as HTMLElement;
      const noticeEl = container.querySelector(
        '[data-testid="xr-workbench-view-only-notice"]',
      ) as HTMLElement;
      const scaleBadge = container.querySelector(
        '[data-testid="xr-workbench-scale-label"]',
      ) as HTMLElement;
      const realBtn = container.querySelector(
        '[data-testid="xr-workbench-mode-real-world"]',
      ) as HTMLButtonElement;
      const tabletopBtn = container.querySelector(
        '[data-testid="xr-workbench-mode-tabletop"]',
      ) as HTMLButtonElement;
      const upBtn = container.querySelector(
        '[data-testid="xr-workbench-scale-up"]',
      ) as HTMLButtonElement;
      const recenterBtn = container.querySelector(
        '[data-testid="xr-workbench-recenter"]',
      ) as HTMLButtonElement;
      const resetBtn = container.querySelector(
        '[data-testid="xr-workbench-reset"]',
      ) as HTMLButtonElement;

      expect(noticeEl.textContent).toBe(WORKBENCH_VIEW_ONLY_NOTICE);
      expect(rootEl.dataset.workbenchMode).toBe("tabletop");
      expect(scaleBadge.textContent).toBe("1:4 (25%)");
      expect(tabletopBtn.getAttribute("aria-pressed")).toBe("true");

      // Switch to 1:1 real-world mode
      act(() => {
        realBtn.click();
      });
      expect(rootEl.dataset.workbenchMode).toBe("real-world");
      expect(scaleBadge.textContent).toBe("1:1 (실물)");
      expect(realBtn.getAttribute("aria-pressed")).toBe("true");

      // Step up scale from 1:1 to 2:1 (magnified tabletop for precision work)
      act(() => {
        upBtn.click();
      });
      expect(controller.currentState.transform.scale).toBeCloseTo(2.0, 9);
      expect(scaleBadge.textContent).toBe("2:1 (2x)");

      // Recenter in front of viewer at (0.5, 1.65, 0.2) facing -Z
      act(() => {
        recenterBtn.click();
      });
      expect(controller.currentState.transform.positionYUp.x).toBeCloseTo(0.5, 3);

      // Reset returns to original 1:4 tabletop placement
      act(() => {
        resetBtn.click();
      });
      expect(rootEl.dataset.workbenchMode).toBe("tabletop");
      expect(controller.currentState.transform.scale).toBeCloseTo(0.25, 9);

      controller.dispose();
      sharedScene.dispose();
    });
  });
});
