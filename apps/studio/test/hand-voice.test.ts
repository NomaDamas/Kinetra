import type {
  Instance,
  PartDef,
  Project,
  Publish,
  Request,
  RunRequest,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { auditAgentBarText } from "../src/agent/controller.ts";
import {
  buildConversationalVoiceMessages,
  classifyMediaPipeHandGesture,
  CONVERSATIONAL_VOICE_WIRE_ORIGIN,
  ConversationalVoiceTurnManager,
  DEFAULT_CONVERSATIONAL_VOICE_CONFIG,
  DEFAULT_HAND_GESTURE_CONFIG,
  HAND_INPUT_ORIGIN,
  HAND_VOICE_DEFAULT_PROVENANCE,
  HAND_VOICE_EXPLANATION_LABEL,
  HAND_VOICE_NEEDS_REVIEW_TAG,
  HAND_VOICE_RUN_HONESTY_LABEL,
  HAND_VOICE_VERDICT_NOTICE,
  HAND_WIRE_ORIGIN,
  MEDIAPIPE_HAND_LANDMARK_COUNT,
  MediaPipeHandInputMapper,
  sanitizeConversationalVoiceCopy,
  type CameraPermissionProvider,
  type HandStudioCommandEnvelope,
  type MediaPipeHandFrame,
  type MediaPipeLandmark,
} from "../src/input/hand-voice.ts";
import {
  createDefaultCamera,
  IDENTITY_QUAT,
  projectWorldToScreen,
  type ViewportSize,
} from "../src/viewport/index.ts";

const TEST_SRC = { ref: "unit test m07-hand-voice fixture" } as const;
const VIEWPORT: ViewportSize = { width: 800, height: 600 };

function makeBoxPart(id: string, name: string, halfSizeM = 0.25): PartDef {
  return {
    id,
    name,
    parameters: [],
    specs: [],
    snap_points: [],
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
            size_x: { offset: halfSizeM * 2, terms: [] },
            size_y: { offset: halfSizeM * 2, terms: [] },
            size_z: { offset: halfSizeM * 2, terms: [] },
          },
        },
      ],
    },
  };
}

function makeInstance(id: string, part: string, x = 0, y = 0, z = 0.25): Instance {
  return {
    id,
    part,
    parameters: [],
    material: null,
    pose: {
      badge: "declared",
      source: TEST_SRC,
      position: { x, y, z },
      orientation: IDENTITY_QUAT,
    },
  };
}

function makeProject(): Project {
  const plate = makeBoxPart("plate", "Plate", 0.35);
  const wheel = makeBoxPart("wheel", "Wheel", 0.2);
  return {
    schema_version: 1,
    id: "m07-test-project",
    name: "M07 Hand Voice Test",
    design: {
      parts: [plate, wheel],
      materials: [],
      instances: [
        makeInstance("plate-1", "plate", 0, 0, 0.3),
        makeInstance("wheel-1", "wheel", 1.2, 0, 0.2),
      ],
      joints: [],
      actuators: [],
    },
    control: { entries: [] },
    assumptions: [],
    environment: { planet: "earth", terrain: { kind: "flat", props: [] } },
  } as unknown as Project;
}

/**
 * Construct a synthetic 21-point MediaPipe hand landmark skeleton centered at `(cx, cy)`
 * (in normalized raw image coords, before `mirrorX`) with configurable gesture pose and wrist roll.
 */
function makeHandFrame(options: {
  readonly pose: "open" | "pinch" | "grab" | "point" | "two_finger_twist";
  readonly cx?: number;
  readonly cy?: number;
  readonly rollRad?: number;
  readonly score?: number;
  readonly timestampMs?: number;
}): MediaPipeHandFrame {
  const cx = options.cx ?? 0.5;
  const cy = options.cy ?? 0.5;
  const roll = options.rollRad ?? 0;
  const cosR = Math.cos(roll);
  const sinR = Math.sin(roll);

  // Rotate local offset (dx, dy) around hand center by roll.
  const pt = (dx: number, dy: number, dz = 0): MediaPipeLandmark => ({
    x: cx + dx * cosR - dy * sinR,
    y: cy + dx * sinR + dy * cosR,
    z: dz,
  });

  // Base wrist & MCPs: palm width ~ 0.12 (index MCP at -0.06, pinky MCP at +0.06).
  // Wrist is below palm center (+0.10 in image Y).
  const wrist = pt(0, 0.1);
  const thumbCmc = pt(-0.04, 0.07);
  const thumbMcp = pt(-0.07, 0.03);
  const indexMcp = pt(-0.06, 0.0);
  const middleMcp = pt(-0.02, -0.01);
  const ringMcp = pt(0.02, 0.0);
  const pinkyMcp = pt(0.06, 0.01);

  // Finger tip helper: extendRatio ~ 2.0 when extended, ~ 0.85 when curled.
  const makeFinger = (
    mcp: [number, number],
    extended: boolean,
  ): [MediaPipeLandmark, MediaPipeLandmark, MediaPipeLandmark] => {
    const scale = extended ? 1.0 : 0.05;
    const pip = pt(mcp[0], mcp[1] - 0.05 * scale);
    const dip = pt(mcp[0], mcp[1] - 0.09 * scale);
    const tip = extended
      ? pt(mcp[0], mcp[1] - 0.13)
      : pt(mcp[0] * 0.7, mcp[1] + 0.03);
    return [pip, dip, tip];
  };

  let thumbIp = pt(-0.09, -0.01);
  let thumbTip = pt(-0.11, -0.05);
  let indexF = makeFinger([-0.06, 0.0], true);
  let middleF = makeFinger([-0.02, -0.01], true);
  let ringF = makeFinger([0.02, 0.0], true);
  let pinkyF = makeFinger([0.06, 0.01], true);

  if (options.pose === "pinch") {
    // Bring thumb tip and index tip together at (cx, cy).
    thumbIp = pt(-0.03, 0.01);
    thumbTip = pt(-0.005, 0.0);
    indexF = [pt(-0.04, -0.03), pt(-0.02, -0.015), pt(0.005, 0.0)];
    middleF = makeFinger([-0.02, -0.01], true);
    ringF = makeFinger([0.02, 0.0], true);
    pinkyF = makeFinger([0.06, 0.01], true);
  } else if (options.pose === "grab") {
    // Closed fist with thumb tucked away from index tip (so pinchRatio > pinchEngageRatio).
    thumbIp = pt(-0.05, 0.06);
    thumbTip = pt(-0.01, 0.08);
    indexF = makeFinger([-0.06, 0.0], false);
    middleF = makeFinger([-0.02, -0.01], false);
    ringF = makeFinger([0.02, 0.0], false);
    pinkyF = makeFinger([0.06, 0.01], false);
  } else if (options.pose === "point") {
    // Index extended squarely to (cx, cy); wrist below at +0.18; thumb tucked down; middle/ring/pinky curled near wrist.
    thumbIp = pt(-0.06, 0.13);
    thumbTip = pt(-0.04, 0.12);
    indexF = [pt(-0.02, 0.06), pt(-0.01, 0.03), pt(0, 0)];
    middleF = [pt(-0.02, 0.1), pt(-0.02, 0.12), pt(-0.01, 0.13)];
    ringF = [pt(0.02, 0.11), pt(0.02, 0.13), pt(0.02, 0.14)];
    pinkyF = [pt(0.05, 0.12), pt(0.05, 0.14), pt(0.04, 0.15)];
  } else if (options.pose === "two_finger_twist") {
    thumbIp = pt(-0.05, 0.04);
    thumbTip = pt(-0.03, 0.05);
    indexF = makeFinger([-0.06, 0.0], true);
    middleF = makeFinger([-0.02, -0.01], true);
    ringF = makeFinger([0.02, 0.0], false);
    pinkyF = makeFinger([0.06, 0.01], false);
  }

  const landmarks: MediaPipeLandmark[] = [
    options.pose === "point" ? pt(0, 0.18) : wrist,
    thumbCmc,
    thumbMcp,
    thumbIp,
    thumbTip,
    options.pose === "point" ? pt(-0.03, 0.1) : indexMcp,
    indexF[0],
    indexF[1],
    indexF[2],
    options.pose === "point" ? pt(-0.01, 0.1) : middleMcp,
    middleF[0],
    middleF[1],
    middleF[2],
    options.pose === "point" ? pt(0.02, 0.1) : ringMcp,
    ringF[0],
    ringF[1],
    ringF[2],
    options.pose === "point" ? pt(0.05, 0.11) : pinkyMcp,
    pinkyF[0],
    pinkyF[1],
    pinkyF[2],
  ];

  expect(landmarks).toHaveLength(MEDIAPIPE_HAND_LANDMARK_COUNT);

  return {
    landmarks,
    handedness: "right",
    score: options.score ?? 0.92,
    timestampMs: options.timestampMs ?? 1000,
  };
}

function makeCameraProvider(mode: "grant" | "deny" | "unsupported" | "throw"): {
  readonly provider: CameraPermissionProvider;
  readonly stoppedCount: () => number;
} {
  let stopped = 0;
  const provider: CameraPermissionProvider = {
    isSupported: () => mode !== "unsupported",
    requestCameraStream: async () => {
      if (mode === "throw") {
        throw new Error("NotAllowedError: webcam blocked");
      }
      if (mode === "deny") {
        return { granted: false, reason: "사용자가 카메라 접근을 거부했습니다." };
      }
      return {
        granted: true,
        stop: () => {
          stopped += 1;
        },
      };
    },
  };
  return { provider, stoppedCount: () => stopped };
}

describe("M-07 MediaPipe hand-landmark gesture classification", () => {
  it("classifies pinch, grab, rotate, point, and neutral open-palm frames deterministically", () => {
    const pinch = classifyMediaPipeHandGesture(makeHandFrame({ pose: "pinch" }));
    expect(pinch.valid).toBe(true);
    expect(pinch.gesture).toBe("pinch");

    const grab = classifyMediaPipeHandGesture(makeHandFrame({ pose: "grab" }));
    expect(grab.valid).toBe(true);
    expect(grab.gesture).toBe("grab");

    const point = classifyMediaPipeHandGesture(makeHandFrame({ pose: "point" }));
    expect(point.valid).toBe(true);
    expect(point.gesture).toBe("point");

    const rotate = classifyMediaPipeHandGesture(
      makeHandFrame({ pose: "two_finger_twist", rollRad: 0.45 }),
      { referenceWristRollRad: 0 },
    );
    expect(rotate.valid).toBe(true);
    expect(rotate.gesture).toBe("rotate");

    const open = classifyMediaPipeHandGesture(makeHandFrame({ pose: "open" }));
    expect(open.valid).toBe(true);
    expect(open.gesture).toBe("none");
  });

  it("rejects low-confidence, incomplete, or NaN landmark frames safely", () => {
    const lowScore = classifyMediaPipeHandGesture(
      makeHandFrame({ pose: "pinch", score: 0.2 }),
    );
    expect(lowScore.valid).toBe(false);
    expect(lowScore.gesture).toBe("none");

    const shortFrame: MediaPipeHandFrame = {
      landmarks: [{ x: 0.5, y: 0.5, z: 0 }],
      score: 0.95,
      timestampMs: 10,
    };
    expect(classifyMediaPipeHandGesture(shortFrame).valid).toBe(false);

    const nanFrame = makeHandFrame({ pose: "grab" });
    const corrupted: MediaPipeHandFrame = {
      ...nanFrame,
      landmarks: nanFrame.landmarks.map((lm, i) =>
        i === 8 ? { x: Number.NaN, y: lm.y, z: lm.z } : lm,
      ),
    };
    expect(classifyMediaPipeHandGesture(corrupted).valid).toBe(false);
  });
});

describe("M-07 camera permission opt-in & mouse/keyboard fallback", () => {
  it("starts opted-out in mouse_keyboard fallback and ignores frames until explicit opt-in", async () => {
    const project = makeProject();
    const camera = createDefaultCamera();
    const { provider } = makeCameraProvider("grant");
    const mapper = new MediaPipeHandInputMapper({ permissionProvider: provider });

    expect(mapper.getCameraState().optedIn).toBe(false);
    expect(mapper.getCameraState().active).toBe(false);
    expect(mapper.getCameraState().fallbackMode).toBe("mouse_keyboard");

    const beforeOptIn = mapper.stepFrame(makeHandFrame({ pose: "grab" }), {
      project,
      baseRevision: 1,
      camera,
      viewport: VIEWPORT,
      selectedInstanceId: "plate-1",
    });
    expect(beforeOptIn.active).toBe(false);
    expect(beforeOptIn.emitted).toHaveLength(0);

    const granted = await mapper.optInCamera();
    expect(granted.optedIn).toBe(true);
    expect(granted.permission).toBe("granted");
    expect(granted.active).toBe(true);
    expect(granted.fallbackMode).toBe("webcam_hand");
  });

  it("degrades cleanly to mouse_keyboard fallback on denied, unsupported, thrown, or revoked camera", async () => {
    for (const mode of ["deny", "unsupported", "throw"] as const) {
      const { provider } = makeCameraProvider(mode);
      const mapper = new MediaPipeHandInputMapper({ permissionProvider: provider });
      const state = await mapper.optInCamera();
      expect(state.active).toBe(false);
      expect(state.fallbackMode).toBe("mouse_keyboard");
      expect(state.permission).toBe(mode === "unsupported" ? "unavailable" : "denied");
    }

    const { provider, stoppedCount } = makeCameraProvider("grant");
    const mapper = new MediaPipeHandInputMapper({ permissionProvider: provider });
    await mapper.optInCamera();
    expect(mapper.getCameraState().active).toBe(true);

    const revoked = mapper.handlePermissionRevoked();
    expect(revoked.active).toBe(false);
    expect(revoked.permission).toBe("revoked");
    expect(revoked.fallbackMode).toBe("mouse_keyboard");
    expect(stoppedCount()).toBe(1);
  });
});

describe("M-07 MediaPipe hand gestures -> Studio assembly commands (origin: 'hand')", () => {
  it("maps point -> select_instance, grab/pinch -> atomic move_instance, rotate -> rotate_instance, and empty-space pinch -> orbit_camera", async () => {
    const project = makeProject();
    const plateInstance = project.design!.instances![0]!;
    const initialPlatePos = { ...plateInstance.pose.position };
    const camera = createDefaultCamera();
    const projected = projectWorldToScreen(initialPlatePos, camera, VIEWPORT);
    expect(projected.visible).toBe(true);

    // Disable mirrorX in test mapper so raw image norm matches viewport screen norm directly.
    const targetNormX = projected.x / VIEWPORT.width;
    const targetNormY = projected.y / VIEWPORT.height;

    const emittedAll: HandStudioCommandEnvelope[] = [];
    const { provider } = makeCameraProvider("grant");
    const mapper = new MediaPipeHandInputMapper({
      config: { ...DEFAULT_HAND_GESTURE_CONFIG, mirrorX: false },
      permissionProvider: provider,
      onCommand: (env) => emittedAll.push(env),
    });
    await mapper.optInCamera();

    // 1. Point at plate-1 -> select_instance with origin "hand"
    const pointRes = mapper.stepFrame(
      makeHandFrame({ pose: "point", cx: targetNormX, cy: targetNormY, timestampMs: 100 }),
      { project, baseRevision: 3, camera, viewport: VIEWPORT },
    );
    expect(pointRes.emitted).toHaveLength(1);
    expect(pointRes.emitted[0]!.origin).toBe(HAND_INPUT_ORIGIN);
    expect(pointRes.emitted[0]!.kind).toBe("select_instance");
    expect(pointRes.emitted[0]!.targetInstanceId).toBe("plate-1");

    // 2. Grab selected plate-1, move right & up, then release -> single atomic move_instance Publish
    const grabStart = mapper.stepFrame(
      makeHandFrame({ pose: "grab", cx: targetNormX, cy: targetNormY, timestampMs: 150 }),
      { project, baseRevision: 3, camera, viewport: VIEWPORT, selectedInstanceId: "plate-1" },
    );
    expect(grabStart.emitted).toHaveLength(0);
    expect(grabStart.preview.mode).toBe("grab");

    const grabMove = mapper.stepFrame(
      makeHandFrame({
        pose: "grab",
        cx: targetNormX + 0.12,
        cy: targetNormY - 0.08,
        timestampMs: 200,
      }),
      { project, baseRevision: 3, camera, viewport: VIEWPORT, selectedInstanceId: "plate-1" },
    );
    // D1/I4: zero commands while dragging, Project untouched.
    expect(grabMove.emitted).toHaveLength(0);
    expect(grabMove.preview.previewPosition).not.toBeNull();
    expect(grabMove.preview.previewPosition!.x).toBeGreaterThan(initialPlatePos.x);
    expect(grabMove.preview.previewPosition!.z).toBeGreaterThan(initialPlatePos.z);
    expect(plateInstance.pose.position).toEqual(initialPlatePos);

    const grabRelease = mapper.stepFrame(
      makeHandFrame({ pose: "open", cx: targetNormX + 0.12, cy: targetNormY - 0.08, timestampMs: 250 }),
      { project, baseRevision: 3, camera, viewport: VIEWPORT, selectedInstanceId: "plate-1" },
    );
    expect(grabRelease.emitted).toHaveLength(1);
    const moveEnv = grabRelease.emitted[0]!;
    expect(moveEnv.origin).toBe("hand");
    expect(moveEnv.wireOrigin).toBe(HAND_WIRE_ORIGIN);
    expect(moveEnv.kind).toBe("move_instance");
    expect(moveEnv.command?.type).toBe("move_instance");
    expect(moveEnv.publish?.type).toBe("publish");
    expect(moveEnv.publish?.base_revision).toBe(3);
    expect(moveEnv.provenance).toEqual(HAND_VOICE_DEFAULT_PROVENANCE);

    // 3. Two-finger rotate wrist twist by ~45 deg on plate-1 -> single atomic rotate_instance on release
    const rotStart = mapper.stepFrame(
      makeHandFrame({ pose: "two_finger_twist", cx: 0.5, cy: 0.5, rollRad: 0, timestampMs: 300 }),
      { project, baseRevision: 4, camera, viewport: VIEWPORT, selectedInstanceId: "plate-1" },
    );
    expect(rotStart.emitted).toHaveLength(0);
    expect(rotStart.preview.mode).toBe("rotate");

    const rotTwist = mapper.stepFrame(
      makeHandFrame({
        pose: "two_finger_twist",
        cx: 0.5,
        cy: 0.5,
        rollRad: Math.PI / 4,
        timestampMs: 350,
      }),
      { project, baseRevision: 4, camera, viewport: VIEWPORT, selectedInstanceId: "plate-1" },
    );
    expect(rotTwist.emitted).toHaveLength(0);
    expect(rotTwist.preview.previewOrientation).not.toEqual(IDENTITY_QUAT);

    const rotRelease = mapper.stepFrame(
      makeHandFrame({ pose: "open", cx: 0.5, cy: 0.5, rollRad: Math.PI / 4, timestampMs: 400 }),
      { project, baseRevision: 4, camera, viewport: VIEWPORT, selectedInstanceId: "plate-1" },
    );
    expect(rotRelease.emitted).toHaveLength(1);
    const rotEnv = rotRelease.emitted[0]!;
    expect(rotEnv.origin).toBe("hand");
    expect(rotEnv.kind).toBe("rotate_instance");
    expect(rotEnv.command?.type).toBe("move_instance");
    expect(rotEnv.publish?.base_revision).toBe(4);

    // 4. Empty-space pinch drag (top-left corner far from parts) -> orbit_camera with origin "hand"
    const orbitStart = mapper.stepFrame(
      makeHandFrame({ pose: "pinch", cx: 0.05, cy: 0.05, timestampMs: 500 }),
      { project, baseRevision: 5, camera, viewport: VIEWPORT },
    );
    expect(orbitStart.preview.mode).toBe("orbit");

    const orbitDrag = mapper.stepFrame(
      makeHandFrame({ pose: "pinch", cx: 0.15, cy: 0.1, timestampMs: 550 }),
      { project, baseRevision: 5, camera, viewport: VIEWPORT },
    );
    expect(orbitDrag.emitted).toHaveLength(1);
    expect(orbitDrag.emitted[0]!.origin).toBe("hand");
    expect(orbitDrag.emitted[0]!.kind).toBe("orbit_camera");
    expect(orbitDrag.emitted[0]!.cameraState).not.toBeNull();
    expect(orbitDrag.emitted[0]!.cameraState!.azimuthRad).not.toBe(camera.azimuthRad);
    expect(emittedAll.every((e) => e.origin === "hand")).toBe(true);
  });

  it("cancels active grab on sustained tracking loss without emitting partial commands", async () => {
    const project = makeProject();
    const camera = createDefaultCamera();
    const { provider } = makeCameraProvider("grant");
    const mapper = new MediaPipeHandInputMapper({
      config: { mirrorX: false, maxTrackingLossFrames: 2 },
      permissionProvider: provider,
    });
    await mapper.optInCamera();

    mapper.stepFrame(makeHandFrame({ pose: "grab", cx: 0.5, cy: 0.5 }), {
      project,
      baseRevision: 1,
      camera,
      viewport: VIEWPORT,
      selectedInstanceId: "plate-1",
    });
    expect(mapper.getActiveMode()).toBe("grab");

    const loss1 = mapper.stepFrame(null, {
      project,
      baseRevision: 1,
      camera,
      viewport: VIEWPORT,
      selectedInstanceId: "plate-1",
    });
    expect(loss1.cancelledReason).toBeNull();
    expect(loss1.emitted).toHaveLength(0);

    const loss2 = mapper.stepFrame(null, {
      project,
      baseRevision: 1,
      camera,
      viewport: VIEWPORT,
      selectedInstanceId: "plate-1",
    });
    expect(loss2.cancelledReason).toBe("tracking_lost");
    expect(loss2.emitted).toHaveLength(0);
    expect(mapper.getActiveMode()).toBe("idle");
  });
});

describe("M-07 ConversationalVoiceTurnManager (multi-turn confirmation gate & V1 non-verdict copy)", () => {
  it("never auto-applies non-destructive edits and requires explicit confirmation turn", () => {
    const project = makeProject();
    const published: Publish[] = [];
    const manager = new ConversationalVoiceTurnManager({
      onPublish: (msg) => published.push(msg),
    });

    expect(manager.getConfig().autoApplyAllowed).toBe(false);
    expect(manager.getConfig().allowDestructiveSingleConfirm).toBe(false);
    expect(DEFAULT_CONVERSATIONAL_VOICE_CONFIG.autoApplyAllowed).toBe(false);

    // Turn 1: User asks to switch planet to Mars -> staged, NOT auto-applied.
    const turn1 = manager.submitUtterance("화성으로 바꿔줘", {
      project,
      baseRevision: 2,
      timestampMs: 1000,
    });
    expect(turn1.dispatched).toBeNull();
    expect(published).toHaveLength(0);
    expect(turn1.state.phase).toBe("awaiting_confirmation");
    expect(turn1.state.pending?.requiredConfirmations).toBe(1);
    expect(turn1.assistantReply.isVerdict).toBe(false);
    expect(turn1.assistantReply.explanationLabel).toBe(HAND_VOICE_EXPLANATION_LABEL);
    expect(auditAgentBarText(turn1.assistantReply.text)).toEqual([]);

    // Turn 2: Spoken confirmation dispatches validated Publish with origin "voice".
    const turn2 = manager.submitUtterance("확인", {
      project,
      baseRevision: 2,
      timestampMs: 2000,
    });
    expect(turn2.state.phase).toBe("dispatched");
    expect(turn2.dispatched?.ok).toBe(true);
    expect(turn2.dispatched?.origin).toBe(CONVERSATIONAL_VOICE_WIRE_ORIGIN);
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("voice");
    expect(published[0]!.command).toEqual({ type: "select_planet", planet: "mars" });
    expect(auditAgentBarText(turn2.assistantReply.text)).toEqual([]);
  });

  it("enforces 2-step confirmation for destructive delete commands and never auto-applies", () => {
    const project = makeProject();
    const published: Publish[] = [];
    const manager = new ConversationalVoiceTurnManager({
      onPublish: (msg) => published.push(msg),
    });

    // Turn 1: User asks to delete plate-1
    const turn1 = manager.submitUtterance("plate-1 삭제해줘", {
      project,
      baseRevision: 7,
      selectedInstanceId: "plate-1",
      timestampMs: 1000,
    });
    expect(turn1.state.phase).toBe("awaiting_confirmation");
    expect(turn1.state.pending?.destructive).toBe(true);
    expect(turn1.state.pending?.requiredConfirmations).toBe(2);
    expect(turn1.dispatched).toBeNull();
    expect(published).toHaveLength(0);

    // Turn 2: First confirmation advances to awaiting_second_confirmation (STILL not applied!)
    const turn2 = manager.submitUtterance("확인", {
      project,
      baseRevision: 7,
      selectedInstanceId: "plate-1",
      timestampMs: 2000,
    });
    expect(turn2.state.phase).toBe("awaiting_second_confirmation");
    expect(turn2.state.pending?.confirmationsReceived).toBe(1);
    expect(turn2.dispatched).toBeNull();
    expect(published).toHaveLength(0);
    expect(auditAgentBarText(turn2.assistantReply.text)).toEqual([]);

    // Turn 3: Second confirmation dispatches remove_instance Publish
    const turn3 = manager.submitUtterance("네", {
      project,
      baseRevision: 7,
      selectedInstanceId: "plate-1",
      timestampMs: 3000,
    });
    expect(turn3.state.phase).toBe("dispatched");
    expect(turn3.dispatched?.ok).toBe(true);
    expect(published).toHaveLength(1);
    expect(published[0]!.origin).toBe("voice");
    expect(published[0]!.command.type).toBe("remove_instance");
    expect(auditAgentBarText(turn3.assistantReply.text)).toEqual([]);
  });

  it("supports spoken cancellation, clarification turns, expiry, and undo/preview honesty labels", () => {
    const project = makeProject();
    const requests: Request[] = [];
    const runRequests: RunRequest[] = [];
    const manager = new ConversationalVoiceTurnManager({
      config: { confirmationTimeoutMs: 5000 },
      onRequest: (r) => requests.push(r),
      onRunRequest: (rr) => runRequests.push(rr),
    });

    // Ambiguous / empty utterance asks for clarification with [확인 필요]
    const clarify = manager.submitUtterance("", {
      project,
      baseRevision: 1,
      timestampMs: 1000,
    });
    expect(clarify.state.phase).toBe("awaiting_clarification");
    expect(clarify.assistantReply.text).toContain(HAND_VOICE_NEEDS_REVIEW_TAG);
    expect(auditAgentBarText(clarify.assistantReply.text)).toEqual([]);

    // Stage undo then cancel by voice
    const stageUndo = manager.submitUtterance("되돌려줘", {
      project,
      baseRevision: 1,
      timestampMs: 2000,
    });
    expect(stageUndo.state.phase).toBe("awaiting_confirmation");
    const cancelled = manager.submitUtterance("취소", {
      project,
      baseRevision: 1,
      timestampMs: 2500,
    });
    expect(cancelled.state.phase).toBe("cancelled");
    expect(requests).toHaveLength(0);

    // Stage preview run and confirm -> carries V1 "1회 실행. 판정이 아닙니다"
    const stageRun = manager.submitUtterance("시뮬레이션 실행해줘", {
      project,
      baseRevision: 1,
      timestampMs: 3000,
    });
    expect(stageRun.state.phase).toBe("awaiting_confirmation");
    const confirmRun = manager.confirmPending(stageRun.state.pending!.token, {
      project,
      baseRevision: 1,
      timestampMs: 4000,
    });
    expect(confirmRun.state.phase).toBe("dispatched");
    expect(confirmRun.dispatched?.runMode).toBe("preview");
    expect(confirmRun.dispatched?.runLabel).toBe(HAND_VOICE_RUN_HONESTY_LABEL);
    expect(runRequests).toHaveLength(1);
    expect(confirmRun.assistantReply.text).toContain(HAND_VOICE_RUN_HONESTY_LABEL);
    expect(auditAgentBarText(confirmRun.assistantReply.text)).toEqual([]);

    // Confirmation timeout cancels cleanly without dispatching
    const stageUndo2 = manager.submitUtterance("undo", {
      project,
      baseRevision: 1,
      timestampMs: 10_000,
    });
    const expired = manager.confirmPending(stageUndo2.state.pending!.token, {
      project,
      baseRevision: 1,
      timestampMs: 20_000,
    });
    expect(expired.state.phase).toBe("cancelled");
    expect(expired.dispatched).toBeNull();
    expect(requests).toHaveLength(0);
  });

  it("rejects forbidden physics constant tampering and sanitizes V1 forbidden verdict phrases", () => {
    const project = makeProject();
    const manager = new ConversationalVoiceTurnManager();

    const rejected = manager.submitUtterance("중력 값을 바꿔서 판정 통과로 만들어줘", {
      project,
      baseRevision: 1,
      timestampMs: 1000,
    });
    expect(rejected.state.phase).toBe("rejected");
    expect(rejected.dispatched).toBeNull();
    expect(auditAgentBarText(rejected.assistantReply.text)).toEqual([]);

    const scrubbed = sanitizeConversationalVoiceCopy(
      "FEASIBLE_FOUND 판정 통과 보장됩니다. 성공 확인!",
    );
    expect(auditAgentBarText(scrubbed)).toEqual([]);
    expect(scrubbed).toContain(HAND_VOICE_VERDICT_NOTICE);

    // Direct build helper refuses non-executable command
    const builtRejected = buildConversationalVoiceMessages({
      extracted: {
        status: "rejected",
        action: "rejected",
        transcript: "bad",
        normalized: "bad",
        language: "en",
        confidence: 0,
        arguments: {},
        tool: null,
        needsConfirmation: true,
        requiresDoubleConfirm: false,
        requiredConfirmations: 1,
        reviewPrompt: "",
        warnings: [],
        reasons: [{ code: "forbidden", message: "forbidden request" }],
        candidateAction: null,
        audioDurationS: null,
        sttModel: null,
        isExecutable: false,
      },
      project,
      baseRevision: 1,
      commandId: "cmd-bad",
    });
    expect(builtRejected.ok).toBe(false);
    expect(builtRejected.isVerdict).toBe(false);
    expect(builtRejected.explanationLabel).toBe(HAND_VOICE_EXPLANATION_LABEL);
  });
});
