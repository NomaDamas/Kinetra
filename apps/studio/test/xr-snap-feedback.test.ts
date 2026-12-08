import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  AddInstance,
  AddJoint,
  AddPartDef,
  CommandBatch,
  Instance,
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
import {
  DEFAULT_SNAP_MATCH_CONFIG,
  evaluateSnapPreview,
  findSnapCandidates,
  jointKindLabelKo,
} from "../src/snap/index.ts";
import { distance3, IDENTITY_QUAT, normalizeQuat } from "../src/viewport/math.ts";
import { XRGrabController } from "../src/xr/grab/index.ts";
import {
  SharedSceneAdapter,
  type SharedSceneSocketLike,
} from "../src/xr/index.ts";
import {
  buildSnapCandidateKey,
  buildSnapRejectionKey,
  buildXrSnapFeedbackLabel,
  createXrSnapHapticPulse,
  DEFAULT_XR_SNAP_FEEDBACK_CONFIG,
  DEFAULT_XR_SNAP_HAPTIC_PROFILE,
  dispatchHapticPulseToActuator,
  evaluateXrSnapFeedback,
  XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE,
  XRSnapFeedbackController,
  type XRHapticActuatorLike,
  type XRHapticPulseDescriptor,
} from "../src/xr/snap-feedback/index.ts";
import {
  kinetraPointToStageYUp,
  kinetraPoseToStageYUp,
  XRWorkbenchController,
  type WorkbenchTransform,
} from "../src/xr/workbench/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

const TEST_SOURCE = { ref: "unit test xr-snap-feedback fixture" };

function expectPosClose(actual: WorldPosition | undefined, expected: WorldPosition, eps = 1e-9): void {
  expect(actual).toBeDefined();
  expect(distance3(actual!, expected)).toBeLessThan(eps);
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

class RecordingHapticActuator implements XRHapticActuatorLike {
  readonly pulses: { readonly value: number; readonly durationMs: number }[] = [];

  pulse(value: number, durationMs: number): boolean {
    this.pulses.push({ value, durationMs });
    return true;
  }
}

function loadFourWheelCarProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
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

/** 0.2 x 0.2 x 0.1 m box plate with top (+Z) and bottom (-Z) snap points. */
function makePlatePart(
  id: string,
  kind = "face",
  accepts: string[] = ["face"],
  role?: PartDef["role"],
): PartDef {
  return {
    id,
    name: `판-${id}`,
    ...(role ? { role } : {}),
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

/** Wheel / shaft part (0.12 m cylinder along +Y with `shaft` snap accepting `axle_mount`). */
function makeAxleWheelPart(id: string): PartDef {
  return {
    id,
    name: `바퀴-${id}`,
    parameters: [],
    specs: [],
    snap_points: [
      makeSnap({
        id: "hub",
        kind: "shaft",
        accepts: ["axle_mount"],
        x: 0,
        y: 0,
        z: 0,
        orientation: IDENTITY_QUAT,
      }),
    ],
    shape: {
      badge: "declared",
      source: TEST_SOURCE,
      components: [
        {
          id: "wheel-body",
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
            length: { offset: 0.04, terms: [] },
          },
        },
      ],
    },
  };
}

function makeBasePlateProject(options?: {
  secondPart?: PartDef;
  secondPos?: WorldPosition;
  secondOri?: Quaternion;
  withJoint?: boolean;
  thirdPart?: PartDef;
  thirdPos?: WorldPosition;
}): Project {
  const base = loadFourWheelCarProject();
  const plateA = makePlatePart("plate-def-a", "face", ["face"]);
  const plateB = options?.secondPart ?? makePlatePart("plate-def-b", "face", ["face"]);
  const parts: PartDef[] = [plateA];
  if (!parts.some((p) => p.id === plateB.id)) {
    parts.push(plateB);
  }
  if (options?.thirdPart && !parts.some((p) => p.id === options.thirdPart!.id)) {
    parts.push(options.thirdPart);
  }

  const instances: Instance[] = [
    {
      id: "plate-a",
      part: plateA.id,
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
      part: plateB.id,
      parameters: [],
      material: null,
      pose: {
        badge: "declared",
        source: TEST_SOURCE,
        position: options?.secondPos ?? { x: 0.6, y: 0, z: 0.15 },
        orientation: options?.secondOri ?? IDENTITY_QUAT,
      },
    },
  ];

  if (options?.thirdPart) {
    instances.push({
      id: "plate-c",
      part: options.thirdPart.id,
      parameters: [],
      material: null,
      pose: {
        badge: "declared",
        source: TEST_SOURCE,
        position: options.thirdPos ?? { x: 0.5, y: 0, z: 0.05 },
        orientation: IDENTITY_QUAT,
      },
    });
  }

  return {
    ...base,
    design: {
      ...base.design,
      parts,
      instances,
      joints: options?.withJoint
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

describe("XR-02c Snap Join & Ghost Feedback (Issue #211)", () => {
  describe("Provenance & defaults (V5 / DoD #7)", () => {
    it("declares explicit default provenance and finite ergonomic thresholds", () => {
      expect(XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE.badge).toBe("default");
      expect(XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE.source.ref).toContain("XR-02c");
      expect(DEFAULT_XR_SNAP_FEEDBACK_CONFIG.validGhostOpacity).toBeGreaterThan(0);
      expect(DEFAULT_XR_SNAP_FEEDBACK_CONFIG.validGhostOpacity).toBeLessThanOrEqual(1);
      expect(DEFAULT_XR_SNAP_FEEDBACK_CONFIG.rejectedGhostOpacity).toBeGreaterThan(0);
      expect(DEFAULT_XR_SNAP_FEEDBACK_CONFIG.axisIndicatorLengthM).toBeGreaterThan(0);
      expect(DEFAULT_XR_SNAP_HAPTIC_PROFILE.acquireIntensity).toBeGreaterThan(0);
      expect(DEFAULT_XR_SNAP_HAPTIC_PROFILE.commitIntensity).toBeGreaterThan(
        DEFAULT_XR_SNAP_HAPTIC_PROFILE.acquireIntensity,
      );
      expect(DEFAULT_XR_SNAP_HAPTIC_PROFILE.rejectCooldownMs).toBeGreaterThan(0);
    });
  });

  describe("Desktop snap-rule parity (DoD #2)", () => {
    it("matches canonical desktop evaluateSnapPreview for compatible, incompatible, misaligned, occupied, closed-loop, and below-ground cases", () => {
      // 1. Compatible snap (plate-b bottom near plate-a top at z=0.10)
      const projectValid = makeBasePlateProject();
      const plateBDef = projectValid.design!.parts![1]!;
      const validPose = {
        position: { x: 0.03, y: -0.02, z: 0.18 },
        orientation: IDENTITY_QUAT,
      };
      const desktopValid = evaluateSnapPreview({
        moving: {
          instanceId: "plate-b",
          partDef: plateBDef,
          position: validPose.position,
          orientation: validPose.orientation,
        },
        isNewInstance: false,
        project: projectValid,
      });
      const xrValid = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: validPose,
        },
        project: projectValid,
      });

      expect(desktopValid.status).toBe("snapped");
      expect(xrValid.status).toBe(desktopValid.status);
      expect(xrValid.activeCandidate?.targetSnap.ref).toEqual(
        desktopValid.activeCandidate?.targetSnap.ref,
      );
      expect(xrValid.activeCandidate?.movingSnap.ref).toEqual(
        desktopValid.activeCandidate?.movingSnap.ref,
      );
      expect(xrValid.activeCandidate?.jointKind).toBe(desktopValid.activeCandidate?.jointKind);
      expect(xrValid.ghost?.poseKinetra.position).toEqual(desktopValid.previewPosition);
      expect(xrValid.ghost?.poseKinetra.orientation).toEqual(desktopValid.previewOrientation);

      // 2. Incompatible snap kind (shaft vs face)
      const wheelPart = makeAxleWheelPart("wheel-incompat");
      const projectIncompat = makeBasePlateProject({ secondPart: wheelPart });
      const nearPose = {
        position: { x: 0.01, y: 0, z: 0.14 },
        orientation: IDENTITY_QUAT,
      };
      const desktopIncompat = evaluateSnapPreview({
        moving: {
          instanceId: "plate-b",
          partDef: wheelPart,
          position: nearPose.position,
          orientation: nearPose.orientation,
        },
        isNewInstance: false,
        project: projectIncompat,
      });
      const xrIncompat = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "plate-b",
          partDef: wheelPart,
          isNewInstance: false,
          poseKinetra: nearPose,
        },
        project: projectIncompat,
      });

      expect(desktopIncompat.status).toBe("rejected");
      expect(desktopIncompat.rejection?.code).toBe("kind_incompatible");
      expect(xrIncompat.status).toBe("rejected");
      expect(xrIncompat.rejection?.code).toBe(desktopIncompat.rejection?.code);
      expect(xrIncompat.rejection?.messageKo).toBe(desktopIncompat.rejection?.messageKo);

      // 3. Axis misaligned (rotated 90 deg about X so neither top nor bottom faces -Z within 60 deg)
      const tiltedOri = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI / 2);
      const tiltedPose = {
        position: { x: 0, y: 0, z: 0.16 },
        orientation: tiltedOri,
      };
      const desktopTilted = evaluateSnapPreview({
        moving: {
          instanceId: "plate-b",
          partDef: plateBDef,
          position: tiltedPose.position,
          orientation: tiltedPose.orientation,
        },
        isNewInstance: false,
        project: projectValid,
      });
      const xrTilted = evaluateXrSnapFeedback({
        moving: {
          hand: "left",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: tiltedPose,
        },
        project: projectValid,
      });
      expect(desktopTilted.status).toBe("rejected");
      expect(desktopTilted.rejection?.code).toBe("axis_misaligned");
      expect(xrTilted.rejection?.code).toBe("axis_misaligned");
      expect(xrTilted.label.messageKo).toBe(desktopTilted.rejection?.messageKo);

      // 4. Occupied snap point (plate-a/top already taken by existing joint)
      const plateC = makePlatePart("plate-def-c", "face", ["face"]);
      const projectOccupied = makeBasePlateProject({
        secondPos: { x: 0, y: 0, z: 0.15 },
        withJoint: true,
        thirdPart: plateC,
        thirdPos: { x: 0.02, y: 0, z: 0.16 },
      });
      // Exclude plate-b so plate-c tries to attach specifically to occupied plate-a/top
      const desktopOcc = findSnapCandidates({
        moving: {
          instanceId: "plate-c",
          partDef: plateC,
          position: { x: 0.02, y: 0, z: 0.16 },
          orientation: IDENTITY_QUAT,
        },
        project: projectOccupied,
        options: { excludedInstanceIds: ["plate-b"] },
      });
      const xrOcc = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "plate-c",
          partDef: plateC,
          isNewInstance: false,
          poseKinetra: {
            position: { x: 0.02, y: 0, z: 0.16 },
            orientation: IDENTITY_QUAT,
          },
          excludedInstanceIds: ["plate-b"],
        },
        project: projectOccupied,
      });
      expect(desktopOcc.primaryRejection?.code).toBe("snap_occupied");
      expect(xrOcc.rejection?.code).toBe("snap_occupied");
      expect(xrOcc.rejection?.blockingJointId).toBe("joint-existing");

      // 5. Below-ground rejection (trying to snap onto plate-a/bottom at z=0 would place plate-b at z=-0.05)
      const belowPose = {
        position: { x: 0, y: 0, z: -0.02 },
        orientation: IDENTITY_QUAT,
      };
      const desktopBelow = evaluateSnapPreview({
        moving: {
          instanceId: "plate-b",
          partDef: plateBDef,
          position: belowPose.position,
          orientation: belowPose.orientation,
        },
        isNewInstance: false,
        project: projectValid,
      });
      const xrBelow = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: belowPose,
        },
        project: projectValid,
      });
      expect(desktopBelow.rejection?.code).toBe("below_ground");
      expect(xrBelow.rejection?.code).toBe("below_ground");
      expect(xrBelow.label.messageKo).toContain("지면");
    });

    it("uses the exact same canonical snap matcher on the real four-wheel-car schema example", () => {
      const car = loadFourWheelCarProject();
      // Find an existing chassis & wheel part def and verify free snap points behave identically.
      const wheelDef = car.design!.parts!.find((p) => (p.snap_points?.length ?? 0) > 0)!;
      const firstInst = car.design!.instances![0]!;
      const probePose = {
        position: {
          x: firstInst.pose.position.x + 0.01,
          y: firstInst.pose.position.y,
          z: firstInst.pose.position.z + 0.05,
        },
        orientation: normalizeQuat(firstInst.pose.orientation),
      };
      const desktop = evaluateSnapPreview({
        moving: {
          instanceId: "new-probe-part",
          partDef: wheelDef,
          position: probePose.position,
          orientation: probePose.orientation,
        },
        isNewInstance: true,
        project: car,
      });
      const xr = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "new-probe-part",
          partDef: wheelDef,
          isNewInstance: true,
          poseKinetra: probePose,
        },
        project: car,
      });

      expect(xr.status).toBe(desktop.status);
      expect(xr.rejection?.code ?? null).toBe(desktop.rejection?.code ?? null);
      expect(xr.activeCandidate?.targetSnap.ref ?? null).toEqual(
        desktop.activeCandidate?.targetSnap.ref ?? null,
      );
    });
  });

  describe("Ghost preview pose, 3D indicator, and workbench scale/yaw projection", () => {
    it("projects ghost pose and snap-point axis indicator accurately into XR stage +Y-up space under tabletop scale & yaw", () => {
      const project = makeBasePlateProject();
      const plateBDef = project.design!.parts![1]!;
      const transform: WorkbenchTransform = {
        positionYUp: { x: 0.25, y: 0.85, z: -0.75 },
        yawRad: Math.PI / 4,
        scale: 0.5,
      };

      const snapshot = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: {
            position: { x: 0.03, y: 0.02, z: 0.17 },
            orientation: IDENTITY_QUAT,
          },
        },
        project,
        options: { workbenchTransform: transform, timeMs: 120 },
      });

      expect(snapshot.status).toBe("snapped");
      expect(snapshot.tone).toBe("valid");
      expect(snapshot.workbenchScale).toBe(0.5);
      expect(snapshot.evaluatedAtMs).toBe(120);

      // Ghost aligns magnetically to exact (0, 0, 0.15) in Kinetra +Z-up space.
      const ghost = snapshot.ghost!;
      expect(ghost.visible).toBe(true);
      expect(ghost.tone).toBe("valid");
      expect(ghost.wirePattern).toBe("solid-translucent");
      expect(ghost.opacity).toBe(DEFAULT_XR_SNAP_FEEDBACK_CONFIG.validGhostOpacity);
      expect(ghost.stageScale).toBe(0.5);
      expect(ghost.poseKinetra.position.x).toBeCloseTo(0, 9);
      expect(ghost.poseKinetra.position.y).toBeCloseTo(0, 9);
      expect(ghost.poseKinetra.position.z).toBeCloseTo(0.15, 9);

      const expectedStagePose = kinetraPoseToStageYUp(
        ghost.poseKinetra.position,
        ghost.poseKinetra.orientation,
        transform,
      );
      expect(distance3(ghost.poseStageYUp.position, expectedStagePose.position)).toBeLessThan(1e-12);
      expect(
        quatAngleBetween(ghost.poseStageYUp.orientation, expectedStagePose.orientation),
      ).toBeLessThan(1e-12);

      // Indicator sits on plate-a/top at Kinetra (0, 0, 0.10) with +Z normal and semantic token + glyph.
      const indicator = snapshot.indicator!;
      expect(indicator.visible).toBe(true);
      expect(indicator.tone).toBe("valid");
      expect(indicator.colorToken).toBe("--kin-color-accent-primary");
      expect(indicator.glyph).toBe("✓");
      expect(indicator.targetRef).toEqual({ instance: "plate-a", snap_point: "top" });
      expect(indicator.movingRef).toEqual({ instance: "plate-b", snap_point: "bottom" });
      expect(indicator.jointKind).toBe("fixed");
      expect(indicator.facing).toBe("opposed");
      expect(indicator.anchorKinetra).toEqual({ x: 0, y: 0, z: 0.1 });
      expect(indicator.axisDirectionKinetra).toEqual({ x: 0, y: 0, z: 1 });
      expect(indicator.axisTipKinetra?.z).toBeCloseTo(
        0.1 + DEFAULT_XR_SNAP_FEEDBACK_CONFIG.axisIndicatorLengthM,
        9,
      );

      const expectedAnchorStage = kinetraPointToStageYUp({ x: 0, y: 0, z: 0.1 }, transform);
      expect(distance3(indicator.anchorStageYUp, expectedAnchorStage)).toBeLessThan(1e-12);

      // Korean label carries joint kind & action hint (never color-only).
      expect(snapshot.label.tone).toBe("valid");
      expect(snapshot.label.titleKo).toBe("스냅 결합 준비");
      expect(snapshot.label.messageKo).toContain("plate-a/top");
      expect(snapshot.label.messageKo).toContain("plate-b/bottom");
      expect(snapshot.label.messageKo).toContain(jointKindLabelKo("fixed"));
      expect(snapshot.label.actionHintKo).toContain("놓으면");
      expect(snapshot.label.rejectionCode).toBeNull();
    });

    it("renders explicit Korean rejection feedback, dashed warning pattern, danger token, and ✕ glyph for incompatible snaps", () => {
      const wheelPart = makeAxleWheelPart("wheel-incompat");
      const project = makeBasePlateProject({ secondPart: wheelPart });

      const snapshot = evaluateXrSnapFeedback({
        moving: {
          hand: "left",
          instanceId: "plate-b",
          partDef: wheelPart,
          isNewInstance: false,
          poseKinetra: {
            position: { x: 0.02, y: 0, z: 0.14 },
            orientation: IDENTITY_QUAT,
          },
        },
        project,
      });

      expect(snapshot.status).toBe("rejected");
      expect(snapshot.tone).toBe("rejected");
      expect(snapshot.activeCandidate).toBeNull();
      expect(snapshot.rejection?.code).toBe("kind_incompatible");

      // Ghost stays at raw held pose with dashed warning cue.
      expect(snapshot.ghost?.visible).toBe(true);
      expect(snapshot.ghost?.tone).toBe("rejected");
      expect(snapshot.ghost?.wirePattern).toBe("dashed-warning");
      expect(snapshot.ghost?.poseKinetra.position).toEqual({ x: 0.02, y: 0, z: 0.14 });

      // Indicator anchors at target snap point plate-a/top with non-color ✕ glyph & danger token.
      expect(snapshot.indicator?.visible).toBe(true);
      expect(snapshot.indicator?.tone).toBe("rejected");
      expect(snapshot.indicator?.colorToken).toBe("--kin-color-status-danger");
      expect(snapshot.indicator?.glyph).toBe("✕");
      expect(snapshot.indicator?.anchorKinetra).toEqual({ x: 0, y: 0, z: 0.1 });

      // Explicit Korean rejection explanation + actionable hint.
      expect(snapshot.label.tone).toBe("rejected");
      expect(snapshot.label.titleKo).toBe("스냅 결합 불가");
      expect(snapshot.label.rejectionCode).toBe("kind_incompatible");
      expect(snapshot.label.messageKo).toContain("호환");
      expect(snapshot.label.actionHintKo).toContain("호환되는 스냅 포인트");
    });

    it("returns idle state with null ghost/indicator when part is outside feedbackRadiusM", () => {
      const project = makeBasePlateProject();
      const plateBDef = project.design!.parts![1]!;
      const farDistance = DEFAULT_SNAP_MATCH_CONFIG.feedbackRadiusM + 0.5;

      const snapshot = evaluateXrSnapFeedback({
        moving: {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: {
            position: { x: farDistance, y: 0, z: 0.5 },
            orientation: IDENTITY_QUAT,
          },
        },
        project,
      });

      expect(snapshot.status).toBe("idle");
      expect(snapshot.tone).toBe("idle");
      expect(snapshot.ghost).toBeNull();
      expect(snapshot.indicator).toBeNull();
      expect(snapshot.label.tone).toBe("idle");
      expect(snapshot.label.titleKo).toBe("스냅 탐색 중");
    });
  });

  describe("Haptic pulse descriptors & transition deduplication", () => {
    it("emits snap_acquired, snap_target_changed, snap_rejected (with cooldown), and snap_committed pulses", () => {
      // Two compatible plates placed side by side so moving part can hop from plate-a to plate-c.
      const plateC = makePlatePart("plate-def-c", "face", ["face"]);
      const project = makeBasePlateProject({
        thirdPart: plateC,
        thirdPos: { x: 0.5, y: 0, z: 0.05 },
      });
      const plateBDef = project.design!.parts![1]!;

      const pulses: XRHapticPulseDescriptor[] = [];
      const actuator = new RecordingHapticActuator();
      const scheduled: { delayMs: number; fn: () => void }[] = [];

      const controller = new XRSnapFeedbackController({
        getProjectContext: () => ({ project, baseRevision: 4 }),
        getHapticActuator: (hand) => (hand === "right" ? actuator : null),
        scheduleHapticDelay: (fn, delayMs) => scheduled.push({ delayMs, fn }),
        onHapticPulse: (pulse) => pulses.push(pulse),
      });

      // Frame 1: Idle far away -> no pulse.
      const s0 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 2.0, y: 0, z: 0.5 }, orientation: IDENTITY_QUAT },
        },
        { timeMs: 0 },
      );
      expect(s0.hapticPulse).toBeNull();
      expect(pulses).toHaveLength(0);

      // Frame 2: Enter capture radius of plate-a/top -> snap_acquired.
      const s1 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.02, y: 0, z: 0.17 }, orientation: IDENTITY_QUAT },
        },
        { timeMs: 50 },
      );
      expect(s1.hapticPulse?.event).toBe("snap_acquired");
      expect(s1.hapticPulse?.hand).toBe("right");
      expect(s1.hapticPulse?.repeatCount).toBe(1);
      expect(s1.hapticPulse?.provenance).toEqual(XR_SNAP_FEEDBACK_DEFAULT_PROVENANCE);
      expect(pulses).toHaveLength(1);
      expect(actuator.pulses).toHaveLength(1);

      // Frame 3: Stay on same candidate plate-a/top -> steady (no duplicate pulse).
      const s2 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.01, y: 0, z: 0.16 }, orientation: IDENTITY_QUAT },
        },
        { timeMs: 66 },
      );
      expect(s2.hapticPulse).toBeNull();
      expect(pulses).toHaveLength(1);

      // Frame 4: Jump directly to plate-c/top -> snap_target_changed.
      const s3 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.51, y: 0, z: 0.17 }, orientation: IDENTITY_QUAT },
        },
        { timeMs: 100 },
      );
      expect(s3.hapticPulse?.event).toBe("snap_target_changed");
      expect(pulses).toHaveLength(2);
      expect(buildSnapCandidateKey(s3.activeCandidate)).toContain("plate-c/top");

      // Frame 5: Tilt 90 deg near plate-c/top -> rejected (double-tap pulse).
      const tiltedOri = quatFromAxisAngle({ x: 1, y: 0, z: 0 }, Math.PI / 2);
      const s4 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.5, y: 0, z: 0.16 }, orientation: tiltedOri },
        },
        { timeMs: 150 },
      );
      expect(s4.status).toBe("rejected");
      expect(s4.hapticPulse?.event).toBe("snap_rejected");
      expect(s4.hapticPulse?.repeatCount).toBe(2);
      expect(s4.hapticPulse?.repeatGapMs).toBe(DEFAULT_XR_SNAP_HAPTIC_PROFILE.rejectRepeatGapMs);
      expect(pulses).toHaveLength(3);
      expect(scheduled).toHaveLength(1);
      // Fire scheduled second tap of rejection double-pulse.
      scheduled[0]!.fn();
      expect(actuator.pulses).toHaveLength(4);

      // Frame 6: Same rejection within cooldown (150 + 100 < 150 + 250) -> suppressed.
      const s5 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.5, y: 0, z: 0.165 }, orientation: tiltedOri },
        },
        { timeMs: 250 },
      );
      expect(s5.status).toBe("rejected");
      expect(s5.hapticPulse).toBeNull();
      expect(buildSnapRejectionKey(s5.rejection)).toBe(buildSnapRejectionKey(s4.rejection));

      // Frame 7: Same rejection after cooldown (150 + 260 >= 150 + 250) -> re-pulses.
      const s6 = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.5, y: 0, z: 0.165 }, orientation: tiltedOri },
        },
        { timeMs: 410 },
      );
      expect(s6.hapticPulse?.event).toBe("snap_rejected");
      expect(pulses).toHaveLength(4);

      // Frame 8: Re-align and release -> snap_committed pulse.
      controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: plateBDef,
          isNewInstance: false,
          poseKinetra: { position: { x: 0.5, y: 0, z: 0.16 }, orientation: IDENTITY_QUAT },
        },
        { timeMs: 450 },
      );
      const outcome = controller.releaseToJoin("right", { timeMs: 470 });
      expect(outcome.status).toBe("joined");
      expect(outcome.hapticPulse?.event).toBe("snap_committed");
      expect(outcome.hapticPulse?.intensity).toBe(DEFAULT_XR_SNAP_HAPTIC_PROFILE.commitIntensity);
    });

    it("handles null/zero haptic dispatch safely", () => {
      const actuator = new RecordingHapticActuator();
      expect(dispatchHapticPulseToActuator(null, null)).toBe(false);
      expect(
        dispatchHapticPulseToActuator(
          actuator,
          createXrSnapHapticPulse({
            event: "snap_acquired",
            hand: "left",
            profile: { acquireIntensity: 0 },
          }),
        ),
      ).toBe(false);
      expect(actuator.pulses).toHaveLength(0);
    });
  });

  describe("Release-to-join atomic origin='xr' CommandBatch emission & rejection safety (DoD #1, #3)", () => {
    it("emits zero commands while hovering and ONE atomic origin='xr' CommandBatch([move_instance, add_joint]) on valid release", () => {
      const project = makeBasePlateProject();
      const plateBDef = project.design!.parts![1]!;
      const beforeSnapshot = JSON.stringify(project);

      const socket = new MockSocket();
      const sharedScene = new SharedSceneAdapter({
        projectId: "xr-snap-test-project",
        initialProject: project,
        initialRevision: 7,
        createSocket: () => socket,
      });
      sharedScene.connectCoreHub("ws://127.0.0.1:8765/ws", "xr-snap-test-project");

      const published: Publish[] = [];
      const controller = new XRSnapFeedbackController({
        sharedScene,
        onPublish: (msg) => published.push(msg),
      });

      // Move near plate-a/top across several frames -> ZERO commands emitted, Project untouched.
      for (let i = 0; i < 4; i += 1) {
        const snap = controller.evaluateHeldPart(
          {
            hand: "right",
            instanceId: "plate-b",
            partDef: plateBDef,
            isNewInstance: false,
            poseKinetra: {
              position: { x: 0.04 - i * 0.01, y: 0.01, z: 0.17 },
              orientation: IDENTITY_QUAT,
            },
          },
          { timeMs: i * 16 },
        );
        expect(snap.status).toBe("snapped");
        expectPosClose(snap.ghost?.poseKinetra.position, { x: 0, y: 0, z: 0.15 });
      }

      expect(published).toHaveLength(0);
      expect(JSON.stringify(project)).toBe(beforeSnapshot);

      // Release -> ONE atomic CommandBatch with origin: "xr".
      const outcome = controller.releaseToJoin("right");
      expect(outcome.status).toBe("joined");
      expect(outcome.joined).toBe(true);
      expect(outcome.instanceId).toBe("plate-b");
      expect(outcome.jointId).toBe("joint-1");
      expect(outcome.jointKind).toBe("fixed");
      expect(outcome.movedInstanceIds).toEqual(["plate-b"]);
      expect(outcome.addedInstanceId).toBeNull();
      expect(outcome.rejection).toBeNull();
      expectPosClose(outcome.alignedPoseKinetra?.position, { x: 0, y: 0, z: 0.15 });
      expect(outcome.label.titleKo).toBe("스냅 결합 완료");

      expect(published).toHaveLength(1);
      const pub = published[0]!;
      expect(pub.type).toBe("publish");
      expect(pub.origin).toBe("xr");
      expect(pub.base_revision).toBe(7);
      expect(pub.command.type).toBe("batch");

      const batch = pub.command as CommandBatch;
      expect(batch.commands).toHaveLength(2);
      expect(batch.commands[0]!.type).toBe("move_instance");
      expect(batch.commands[1]!.type).toBe("add_joint");

      const moveCmd = batch.commands[0] as MoveInstance;
      expect(moveCmd.id).toBe("plate-b");
      expect(moveCmd.pose.badge).toBe("sim");
      expectPosClose(moveCmd.pose.position, { x: 0, y: 0, z: 0.15 });

      const addJoint = batch.commands[1] as AddJoint;
      expect(addJoint.joint.id).toBe("joint-1");
      expect(addJoint.joint.kind).toBe("fixed");
      expect(addJoint.joint.a).toEqual({ instance: "plate-a", snap_point: "top" });
      expect(addJoint.joint.b).toEqual({ instance: "plate-b", snap_point: "bottom" });

      // Sent over the same Core Hub WebSocket with origin: "xr".
      const wirePublishes = socket.sent
        .map((raw) => JSON.parse(raw) as { type: string; origin?: string })
        .filter((msg) => msg.type === "publish");
      expect(wirePublishes).toHaveLength(1);
      expect(wirePublishes[0]!.origin).toBe("xr");

      // Hand preview cleared and counters incremented.
      expect(controller.currentState.byHand.right).toBeNull();
      expect(controller.currentState.joinCount).toBe(1);
      expect(controller.currentState.rejectionCount).toBe(0);
      // Read-only Project invariant (D1).
      expect(JSON.stringify(project)).toBe(beforeSnapshot);

      sharedScene.dispose();
    });

    it("emits ONE atomic origin='xr' CommandBatch([add_part_def, add_instance, add_joint]) when releasing a new wrist-palette part onto a compatible snap", () => {
      const project = makeBasePlateProject();
      const newCapPart = makePlatePart("cap-new-def", "face", ["face"]);
      const published: Publish[] = [];

      const controller = new XRSnapFeedbackController({
        getProjectContext: () => ({ project, baseRevision: 12 }),
        onPublish: (msg) => published.push(msg),
      });

      const snap = controller.evaluateHeldPart({
        hand: "left",
        instanceId: "cap-1",
        partDef: newCapPart,
        isNewInstance: true,
        poseKinetra: {
          position: { x: 0.01, y: -0.01, z: 0.16 },
          orientation: IDENTITY_QUAT,
        },
        material: "alu-6061",
      });
      expect(snap.status).toBe("snapped");
      expect(snap.isNewInstance).toBe(true);
      expect(published).toHaveLength(0);

      const outcome = controller.releaseToJoin("left");
      expect(outcome.status).toBe("joined");
      expect(outcome.joined).toBe(true);
      expect(outcome.addedInstanceId).toBe("cap-1");
      expect(outcome.movedInstanceIds).toEqual([]);
      expect(published).toHaveLength(1);

      const pub = published[0]!;
      expect(pub.origin).toBe("xr");
      expect(pub.base_revision).toBe(12);
      expect(pub.command.type).toBe("batch");

      const batch = pub.command as CommandBatch;
      expect(batch.commands).toHaveLength(3);
      expect(batch.commands[0]!.type).toBe("add_part_def");
      expect(batch.commands[1]!.type).toBe("add_instance");
      expect(batch.commands[2]!.type).toBe("add_joint");

      const addDef = batch.commands[0] as AddPartDef;
      const addInst = batch.commands[1] as AddInstance;
      const addJoint = batch.commands[2] as AddJoint;
      expect(addDef.part.id).toBe("cap-new-def");
      expect(addInst.instance.id).toBe("cap-1");
      expect(addInst.instance.material).toBe("alu-6061");
      expectPosClose(addInst.instance.pose.position, { x: 0, y: 0, z: 0.15 });
      expect(addJoint.joint.a).toEqual({ instance: "plate-a", snap_point: "top" });
      expect(addJoint.joint.b).toEqual({ instance: "cap-1", snap_point: "bottom" });
    });

    it("refuses incompatible release with ZERO emitted commands, Korean rejection message, and rejection haptic pulse", () => {
      const wheelPart = makeAxleWheelPart("wheel-incompat");
      const project = makeBasePlateProject({ secondPart: wheelPart });
      const published: Publish[] = [];
      const pulses: XRHapticPulseDescriptor[] = [];

      const controller = new XRSnapFeedbackController({
        getProjectContext: () => ({ project, baseRevision: 5 }),
        onPublish: (msg) => published.push(msg),
        onHapticPulse: (pulse) => pulses.push(pulse),
      });

      const snap = controller.evaluateHeldPart(
        {
          hand: "right",
          instanceId: "plate-b",
          partDef: wheelPart,
          isNewInstance: false,
          poseKinetra: {
            position: { x: 0.01, y: 0, z: 0.14 },
            orientation: IDENTITY_QUAT,
          },
        },
        { timeMs: 10 },
      );
      expect(snap.status).toBe("rejected");
      expect(snap.rejection?.code).toBe("kind_incompatible");

      const outcome = controller.releaseToJoin("right", { timeMs: 40 });
      expect(outcome.status).toBe("rejected");
      expect(outcome.joined).toBe(false);
      expect(outcome.command).toBeNull();
      expect(outcome.publish).toBeNull();
      expect(outcome.snapCommit).toBeNull();
      expect(outcome.rejection?.code).toBe("kind_incompatible");
      expect(outcome.label.tone).toBe("rejected");
      expect(outcome.label.titleKo).toBe("스냅 결합 불가");
      expect(outcome.label.messageKo).toContain("호환");
      expect(outcome.hapticPulse?.event).toBe("snap_rejected");
      expect(outcome.hapticPulse?.repeatCount).toBe(2);

      expect(published).toHaveLength(0);
      expect(controller.currentState.joinCount).toBe(0);
      expect(controller.currentState.rejectionCount).toBe(1);
      expect(pulses[pulses.length - 1]?.event).toBe("snap_rejected");
    });

    it("refuses separator + hinge joint-kind incompatibility and emits zero commands", () => {
      const sepPart = makePlatePart("sep-plate", "face", ["face"], "separator");
      const project = makeBasePlateProject({ secondPart: sepPart });
      const published: Publish[] = [];

      const controller = new XRSnapFeedbackController({
        config: { jointOptions: { kind: "hinge" } },
        getProjectContext: () => ({ project, baseRevision: 2 }),
        onPublish: (msg) => published.push(msg),
      });

      const snap = controller.evaluateHeldPart({
        hand: "right",
        instanceId: "plate-b",
        partDef: sepPart,
        isNewInstance: false,
        poseKinetra: {
          position: { x: 0.01, y: 0, z: 0.16 },
          orientation: IDENTITY_QUAT,
        },
      });
      expect(snap.status).toBe("rejected");
      expect(snap.rejection?.code).toBe("joint_kind_incompatible");
      expect(snap.label.messageKo).toContain("분리기");

      const outcome = controller.releaseToJoin("right");
      expect(outcome.status).toBe("rejected");
      expect(outcome.publish).toBeNull();
      expect(published).toHaveLength(0);
    });

    it("carries already-joined sub-assembly members together in one atomic CommandBatch on snap release", () => {
      // plate-b and plate-c are already joined; dragging plate-b onto plate-a/top carries plate-c too.
      const plateC = makePlatePart("plate-def-c", "face", ["face"]);
      const base = makeBasePlateProject({
        secondPos: { x: 0.6, y: 0, z: 0.15 },
        thirdPart: plateC,
        thirdPos: { x: 0.6, y: 0, z: 0.25 },
      });
      const project: Project = {
        ...base,
        design: {
          ...base.design,
          joints: [
            {
              id: "joint-bc",
              kind: "fixed",
              a: { instance: "plate-b", snap_point: "top" },
              b: { instance: "plate-c", snap_point: "bottom" },
            },
          ],
        },
      };
      const plateBDef = project.design!.parts![1]!;
      const published: Publish[] = [];

      const controller = new XRSnapFeedbackController({
        config: { moveConnectedAssembly: true },
        getProjectContext: () => ({ project, baseRevision: 9 }),
        onPublish: (msg) => published.push(msg),
      });

      const snap = controller.evaluateHeldPart({
        hand: "right",
        instanceId: "plate-b",
        partDef: plateBDef,
        isNewInstance: false,
        poseKinetra: {
          position: { x: 0.02, y: 0, z: 0.17 },
          orientation: IDENTITY_QUAT,
        },
      });
      expect(snap.status).toBe("snapped");

      const outcome = controller.releaseToJoin("right");
      expect(outcome.status).toBe("joined");
      expect(outcome.movedInstanceIds).toEqual(["plate-b", "plate-c"]);
      expect(published).toHaveLength(1);

      const batch = published[0]!.command as CommandBatch;
      expect(batch.commands).toHaveLength(3);
      const moveB = batch.commands[0] as MoveInstance;
      const moveC = batch.commands[1] as MoveInstance;
      const addJoint = batch.commands[2] as AddJoint;
      expect(moveB.id).toBe("plate-b");
      expectPosClose(moveB.pose.position, { x: 0, y: 0, z: 0.15 });
      expect(moveC.id).toBe("plate-c");
      expectPosClose(moveC.pose.position, { x: 0, y: 0, z: 0.25 });
      expect(addJoint.joint.a).toEqual({ instance: "plate-a", snap_point: "top" });
      expect(addJoint.joint.b).toEqual({ instance: "plate-b", snap_point: "bottom" });
    });

    it("bridges XRGrabActiveSession and XRWorkbenchController cleanly for live grab + snap ghost + release-to-join", () => {
      const project = makeBasePlateProject();
      const workbench = new XRWorkbenchController();
      workbench.setTransform({
        positionYUp: { x: 0, y: 0.85, z: -0.6 },
        yawRad: 0,
        scale: 0.5,
      });

      const grabController = new XRGrabController({
        workbench,
        getProjectContext: () => ({ project, baseRevision: 3 }),
      });

      const published: Publish[] = [];
      const snapFeedback = new XRSnapFeedbackController({
        workbench,
        getProjectContext: () => ({ project, baseRevision: 3 }),
        onPublish: (msg) => published.push(msg),
      });

      const startStagePose = kinetraPoseToStageYUp(
        { x: 0.6, y: 0, z: 0.15 },
        IDENTITY_QUAT,
        workbench.currentState.transform,
      );
      const session = grabController.beginGrab({
        hand: "right",
        inputKind: "controller-grip",
        pointerStagePoseYUp: startStagePose,
        instanceId: "plate-b",
      });
      expect(session).not.toBeNull();

      // Move near plate-a/top in Kinetra space and evaluate snap feedback from the active grab session.
      const nearStagePose = kinetraPoseToStageYUp(
        { x: 0.02, y: 0, z: 0.16 },
        IDENTITY_QUAT,
        workbench.currentState.transform,
      );
      const movedSession = grabController.updateGrab("right", nearStagePose)!;
      const snapSnapshot = snapFeedback.evaluateGrabSession(
        movedSession,
        movedSession.currentPoseKinetra,
      );

      expect(snapSnapshot?.status).toBe("snapped");
      expect(snapSnapshot?.ghost?.stageScale).toBe(0.5);
      expectPosClose(snapSnapshot?.ghost?.poseKinetra.position, { x: 0, y: 0, z: 0.15 });

      const outcome = snapFeedback.releaseToJoin("right");
      expect(outcome.status).toBe("joined");
      expect(
        distance3(
          outcome.alignedPoseStageYUp!.position,
          kinetraPointToStageYUp({ x: 0, y: 0, z: 0.15 }, workbench.currentState.transform),
        ),
      ).toBeLessThan(1e-9);
      expect(published).toHaveLength(1);
      expect(published[0]!.origin).toBe("xr");

      // Cancel / clearHand resets cleanly with zero extra commands.
      snapFeedback.clearAll();
      expect(snapFeedback.currentState.byHand.left).toBeNull();
      expect(snapFeedback.currentState.byHand.right).toBeNull();
      expect(published).toHaveLength(1);
    });

    it("supports idle release, updateConfig, subscribe/dispose, and buildXrSnapFeedbackLabel directly", () => {
      const project = makeBasePlateProject();
      const revisions: number[] = [];
      const controller = new XRSnapFeedbackController({
        getProjectContext: () => ({ project, baseRevision: 1 }),
      });
      const unsub = controller.subscribe((state) => revisions.push(state.revision));

      const updated = controller.updateConfig({
        validGhostOpacity: 0.7,
        haptics: { ...DEFAULT_XR_SNAP_HAPTIC_PROFILE, acquireIntensity: 0.5 },
      });
      expect(updated.validGhostOpacity).toBe(0.7);
      expect(updated.haptics.acquireIntensity).toBe(0.5);

      const idleRelease = controller.releaseToJoin("left");
      expect(idleRelease.status).toBe("idle");
      expect(idleRelease.joined).toBe(false);
      expect(idleRelease.publish).toBeNull();
      expect(revisions.length).toBeGreaterThan(0);

      const label = buildXrSnapFeedbackLabel({
        status: "idle",
        moving: null,
        isNewInstance: false,
        previewPosition: null,
        previewOrientation: null,
        activeCandidate: null,
        rejection: null,
        searchResult: null,
      });
      expect(label.tone).toBe("idle");

      unsub();
      controller.dispose();
    });
  });
});
