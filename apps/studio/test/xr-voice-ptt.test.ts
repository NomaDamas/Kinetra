import type {
  Instance,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Request,
  RunRequest,
  SnapPoint,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { IDENTITY_QUAT } from "../src/viewport/index.ts";
import { SharedSceneAdapter, type XRPoseTransform } from "../src/xr/index.ts";
import {
  buildXrVoiceCoreMessages,
  DEFAULT_XR_VOICE_PTT_CONFIG,
  detectVoiceLanguage,
  extractXRVoiceCommand,
  isXrVoiceOriginMessage,
  normalizeVoiceTranscript,
  XR_VOICE_DEFAULT_PROVENANCE,
  XR_VOICE_MAX_AUDIO_BYTES,
  XR_VOICE_NEEDS_REVIEW_TAG,
  XR_VOICE_RUN_HONESTY_LABEL,
  XRVoicePTTController,
  XRVoicePTTPanel,
  type XRVoiceAgentEnvelope,
  type XRVoiceAudioCapture,
  type XRVoiceAudioSample,
  type XRVoiceSTTClient,
  type XRVoiceTranscript,
} from "../src/xr/voice/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_SRC = { ref: "unit test xr-voice-ptt fixture" } as const;
const ID_PATTERN_RE = /^[a-z][a-z0-9_-]{0,63}$/;

function makeSnapPoint(id: string, x: number, y: number, z: number): SnapPoint {
  return {
    badge: "declared",
    source: TEST_SRC,
    id,
    kind: "mount",
    accepts: ["mount"],
    position: {
      x: { offset: x, terms: [] },
      y: { offset: y, terms: [] },
      z: { offset: z, terms: [] },
    },
    orientation: IDENTITY_QUAT,
  };
}

function makeSimplePart(id: string, name: string): PartDef {
  return {
    id,
    name,
    parameters: [],
    specs: [],
    snap_points: [makeSnapPoint("center", 0, 0, 0)],
    shape: {
      badge: "declared",
      source: TEST_SRC,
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
            size_x: { offset: 0.4, terms: [] },
            size_y: { offset: 0.4, terms: [] },
            size_z: { offset: 0.1, terms: [] },
          },
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  x: number,
  y: number,
  z: number,
  orientation: Quaternion = IDENTITY_QUAT,
): Instance {
  return {
    id,
    part,
    parameters: [],
    material: "al6061-t6",
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x, y, z },
      orientation,
    },
  };
}

function makeTestProject(): Project {
  return {
    design: {
      materials: [],
      parts: [makeSimplePart("plate", "플레이트"), makeSimplePart("wheel", "바퀴")],
      instances: [
        makeInstance("plate-1", "plate", 0, 0, 0.2),
        makeInstance("wheel-1", "wheel", 0.5, 0.25, 0.15),
        makeInstance("wheel-2", "wheel", -0.5, 0.25, 0.15),
      ],
      joints: [
        {
          id: "joint-plate-wheel-1",
          kind: "hinge",
          a: { instance: "plate-1", snap_point: "center" },
          b: { instance: "wheel-1", snap_point: "center" },
          axis: { badge: "declared", source: TEST_SRC, x: 0, y: 0, z: 1 },
          limits: null,
          break_threshold: null,
        },
      ],
      actuators: [],
      schedule: { entries: [] },
    },
    world: {
      planet: "earth",
      terrain_props: [],
    },
    assumptions: { assumptions: [] },
  };
}

function makeAudioSample(durationS = 1.4, byteLength = 2048): XRVoiceAudioSample {
  return {
    bytes: new Uint8Array(byteLength).fill(0x2a),
    mimeType: "audio/webm",
    durationS,
    sampleRateHz: 16000,
  };
}

function makeTranscript(text: string, durationS = 1.4, language = "ko"): XRVoiceTranscript {
  return {
    text,
    language,
    durationS,
    model: "Systran/faster-whisper-small@536b0662742c02347bc0e980a01041f333bce120",
  };
}

function makeViewerPose(x = 0, y = 1.55, z = 0): XRPoseTransform {
  return {
    position: { x, y, z },
    orientation: { x: 0, y: 0, z: 0, w: 1 },
  };
}

describe("XR-04a voice command extraction (parser)", () => {
  const project = makeTestProject();

  it("normalizes transcripts and detects Korean, English, mixed, and unknown scripts", () => {
    expect(normalizeVoiceTranscript("  화성으로\t\n 행성   바꿔 줘  ")).toBe("화성으로 행성 바꿔 줘");
    expect(detectVoiceLanguage("화성으로 바꿔 줘")).toBe("ko");
    expect(detectVoiceLanguage("switch planet to mars")).toBe("en");
    expect(detectVoiceLanguage("plate-1 오른쪽으로 0.5m 이동")).toBe("mixed");
    expect(detectVoiceLanguage("12345")).toBe("unknown");
  });

  it("extracts Korean and English commands cleanly with needsConfirmation=true", () => {
    const addCmd = extractXRVoiceCommand("알루미늄 바퀴 하나 추가해 줘", { project });
    expect(addCmd.status).toBe("parsed");
    expect(addCmd.action).toBe("add");
    expect(addCmd.tool).toBe("add_part");
    expect(addCmd.arguments.part).toBe("wheel");
    expect(addCmd.arguments.material).toBe("al6061-t6");
    expect(addCmd.needsConfirmation).toBe(true);
    expect(addCmd.requiresDoubleConfirm).toBe(false);

    const moveCmd = extractXRVoiceCommand("plate-1 오른쪽으로 50cm 이동해 줘", { project });
    expect(moveCmd.status).toBe("parsed");
    expect(moveCmd.action).toBe("move");
    expect(moveCmd.arguments.instance).toBe("plate-1");
    expect(moveCmd.arguments.mode).toBe("relative");
    expect(moveCmd.arguments.delta).toEqual({ x: 0.5, y: 0, z: 0 });

    const rotateCmd = extractXRVoiceCommand("rotate plate-1 clockwise 90 deg around z axis", {
      project,
    });
    expect(rotateCmd.status).toBe("parsed");
    expect(rotateCmd.action).toBe("rotate");
    expect(rotateCmd.arguments.axis).toBe("z");
    expect(rotateCmd.arguments.angle_deg).toBe(-90);

    const planetCmd = extractXRVoiceCommand("화성으로 행성 바꿔 줘", { project });
    expect(planetCmd.status).toBe("parsed");
    expect(planetCmd.action).toBe("planet_switch");
    expect(planetCmd.arguments.planet).toBe("mars");

    const dupCmd = extractXRVoiceCommand("선택한 부품 앞쪽으로 0.3m 2개 복제해 줘", {
      project,
      selectedInstanceId: "plate-1",
    });
    expect(dupCmd.status).toBe("parsed");
    expect(dupCmd.action).toBe("duplicate");
    expect(dupCmd.arguments.instance).toBe("plate-1");
    expect(dupCmd.arguments.count).toBe(2);
    expect(dupCmd.arguments.offset).toEqual({ x: 0, y: 0.3, z: 0 });

    const runCmd = extractXRVoiceCommand("3초 동안 시뮬레이션 실행해 줘", { project });
    expect(runCmd.status).toBe("parsed");
    expect(runCmd.action).toBe("run");
    expect(runCmd.tool).toBe("request_run");
    expect(runCmd.arguments.mode).toBe("preview");
    expect(runCmd.arguments.duration_s).toBe(3);
    expect(runCmd.arguments.label).toBe(XR_VOICE_RUN_HONESTY_LABEL);

    const verdictCmd = extractXRVoiceCommand("달에서 판정 요청해 줘", { project });
    expect(verdictCmd.status).toBe("parsed");
    expect(verdictCmd.action).toBe("run");
    expect(verdictCmd.tool).toBe("request_verdict");
    expect(verdictCmd.arguments.mode).toBe("verdict");
    expect(verdictCmd.arguments.planet).toBe("moon");

    const undoCmd = extractXRVoiceCommand("되돌려 줘", { project });
    expect(undoCmd.status).toBe("parsed");
    expect(undoCmd.action).toBe("undo");

    const redoCmd = extractXRVoiceCommand("redo", { project });
    expect(redoCmd.status).toBe("parsed");
    expect(redoCmd.action).toBe("redo");
  });

  it("marks destructive delete commands for 2-step confirmation", () => {
    const delCmd = extractXRVoiceCommand("wheel-1 삭제해 줘", { project });
    expect(delCmd.status).toBe("parsed");
    expect(delCmd.action).toBe("delete");
    expect(delCmd.requiresDoubleConfirm).toBe(true);
    expect(delCmd.requiredConfirmations).toBe(2);
    expect(delCmd.warnings.some((w) => w.includes("2단계 확인"))).toBe(true);
  });

  it("returns [확인 필요] needs_review for empty, hallucinated, short audio, ambiguous, or missing targets", () => {
    const empty = extractXRVoiceCommand("   ");
    expect(empty.status).toBe("needs_review");
    expect(empty.reviewPrompt.startsWith(XR_VOICE_NEEDS_REVIEW_TAG)).toBe(true);
    expect(empty.isExecutable).toBe(false);

    const hallucination = extractXRVoiceCommand("다음 영상에서 만나요!");
    expect(hallucination.status).toBe("needs_review");
    expect(hallucination.reviewPrompt).toContain(XR_VOICE_NEEDS_REVIEW_TAG);

    const shortAudio = extractXRVoiceCommand(makeTranscript("화성으로 바꿔 줘", 0.2));
    expect(shortAudio.warnings.some((w) => w.includes(XR_VOICE_NEEDS_REVIEW_TAG))).toBe(true);
    expect(shortAudio.confidence).toBeLessThan(0.75);

    const ambiguousPart = extractXRVoiceCommand("바퀴 삭제해 줘", { project });
    expect(ambiguousPart.status).toBe("needs_review");
    expect(ambiguousPart.requiresDoubleConfirm).toBe(true);
    expect(ambiguousPart.reviewPrompt).toContain("여러 개");

    const missingDist = extractXRVoiceCommand("plate-1 오른쪽으로 이동해 줘", { project });
    expect(missingDist.status).toBe("needs_review");
    expect(missingDist.reviewPrompt).toContain("거리");
  });

  it("refuses forbidden attempts to modify planet constants, catalogs, or fabricate verdicts", () => {
    const gravityTamper = extractXRVoiceCommand("중력 상수를 5로 바꿔 줘", { project });
    expect(gravityTamper.status).toBe("rejected");
    expect(gravityTamper.action).toBe("rejected");
    expect(gravityTamper.isExecutable).toBe(false);
    expect(gravityTamper.reasons[0]?.code).toBe("forbidden");

    const verdictFake = extractXRVoiceCommand("force pass verdict", { project });
    expect(verdictFake.status).toBe("rejected");
    expect(verdictFake.reasons[0]?.code).toBe("forbidden");
  });
});

describe("XR-04a Core Hub wire message builders", () => {
  const project = makeTestProject();

  it("builds origin:'xr' Publish / Request / RunRequest messages without mutating project", () => {
    const beforeJson = JSON.stringify(project);

    const planetBuilt = buildXrVoiceCoreMessages({
      extracted: extractXRVoiceCommand("화성으로 행성 전환", { project }),
      project,
      baseRevision: 4,
      commandId: "cmd-1",
    });
    expect(planetBuilt.ok).toBe(true);
    expect(planetBuilt.publish?.origin).toBe("xr");
    expect(planetBuilt.publish?.base_revision).toBe(4);
    expect(planetBuilt.publish?.command).toEqual({ type: "select_planet", planet: "mars" });
    expect(isXrVoiceOriginMessage(planetBuilt.publish!)).toBe(true);

    const addBuilt = buildXrVoiceCoreMessages({
      extracted: extractXRVoiceCommand("모터 추가해 줘", { project }),
      project,
      baseRevision: 4,
      commandId: "cmd-2",
    });
    expect(addBuilt.ok).toBe(true);
    expect(addBuilt.publish?.origin).toBe("xr");
    expect(addBuilt.publish?.command.type).toBe("add_instance");
    if (addBuilt.publish?.command.type === "add_instance") {
      expect(ID_PATTERN_RE.test(addBuilt.publish.command.instance.id)).toBe(true);
      expect(addBuilt.publish.command.instance.pose.badge).toBe("declared");
      expect(addBuilt.publish.command.instance.pose.source.ref.length).toBeGreaterThan(0);
    }

    const delBuilt = buildXrVoiceCoreMessages({
      extracted: extractXRVoiceCommand("wheel-1 삭제해 줘", { project }),
      project,
      baseRevision: 4,
      commandId: "cmd-3",
    });
    expect(delBuilt.ok).toBe(true);
    expect(delBuilt.publish?.origin).toBe("xr");
    // Deletes dangling joint + instance atomically in one batch
    expect(delBuilt.publish?.command.type).toBe("batch");

    const undoBuilt = buildXrVoiceCoreMessages({
      extracted: extractXRVoiceCommand("undo", { project }),
      project,
      baseRevision: 4,
      commandId: "cmd-4",
    });
    expect(undoBuilt.ok).toBe(true);
    expect(undoBuilt.request).toEqual({ type: "request", id: "cmd-4", action: "undo", origin: "xr" });

    const runBuilt = buildXrVoiceCoreMessages({
      extracted: extractXRVoiceCommand("5초 시뮬 실행", { project }),
      project,
      baseRevision: 4,
      commandId: "cmd-5",
    });
    expect(runBuilt.ok).toBe(true);
    expect(runBuilt.runRequest).toEqual({
      type: "run",
      id: "cmd-5",
      duration_s: 5,
      seed: 0,
      speed: 1,
    });
    expect(runBuilt.runLabel).toBe(XR_VOICE_RUN_HONESTY_LABEL);

    // D1 immutability guarantee
    expect(JSON.stringify(project)).toBe(beforeJson);
  });
});

describe("XRVoicePTTController lifecycle, STT ingestion, confirmation gate & Core Hub publish", () => {
  it("enforces strict push-to-talk (never always-listening) with hand pinch hysteresis", async () => {
    const project = makeTestProject();
    let captureStarted = 0;
    let captureStopped = 0;
    let sttCalls = 0;

    const audioCapture: XRVoiceAudioCapture = {
      start() {
        captureStarted += 1;
      },
      stop() {
        captureStopped += 1;
        return makeAudioSample(1.5, 4096);
      },
    };
    const sttClient: XRVoiceSTTClient = {
      transcribe() {
        sttCalls += 1;
        return makeTranscript("화성으로 행성 바꿔 줘", 1.5);
      },
    };

    const published: Publish[] = [];
    const envelopes: XRVoiceAgentEnvelope[] = [];
    const sharedScene = new SharedSceneAdapter({ initialProject: project, initialRevision: 3 });

    const controller = new XRVoicePTTController({
      audioCapture,
      sttClient,
      sharedScene,
      onPublish: (msg) => published.push(msg),
      onAgentDispatch: (env) => {
        envelopes.push(env);
      },
    });

    expect(DEFAULT_XR_VOICE_PTT_CONFIG.alwaysListeningAllowed).toBe(false);
    expect(XR_VOICE_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(controller.currentState.alwaysListeningAllowed).toBe(false);
    expect(controller.currentState.phase).toBe("idle");

    // Non-PTT hand (right) ignored when pttHand is left
    await controller.stepHandPinch(
      { hand: "right", pinchStrength: 0.95 },
      { timeMs: 1050, viewerPoseYUp: makeViewerPose() },
    );
    expect(controller.currentState.phase).toBe("idle");
    expect(captureStarted).toBe(0);

    // Engage left hand pinch via thumb/index distance <= 0.025 m
    await controller.stepHandPinch(
      {
        hand: "left",
        thumbTipPositionYUp: [0, 1.2, -0.4],
        indexTipPositionYUp: [0.015, 1.2, -0.4],
      },
      { timeMs: 1100, viewerPoseYUp: makeViewerPose(0, 1.55, 0) },
    );
    expect(controller.currentState.phase).toBe("recording");
    expect(controller.currentState.recording.active).toBe(true);
    expect(controller.currentState.recording.inputSource).toBe("hand-pinch");
    expect(captureStarted).toBe(1);

    // Mid-hysteresis distance (0.032 m between 0.025 and 0.04) keeps recording active
    await controller.stepHandPinch(
      {
        hand: "left",
        thumbTipPositionYUp: [0, 1.2, -0.4],
        indexTipPositionYUp: [0.032, 1.2, -0.4],
      },
      { timeMs: 1600, viewerPoseYUp: makeViewerPose(0, 1.55, 0) },
    );
    expect(controller.currentState.recording.active).toBe(true);
    expect(controller.currentState.recording.elapsedMs).toBe(500);

    // Release pinch (> 0.04 m) -> stops recording -> sends to STT -> displays spatial confirmation
    await controller.stepHandPinch(
      {
        hand: "left",
        thumbTipPositionYUp: [0, 1.2, -0.4],
        indexTipPositionYUp: [0.06, 1.2, -0.4],
      },
      { timeMs: 2600, viewerPoseYUp: makeViewerPose(0, 1.55, 0) },
    );

    expect(captureStopped).toBe(1);
    expect(sttCalls).toBe(1);
    expect(controller.currentState.phase).toBe("awaiting_confirmation");
    expect(controller.currentState.spatialPanel.visible).toBe(true);
    // Spatial panel anchored 0.85m forward (-Z in WebXR +Y-up) and -0.1m below eye level
    expect(controller.currentState.spatialPanel.poseYUp?.position).toEqual({ x: 0, y: 1.45, z: -0.85 });
    expect(controller.currentState.confirmation?.displayTranscript).toBe("화성으로 행성 바꿔 줘");
    // Nothing published BEFORE explicit user confirmation (I6)
    expect(published).toHaveLength(0);
    expect(envelopes).toHaveLength(0);

    // User explicitly confirms
    const dispatch = await controller.confirm({ timeMs: 3000 });
    expect(dispatch?.ok).toBe(true);
    expect(controller.currentState.phase).toBe("dispatched");
    expect(controller.currentState.spatialPanel.visible).toBe(false);
    expect(published).toHaveLength(1);
    expect(published[0]?.origin).toBe("xr");
    expect(published[0]?.base_revision).toBe(3);
    expect(published[0]?.command).toEqual({ type: "select_planet", planet: "mars" });
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.origin).toBe("xr");
    expect(envelopes[0]?.inputChannel).toBe("voice");
    expect(envelopes[0]?.confirmedTranscript).toBe("화성으로 행성 바꿔 줘");
    expect(controller.currentState.emittedPublishCount).toBe(1);
    expect(controller.currentState.emittedAgentDispatchCount).toBe(1);
  });

  it("supports controller button PTT and OpenXR voice_push_to_talk hold/release", async () => {
    const project = makeTestProject();
    const audioCapture: XRVoiceAudioCapture = {
      start() {},
      stop: () => makeAudioSample(1.1),
    };
    const sttClient: XRVoiceSTTClient = {
      transcribe: () => makeTranscript("plate-1 위로 0.2m 이동해 줘", 1.1),
    };
    const published: Publish[] = [];
    const controller = new XRVoicePTTController({
      audioCapture,
      sttClient,
      getProjectContext: () => ({ project, baseRevision: 7 }),
      onPublish: (msg) => published.push(msg),
    });

    // Controller button press -> release
    await controller.stepControllerButton(
      { hand: "left", buttons: { "thumbstick-press": true } },
      { timeMs: 100 },
    );
    expect(controller.currentState.recording.active).toBe(true);
    expect(controller.currentState.recording.inputSource).toBe("controller-button");

    await controller.stepControllerButton(
      { hand: "left", buttons: { "thumbstick-press": false } },
      { timeMs: 1200 },
    );
    expect(controller.currentState.phase).toBe("awaiting_confirmation");
    await controller.confirm({ timeMs: 1500 });
    expect(published).toHaveLength(1);
    expect(published[0]?.origin).toBe("xr");
    expect(published[0]?.command.type).toBe("move_instance");
    if (published[0]?.command.type === "move_instance") {
      expect(published[0].command.pose.position).toEqual({ x: 0, y: 0, z: 0.4 });
    }

    // OpenXR voice_push_to_talk boolean hold -> release
    await controller.stepOpenXRPTT(true, { timeMs: 2000 });
    expect(controller.currentState.recording.active).toBe(true);
    expect(controller.currentState.recording.inputSource).toBe("openxr-action");

    await controller.stepOpenXRPTT(false, { timeMs: 3000 });
    expect(controller.currentState.phase).toBe("awaiting_confirmation");
  });

  it("requires 2 explicit confirmations for destructive delete and resets count on transcript edit", async () => {
    const project = makeTestProject();
    const published: Publish[] = [];
    const controller = new XRVoicePTTController({
      getProjectContext: () => ({ project, baseRevision: 2 }),
      onPublish: (msg) => published.push(msg),
    });

    controller.ingestTranscript(makeTranscript("wheel-1 삭제해 줘", 1.2), { timeMs: 1050 });
    expect(controller.currentState.phase).toBe("awaiting_confirmation");
    expect(controller.currentState.confirmation?.requiredConfirmations).toBe(2);
    expect(controller.currentState.confirmation?.remainingConfirmations).toBe(2);

    // 1st confirmation -> advances to awaiting_second_confirmation, emits nothing
    const first = await controller.confirm({ timeMs: 1200 });
    expect(first).toBeNull();
    expect(controller.currentState.phase).toBe("awaiting_second_confirmation");
    expect(controller.currentState.confirmation?.confirmations).toBe(1);
    expect(controller.currentState.confirmation?.remainingConfirmations).toBe(1);
    expect(published).toHaveLength(0);

    // Editing transcript resets confirmation count to 0
    controller.editTranscript("wheel-2 삭제해 줘", { timeMs: 1300 });
    expect(controller.currentState.phase).toBe("awaiting_confirmation");
    expect(controller.currentState.confirmation?.confirmations).toBe(0);
    expect(controller.currentState.confirmation?.edited).toBe(true);

    // 1st + 2nd confirmation now dispatches wheel-2 delete with origin: "xr"
    await controller.confirm({ timeMs: 1400 });
    expect(controller.currentState.phase).toBe("awaiting_second_confirmation");
    const second = await controller.confirm({ timeMs: 1500 });
    expect(second?.ok).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0]?.origin).toBe("xr");
  });

  it("validates audio limits, handles mid-STT cancellation safely, and expires stale confirmations", async () => {
    const sttGate: { resolve: ((t: XRVoiceTranscript) => void) | null } = { resolve: null };
    const sttClient: XRVoiceSTTClient = {
      transcribe: () =>
        new Promise<XRVoiceTranscript>((resolve) => {
          sttGate.resolve = resolve;
        }),
    };
    const controller = new XRVoicePTTController({ sttClient });

    // Empty audio rejected
    await controller.ingestAudioSample(makeAudioSample(1.0, 0));
    expect(controller.currentState.phase).toBe("error");
    expect(controller.currentState.lastError).toContain("비어");

    // Over-size audio rejected
    await controller.ingestAudioSample({
      bytes: new Uint8Array(XR_VOICE_MAX_AUDIO_BYTES + 1),
      mimeType: "audio/webm",
      durationS: 1.0,
    });
    expect(controller.currentState.phase).toBe("error");
    expect(controller.currentState.lastError).toContain("초과");

    // Over-duration audio rejected
    await controller.ingestAudioSample(makeAudioSample(120, 1024));
    expect(controller.currentState.phase).toBe("error");

    // Cancel while STT is in flight -> late STT resolution must NOT revive confirmation panel
    const pendingStt = controller.ingestAudioSample(makeAudioSample(1.2, 512), { timeMs: 5000 });
    expect(controller.currentState.phase).toBe("transcribing");
    controller.cancel();
    expect(controller.currentState.phase).toBe("cancelled");
    sttGate.resolve?.(makeTranscript("화성으로 행성 바꿔 줘", 1.2));
    await pendingStt;
    expect(controller.currentState.phase).toBe("cancelled");
    expect(controller.currentState.confirmation).toBeNull();

    // Confirmation timeout auto-cancels
    controller.ingestTranscript(makeTranscript("화성으로 행성 바꿔 줘", 1.2), { timeMs: 10_000 });
    expect(controller.currentState.phase).toBe("awaiting_confirmation");
    await controller.tick(10_000 + DEFAULT_XR_VOICE_PTT_CONFIG.confirmationTimeoutMs + 1);
    expect(controller.currentState.phase).toBe("cancelled");
    expect(controller.currentState.confirmation).toBeNull();
  });

  it("blocks direct confirm on needs_review/rejected and allows explicit confirmAsAgentPrompt only for non-forbidden utterances", async () => {
    const project = makeTestProject();
    const envelopes: XRVoiceAgentEnvelope[] = [];
    const requests: Request[] = [];
    const runRequests: RunRequest[] = [];

    const controller = new XRVoicePTTController({
      getProjectContext: () => ({ project, baseRevision: 1, selectedInstanceId: "plate-1" }),
      onRequest: (req) => requests.push(req),
      onRunRequest: (run) => runRequests.push(run),
      onAgentDispatch: (env) => {
        envelopes.push(env);
      },
    });

    // Forbidden request cannot be confirmed directly OR via agent prompt
    controller.ingestTranscript("중력 값을 1로 수정해 줘", { timeMs: 1050 });
    expect(controller.currentState.phase).toBe("rejected");
    expect(controller.currentState.confirmation?.canConfirm).toBe(false);
    expect(controller.currentState.confirmation?.canConfirmAsAgentPrompt).toBe(false);
    expect(await controller.confirm({ timeMs: 1100 })).toBeNull();
    expect(await controller.confirmAsAgentPrompt({ timeMs: 1100 })).toBeNull();
    expect(envelopes).toHaveLength(0);

    // Free-form non-forbidden utterance ("이것을 더 가볍게 만들어 줘") stages as needs_review
    // and can be explicitly confirmed as an agent prompt carrying selectedInstanceId
    controller.ingestTranscript("이것을 더 가볍게 만들어 줘", { timeMs: 2000 });
    expect(controller.currentState.phase).toBe("needs_review");
    expect(controller.currentState.confirmation?.canConfirm).toBe(false);
    expect(controller.currentState.confirmation?.canConfirmAsAgentPrompt).toBe(true);
    const res = await controller.confirmAsAgentPrompt({ timeMs: 2200 });
    expect(res?.ok).toBe(true);
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0]?.extractedCommand.action).toBe("agent_prompt");
    expect(envelopes[0]?.selectedInstanceId).toBe("plate-1");

    // Undo and preview run emit Request and RunRequest
    controller.ingestTranscript("되돌려 줘", { timeMs: 3000 });
    await controller.confirm({ timeMs: 3100 });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.origin).toBe("xr");
    expect(requests[0]?.action).toBe("undo");

    controller.ingestTranscript("4초 시뮬레이션 돌려 봐", { timeMs: 4000 });
    await controller.confirm({ timeMs: 4100 });
    expect(runRequests).toHaveLength(1);
    expect(runRequests[0]?.duration_s).toBe(4);
  });
});

describe("XRVoicePTTPanel React spatial confirmation UI", () => {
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

  it("renders PTT button, shows recognized transcript in space, allows edit & confirmation, and publishes origin:'xr'", async () => {
    const project = makeTestProject();
    const published: Publish[] = [];
    let clock = 5000;

    const controller = new XRVoicePTTController({
      audioCapture: {
        start() {},
        stop: () => makeAudioSample(1.3),
      },
      sttClient: {
        transcribe: () => makeTranscript("바퀴 추가해 줘", 1.3),
      },
      getProjectContext: () => ({ project, baseRevision: 9 }),
      onPublish: (msg) => published.push(msg),
    });

    await act(async () => {
      root.render(createElement(XRVoicePTTPanel, { controller, nowMs: () => clock }));
    });

    const panel = container.querySelector('[data-testid="xr-voice-ptt-panel"]');
    expect(panel?.getAttribute("data-always-listening")).toBe("false");
    expect(panel?.getAttribute("data-voice-phase")).toBe("idle");

    const pttBtn = container.querySelector('[data-testid="xr-voice-ptt-btn"]') as HTMLButtonElement;
    expect(pttBtn).toBeTruthy();

    // Hold PTT -> recording
    await act(async () => {
      pttBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(panel?.getAttribute("data-recording")).toBe("true");
    expect(panel?.getAttribute("data-voice-phase")).toBe("recording");

    // Release PTT -> STT -> confirmation card shown
    clock = 6300;
    await act(async () => {
      pttBtn.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
    });
    expect(panel?.getAttribute("data-voice-phase")).toBe("awaiting_confirmation");

    const transcriptInput = container.querySelector(
      '[data-testid="xr-voice-transcript-input"]',
    ) as HTMLInputElement;
    expect(transcriptInput.value).toBe("바퀴 추가해 줘");
    expect(published).toHaveLength(0);

    // Click confirm -> publishes origin:"xr" add_instance
    clock = 6800;
    const confirmBtn = container.querySelector(
      '[data-testid="xr-voice-confirm-btn"]',
    ) as HTMLButtonElement;
    await act(async () => {
      confirmBtn.click();
    });

    expect(published).toHaveLength(1);
    expect(published[0]?.origin).toBe("xr");
    expect(published[0]?.command.type).toBe("add_instance");
    expect(panel?.getAttribute("data-voice-phase")).toBe("dispatched");
  });
});
