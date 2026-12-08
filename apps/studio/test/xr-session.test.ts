import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Applied,
  Frame,
  Project,
  RunEnded,
  RunStarted,
  Snapshot,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DOCUMENT_PROTOCOL_VERSION,
  DocumentChannelClient,
  type DocumentSocketLike,
} from "../src/viewport/documentSync.ts";
import { rotateVec3ByQuat } from "../src/viewport/math.ts";
import {
  composeKinetraPose,
  createEmulatedPmndrsStore,
  createXrHistoryRequestMessage,
  createXrMoveInstanceCommand,
  createXrPublishMessage,
  DEFAULT_PMNDRS_XR_OPTIONS,
  DEFAULT_XR_POSE_SOURCE,
  detectWebXRCapabilities,
  EmulatedXRSystem,
  kinetraPoseToXrYUp,
  kinetraPosToXrYUp,
  kinetraQuatToXrYUp,
  SharedSceneAdapter,
  XR_SINGLE_RUN_HONESTY_LABEL,
  XRSessionControls,
  XRSessionManager,
  xrYUpPoseToKinetra,
  xrYUpPosToKinetra,
  xrYUpQuatToKinetra,
  type SharedSceneSocketLike,
  type XRFrameSample,
  type XRSessionState,
} from "../src/xr/index.ts";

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

class MockCoreHubSocket implements SharedSceneSocketLike {
  readyState = 0;
  readonly sent: string[] = [];
  private readonly listeners = new Map<string, ((ev?: unknown) => void)[]>();

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.emit("close");
  }

  addEventListener(type: "open", listener: () => void): void;
  addEventListener(type: "message", listener: (ev: { readonly data: unknown }) => void): void;
  addEventListener(type: "close", listener: () => void): void;
  addEventListener(type: "error", listener: () => void): void;
  addEventListener(
    type: string,
    listener: ((ev: { readonly data: unknown }) => void) | (() => void),
  ): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener as (ev?: unknown) => void);
    this.listeners.set(type, list);
  }

  open(): void {
    this.readyState = 1;
    this.emit("open");
  }

  receiveJson(msg: unknown): void {
    this.emit("message", { data: JSON.stringify(msg) });
  }

  receiveBinary(buf: ArrayBuffer): void {
    this.emit("message", { data: buf });
  }

  triggerError(): void {
    this.emit("error");
  }

  private emit(type: string, ev?: unknown): void {
    for (const fn of this.listeners.get(type) ?? []) {
      fn(ev);
    }
  }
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
  readonly events?: readonly unknown[];
}): ArrayBuffer {
  const eventsBytes = new TextEncoder().encode(JSON.stringify(params.events ?? []));
  const count = params.poses.length;
  const totalBytes = 24 + 28 * count + eventsBytes.byteLength;
  const buf = new ArrayBuffer(totalBytes);
  const view = new DataView(buf);
  view.setUint8(0, 1); // version = 1
  view.setUint32(4, params.tick, true);
  view.setUint32(8, count, true);
  view.setUint32(12, eventsBytes.byteLength, true);
  view.setFloat64(16, params.simTimeS, true);

  const floats = new Float32Array(buf, 24, 7 * count);
  for (let i = 0; i < count; i += 1) {
    const p = params.poses[i]!;
    floats[7 * i] = p.position.x;
    floats[7 * i + 1] = p.position.y;
    floats[7 * i + 2] = p.position.z;
    floats[7 * i + 3] = p.orientation.x;
    floats[7 * i + 4] = p.orientation.y;
    floats[7 * i + 5] = p.orientation.z;
    floats[7 * i + 6] = p.orientation.w;
  }
  new Uint8Array(buf, 24 + 28 * count).set(eventsBytes);
  return buf;
}

function makeSampleRunStarted(project: Project, runId = "run-xr-1"): RunStarted {
  const instanceIds = (project.design?.instances ?? []).map((inst) => inst.id);
  const firstTwo = instanceIds.slice(0, 2);
  const rest = instanceIds.slice(2);
  const bodies = [
    { id: "chassis_body", instances: firstTwo },
    ...rest.map((instId) => ({ id: `body_${instId}`, instances: [instId] })),
  ];
  return {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: "car-proj",
    revision: 1,
    definition_hash: "sha256:0000000000000000000000000000000000000000000000000000000000000001",
    planet: project.world.planet,
    seed: 42,
    timestep_s: 0.002,
    frame_every_ticks: 9,
    bodies,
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
      core_build: { commit: "93631c9" },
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

describe("XR-01a coordinate transforms (+Z-up Kinetra ↔ +Y-up WebXR)", () => {
  it("round-trips positions and preserves right-handed basis rotation", () => {
    const p = { x: 1.25, y: -0.75, z: 2.5 };
    const yUp = kinetraPosToXrYUp(p);
    expect(yUp).toEqual({ x: 1.25, y: 2.5, z: 0.75 });
    expect(xrYUpPosToKinetra(yUp)).toEqual(p);
  });

  it("conjugates quaternions cleanly so physical rotations match across coordinate bases", () => {
    // 90 deg rotation around Kinetra +Z (up) turns +X into +Y.
    const half = Math.PI / 4;
    const qZ90 = { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
    const qYUp = kinetraQuatToXrYUp(qZ90);

    // In Y-up, rotating +X=(1,0,0) by qYUp should yield (0,0,-1) which is Kinetra +Y converted to Y-up.
    const vInKinetra = { x: 1, y: 0, z: 0 };
    const rotatedKinetra = rotateVec3ByQuat(vInKinetra, qZ90);
    const expectedYUp = kinetraPosToXrYUp(rotatedKinetra);
    const actualYUp = rotateVec3ByQuat(kinetraPosToXrYUp(vInKinetra), qYUp);

    expect(actualYUp.x).toBeCloseTo(expectedYUp.x, 10);
    expect(actualYUp.y).toBeCloseTo(expectedYUp.y, 10);
    expect(actualYUp.z).toBeCloseTo(expectedYUp.z, 10);

    // Round-trip asymmetric quaternion (0.6, 0, 0, 0.8) and general pose.
    const pose = {
      position: { x: 0.4, y: 1.2, z: 0.85 },
      orientation: { x: 0.6, y: 0, z: 0, w: 0.8 },
    };
    const xrPose = kinetraPoseToXrYUp(pose.position, pose.orientation);
    const back = xrYUpPoseToKinetra(xrPose);
    expect(back.position.x).toBeCloseTo(pose.position.x, 12);
    expect(back.position.y).toBeCloseTo(pose.position.y, 12);
    expect(back.position.z).toBeCloseTo(pose.position.z, 12);
    expect(back.orientation.x).toBeCloseTo(pose.orientation.x, 12);
    expect(back.orientation.y).toBeCloseTo(pose.orientation.y, 12);
    expect(back.orientation.z).toBeCloseTo(pose.orientation.z, 12);
    expect(back.orientation.w).toBeCloseTo(pose.orientation.w, 12);

    const backQ = xrYUpQuatToKinetra(kinetraQuatToXrYUp({ x: 0.1, y: -0.2, z: 0.3, w: 0.9273618495 }));
    expect(Math.hypot(backQ.x, backQ.y, backQ.z, backQ.w)).toBeCloseTo(1, 10);
  });

  it("composes welded child local pose onto a moving rigid body pose", () => {
    const half = Math.PI / 4; // +90 deg around +Z
    const composed = composeKinetraPose(
      { x: 2, y: 0, z: 1 },
      { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) },
      { x: 0.5, y: 0, z: 0 },
      { x: 0, y: 0, z: 0, w: 1 },
    );
    expect(composed.position.x).toBeCloseTo(2, 10);
    expect(composed.position.y).toBeCloseTo(0.5, 10);
    expect(composed.position.z).toBeCloseTo(1, 10);
  });
});

describe("XR-01a feature detection and graceful non-XR fallback", () => {
  it("reports no_navigator_xr and stays in desktop fallback when navigator.xr is absent", async () => {
    const project = loadFourWheelCarProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "car-proj",
      initialProject: project,
      initialRevision: 3,
    });
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: true, xr: null, userAgent: "Mozilla/5.0 Desktop" },
    });

    const caps = await manager.checkSupport();
    expect(caps.checked).toBe(true);
    expect(caps.hasNavigatorXr).toBe(false);
    expect(caps.preferredMode).toBeNull();
    expect(caps.fallbackReason).toBe("no_navigator_xr");
    expect(manager.currentState.phase).toBe("unsupported");
    expect(manager.currentState.fallbackActive).toBe(true);

    // Entering XR degrades cleanly without throwing or losing the shared project.
    const afterEnter = await manager.enter({ mode: "immersive-vr" });
    expect(afterEnter.phase).toBe("unsupported");
    expect(afterEnter.fallbackActive).toBe(true);
    expect(afterEnter.fallbackReason).toBe("no_navigator_xr");
    expect(sharedScene.snapshot.nodes.length).toBe(project.design?.instances?.length ?? 0);
    expect(sharedScene.snapshot.revision).toBe(3);

    await manager.dispose();
  });

  it("reports insecure_context fallback when not in a secure context", async () => {
    const xr = new EmulatedXRSystem({ supportedModes: ["immersive-vr"] });
    const sharedScene = new SharedSceneAdapter();
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: false, xr, userAgent: "Quest 3" },
    });

    const caps = await manager.checkSupport();
    expect(caps.secureContext).toBe(false);
    expect(caps.fallbackReason).toBe("insecure_context");
    expect(manager.currentState.phase).toBe("unsupported");

    const entered = await manager.enter();
    expect(entered.fallbackReason).toBe("insecure_context");
    expect(xr.requestCount).toBe(0);

    await manager.dispose();
  });

  it("reports mode_not_supported when requesting immersive-ar on a VR-only device", async () => {
    const xr = new EmulatedXRSystem({ supportedModes: ["immersive-vr"] });
    const sharedScene = new SharedSceneAdapter();
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: true, xr, userAgent: "Meta Quest 3" },
    });

    const caps = await manager.checkSupport();
    expect(caps.runtimeSource).toBe("emulator");
    expect(caps.emulatorDeviceName).toContain("Quest 3");
    expect(caps.supportedModes["immersive-vr"]).toBe(true);
    expect(caps.supportedModes["immersive-ar"]).toBe(false);

    const arAttempt = await manager.enter({ mode: "immersive-ar" });
    expect(arAttempt.phase).toBe("idle");
    expect(arAttempt.fallbackActive).toBe(true);
    expect(arAttempt.fallbackReason).toBe("mode_not_supported");
    expect(xr.requestCount).toBe(0);

    await manager.dispose();
  });

  it("recovers cleanly to fallback when session request rejects", async () => {
    const xr = new EmulatedXRSystem({
      supportedModes: ["immersive-vr"],
      rejectEnterWith: new Error("User gesture required"),
    });
    const sharedScene = new SharedSceneAdapter({
      projectId: "car-proj",
      initialProject: loadFourWheelCarProject(),
      initialRevision: 1,
    });
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: true, xr },
    });

    const state = await manager.enter({ mode: "immersive-vr" });
    expect(state.phase).toBe("error");
    expect(state.fallbackActive).toBe(true);
    expect(state.fallbackReason).toBe("session_request_failed");
    expect(state.lastError).toContain("User gesture required");
    expect(manager.isSessionActive).toBe(false);

    // Retry succeeds once the transient failure clears.
    xr.setRejectEnterWith(null);
    const recovered = await manager.enter({ mode: "immersive-vr" });
    expect(recovered.phase).toBe("active");
    expect(recovered.mode).toBe("immersive-vr");

    await manager.exit();
    await manager.dispose();
  });
});

describe("XR-01a emulator session enter/exit lifecycle (pmndrs/xr + native XRSystem)", () => {
  it("enters and exits immersive-vr via @pmndrs/xr store with Meta Quest 3 emulator", async () => {
    const project = loadFourWheelCarProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "car-proj",
      initialProject: project,
      initialRevision: 2,
    });
    const xr = new EmulatedXRSystem({
      supportedModes: ["immersive-vr", "immersive-ar"],
      nominalFrameRateHz: 120,
    });
    const pmndrsStore = createEmulatedPmndrsStore(xr);
    const transitions: XRSessionState["phase"][] = [];
    const frames: XRFrameSample[] = [];

    const manager = new XRSessionManager({
      sharedScene,
      pmndrsStore,
      environment: { isSecureContext: true, xr, userAgent: "Mozilla/5.0 Quest 3" },
      onStateChange: (s) => transitions.push(s.phase),
      onFrame: (f) => frames.push(f),
    });

    expect(DEFAULT_PMNDRS_XR_OPTIONS.emulate).toBe(false);

    const caps = await manager.checkSupport();
    expect(caps.supportedModes["immersive-vr"]).toBe(true);
    expect(caps.supportedModes["immersive-ar"]).toBe(true);

    const entered = await manager.enter({ mode: "immersive-vr" });
    expect(entered.phase).toBe("active");
    expect(entered.mode).toBe("immersive-vr");
    expect(entered.projectId).toBe("car-proj");
    expect(entered.projectRevision).toBe(2);
    expect(entered.metrics.enterCount).toBe(1);
    expect(entered.metrics.nominalFrameRateHz).toBe(120);
    expect(entered.inputSources.map((s) => s.handedness).sort()).toEqual(["left", "right"]);
    expect(pmndrsStore.enterVRCalls).toBe(1);

    // Step two emulated frames and verify @pmndrs/xr update + Kinetra +Z-up pose conversion.
    const activeSession = xr.lastSession!;
    activeSession.setControllerPositionYUp("right", 0.45, 1.4, -0.65);
    expect(activeSession.stepFrame(16)).toBe(true);
    expect(activeSession.stepFrame(32)).toBe(true);

    expect(frames).toHaveLength(2);
    expect(pmndrsStore.updateCalls).toBe(2);
    const rightInput = frames[1]!.inputSources.find((s) => s.handedness === "right")!;
    expect(rightInput.gripPoseYUp?.position).toEqual({ x: 0.45, y: 1.4, z: -0.65 });
    // +Y-up (0.45, 1.4, -0.65) -> +Z-up (0.45, 0.65, 1.4)
    expect(rightInput.gripPoseKinetraZUp?.position).toEqual({ x: 0.45, y: 0.65, z: 1.4 });
    expect(manager.currentState.metrics.frameCount).toBe(2);

    // Exit cleanly and verify no dangling RAFs and shared project intact.
    const exited = await manager.exit();
    expect(exited.phase).toBe("idle");
    expect(exited.mode).toBeNull();
    expect(exited.activeSessionId).toBeNull();
    expect(exited.metrics.exitCount).toBe(1);
    expect(activeSession.isEnded).toBe(true);
    expect(activeSession.pendingFrameCallbackCount).toBe(0);
    expect(sharedScene.snapshot.nodes.length).toBe(project.design?.instances?.length ?? 0);
    expect(transitions).toContain("entering");
    expect(transitions).toContain("active");
    expect(transitions).toContain("exiting");

    // Re-enter in immersive-ar on the same shared scene.
    const arState = await manager.enter({ mode: "immersive-ar" });
    expect(arState.phase).toBe("active");
    expect(arState.mode).toBe("immersive-ar");
    expect(arState.metrics.enterCount).toBe(2);
    expect(pmndrsStore.enterARCalls).toBe(1);

    // Simulate headset-initiated exit (interruption).
    xr.lastSession!.triggerExternalEnd();
    expect(manager.currentState.phase).toBe("idle");
    expect(manager.currentState.fallbackActive).toBe(true);
    expect(manager.currentState.fallbackReason).toBe("session_interrupted");
    expect(manager.currentState.metrics.exitCount).toBe(2);

    await manager.dispose();
  });

  it("falls back from local-floor to local reference space when local-floor is unavailable", async () => {
    const xr = new EmulatedXRSystem({
      supportedModes: ["immersive-vr"],
      supportedReferenceSpaces: ["local"],
    });
    const sharedScene = new SharedSceneAdapter();
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: true, xr },
    });

    const state = await manager.enter({ mode: "immersive-vr", referenceSpaceType: "local-floor" });
    expect(state.phase).toBe("active");
    expect(state.referenceSpaceType).toBe("local");

    await manager.exit();
    await manager.dispose();
  });
});

describe("XR-01a shared scene & Core Hub protocol parity (zero physics duplication)", () => {
  it("speaks the exact same Core Hub document protocol as Desktop DocumentChannelClient", () => {
    const project = loadFourWheelCarProject();
    const firstInstance = (project.design?.instances ?? [])[0]!;
    const desktopSocket = new MockCoreHubSocket();
    const xrSocket = new MockCoreHubSocket();

    const desktopRevisions: number[] = [];
    const desktopClient = new DocumentChannelClient({
      url: "ws://127.0.0.1:8799",
      projectId: "car-proj",
      createSocket: () => desktopSocket as unknown as DocumentSocketLike,
      onStateChange: (s) => {
        if (s.revision !== null) desktopRevisions.push(s.revision);
      },
    });
    const xrScene = new SharedSceneAdapter({
      createSocket: () => xrSocket,
    });

    expect(xrScene.protocolVersion).toBe(DOCUMENT_PROTOCOL_VERSION);

    desktopClient.connect();
    xrScene.connectCoreHub("ws://127.0.0.1:8799", "car-proj");
    desktopSocket.open();
    xrSocket.open();

    // Identical hello handshake messages.
    expect(JSON.parse(xrSocket.sent[0]!)).toEqual(JSON.parse(desktopSocket.sent[0]!));
    expect(JSON.parse(xrSocket.sent[0]!)).toEqual({
      type: "hello",
      protocol: DOCUMENT_PROTOCOL_VERSION,
    });

    // Server replies with hello -> both send identical subscribe messages.
    const serverHello = { type: "hello", protocol: DOCUMENT_PROTOCOL_VERSION };
    desktopSocket.receiveJson(serverHello);
    xrSocket.receiveJson(serverHello);
    expect(JSON.parse(xrSocket.sent[1]!)).toEqual(JSON.parse(desktopSocket.sent[1]!));

    // Server sends initial snapshot -> both hold identical Project & revision.
    const snapshotMsg: Snapshot = {
      type: "snapshot",
      project_id: "car-proj",
      epoch: "epoch-a",
      revision: 0,
      verdict: "none",
      project,
    };
    desktopSocket.receiveJson(snapshotMsg);
    xrSocket.receiveJson(snapshotMsg);
    expect(desktopClient.state.revision).toBe(0);
    expect(xrScene.snapshot.revision).toBe(0);
    expect(xrScene.snapshot.nodes.length).toBe((project.design?.instances ?? []).length);
    expect(xrScene.snapshot.physicsDuplicated).toBe(false);

    // XR publishes a move_instance command converted from WebXR +Y-up to Kinetra +Z-up.
    const { message: publishMsg } = xrScene.publishXrMoveInstance(
      firstInstance.id,
      {
        position: { x: 1.5, y: 0.75, z: -0.25 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
      "xr-move-1",
    );
    expect(publishMsg.type).toBe("publish");
    expect(publishMsg.origin).toBe("xr");
    expect(publishMsg.base_revision).toBe(0);
    expect(publishMsg.command).toEqual({
      type: "move_instance",
      id: firstInstance.id,
      pose: {
        badge: "declared",
        source: DEFAULT_XR_POSE_SOURCE,
        position: { x: 1.5, y: 0.25, z: 0.75 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    });
    // D1: Local Project copy is NOT mutated before Core Hub broadcasts `applied`.
    expect(xrScene.snapshot.nodeById[firstInstance.id]!.kinetraPosition).toEqual(firstInstance.pose.position);

    // Core Hub validates and broadcasts `applied` to both Desktop and XR subscribers.
    const updatedInstances = (project.design?.instances ?? []).map((inst) =>
      inst.id === firstInstance.id
        ? {
            ...inst,
            pose: {
              ...inst.pose,
              badge: "declared" as const,
              source: DEFAULT_XR_POSE_SOURCE,
              position: { x: 1.5, y: 0.25, z: 0.75 },
              orientation: { x: 0, y: 0, z: 0, w: 1 },
            },
          }
        : inst,
    );
    const appliedMsg: Applied = {
      type: "applied",
      revision: 1,
      id: "xr-move-1",
      cause: "publish",
      origin: "xr",
      command: publishMsg.command,
      changes: { instances: updatedInstances },
      verdict: "none",
    };
    desktopSocket.receiveJson(appliedMsg);
    xrSocket.receiveJson(appliedMsg);

    expect(desktopClient.state.revision).toBe(1);
    expect(desktopClient.state.lastApplied?.origin).toBe("xr");
    expect(xrScene.snapshot.revision).toBe(1);
    expect(xrScene.snapshot.lastAppliedOrigin).toBe("xr");
    expect(xrScene.snapshot.nodeById[firstInstance.id]!.kinetraPosition).toEqual({
      x: 1.5,
      y: 0.25,
      z: 0.75,
    });
    expect(xrScene.snapshot.nodeById[firstInstance.id]!.xrPosition).toEqual({
      x: 1.5,
      y: 0.75,
      z: -0.25,
    });

    // XR undo request uses origin: "xr" on the same protocol channel.
    const undoReq = xrScene.requestXrHistory("undo", "xr-undo-1");
    expect(undoReq).toEqual(createXrHistoryRequestMessage({ id: "xr-undo-1", action: "undo" }));
    expect(JSON.parse(xrSocket.sent[xrSocket.sent.length - 1]!)).toEqual(undoReq);

    // Helper exports stay consistent.
    const directPub = createXrPublishMessage({
      id: "cmd-2",
      baseRevision: 1,
      command: createXrMoveInstanceCommand({
        instanceId: firstInstance.id,
        targetPoseYUp: {
          position: { x: 0, y: 1, z: 0 },
          orientation: { x: 0, y: 0, z: 0, w: 1 },
        },
      }),
    });
    expect(directPub.origin).toBe("xr");

    desktopClient.disconnect();
    xrScene.dispose();
  });

  it("syncs live Core run poses (JSON + binary frames) into the shared XR scene without duplicating physics", async () => {
    const project = loadFourWheelCarProject();
    const xrSocket = new MockCoreHubSocket();
    const xrScene = new SharedSceneAdapter({
      projectId: "car-proj",
      initialProject: project,
      initialRevision: 1,
      createSocket: () => xrSocket,
    });
    const xr = new EmulatedXRSystem({ supportedModes: ["immersive-vr"] });
    const manager = new XRSessionManager({
      sharedScene: xrScene,
      environment: { isSecureContext: true, xr },
    });

    await manager.enter({ mode: "immersive-vr" });
    expect(manager.isSessionActive).toBe(true);

    const runStarted = makeSampleRunStarted(project, "run-live-1");
    const firstBody = runStarted.bodies[0]!;
    const primaryInstId = firstBody.instances[0]!;
    const weldedInstId = firstBody.instances[1]!;

    xrScene.handleServerMessage(runStarted);
    expect(xrScene.snapshot.run.active).toBe(true);
    expect(xrScene.snapshot.run.honestyLabel).toBe(XR_SINGLE_RUN_HONESTY_LABEL);

    // 1. JSON Frame update.
    const jsonFrame: Frame = {
      type: "frame",
      run_id: "run-live-1",
      tick: 9,
      sim_time_s: 0.018,
      poses: runStarted.bodies.map((b, idx) => ({
        body: b.id,
        position: { x: 0.5 + idx * 0.1, y: 0.2, z: 0.9 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      })),
      events: [],
    };
    const poseUpdates: string[][] = [];
    const unsubPose = xrScene.onPoseUpdate((u) => poseUpdates.push([...u.updatedInstanceIds]));
    xrScene.handleServerMessage(jsonFrame);

    expect(poseUpdates).toHaveLength(1);
    expect(xrScene.snapshot.nodeById[primaryInstId]!.poseSource).toBe("live_run");
    expect(xrScene.snapshot.nodeById[primaryInstId]!.kinetraPosition).toEqual({
      x: 0.5,
      y: 0.2,
      z: 0.9,
    });
    expect(xrScene.snapshot.nodeById[primaryInstId]!.xrPosition).toEqual({
      x: 0.5,
      y: 0.9,
      z: -0.2,
    });
    // Welded second instance in the same body also follows the body pose.
    expect(xrScene.snapshot.nodeById[weldedInstId]!.poseSource).toBe("live_run");

    // 2. Binary Frame update (matches client-adapter.md 3.3.1 wire format).
    const binBuf = encodeBinaryFrame({
      tick: 18,
      simTimeS: 0.036,
      poses: runStarted.bodies.map((_, idx) => ({
        position: { x: 1.0 + idx * 0.1, y: -0.4, z: 1.1 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      })),
    });
    xrScene.handleRawCorePayload(binBuf);
    expect(xrScene.snapshot.run.tick).toBe(18);
    expect(xrScene.snapshot.nodeById[primaryInstId]!.kinetraPosition.x).toBeCloseTo(1.0, 5);
    expect(xrScene.snapshot.nodeById[primaryInstId]!.xrPosition.y).toBeCloseTo(1.1, 5);
    expect(xrScene.snapshot.nodeById[primaryInstId]!.xrPosition.z).toBeCloseTo(0.4, 5);

    // 3. Run ended retains final pose; exiting XR preserves shared scene and run state.
    const ended: RunEnded = {
      type: "run_ended",
      run_id: "run-live-1",
      last_tick: 18,
      end: {
        reason: "completed",
        trajectory: {
          hash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
          platform: runStarted.platform,
        },
      },
      labels: [],
    };
    xrScene.handleServerMessage(ended);
    expect(xrScene.snapshot.run.active).toBe(false);
    expect(xrScene.snapshot.run.endedReason).toBe("completed");
    expect(xrScene.snapshot.physicsDuplicated).toBe(false);

    await manager.exit();
    expect(xrScene.snapshot.nodeById[primaryInstId]!.kinetraPosition.x).toBeCloseTo(1.0, 5);

    // Resetting run returns all nodes to Project build poses.
    xrScene.resetRunState();
    expect(xrScene.snapshot.nodeById[primaryInstId]!.poseSource).toBe("project");

    unsubPose();
    await manager.dispose();
    xrScene.dispose();
  });
});

describe("XR-01a XRSessionControls React UI", () => {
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

  it("enters and exits an emulated XR session via button clicks and reflects shared project revision", async () => {
    const xr = new EmulatedXRSystem({ supportedModes: ["immersive-vr"] });
    const sharedScene = new SharedSceneAdapter({
      projectId: "car-proj",
      initialProject: loadFourWheelCarProject(),
      initialRevision: 5,
    });
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: true, xr, userAgent: "Quest 3" },
    });

    await act(async () => {
      root.render(createElement(XRSessionControls, { manager }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const enterBtn = container.querySelector<HTMLButtonElement>('[data-testid="xr-enter-vr-button"]');
    expect(enterBtn).not.toBeNull();
    expect(enterBtn?.disabled).toBe(false);

    await act(async () => {
      enterBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
    });

    const controls = container.querySelector('[data-testid="xr-session-controls"]');
    expect(controls?.getAttribute("data-xr-phase")).toBe("active");
    expect(container.querySelector('[data-testid="xr-status-text"]')?.textContent).toContain("개정 5");

    const exitBtn = container.querySelector<HTMLButtonElement>('[data-testid="xr-exit-button"]');
    expect(exitBtn).not.toBeNull();

    await act(async () => {
      exitBtn?.click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(controls?.getAttribute("data-xr-phase")).toBe("idle");
    await manager.dispose();
  });

  it("displays graceful fallback notice when WebXR is unavailable", async () => {
    const sharedScene = new SharedSceneAdapter();
    const manager = new XRSessionManager({
      sharedScene,
      environment: { isSecureContext: true, xr: null },
    });

    await act(async () => {
      root.render(createElement(XRSessionControls, { manager }));
      await Promise.resolve();
      await Promise.resolve();
    });

    const notice = container.querySelector('[data-testid="xr-fallback-notice"]');
    expect(notice).not.toBeNull();
    expect(notice?.getAttribute("data-fallback-reason")).toBe("no_navigator_xr");
    const enterBtn = container.querySelector<HTMLButtonElement>('[data-testid="xr-enter-vr-button"]');
    expect(enterBtn?.disabled).toBe(true);

    await manager.dispose();
  });
});
