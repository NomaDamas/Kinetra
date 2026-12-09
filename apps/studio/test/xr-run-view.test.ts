import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Frame,
  MassProperties,
  PartDef,
  PlatformTag,
  Project,
  RunEnded,
  RunRequest,
  RunStarted,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IDENTITY_QUAT } from "../src/viewport/math.ts";
import {
  createEmulatedPmndrsStore,
  EmulatedXRSystem,
  SharedSceneAdapter,
  XRSessionManager,
} from "../src/xr/index.ts";
import { XRWorkbenchController } from "../src/xr/workbench/index.ts";
import {
  auditXRRunViewText,
  buildXRTrajectoryTrails,
  computeXRPerformanceBudget,
  computeXRSpatialHonestyBanner,
  DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM,
  DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG,
  DEFAULT_XR_RUN_REQUEST_CONFIG,
  DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG,
  FORBIDDEN_XR_RUN_VIEW_PHRASES,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  SC11_XR_RUN_VIEW_METRICS,
  XR_RUN_VIEW_COPY,
  XR_RUN_VIEW_DEFAULT_PROVENANCE,
  XR_RUN_VIEW_UI_PROVENANCE,
  XRRunView,
  XRRunViewController,
  type XRRunViewState,
} from "../src/xr/run-view/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const SRC_DIR = resolve(STUDIO_DIR, "src", "xr", "run-view");

const FIXTURE_SOURCE = {
  ref: "unit test xr-run-view fixture (XR-05)",
  license: "MIT",
} as const;

const DECLARED_CHASSIS_SOURCE = {
  ref: "사용자 선언 차체 질량 (XR-05 테스트)",
  declared_by: "founder",
  declared_at: "2026-12-09T00:00:00Z",
} as const;

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [],
    snap_points: [],
    specs: [],
    shape: {
      badge: "declared",
      source: FIXTURE_SOURCE,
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
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

function makeTestProject(): Project {
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        makeBoxPart("chassis", "차체", 0.8, 0.4, 0.2),
        makeBoxPart("wheel", "바퀴", 0.2, 0.1, 0.2),
      ],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source: DECLARED_CHASSIS_SOURCE,
            position: { x: 0.0, y: 0.0, z: 0.4 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "wheel-1",
          part: "wheel",
          parameters: [],
          material: null,
          pose: {
            badge: "default",
            source: FIXTURE_SOURCE,
            position: { x: 0.3, y: 0.2, z: 0.2 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
      ],
      joints: [],
      actuators: [],
    },
  };
}

function makeServerMassProperties(): Readonly<Record<string, MassProperties>> {
  return {
    "chassis-1": {
      part_id: "chassis",
      mass: {
        value: 12.5,
        unit: "kg",
        badge: "sim",
        source: FIXTURE_SOURCE,
      },
      volume: {
        value: 0.064,
        unit: "m^3",
        badge: "sim",
        source: FIXTURE_SOURCE,
      },
      center_of_mass: {
        badge: "sim",
        source: FIXTURE_SOURCE,
        x: 0,
        y: 0,
        z: 0,
      },
      inertia: {
        badge: "sim",
        source: FIXTURE_SOURCE,
        ixx: 0.25,
        iyy: 0.45,
        izz: 0.6,
        ixy: 0,
        ixz: 0,
        iyz: 0,
        unit: "kg*m^2",
      },
      derivation: {
        input_badges: ["declared"],
        mass_origin: "declared_parameter",
      },
    } as unknown as MassProperties,
    "wheel-1": {
      part_id: "wheel",
      mass: {
        value: 1.8,
        unit: "kg",
        badge: "sim",
        source: FIXTURE_SOURCE,
      },
      volume: {
        value: 0.004,
        unit: "m^3",
        badge: "sim",
        source: FIXTURE_SOURCE,
      },
      center_of_mass: {
        badge: "sim",
        source: FIXTURE_SOURCE,
        x: 0,
        y: 0,
        z: 0,
      },
      inertia: {
        badge: "sim",
        source: FIXTURE_SOURCE,
        ixx: 0.02,
        iyy: 0.03,
        izz: 0.02,
        ixy: 0,
        ixz: 0,
        iyz: 0,
        unit: "kg*m^2",
      },
      derivation: {
        input_badges: ["cite"],
        mass_origin: "shape_and_material",
      },
    } as unknown as MassProperties,
  };
}

function makePlatformTag(): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "test-cpu" },
    image_digest: null,
    engine: {
      name: "mujoco",
      distribution: "wheel",
      version: "4.0.0",
      artifact_hash: `sha256:${"a".repeat(64)}`,
    },
    runtime: { python: "3.12.11", numpy: "2.5.4" },
    core_build: { commit: "deadbee" },
    compute: {
      integrator: "Euler",
      timestep_s: 0.002,
      substeps_per_tick: 1,
      solver: { iterations: 100, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

function makeRunStarted(runId = "xr-run-1", revision = 2): RunStarted {
  return {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: "proj-xr-1",
    revision,
    definition_hash: `sha256:${"b".repeat(64)}`,
    planet: "earth",
    seed: 0,
    timestep_s: 0.002,
    frame_every_ticks: 10,
    bodies: [
      { id: "b-chassis", instances: ["chassis-1"] },
      { id: "b-wheel", instances: ["wheel-1"] },
    ],
    model_labels: ["rigid_body"],
    platform: makePlatformTag(),
  };
}

function makeFrame(
  runId: string,
  tick: number,
  simTimeS: number,
  chassisX: number,
  chassisZ = 0.4,
): Frame {
  return {
    type: "frame",
    run_id: runId,
    tick,
    sim_time_s: simTimeS,
    poses: [
      {
        body: "b-chassis",
        position: { x: chassisX, y: 0, z: chassisZ },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
      {
        body: "b-wheel",
        position: { x: chassisX + 0.3, y: 0.2, z: Math.max(0.1, chassisZ - 0.2) },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ],
    events: [],
  };
}

function makeRunEnded(runId = "xr-run-1", lastTick = 40): RunEnded {
  return {
    type: "run_ended",
    run_id: runId,
    last_tick: lastTick,
    end: {
      reason: "completed",
      trajectory: {
        hash: `sha256:${"c".repeat(64)}`,
        platform: makePlatformTag(),
      },
    },
    labels: [],
  };
}

/** Encode a Core binary frame matching `client-adapter.md` 3.3.1 (24-byte header + 28*n float32 poses + events JSON). */
function encodeBinaryFrame(params: {
  readonly tick: number;
  readonly simTimeS: number;
  readonly poses: readonly {
    readonly position: { readonly x: number; readonly y: number; readonly z: number };
    readonly orientation: {
      readonly x: number;
      readonly y: number;
      readonly z: number;
      readonly w: number;
    };
  }[];
}): ArrayBuffer {
  const headerBytes = 24;
  const poseBytes = params.poses.length * 28;
  const eventsBytes = new TextEncoder().encode("[]");
  const buf = new ArrayBuffer(headerBytes + poseBytes + eventsBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint32(4, params.tick, true);
  view.setUint32(8, params.poses.length, true);
  view.setUint32(12, eventsBytes.byteLength, true);
  view.setFloat64(16, params.simTimeS, true);
  let offset = headerBytes;
  for (const p of params.poses) {
    view.setFloat32(offset, p.position.x, true);
    view.setFloat32(offset + 4, p.position.y, true);
    view.setFloat32(offset + 8, p.position.z, true);
    view.setFloat32(offset + 12, p.orientation.x, true);
    view.setFloat32(offset + 16, p.orientation.y, true);
    view.setFloat32(offset + 20, p.orientation.z, true);
    view.setFloat32(offset + 24, p.orientation.w, true);
    offset += 28;
  }
  new Uint8Array(buf, offset).set(eventsBytes);
  return buf;
}

describe("XR-05 XRRunView — Emulator Playback, Replay Controls & Honesty Invariants", () => {
  it("plays a live and recorded run inside the Meta Quest 3 WebXR emulator session without duplicating physics", async () => {
    const project = makeTestProject();
    const projectSnapshotBefore = JSON.stringify(project);

    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr-1",
      initialProject: project,
      initialRevision: 2,
    });
    const xrSystem = new EmulatedXRSystem({
      deviceName: "Meta Quest 3 (IWER)",
      supportedModes: ["immersive-vr"],
      nominalFrameRateHz: 120,
    });
    const pmndrsStore = createEmulatedPmndrsStore(xrSystem);
    const sessionManager = new XRSessionManager({
      sharedScene,
      pmndrsStore,
      environment: { isSecureContext: true, xr: xrSystem, userAgent: "Quest 3" },
    });
    const workbench = new XRWorkbenchController({ sharedScene });

    const emittedRequests: RunRequest[] = [];
    const controller = new XRRunViewController({
      sharedScene,
      sessionManager,
      workbench,
      massPropertiesByInstance: makeServerMassProperties(),
      onRunRequest: (req) => emittedRequests.push(req),
    });

    const entered = await sessionManager.enter({ mode: "immersive-vr" });
    expect(entered.phase).toBe("active");
    expect(controller.state.xrSessionPhase).toBe("active");
    expect(controller.state.physicsDuplicated).toBe(false);
    expect(controller.state.manualControlInXrSupported).toBe(false);
    expect(controller.state.headLocked).toBe(false);
    expect(controller.state.verdict).toBeNull();
    expect(controller.state.honestyLabel).toBe(L1_HONESTY_LABEL);
    expect(controller.state.spatialHonestyBanner.phrase).toBe("1회 실행. 판정이 아닙니다");
    expect(controller.state.spatialHonestyBanner.dismissible).toBe(false);
    expect(controller.state.spatialHonestyBanner.headLocked).toBe(false);

    // Emit a standard Core Hub single-run request
    const req = controller.startSingleRun({ durationS: 4, seed: 7 });
    expect(req).not.toBeNull();
    expect(req?.type).toBe("run");
    expect(req?.duration_s).toBe(4);
    expect(req?.seed).toBe(7);
    expect(emittedRequests).toHaveLength(1);

    // Stream Core Hub run_started -> frames -> run_ended
    controller.handleServerMessage(makeRunStarted("xr-run-emu", 2), { plannedDurationS: 0.4 });
    controller.handleServerMessage(makeFrame("xr-run-emu", 0, 0.0, 0.0, 0.4), {
      receivedWallMs: 1000,
    });
    controller.handleServerMessage(makeFrame("xr-run-emu", 10, 0.1, 0.5, 0.45), {
      receivedWallMs: 1100,
    });
    controller.handleServerMessage(makeFrame("xr-run-emu", 20, 0.2, 1.0, 0.5), {
      receivedWallMs: 1200,
    });
    controller.handleServerMessage(makeFrame("xr-run-emu", 30, 0.3, 1.5, 0.55), {
      receivedWallMs: 1300,
    });
    controller.handleServerMessage(makeRunEnded("xr-run-emu", 30));

    expect(controller.state.runStatus).toBe("completed");
    expect(controller.state.frameCount).toBe(4);
    expect(controller.state.currentTick).toBe(30);
    expect(controller.state.spatialNodeById["chassis-1"]?.poseSource).toBe("live_frame");
    expect(controller.state.spatialNodeById["chassis-1"]?.kinetraPosition.x).toBeCloseTo(1.5, 6);
    expect(controller.state.trails).toHaveLength(2);
    expect(controller.state.trails[0]?.points.length).toBe(4);
    expect(controller.state.trails[0]?.totalArcLengthM).toBeGreaterThan(1.4);

    // Rewind to start, press play, and step the WebXR emulator frames at 120 Hz (8.33 ms/frame)
    controller.rewindToStart();
    expect(controller.state.currentTick).toBe(0);
    expect(controller.state.playbackStatus).toBe("paused");

    controller.play();
    expect(controller.state.playbackStatus).toBe("playing");

    const emuSession = xrSystem.lastSession!;
    expect(emuSession).not.toBeNull();
    let tMs = 2000;
    for (let i = 0; i < 42; i += 1) {
      tMs += 8.333;
      emuSession.stepFrame(tMs);
    }

    // 41 intervals * 8.333 ms ~= 341 ms > 300 ms -> replay reached the final tick (30) and paused cleanly
    expect(controller.state.currentTick).toBe(30);
    expect(controller.state.playbackStatus).toBe("paused");
    expect(controller.state.performanceBudget.measurementOrigin).toBe("emulator");
    expect(controller.state.performanceBudget.targetFps).toBe(120);
    expect(controller.state.performanceBudget.status).toBe("within_budget");
    expect(controller.state.performanceBudget.needsHardwareVerification).toBe(true);
    expect(controller.state.performanceBudget.honestyNote).toContain("[확인 필요]");

    // Pause, step back, step forward, scrub, and reset to design pose with ZERO Project mutation
    controller.stepBack(1);
    expect(controller.state.currentTick).toBe(20);
    controller.stepForward(1);
    expect(controller.state.currentTick).toBe(30);
    controller.scrubToTick(10);
    expect(controller.state.currentTick).toBe(10);
    expect(controller.state.spatialNodeById["chassis-1"]?.kinetraPosition.x).toBeCloseTo(0.5, 6);

    controller.resetToDesignPose();
    expect(controller.state.playbackStatus).toBe("design_pose");
    expect(controller.state.spatialNodeById["chassis-1"]?.poseSource).toBe("design");
    expect(controller.state.spatialNodeById["chassis-1"]?.kinetraPosition.x).toBe(0);
    expect(controller.state.spatialNodeById["chassis-1"]?.kinetraPosition.z).toBe(0.4);
    expect(controller.state.designDrift?.drifted).toBe(false);
    expect(controller.state.designDrift?.maxPositionDriftM).toBe(0);
    expect(controller.state.designDrift?.maxOrientationDriftRad).toBe(0);
    expect(controller.state.trails).toHaveLength(0);

    // Read-only Project was NEVER mutated (D1 / V4)
    expect(JSON.stringify(project)).toBe(projectSnapshotBefore);

    await sessionManager.exit();
    controller.dispose();
  });

  it("supports binary pose frames, workbench view-only projection, and D6 slower-than-realtime pacing", () => {
    const project = makeTestProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr-bin",
      initialProject: project,
      initialRevision: 1,
    });
    const workbench = new XRWorkbenchController({ sharedScene });
    workbench.setScale(0.5);

    const controller = new XRRunViewController({ sharedScene, workbench });
    controller.handleServerMessage(makeRunStarted("xr-bin-1", 1));

    // Deliver binary frames slower than real time: 0.05 s sim per 0.10 s wall => 0.50x D6 ratio
    const bin0 = encodeBinaryFrame({
      tick: 0,
      simTimeS: 0.0,
      poses: [
        { position: { x: 0, y: 0, z: 0.4 }, orientation: IDENTITY_QUAT },
        { position: { x: 0.3, y: 0.2, z: 0.2 }, orientation: IDENTITY_QUAT },
      ],
    });
    const bin1 = encodeBinaryFrame({
      tick: 25,
      simTimeS: 0.05,
      poses: [
        { position: { x: 2.0, y: 0, z: 0.4 }, orientation: IDENTITY_QUAT },
        { position: { x: 2.3, y: 0.2, z: 0.2 }, orientation: IDENTITY_QUAT },
      ],
    });

    controller.handleBinaryFrame(bin0, 100);
    controller.handleBinaryFrame(bin1, 200);

    expect(controller.state.frameCount).toBe(2);
    expect(controller.state.coreRealtime.isSlowerThanRealtime).toBe(true);
    expect(controller.state.coreRealtime.ratio).toBeCloseTo(0.5, 2);
    expect(controller.state.coreRealtime.formattedRatio).toBe("0.50×");

    // Workbench scale 0.5x affects ONLY XR stage projection, never canonical Kinetra SI coordinates
    const chassisNode = controller.state.spatialNodeById["chassis-1"]!;
    expect(chassisNode.kinetraPosition.x).toBeCloseTo(2.0, 5);
    expect(chassisNode.stagePositionYUp.x).toBeCloseTo(
      workbench.currentState.transform.positionYUp.x + 1.0,
      4,
    );

    controller.dispose();
  });

  it("computes trajectory trails with truncation and min-segment filtering without altering physics", () => {
    const project = makeTestProject();
    const controller = new XRRunViewController({
      project,
      revision: 2,
      trailConfig: { enabled: true, maxPointsPerBody: 5, minSegmentLengthM: 0.01 },
    });

    controller.handleServerMessage(makeRunStarted("xr-trail-1", 2));
    for (let i = 0; i < 10; i += 1) {
      controller.handleServerMessage(makeFrame("xr-trail-1", i * 10, i * 0.1, i * 0.25, 0.4), {
        receivedWallMs: 1000 + i * 100,
      });
    }
    controller.handleServerMessage(makeRunEnded("xr-trail-1", 90));

    const chassisTrail = controller.state.trails.find((t) => t.bodyId === "b-chassis")!;
    expect(chassisTrail).toBeDefined();
    expect(chassisTrail.points).toHaveLength(5);
    expect(chassisTrail.truncated).toBe(true);
    expect(chassisTrail.badge).toBe("sim");
    expect(chassisTrail.totalArcLengthM).toBeCloseTo(2.25, 5);
    expect(chassisTrail.peakSpeedMps).toBeCloseTo(2.5, 5);

    // Toggling trails off hides trails while keeping buffered frames untouched
    controller.setTrailsEnabled(false);
    expect(controller.state.trails).toHaveLength(0);
    expect(controller.state.frameCount).toBe(10);

    // Direct helper verification on disabled trails returns empty array
    const emptyTrails = buildXRTrajectoryTrails({
      timeline: controller.timeline.state,
      project,
      workbenchTransform: DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM,
      enabled: false,
    });
    expect(emptyTrails).toEqual([]);

    controller.dispose();
  });

  it("evaluates performance budget statuses (unmeasured, within_budget, warning, over_budget) and native vs emulator honesty", () => {
    const unmeasured = computeXRPerformanceBudget({
      frameDeltasMs: [],
      nominalFrameRateHz: null,
      measurementOrigin: "none",
      bodyCount: 4,
      trailVertexCount: 40,
    });
    expect(unmeasured.status).toBe("unmeasured");
    expect(unmeasured.targetFps).toBe(DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG.defaultTargetFps);
    expect(unmeasured.targetFpsBadge).toBe("default");
    expect(unmeasured.needsHardwareVerification).toBe(true);
    expect(unmeasured.honestyNote).toContain("[확인 필요]");

    const within = computeXRPerformanceBudget({
      frameDeltasMs: [8.0, 8.2, 8.1, 8.3],
      nominalFrameRateHz: 90,
      measurementOrigin: "emulator",
      bodyCount: 8,
      trailVertexCount: 100,
    });
    expect(within.status).toBe("within_budget");
    expect(within.targetFpsBadge).toBe("cite");
    expect(within.droppedFrameCount).toBe(0);
    expect(within.needsHardwareVerification).toBe(true);

    const warning = computeXRPerformanceBudget({
      frameDeltasMs: [12.0, 12.1, 11.9],
      nominalFrameRateHz: 90,
      measurementOrigin: "emulator",
      bodyCount: 8,
      trailVertexCount: 100,
    });
    expect(warning.status).toBe("warning");

    const overBudget = computeXRPerformanceBudget({
      frameDeltasMs: [16.5, 17.0, 18.2],
      nominalFrameRateHz: 90,
      measurementOrigin: "native",
      bodyCount: 12,
      trailVertexCount: 500,
    });
    expect(overBudget.status).toBe("over_budget");
    expect(overBudget.droppedFrameCount).toBe(3);
    expect(overBudget.needsHardwareVerification).toBe(false);
    expect(overBudget.honestyNote).not.toContain("[확인 필요]");

    // Spatial honesty banner is always world-anchored (headLocked: false)
    const banner = computeXRSpatialHonestyBanner({
      viewerPoseYUp: {
        position: { x: 0.2, y: 1.6, z: 0.5 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
      workbenchTransform: DEFAULT_RUN_VIEW_WORKBENCH_TRANSFORM,
    });
    expect(banner.headLocked).toBe(false);
    expect(banner.dismissible).toBe(false);
    expect(banner.phrase).toBe(L1_HONESTY_LABEL);
    expect(banner.narrowPhrase).toBe(L1_HONESTY_LABEL_NARROW);
    expect(banner.verdict).toBeNull();
    expect(banner.poseStageYUp.position.z).toBeCloseTo(
      0.5 - SC11_XR_RUN_VIEW_METRICS.bannerStandOffM,
      5,
    );
  });

  it("handles offline engine blocking, return-to-assemble zero-drift restoration, and design revision invalidation", () => {
    const project = makeTestProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr-inv",
      initialProject: project,
      initialRevision: 2,
    });
    const onReturnToAssemble = vi.fn();
    const controller = new XRRunViewController({
      sharedScene,
      onReturnToAssemble,
    });

    controller.handleServerMessage(makeRunStarted("xr-inv-1", 2));
    controller.handleServerMessage(makeFrame("xr-inv-1", 10, 0.1, 0.8, 0.4), {
      receivedWallMs: 500,
    });
    controller.handleServerMessage(makeRunEnded("xr-inv-1", 10));
    expect(controller.state.invalidated).toBe(false);

    // Updating the shared project revision invalidates the stale run recording
    sharedScene.setProject(makeTestProject(), { projectId: "proj-xr-inv", revision: 3 });
    expect(controller.state.invalidated).toBe(true);

    // Going offline blocks new single-run requests cleanly
    controller.setEngineOnline(false);
    expect(controller.startSingleRun()).toBeNull();
    expect(controller.state.engineOnline).toBe(false);

    // Returning to assemble unlocks editing, restores zero-drift design poses, and invokes callback
    controller.returnToAssemble();
    expect(controller.state.mode).toBe("assemble");
    expect(controller.state.editingLocked).toBe(false);
    expect(controller.state.playbackStatus).toBe("design_pose");
    expect(controller.state.designDrift?.drifted).toBe(false);
    expect(controller.state.designDrift?.maxPositionDriftM).toBe(0);
    expect(onReturnToAssemble).toHaveBeenCalledTimes(1);

    controller.dispose();
  });
});

describe("XR-05 XRRunView React Component (SC-11 S10, V1/V5, Token Discipline)", () => {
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

  it("renders spatial L1 honesty banner, play/pause/step/reset controls, trails, V5 overlays, and performance budget indicators", () => {
    const project = makeTestProject();
    const onRunRequest = vi.fn();
    const onReturnToAssemble = vi.fn();
    const onMicTrigger = vi.fn();

    const controller = new XRRunViewController({
      project,
      revision: 2,
      massPropertiesByInstance: makeServerMassProperties(),
      onRunRequest,
      onReturnToAssemble,
      onMicTrigger,
    });

    controller.handleServerMessage(makeRunStarted("xr-ui-1", 2), { plannedDurationS: 0.4 });
    controller.handleServerMessage(makeFrame("xr-ui-1", 0, 0.0, 0.0, 0.4), {
      receivedWallMs: 1000,
    });
    controller.handleServerMessage(makeFrame("xr-ui-1", 10, 0.1, 0.6, 0.45), {
      receivedWallMs: 1100,
    });
    controller.handleServerMessage(makeFrame("xr-ui-1", 20, 0.2, 1.2, 0.5), {
      receivedWallMs: 1200,
    });
    controller.handleServerMessage(makeRunEnded("xr-ui-1", 20));
    controller.recordFrameDeltaMs(8.2, {
      measurementOrigin: "emulator",
      nominalFrameRateHz: 120,
    });
    controller.recordFrameDeltaMs(8.4);

    act(() => {
      root.render(createElement(XRRunView, { controller }));
    });

    const view = container.querySelector('[data-testid="xr-run-view"]') as HTMLElement;
    expect(view).not.toBeNull();
    expect(view.dataset.headLocked).toBe("false");
    expect(view.dataset.physicsDuplicated).toBe("false");
    expect(view.dataset.manualControlSupported).toBe("false");
    expect(view.dataset.editingLocked).toBe("true");

    // SC-11 §0 #3: EXACTLY ONE primary button (`▶ 1회 실행`)
    const primaryButtons = container.querySelectorAll('[data-button-variant="primary"]');
    expect(primaryButtons).toHaveLength(1);
    expect(primaryButtons[0]?.textContent).toContain("1회 실행");

    // Always-visible L1 honesty banner + L3 notice
    const banner = container.querySelector('[data-testid="xr-run-spatial-banner"]') as HTMLElement;
    expect(banner.textContent).toContain(L1_HONESTY_LABEL);
    expect(banner.textContent).toContain(L3_HONESTY_LABEL);
    expect(banner.dataset.dismissible).toBe("false");
    expect(banner.dataset.headLocked).toBe("false");

    // Audit rendered text against ALL forbidden verdict/honesty phrases (V1 / SC-11 §4)
    expect(auditXRRunViewText(view.textContent ?? "")).toEqual([]);
    for (const forbidden of FORBIDDEN_XR_RUN_VIEW_PHRASES) {
      expect(view.textContent ?? "").not.toContain(forbidden);
    }

    // Spatial stage nodes & trajectory trails rendered
    expect(container.querySelector('[data-testid="xr-run-node-chassis-1"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="xr-run-trail-b-chassis"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="xr-run-trail-summary"]')?.textContent).toContain(
      "차체 궤적",
    );

    // Spatial V5 badge overlays rendered and clickable for provenance inspection
    const v5Badge = container.querySelector(
      '[data-testid="xr-run-v5-badge-v5-sim-disp-chassis-1"]',
    ) as HTMLButtonElement;
    expect(v5Badge).not.toBeNull();
    expect(v5Badge.disabled).toBe(false);

    act(() => {
      v5Badge.click();
    });
    const popover = container.querySelector('[data-testid="xr-run-badge-popover"]');
    expect(popover).not.toBeNull();
    expect(popover?.textContent).toContain("kinetra:core:run-stream:body-pose");

    act(() => {
      (
        container.querySelector('[data-testid="xr-run-close-popover-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('[data-testid="xr-run-badge-popover"]')).toBeNull();

    // Performance budget indicator rendered with emulator [확인 필요] honesty caveat
    const perfCard = container.querySelector('[data-testid="xr-run-perf-budget"]') as HTMLElement;
    expect(perfCard).not.toBeNull();
    expect(perfCard.dataset.perfStatus).toBe("within_budget");
    expect(perfCard.dataset.needsHwVerification).toBe("true");
    expect(perfCard.textContent).toContain("120 Hz");
    expect(perfCard.textContent).toContain("[확인 필요]");

    // Interactive transport controls: step back, play/pause, reset, start run, mic, collapse, assemble
    const stepBackBtn = container.querySelector(
      '[data-testid="xr-run-step-back-btn"]',
    ) as HTMLButtonElement;
    act(() => {
      stepBackBtn.click();
    });
    expect(controller.state.currentTick).toBe(10);

    const playPauseBtn = container.querySelector(
      '[data-testid="xr-run-play-pause-btn"]',
    ) as HTMLButtonElement;
    act(() => {
      playPauseBtn.click();
    });
    expect(controller.state.playbackStatus).toBe("playing");
    expect(playPauseBtn.textContent).toContain(XR_RUN_VIEW_COPY.pauseLabel);

    act(() => {
      playPauseBtn.click();
    });
    expect(controller.state.playbackStatus).toBe("paused");
    expect(playPauseBtn.textContent).toContain(XR_RUN_VIEW_COPY.playLabel);

    const resetBtn = container.querySelector(
      '[data-testid="xr-run-reset-btn"]',
    ) as HTMLButtonElement;
    act(() => {
      resetBtn.click();
    });
    expect(controller.state.playbackStatus).toBe("design_pose");
    expect(controller.state.spatialNodeById["chassis-1"]?.poseSource).toBe("design");

    // Toggle collapse -> L1 spatial banner stays visible even when wrist strip is collapsed
    act(() => {
      (
        container.querySelector('[data-testid="xr-run-collapse-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(container.querySelector('[data-testid="xr-run-collapsed-strip"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="xr-run-spatial-banner"]')?.textContent).toContain(
      L1_HONESTY_LABEL,
    );
    expect(container.querySelectorAll('[data-button-variant="primary"]')).toHaveLength(1);

    act(() => {
      (container.querySelector('[data-testid="xr-run-expand-btn"]') as HTMLButtonElement).click();
    });
    expect(container.querySelector('[data-testid="xr-run-controls"]')).not.toBeNull();

    act(() => {
      (container.querySelector('[data-testid="xr-run-start-btn"]') as HTMLButtonElement).click();
      (container.querySelector('[data-testid="xr-run-mic-btn"]') as HTMLButtonElement).click();
      (
        container.querySelector('[data-testid="xr-run-return-assemble-btn"]') as HTMLButtonElement
      ).click();
    });
    expect(onRunRequest).toHaveBeenCalledTimes(1);
    expect(onMicTrigger).toHaveBeenCalledTimes(1);
    expect(onReturnToAssemble).toHaveBeenCalledTimes(1);

    controller.dispose();
  });

  it("supports narrow L1 label variant and records V5 provenance without hardcoded colors or physics literals", () => {
    const project = makeTestProject();
    let captured: XRRunViewState | null = null;
    const controller = new XRRunViewController({
      project,
      massPropertiesByInstance: makeServerMassProperties(),
      onStateChange: (s) => {
        captured = s;
      },
    });
    controller.setTrailsEnabled(true);
    expect(captured).not.toBeNull();

    act(() => {
      root.render(createElement(XRRunView, { controller, narrowEvidence: true }));
    });

    const banner = container.querySelector('[data-testid="xr-run-spatial-banner"]') as HTMLElement;
    expect(banner.textContent).toContain(L1_HONESTY_LABEL_NARROW);
    expect(banner.textContent).toContain(L3_HONESTY_LABEL);

    // At design pose before run, V5 overlays surface authoritative server MassProperties
    const massOverlay = container.querySelector('[data-testid="xr-run-v5-overlay-v5-mass-chassis-1"]');
    expect(massOverlay).not.toBeNull();
    expect(massOverlay?.textContent).toContain("12.50 kg");

    // V5 provenance metadata checks
    expect(XR_RUN_VIEW_UI_PROVENANCE.license).toBe("MIT");
    expect(XR_RUN_VIEW_UI_PROVENANCE.externalSpatialUiDependencies).toEqual([]);
    expect(XR_RUN_VIEW_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(DEFAULT_XR_RUN_REQUEST_CONFIG.provenance.badge).toBe("default");
    expect(DEFAULT_XR_TRAJECTORY_TRAIL_CONFIG.provenance.badge).toBe("default");
    expect(DEFAULT_XR_PERFORMANCE_BUDGET_CONFIG.provenance.badge).toBe("default");

    // Token compliance: CSS rules use @kinetra/ui custom properties exclusively (zero raw hex/rgb literals)
    const css = readFileSync(resolve(SRC_DIR, "run-view.css"), "utf8");
    const cssWithoutComments = css.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(cssWithoutComments).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\s*\(/i);
    expect(css).toContain("--kin-color-bg-panel");
    expect(css).toContain("--kin-xr-hit-min: 48px");
    expect(css).toContain("prefers-reduced-motion: reduce");

    // Source audit: zero hardcoded gravity or liquid density literals
    for (const fileName of ["contract.ts", "spatial.ts", "controller.ts", "XRRunView.tsx"]) {
      const source = readFileSync(resolve(SRC_DIR, fileName), "utf8");
      expect(source).not.toMatch(/\b(9\.81|9\.80665|3\.72|1\.62|998\.2|1025|1026)\b/);
    }

    controller.dispose();
  });
});
