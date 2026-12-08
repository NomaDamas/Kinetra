import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Frame,
  PartDef,
  PlatformTag,
  Project,
  RunEnded,
  RunRequest,
  RunStarted,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GizmoController, quatFromAxisAngle } from "../src/gizmo/index.ts";
import {
  buildPreviewRunRequest,
  captureDesignPoseBaseline,
  createInitialModeTransitionState,
  deriveModeCapabilities,
  deriveModeEvidenceBadge,
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  guardEditOperation,
  isEditingLockedForMode,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  MODE_HONESTY_COPY,
  ModeStatusBar,
  ModeTransitionController,
  modeTransitionReducer,
  resolveBoundScenePoses,
  verifyDesignPoseDrift,
  type EditableOperationKind,
} from "../src/modes/index.ts";
import { IDENTITY_QUAT } from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [],
    snap_points: [],
    specs: [],
    shape: {
      badge: "declared",
      source: { ref: "mode-transition test box geometry" },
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
  const source = { ref: "mode-transition unit test project" };
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        makeBoxPart("chassis", "차체", 0.8, 0.4, 0.2),
        makeBoxPart("sensor", "센서 마운트", 0.1, 0.1, 0.1),
        makeBoxPart("wheel", "바퀴", 0.2, 0.2, 0.1),
      ],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0.25, y: -0.5, z: 0.35 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "sensor-1",
          part: "sensor",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0.55, y: -0.5, z: 0.5 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "wheel-fl",
          part: "wheel",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0.65, y: -0.2, z: 0.1 },
            orientation: { x: 0, y: 0, z: 0.3826834323650898, w: 0.9238795325112867 },
          },
        },
      ],
      joints: [],
      actuators: [],
    },
  };
}

function makePlatformTag(): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "test-cpu" },
    image_digest: null,
    engine: {
      name: "mujoco",
      version: "4.0.0",
      distribution: "wheel",
      artifact_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
    },
    runtime: { python: "3.12.0", numpy: "2.2.0" },
    core_build: { commit: "8fb26ad" },
    compute: {
      integrator: "implicitfast",
      timestep_s: 0.002,
      substeps_per_tick: 1,
      solver: { iterations: 100 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

function makeRunStarted(runId = "preview-run-1"): RunStarted {
  return {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: "rover-test",
    revision: 7,
    definition_hash: "sha256:abcdef0123456789",
    planet: "earth",
    seed: 42,
    timestep_s: 0.002,
    frame_every_ticks: 10,
    bodies: [
      // chassis-1 and sensor-1 welded onto one rigid body; wheel-fl on a second rigid body
      { id: "body-chassis", instances: ["chassis-1", "sensor-1"] },
      { id: "body-wheel-fl", instances: ["wheel-fl"] },
    ],
    model_labels: ["명목 모델 1회 실행"],
    platform: makePlatformTag(),
  };
}

function makeFrame(runId: string, tick: number, simTimeS: number, dx: number, dz: number, yawRad = 0): Frame {
  const q = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, yawRad);
  return {
    type: "frame",
    run_id: runId,
    tick,
    sim_time_s: simTimeS,
    poses: [
      {
        body: "body-chassis",
        position: { x: 0.25 + dx, y: -0.5, z: 0.35 + dz },
        orientation: q,
      },
      {
        body: "body-wheel-fl",
        position: { x: 0.65 + dx, y: -0.2, z: 0.1 + dz },
        orientation: q,
      },
    ],
    events: [],
  };
}

function makeRunEnded(runId = "preview-run-1", lastTick = 50, reason: "completed" | "stopped" | "failed" = "completed"): RunEnded {
  if (reason === "failed") {
    return {
      type: "run_ended",
      run_id: runId,
      last_tick: lastTick,
      end: { reason: "failed" },
    };
  }
  const trajectory = {
    hash: "sha256:111122223333444455556666777788889999aaaabbbbccccddddeeeeffff0000",
    platform: makePlatformTag(),
  };
  return {
    type: "run_ended",
    run_id: runId,
    last_tick: lastTick,
    end: reason === "completed" ? { reason: "completed", trajectory } : { reason: "stopped", trajectory },
    labels: ["1회 미리보기 완료"],
  };
}

/** Encode a protocol v1 binary pose frame (`client-adapter.md` 3.3 확정). */
function encodeBinaryFrame(
  tick: number,
  simTimeS: number,
  poses: readonly { readonly x: number; readonly y: number; readonly z: number; readonly qx: number; readonly qy: number; readonly qz: number; readonly qw: number }[],
): ArrayBuffer {
  const eventsBytes = new TextEncoder().encode("[]");
  const totalBytes = 24 + poses.length * 28 + eventsBytes.byteLength;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint8(1, 0);
  view.setUint8(2, 0);
  view.setUint8(3, 0);
  view.setUint32(4, tick, true);
  view.setUint32(8, poses.length, true);
  view.setUint32(12, eventsBytes.byteLength, true);
  view.setFloat64(16, simTimeS, true);
  let offset = 24;
  for (const p of poses) {
    view.setFloat32(offset, p.x, true);
    view.setFloat32(offset + 4, p.y, true);
    view.setFloat32(offset + 8, p.z, true);
    view.setFloat32(offset + 12, p.qx, true);
    view.setFloat32(offset + 16, p.qy, true);
    view.setFloat32(offset + 20, p.qz, true);
    view.setFloat32(offset + 24, p.qw, true);
    offset += 28;
  }
  new Uint8Array(buf, offset).set(eventsBytes);
  return buf;
}

describe("B-05d Assemble ↔ Run Mode Transition State Machine", () => {
  it("starts in assemble (build) mode with physics OFF, editing UNLOCKED, and L0 evidence", () => {
    const state = createInitialModeTransitionState();

    expect(state.mode).toBe("build");
    expect(state.phase).toBe("assemble_idle");
    expect(state.capabilities.physicsActive).toBe(false);
    expect(state.capabilities.physicsStreaming).toBe(false);
    expect(state.capabilities.editingLocked).toBe(false);
    expect(state.capabilities.gizmoEnabled).toBe(true);
    expect(state.capabilities.libraryPlacementEnabled).toBe(true);
    expect(state.capabilities.historyEnabled).toBe(true);
    expect(state.capabilities.manualControlEnabled).toBe(false);
    expect(state.capabilities.poseSource).toBe("design");

    expect(state.evidence.level).toBe("L0");
    expect(state.evidence.strength).toBe(1);
    expect(state.evidence.name).toBe("조립");
    expect(state.evidence.verdict).toBeNull();
    expect(state.evidence.dismissible).toBe(false);
  });

  it("locks EVERY editable operation in run mode (across all run sub-phases) and unlocks on return to assemble", () => {
    const project = makeTestProject();
    const allEditableOps: readonly EditableOperationKind[] = [
      "place_part",
      "gizmo_translate",
      "gizmo_rotate",
      "delete_instance",
      "duplicate_instance",
      "mirror_instance",
      "edit_parameter",
      "edit_material",
      "edit_joint",
      "edit_schedule",
      "edit_assumption",
      "publish_command",
      "undo",
      "redo",
    ];

    let state = createInitialModeTransitionState();

    // In assemble mode: all edit operations are allowed.
    for (const op of allEditableOps) {
      expect(guardEditOperation(state, op)).toEqual({ allowed: true, operation: op });
    }
    expect(isEditingLockedForMode("build")).toBe(false);
    expect(isEditingLockedForMode("run")).toBe(true);

    // Enter run -> run_starting: all edits locked with run_starting_edit_locked.
    state = modeTransitionReducer(state, { type: "enter_run", project, revision: 7 });
    expect(state.mode).toBe("run");
    expect(state.phase).toBe("run_starting");
    expect(state.capabilities.editingLocked).toBe(true);
    expect(state.capabilities.gizmoEnabled).toBe(false);
    expect(state.capabilities.libraryPlacementEnabled).toBe(false);
    expect(state.capabilities.historyEnabled).toBe(false);
    for (const op of allEditableOps) {
      const dec = guardEditOperation(state, op);
      expect(dec.allowed).toBe(false);
      if (!dec.allowed) {
        expect(dec.code).toBe("run_starting_edit_locked");
        expect(dec.message).toBe(MODE_HONESTY_COPY.run.editLockedBanner);
      }
    }

    // run_started -> run_streaming: physics active + streaming, edits still locked.
    state = modeTransitionReducer(state, {
      type: "run_started",
      message: makeRunStarted("run-1"),
      project,
    });
    expect(state.phase).toBe("run_streaming");
    expect(state.capabilities.physicsActive).toBe(true);
    expect(state.capabilities.physicsStreaming).toBe(true);
    expect(state.capabilities.manualControlEnabled).toBe(true);
    expect(state.capabilities.editingLocked).toBe(true);
    for (const op of allEditableOps) {
      const dec = guardEditOperation(state, op);
      expect(dec.allowed).toBe(false);
      if (!dec.allowed) {
        expect(dec.code).toBe("run_mode_edit_locked");
      }
    }

    // run_ended -> run_completed: stays in run mode so final frame can be inspected, edits STILL locked.
    state = modeTransitionReducer(state, {
      type: "run_ended",
      message: makeRunEnded("run-1", 50, "completed"),
    });
    expect(state.mode).toBe("run");
    expect(state.phase).toBe("run_completed");
    expect(state.capabilities.physicsStreaming).toBe(false);
    expect(state.capabilities.editingLocked).toBe(true);
    expect(state.capabilities.inspectionEnabled).toBe(true);
    expect(guardEditOperation(state, "gizmo_translate").allowed).toBe(false);

    // Return to assemble -> build: physics OFF, editing UNLOCKED.
    state = modeTransitionReducer(state, { type: "enter_assemble" });
    expect(state.mode).toBe("build");
    expect(state.phase).toBe("assemble_idle");
    expect(state.capabilities.physicsActive).toBe(false);
    expect(state.capabilities.editingLocked).toBe(false);
    expect(state.capabilities.gizmoEnabled).toBe(true);
    for (const op of allEditableOps) {
      expect(guardEditOperation(state, op).allowed).toBe(true);
    }
  });

  it("ignores incoming physics frames in assemble mode (physics OFF invariant)", () => {
    const project = makeTestProject();
    let state = createInitialModeTransitionState();

    // Feed run_started and frame while in build mode -> ignored completely.
    state = modeTransitionReducer(state, {
      type: "run_started",
      message: makeRunStarted("stale-run"),
      project,
    });
    state = modeTransitionReducer(state, {
      type: "frame_received",
      frame: makeFrame("stale-run", 10, 0.02, 5.0, -0.3),
    });

    expect(state.mode).toBe("build");
    expect(state.liveRun.frameCount).toBe(0);
    expect(state.liveRun.runId).toBeNull();

    const bound = resolveBoundScenePoses(state, project);
    expect(bound.source).toBe("design");
    expect(bound.byInstanceId["chassis-1"]?.position).toEqual({ x: 0.25, y: -0.5, z: 0.35 });
    expect(bound.byInstanceId["chassis-1"]?.source).toBe("design");
  });

  it("binds live Frame poses (including welded multi-instance bodies) during run and restores exact design poses with ZERO drift on return to assemble", () => {
    const project = makeTestProject();
    // Deep frozen snapshot to guarantee read-only Project is never mutated (D1).
    const beforeJson = JSON.stringify(project);
    const baseline = captureDesignPoseBaseline(project, 7);

    let state = createInitialModeTransitionState();
    state = modeTransitionReducer(state, {
      type: "enter_run",
      project,
      revision: 7,
      runId: "preview-run-1",
    });
    state = modeTransitionReducer(state, {
      type: "run_started",
      message: makeRunStarted("preview-run-1"),
      project,
    });

    // Apply frame at tick 20: chassis moved +3.2m in X, -0.15m in Z, rotated 90 deg around +Z.
    const yaw90 = Math.PI / 2;
    state = modeTransitionReducer(state, {
      type: "frame_received",
      frame: makeFrame("preview-run-1", 20, 0.04, 3.2, -0.15, yaw90),
    });

    const liveBound = resolveBoundScenePoses(state, project);
    expect(liveBound.source).toBe("live_frame");
    expect(liveBound.tick).toBe(20);
    expect(liveBound.simTimeS).toBeCloseTo(0.04, 12);

    // Root body instance matches live frame directly.
    const liveChassis = liveBound.byInstanceId["chassis-1"]!;
    expect(liveChassis.source).toBe("live_frame");
    expect(liveChassis.bodyId).toBe("body-chassis");
    expect(liveChassis.position.x).toBeCloseTo(3.45, 9);
    expect(liveChassis.position.y).toBeCloseTo(-0.5, 9);
    expect(liveChassis.position.z).toBeCloseTo(0.2, 9);

    // Welded child sensor-1 had local offset (+0.30, 0, +0.15) relative to chassis-1.
    // After +90 deg yaw about +Z, (+0.30, 0, +0.15) rotates to (0, +0.30, +0.15).
    const liveSensor = liveBound.byInstanceId["sensor-1"]!;
    expect(liveSensor.source).toBe("live_frame");
    expect(liveSensor.bodyId).toBe("body-chassis");
    expect(liveSensor.position.x).toBeCloseTo(3.45, 9);
    expect(liveSensor.position.y).toBeCloseTo(-0.2, 9);
    expect(liveSensor.position.z).toBeCloseTo(0.35, 9);

    // Underlying Project document is completely untouched during live streaming (zero drift).
    expect(JSON.stringify(project)).toBe(beforeJson);
    expect(liveBound.designDrift?.drifted).toBe(false);
    expect(liveBound.designDrift?.maxPositionDriftM).toBe(0);
    expect(liveBound.designDrift?.maxOrientationDriftRad).toBe(0);

    // Complete run, then return to assemble mode.
    state = modeTransitionReducer(state, {
      type: "run_ended",
      message: makeRunEnded("preview-run-1", 50, "completed"),
    });
    state = modeTransitionReducer(state, { type: "enter_assemble" });

    const restored = resolveBoundScenePoses(state, project);
    expect(restored.mode).toBe("build");
    expect(restored.source).toBe("design");
    expect(restored.tick).toBeNull();
    expect(restored.simTimeS).toBeNull();

    // Every instance returns to exact bit-for-bit design pose.
    for (const inst of project.design?.instances ?? []) {
      const boundPose = restored.byInstanceId[inst.id]!;
      expect(boundPose.source).toBe("design");
      expect(boundPose.bodyId).toBeNull();
      expect(boundPose.position).toEqual(inst.pose.position);
      expect(boundPose.orientation).toEqual(inst.pose.orientation);
    }

    // Zero drift against original baseline after full assemble -> run -> stream -> assemble cycle.
    const driftReport = verifyDesignPoseDrift(project, baseline, 0, 0);
    expect(driftReport).toEqual({
      drifted: false,
      maxPositionDriftM: 0,
      maxOrientationDriftRad: 0,
      missingInstanceIds: [],
      addedInstanceIds: [],
    });
    expect(JSON.stringify(project)).toBe(beforeJson);
  });

  it("rejects out-of-order ticks and frames belonging to a different run_id", () => {
    const project = makeTestProject();
    let state = createInitialModeTransitionState();
    state = modeTransitionReducer(state, { type: "enter_run", project, revision: 7 });
    state = modeTransitionReducer(state, {
      type: "run_started",
      message: makeRunStarted("run-A"),
      project,
    });
    state = modeTransitionReducer(state, {
      type: "frame_received",
      frame: makeFrame("run-A", 30, 0.06, 1.0, 0),
    });

    // Different run_id is ignored.
    const afterForeign = modeTransitionReducer(state, {
      type: "frame_received",
      frame: makeFrame("run-B", 40, 0.08, 99.0, 0),
    });
    expect(afterForeign).toBe(state);

    // Stale lower tick is ignored.
    const afterStaleTick = modeTransitionReducer(state, {
      type: "frame_received",
      frame: makeFrame("run-A", 10, 0.02, -5.0, 0),
    });
    expect(afterStaleTick).toBe(state);
    expect(afterStaleTick.liveRun.tick).toBe(30);
  });

  it("cancels active gizmo drag on entering run mode and blocks gizmo/publish/undo mutations while running", () => {
    const project = makeTestProject();
    const published: unknown[] = [];
    const sentRuns: RunRequest[] = [];
    const blockedOps: string[] = [];

    const gizmo = new GizmoController({
      onPublish: (msg) => published.push(msg),
    });

    // Start a drag in assemble mode (not yet committed).
    gizmo.beginDragFromRay({
      project,
      selectedIds: ["chassis-1"],
      handle: "x",
      startRay: { origin: { x: 0.25, y: -3, z: 0.35 }, direction: { x: 0, y: 1, z: 0 } },
    });
    expect(gizmo.state.activeDrag).not.toBeNull();

    const controller = new ModeTransitionController({
      project,
      revision: 7,
      gizmo,
      onSendRunRequest: (req) => sentRuns.push(req),
      onEditBlocked: (dec) => blockedOps.push(dec.operation),
    });

    // Transition to run mode: cancels active drag without emitting any Publish, sends RunRequest.
    const { state, request } = controller.enterRun({ durationS: 5, seed: 7, speed: 1 });
    expect(gizmo.state.activeDrag).toBeNull();
    expect(published.length).toBe(0);
    expect(request).toEqual({
      type: "run",
      id: "preview-run-1",
      duration_s: 5,
      seed: 7,
      speed: 1,
    });
    expect(sentRuns).toHaveLength(1);
    expect(state.mode).toBe("run");

    // Attempted edits in run mode are blocked and never invoke the callback.
    let called = false;
    const result = controller.runIfEditable("gizmo_translate", () => {
      called = true;
      return "mutated";
    });
    expect(result).toBeNull();
    expect(called).toBe(false);
    expect(controller.state.blockedEditCount).toBe(1);
    expect(controller.state.lastBlockedEdit?.operation).toBe("gizmo_translate");
    expect(blockedOps).toEqual(["gizmo_translate"]);

    // Binary frame streaming works through controller while in run mode.
    controller.handleServerMessage(makeRunStarted("preview-run-1"));
    const binFrame = encodeBinaryFrame(10, 0.02, [
      { x: 1.25, y: -0.5, z: 0.35, qx: 0, qy: 0, qz: 0, qw: 1 },
      { x: 1.65, y: -0.2, z: 0.1, qx: 0, qy: 0, qz: 0, qw: 1 },
    ]);
    controller.handleBinaryFrame(binFrame);
    expect(controller.state.liveRun.tick).toBe(10);
    expect(controller.state.liveRun.frameCount).toBe(1);

    const bound = resolveBoundScenePoses(controller.state, project);
    expect(bound.byInstanceId["chassis-1"]?.position.x).toBeCloseTo(1.25, 5);

    // Return to assemble unlocks editing again.
    controller.enterAssemble();
    expect(controller.state.mode).toBe("build");
    const allowedResult = controller.runIfEditable("gizmo_translate", () => "ok");
    expect(allowedResult).toBe("ok");
  });

  it("enforces L1 honesty copy ('1회 실행. 판정이 아닙니다') and forbids L2 verdict terms", () => {
    const l0 = deriveModeEvidenceBadge("build");
    const l1 = deriveModeEvidenceBadge("run");

    expect(l0.level).toBe("L0");
    expect(l0.verdict).toBeNull();
    expect(l0.dismissible).toBe(false);

    expect(l1.level).toBe("L1");
    expect(l1.phrase).toBe("1회 실행. 판정이 아닙니다");
    expect(l1.phraseNarrow).toBe(L1_HONESTY_LABEL_NARROW);
    expect(l1.verdict).toBeNull();
    expect(l1.dismissible).toBe(false);
    expect(L1_HONESTY_LABEL).toBe("1회 실행. 판정이 아닙니다");

    const combinedText = [
      l0.name,
      l0.phrase,
      l0.ariaLabel,
      l0.announcement,
      l1.name,
      l1.phrase,
      l1.phraseNarrow,
      l1.ariaLabel,
      l1.announcement,
      MODE_HONESTY_COPY.assemble.physicsBanner,
      MODE_HONESTY_COPY.run.editLockedBanner,
    ].join(" ");

    for (const forbidden of FORBIDDEN_SINGLE_RUN_VERDICT_TERMS) {
      expect(combinedText).not.toContain(forbidden);
    }
  });

  it("validates preview RunRequest parameters and rejects invalid inputs", () => {
    expect(buildPreviewRunRequest({ id: "r1", durationS: 3 })).toEqual({
      type: "run",
      id: "r1",
      duration_s: 3,
      seed: 0,
      speed: 1,
    });
    expect(() => buildPreviewRunRequest({ id: "r2", durationS: 0 })).toThrow();
    expect(() => buildPreviewRunRequest({ id: "r3", durationS: -1 })).toThrow();
    expect(() => buildPreviewRunRequest({ id: "r4", durationS: 2, seed: -1 })).toThrow();
    expect(() => buildPreviewRunRequest({ id: "r5", durationS: 2, speed: -0.5 })).toThrow();
  });

  it("derives consistent capabilities across stopped and failed run end states", () => {
    const stoppedCaps = deriveModeCapabilities("run", "run_stopped");
    expect(stoppedCaps.physicsActive).toBe(false);
    expect(stoppedCaps.physicsStreaming).toBe(false);
    expect(stoppedCaps.editingLocked).toBe(true);
    expect(stoppedCaps.poseSource).toBe("live_frame");

    const failedCaps = deriveModeCapabilities("run", "run_failed");
    expect(failedCaps.physicsActive).toBe(false);
    expect(failedCaps.editingLocked).toBe(true);

    // RunEnded with stopped / failed updates phase cleanly.
    const project = makeTestProject();
    let state = createInitialModeTransitionState();
    state = modeTransitionReducer(state, { type: "enter_run", project, revision: 1 });
    state = modeTransitionReducer(state, { type: "run_started", message: makeRunStarted("r-stop"), project });
    state = modeTransitionReducer(state, { type: "run_ended", message: makeRunEnded("r-stop", 12, "stopped") });
    expect(state.phase).toBe("run_stopped");
    expect(state.liveRun.ended?.reason).toBe("stopped");
    expect(state.capabilities.editingLocked).toBe(true);

    state = modeTransitionReducer(state, { type: "enter_run", project, revision: 1 });
    state = modeTransitionReducer(state, { type: "run_started", message: makeRunStarted("r-fail"), project });
    state = modeTransitionReducer(state, { type: "run_ended", message: makeRunEnded("r-fail", 4, "failed") });
    expect(state.phase).toBe("run_failed");
    expect(state.lastError).not.toBeNull();
    expect(state.capabilities.editingLocked).toBe(true);
  });
});

describe("B-05d ModeStatusBar React Component & Token Compliance", () => {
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

  it("displays L0 in assemble mode, switches to L1 ('1회 실행. 판정이 아닙니다') and edit-locked state in run mode, and surfaces blocked edit alerts", () => {
    const project = makeTestProject();
    const controller = new ModeTransitionController({ project, revision: 1 });

    const renderBar = (): void => {
      act(() => {
        root.render(
          createElement(ModeStatusBar, {
            state: controller.state,
            onSelectMode: (mode) => {
              if (mode === "run") controller.enterRun();
              else controller.enterAssemble();
              renderBar();
            },
            onDismissBlockedNotice: () => {
              controller.dispatch({ type: "clear_blocked_edit" });
              renderBar();
            },
          }),
        );
      });
    };

    renderBar();

    // Assemble mode: L0 badge + physics OFF indicator.
    const bar = container.querySelector('[data-mode-bar="b05d"]');
    expect(bar?.getAttribute("data-mode")).toBe("build");
    expect(bar?.getAttribute("data-physics-active")).toBe("false");
    expect(bar?.getAttribute("data-editing-locked")).toBe("false");
    expect(bar?.getAttribute("data-evidence-level")).toBe("L0");
    expect(container.querySelector('[data-mode-evidence-badge="L0"]')?.textContent).toContain("L0");
    expect(container.querySelector('[data-mode-indicator="physics-off"]')?.textContent).toContain(
      "조립 중에는 물리가 꺼져 있습니다",
    );

    // Click "실행" tab -> transitions to run mode.
    const runTab = container.querySelector('[data-mode-tab="run"]') as HTMLButtonElement | null;
    expect(runTab).not.toBeNull();
    act(() => {
      runTab?.click();
    });

    expect(bar?.getAttribute("data-mode")).toBe("run");
    expect(bar?.getAttribute("data-editing-locked")).toBe("true");
    expect(bar?.getAttribute("data-evidence-level")).toBe("L1");

    const l1Badge = container.querySelector('[data-mode-evidence-badge="L1"]');
    expect(l1Badge).not.toBeNull();
    expect(l1Badge?.getAttribute("data-dismissible")).toBe("false");
    expect(l1Badge?.textContent).toContain("L1");
    expect(l1Badge?.textContent).toContain("1회 실행. 판정이 아닙니다");
    expect(container.querySelector('[data-mode-indicator="edit-locked"]')?.textContent).toContain(
      "편집 잠김",
    );

    // Attempt an edit while locked -> alert banner appears.
    controller.guardEdit("delete_instance");
    renderBar();
    const alert = container.querySelector('[role="alert"]');
    expect(alert).not.toBeNull();
    expect(alert?.getAttribute("data-mode-blocked-op")).toBe("delete_instance");
    expect(alert?.textContent).toContain("실행 중에는 편집이 잠깁니다");

    // Verify no forbidden L2 verdict terms appear anywhere in DOM.
    for (const forbidden of FORBIDDEN_SINGLE_RUN_VERDICT_TERMS) {
      expect(container.textContent).not.toContain(forbidden);
    }

    // Click "조립" tab -> returns to assemble mode with L0 badge & unlocked editing.
    const buildTab = container.querySelector('[data-mode-tab="build"]') as HTMLButtonElement | null;
    act(() => {
      buildTab?.click();
    });
    expect(bar?.getAttribute("data-mode")).toBe("build");
    expect(bar?.getAttribute("data-editing-locked")).toBe("false");
    expect(bar?.getAttribute("data-evidence-level")).toBe("L0");
  });

  it("uses exclusively design tokens in modes.css (no raw hex colour literals)", () => {
    const css = readFileSync(resolve(STUDIO_DIR, "src/modes/modes.css"), "utf8");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toContain("--kin-color-evidence-l0");
    expect(css).toContain("--kin-color-evidence-l1");
  });
});
