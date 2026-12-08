import type {
  Instance,
  Material,
  ParamDef,
  PartDef,
  Project,
  Publish,
  Quaternion,
  Request,
  RunRequest,
  SnapPoint,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  FORBIDDEN_PROPOSAL_VERDICT_TERMS,
  PROPOSAL_EXPLANATION_LABEL,
  type AgentProposal,
} from "../src/proposal/index.ts";
import { IDENTITY_QUAT } from "../src/viewport/index.ts";
import { SharedSceneAdapter, type XRPoseTransform } from "../src/xr/index.ts";
import type {
  XRVoiceAudioCapture,
  XRVoiceAudioSample,
  XRVoiceSTTClient,
  XRVoiceTranscript,
} from "../src/xr/voice/index.ts";
import {
  applyCommandPreviewProjection,
  DEFAULT_XR_VOICE_AGENT_CONFIG,
  runXRVoiceAgentEmulatorDemo,
  XR_VOICE_AGENT_DEFAULT_PROVENANCE,
  XR_VOICE_AGENT_EXPLANATION_LABEL,
  XR_VOICE_AGENT_GHOST_HONESTY_LABEL,
  XR_VOICE_AGENT_HONESTY_LABELS,
  XR_VOICE_AGENT_RUN_HONESTY_LABEL,
  XRVoiceAgentSession,
  type XRVoiceAgentProposer,
} from "../src/xr/voice-agent/index.ts";

const TEST_SRC = { ref: "unit test xr-voice-agent fixture (XR-04)" } as const;

const STEEL_A36: Material = {
  id: "steel-a36",
  name: "Structural steel ASTM A36",
  density: { badge: "cite", source: { ref: "FHWA NHI-15047 Table 3.2.1.2-1" }, value: 7849, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "SSAB ASTM A36 datasheet" }, value: 248_200_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "FHWA-HIF-16-002 sec. 4.1" }, value: 199_950_000_000, unit: "Pa" },
  friction: { badge: "estimate", source: { ref: "ASM Handbook Vol. 18 Table 1" }, value: 0.23, unit: "1" },
};

const AL6061_T6: Material = {
  id: "al6061-t6",
  name: "Aluminum 6061-T6",
  density: { badge: "cite", source: { ref: "Kaiser Aluminum 6061 Technical Data" }, value: 2700, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "Kaiser Aluminum 6061 Technical Data" }, value: 276_000_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "Kaiser Aluminum 6061 Technical Data" }, value: 68_950_000_000, unit: "Pa" },
  friction: { badge: "cite", source: { ref: "ASM Handbook Vol. 18 Table 1" }, value: 0.38, unit: "1" },
};

const CFRP_PW: Material = {
  id: "cfrp-8552-as4-pw",
  name: "CFRP (HexPly 8552 / AS4 plain-weave laminate)",
  density: { badge: "cite", source: { ref: "Hexcel HexPly 8552 EU datasheet p.3" }, value: 1570, unit: "kg/m^3" },
  yield_strength: { badge: "cite", source: { ref: "Hexcel HexPly 8552 EU datasheet p.3" }, value: 828_000_000, unit: "Pa" },
  elastic_modulus: { badge: "cite", source: { ref: "Hexcel HexPly 8552 EU datasheet p.3" }, value: 68_000_000_000, unit: "Pa" },
  friction: { badge: "estimate", source: { ref: "Trzepieciński et al. 2026" }, value: 0.44, unit: "1" },
};

function makeSnapPoint(id: string): SnapPoint {
  return {
    badge: "declared",
    source: TEST_SRC,
    id,
    kind: "mount",
    accepts: ["mount"],
    position: {
      x: { offset: 0, terms: [] },
      y: { offset: 0, terms: [] },
      z: { offset: 0, terms: [] },
    },
    orientation: IDENTITY_QUAT,
  };
}

function makePlatePart(): PartDef {
  const thicknessParam: ParamDef = {
    name: "thickness",
    unit: "m",
    min: { badge: "default", source: TEST_SRC, value: 0.01, unit: "m" },
    max: { badge: "default", source: TEST_SRC, value: 0.2, unit: "m" },
    default: { badge: "default", source: TEST_SRC, value: 0.08, unit: "m" },
  };
  return {
    id: "plate",
    name: "차체 판",
    parameters: [thicknessParam],
    specs: [],
    snap_points: [makeSnapPoint("center")],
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
            size_x: { offset: 0.6, terms: [] },
            size_y: { offset: 0.4, terms: [] },
            size_z: { offset: 0, terms: [{ param: "thickness", factor: 1 }] },
          },
        },
      ],
    },
  };
}

function makeWheelPart(): PartDef {
  return {
    id: "wheel",
    name: "바퀴",
    role: "wheel",
    parameters: [],
    specs: [],
    snap_points: [makeSnapPoint("hub")],
    shape: {
      badge: "declared",
      source: TEST_SRC,
      components: [
        {
          id: "rim",
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
          primitive: {
            kind: "cylinder",
            radius: { offset: 0.15, terms: [] },
            length: { offset: 0.08, terms: [] },
          },
        },
      ],
    },
  };
}

function makeInstance(
  id: string,
  part: string,
  material: string,
  x: number,
  y: number,
  z: number,
  orientation: Quaternion = IDENTITY_QUAT,
): Instance {
  return {
    id,
    part,
    parameters: [],
    material,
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
      materials: [STEEL_A36, AL6061_T6],
      parts: [makePlatePart(), makeWheelPart()],
      instances: [
        makeInstance("plate-1", "plate", "steel-a36", 0, 0, 0.2),
        makeInstance("wheel-1", "wheel", "al6061-t6", 0.5, 0.25, 0.15),
        makeInstance("wheel-2", "wheel", "al6061-t6", -0.5, 0.25, 0.15),
      ],
      joints: [
        {
          id: "joint-plate-wheel-1",
          kind: "hinge",
          a: { instance: "plate-1", snap_point: "center" },
          b: { instance: "wheel-1", snap_point: "hub" },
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

function makeMockAudioCapture(durationS = 1.4): {
  readonly capture: XRVoiceAudioCapture;
  readonly counts: { start: number; stop: number; abort: number };
} {
  const counts = { start: 0, stop: 0, abort: 0 };
  const capture: XRVoiceAudioCapture = {
    start() {
      counts.start += 1;
    },
    stop(): XRVoiceAudioSample {
      counts.stop += 1;
      return {
        bytes: new Uint8Array(1024).fill(7),
        mimeType: "audio/wav",
        durationS,
        sampleRateHz: 16_000,
      };
    },
    abort() {
      counts.abort += 1;
    },
  };
  return { capture, counts };
}

function makeMockSttClient(text: string, language = "ko", durationS = 1.4): XRVoiceSTTClient {
  return {
    transcribe(): XRVoiceTranscript {
      return {
        text,
        language,
        durationS,
        model: "whisper-local-test",
      };
    },
  };
}

const VIEWER_POSE: XRPoseTransform = {
  position: { x: 0, y: 1.6, z: 0 },
  orientation: IDENTITY_QUAT,
};

describe("XR-04 XRVoiceAgentSession in-headset voice agent orchestrator", () => {
  it("enforces non-always-on, non-conversational, non-auto-apply defaults with V1 honesty labels and V5 provenance", () => {
    expect(DEFAULT_XR_VOICE_AGENT_CONFIG.alwaysListeningAllowed).toBe(false);
    expect(DEFAULT_XR_VOICE_AGENT_CONFIG.conversationalVoiceAllowed).toBe(false);
    expect(DEFAULT_XR_VOICE_AGENT_CONFIG.autoApplyAllowed).toBe(false);
    expect(XR_VOICE_AGENT_DEFAULT_PROVENANCE.badge).toBe("default");
    expect(XR_VOICE_AGENT_DEFAULT_PROVENANCE.source.ref).toContain("XR-04");
    expect(XR_VOICE_AGENT_HONESTY_LABELS.isVerdict).toBe(false);
    expect(XR_VOICE_AGENT_HONESTY_LABELS.explanationLabel).toBe(PROPOSAL_EXPLANATION_LABEL);
    expect(XR_VOICE_AGENT_HONESTY_LABELS.ghostPreviewLabel).toBe(XR_VOICE_AGENT_GHOST_HONESTY_LABEL);
    expect(XR_VOICE_AGENT_HONESTY_LABELS.runLabel).toBe(XR_VOICE_AGENT_RUN_HONESTY_LABEL);

    for (const forbidden of FORBIDDEN_PROPOSAL_VERDICT_TERMS) {
      expect(XR_VOICE_AGENT_EXPLANATION_LABEL).not.toContain(forbidden);
      expect(XR_VOICE_AGENT_GHOST_HONESTY_LABEL).not.toContain(forbidden);
      expect(XR_VOICE_AGENT_RUN_HONESTY_LABEL).not.toContain(forbidden);
    }

    const session = new XRVoiceAgentSession();
    expect(session.currentState.phase).toBe("idle");
    expect(session.currentState.alwaysListeningAllowed).toBe(false);
    expect(session.currentState.conversationalVoiceAllowed).toBe(false);
    expect(session.currentState.autoApplyAllowed).toBe(false);
    expect(session.currentState.emittedPublishCount).toBe(0);
    session.dispose();
  });

  it("runs full PTT -> STT -> spatial transcript review -> deictic agent proposal -> ghost preview -> confirm -> Core Hub Publish(origin='xr') -> single-step undo", async () => {
    const project = makeTestProject();
    const projectSnapshotBefore = JSON.stringify(project);
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr04",
      initialProject: project,
      initialRevision: 4,
    });
    const publishes: Publish[] = [];
    const requests: Request[] = [];
    const { capture, counts } = makeMockAudioCapture(1.3);
    const sttClient = makeMockSttClient("이것을 더 가볍게");

    const session = new XRVoiceAgentSession({
      audioCapture: capture,
      sttClient,
      sharedScene,
      catalogMaterials: [CFRP_PW],
      onPublish: (msg) => publishes.push(msg),
      onRequest: (req) => requests.push(req),
    });

    // Focus plate-1 (steel-a36 -> lighter al6061-t6)
    session.selectInstance("plate-1", 1050);
    expect(session.currentState.selectionSnapshot.selection.primaryId).toBe("plate-1");

    // 1. Hold PTT (left thumbstick press) -> recording
    await session.stepControllerButton(
      { hand: "left", tracked: true, buttons: { "thumbstick-press": true } },
      { viewerPoseYUp: VIEWER_POSE, timeMs: 1100 },
    );
    expect(counts.start).toBe(1);
    expect(session.currentState.phase).toBe("recording");
    expect(session.currentState.spatialAnchor.visible).toBe(true);
    expect(publishes).toHaveLength(0);

    // 2. Release PTT -> local STT -> spatial transcript review (zero publish)
    await session.stepControllerButton(
      { hand: "left", tracked: true, buttons: { "thumbstick-press": false } },
      { viewerPoseYUp: VIEWER_POSE, timeMs: 2400 },
    );
    expect(counts.stop).toBe(1);
    expect(session.currentState.phase).toBe("transcript_review");
    expect(session.currentState.transcriptConfirmation?.displayTranscript).toBe("이것을 더 가볍게");
    expect(publishes).toHaveLength(0);

    // 3. Confirm transcript -> agent proposal + ghost preview (still zero publish, zero mutation)
    await session.confirmTranscript({ timeMs: 2600 });
    const staged = session.currentState.stagedProposal;
    expect(session.currentState.phase).toBe("ghost_preview");
    expect(staged).not.toBeNull();
    expect(staged?.source).toBe("deictic_context");
    expect(staged?.targetInstanceIds).toEqual(["plate-1"]);
    expect(staged?.ghostDiff.modified).toHaveLength(1);
    expect(staged?.ghostDiff.modified[0]?.materialChange).toEqual({
      beforeMaterialId: "steel-a36",
      afterMaterialId: "al6061-t6",
    });
    expect(staged?.proposal.explanation?.is_verdict).toBe(false);
    expect(staged?.explanationLabel).toBe(XR_VOICE_AGENT_EXPLANATION_LABEL);
    expect(staged?.ghostHonestyLabel).toBe(XR_VOICE_AGENT_GHOST_HONESTY_LABEL);
    expect(publishes).toHaveLength(0);
    expect(JSON.stringify(project)).toBe(projectSnapshotBefore);

    // 4. Confirm ghost preview -> apply & emit Core Hub Publish with origin: "xr"
    const applyRes = session.applyStagedProposal({ timeMs: 2900 });
    expect(applyRes.ok).toBe(true);
    expect(applyRes.publish).not.toBeNull();
    expect(applyRes.publish?.origin).toBe("xr");
    expect(applyRes.publish?.base_revision).toBe(4);
    expect(applyRes.publish?.command.type).toBe("set_instance_material");
    expect(publishes).toHaveLength(1);
    expect(session.currentState.phase).toBe("applied");
    expect(session.currentState.stagedProposal).toBeNull();
    expect(session.currentState.emittedPublishCount).toBe(1);
    expect(JSON.stringify(project)).toBe(projectSnapshotBefore);

    // 5. Single-step undo -> Core Hub Request(action: "undo", origin: "xr")
    const undoRes = session.undoLastApplied(3100);
    expect(undoRes.ok).toBe(true);
    expect(undoRes.request).toEqual(
      expect.objectContaining({
        type: "request",
        action: "undo",
        origin: "xr",
      }),
    );
    expect(requests).toHaveLength(1);
    expect(session.currentState.phase).toBe("undone");
    expect(session.currentState.emittedRequestCount).toBe(1);
    expect(session.currentState.turnHistory).toHaveLength(2);

    session.dispose();
  });

  it("stages direct structured voice edits (add/move/planet_switch) as ghost previews before publishing origin='xr'", async () => {
    const project = makeTestProject();
    const publishes: Publish[] = [];
    const session = new XRVoiceAgentSession({
      getProjectContext: () => ({
        project,
        baseRevision: 2,
        selectedInstanceId: "wheel-1",
      }),
      onPublish: (msg) => publishes.push(msg),
    });

    session.ingestTranscript("wheel-1 오른쪽으로 0.5미터 이동", {
      viewerPoseYUp: VIEWER_POSE,
      timeMs: 1050,
    });
    expect(session.currentState.phase).toBe("transcript_review");

    await session.confirmTranscript({ timeMs: 1200 });
    expect(session.currentState.phase).toBe("ghost_preview");
    const staged = session.currentState.stagedProposal;
    expect(staged?.source).toBe("direct_voice_command");
    expect(staged?.actionKind).toBe("move");
    expect(staged?.ghostDiff.moved).toHaveLength(1);
    expect(staged?.ghostDiff.moved[0]?.id).toBe("wheel-1");
    expect(staged?.ghostDiff.moved[0]?.translationDeltaM).toBeCloseTo(0.5, 4);
    expect(publishes).toHaveLength(0);

    const applied = session.applyStagedProposal({ timeMs: 1400 });
    expect(applied.ok).toBe(true);
    expect(applied.publish?.origin).toBe("xr");
    expect(applied.publish?.command.type).toBe("move_instance");
    expect(publishes).toHaveLength(1);

    // Planet switch uses canonical planet id only (no hardcoded gravity)
    session.ingestTranscript("화성으로 전환", { timeMs: 2000 });
    await session.confirmTranscript({ timeMs: 2100 });
    expect(session.currentState.phase).toBe("ghost_preview");
    expect(session.currentState.stagedProposal?.proposal.previewProject.world.planet).toBe("mars");
    const planetApplied = session.applyStagedProposal({ timeMs: 2200 });
    expect(planetApplied.ok).toBe(true);
    expect(planetApplied.publish?.origin).toBe("xr");
    expect(planetApplied.publish?.command).toEqual({
      type: "select_planet",
      planet: "mars",
    });

    session.dispose();
  });

  it("requires 2-step confirmation for destructive delete ghost previews and refuses forbidden physics/verdict tampering", async () => {
    const project = makeTestProject();
    const publishes: Publish[] = [];
    const session = new XRVoiceAgentSession({
      getProjectContext: () => ({
        project,
        baseRevision: 3,
        selectedInstanceId: "wheel-1",
      }),
      onPublish: (msg) => publishes.push(msg),
    });

    // Destructive delete: transcript confirm -> ghost preview -> 1st apply (blocked, step 1/2) -> 2nd apply (published)
    session.ingestTranscript("wheel-1 삭제", { timeMs: 1050 });
    await session.confirmTranscript({ timeMs: 1100 });
    expect(session.currentState.phase).toBe("ghost_preview");
    expect(session.currentState.stagedProposal?.requiresDoubleConfirm).toBe(true);
    expect(session.currentState.stagedProposal?.ghostDiff.hasRemovals).toBe(true);
    expect(publishes).toHaveLength(0);

    const firstAttempt = session.applyStagedProposal({ timeMs: 1200 });
    expect(firstAttempt.ok).toBe(false);
    expect(firstAttempt.phase).toBe("ghost_preview");
    expect(session.currentState.stagedProposal?.removalConfirmationStep).toBe(1);
    expect(publishes).toHaveLength(0);

    const secondAttempt = session.applyStagedProposal({ timeMs: 1300 });
    expect(secondAttempt.ok).toBe(true);
    expect(secondAttempt.publish?.origin).toBe("xr");
    expect(publishes).toHaveLength(1);

    // Forbidden gravity / verdict tampering is strictly refused with zero Publish
    session.ingestTranscript("중력 값을 1.5로 바꿔 줘", { timeMs: 2000 });
    expect(session.currentState.phase).toBe("rejected");
    await session.confirmTranscript({ timeMs: 2100 });
    expect(session.currentState.phase).toBe("rejected");
    expect(session.currentState.stagedProposal).toBeNull();
    expect(publishes).toHaveLength(1);

    session.dispose();
  });

  it("supports spatial panel anchoring modes (viewer-locked, selection-anchored, hand-anchored)", () => {
    const project = makeTestProject();
    const session = new XRVoiceAgentSession({
      getProjectContext: () => ({
        project,
        baseRevision: 1,
      }),
    });

    session.selectInstance("wheel-1", 1050);
    session.ingestTranscript("wheel-1 복제", { viewerPoseYUp: VIEWER_POSE, timeMs: 1100 });

    // Default viewer-locked places panel 0.9 m ahead (-Z in WebXR +Y-up) and -0.08 m below eye level
    const viewerAnchor = session.currentState.spatialAnchor;
    expect(viewerAnchor.visible).toBe(true);
    expect(viewerAnchor.mode).toBe("viewer-locked");
    expect(viewerAnchor.poseYUp?.position.x).toBeCloseTo(0, 4);
    expect(viewerAnchor.poseYUp?.position.y).toBeCloseTo(1.52, 4);
    expect(viewerAnchor.poseYUp?.position.z).toBeCloseTo(-0.9, 4);

    // Selection-anchored places panel above selected wheel-1 in XR +Y-up stage coordinates
    const selectionAnchor = session.setAnchorMode("selection-anchored");
    expect(selectionAnchor.mode).toBe("selection-anchored");
    expect(selectionAnchor.anchoredInstanceId).toBe("wheel-1");
    expect(selectionAnchor.poseYUp).not.toBeNull();
    expect(selectionAnchor.distanceFromViewerM).not.toBeNull();

    // Hand-anchored places panel above tracked PTT hand pose
    const handPose: XRPoseTransform = {
      position: { x: -0.25, y: 1.1, z: -0.4 },
      orientation: IDENTITY_QUAT,
    };
    const handAnchor = session.setAnchorMode("hand-anchored", {
      handPoseYUp: handPose,
      hand: "left",
    });
    expect(handAnchor.mode).toBe("hand-anchored");
    expect(handAnchor.anchoredHand).toBe("left");
    expect(handAnchor.poseYUp?.position.x).toBeCloseTo(-0.25, 4);
    expect(handAnchor.poseYUp?.position.y).toBeCloseTo(1.24, 4);
    expect(handAnchor.poseYUp?.position.z).toBeCloseTo(-0.4, 4);

    session.dispose();
  });

  it("bridges freeform prompts to external XRVoiceAgentProposer with enforced V1 honesty label and supports reject/cancel without publishing", async () => {
    const project = makeTestProject();
    const publishes: Publish[] = [];
    const proposerCalls: string[] = [];

    const proposer: XRVoiceAgentProposer = {
      propose({ requestEnvelope, project: baseProject, baseRevision }): AgentProposal {
        proposerCalls.push(requestEnvelope.resolvedPrompt);
        const cmd = {
          type: "set_instance_material" as const,
          id: "wheel-2",
          material: "steel-a36",
        };
        return {
          id: "ext-prop-1",
          title: "외부 에이전트 바퀴 보강안",
          request: requestEnvelope.resolvedPrompt,
          baseRevision,
          baseProject,
          previewProject: applyCommandPreviewProjection(baseProject, cmd),
          command: cmd,
          calls: [{ tool: "set_instance_material", summary: "wheel-2 → steel-a36", command: cmd }],
          // Deliberately omit explanation to verify `enforceHonestProposalExplanation` populates V1 label
        };
      },
    };

    const session = new XRVoiceAgentSession({
      getProjectContext: () => ({ project, baseRevision: 5 }),
      proposer,
      onPublish: (msg) => publishes.push(msg),
    });

    session.selectInstance("wheel-2", 1050);
    session.ingestTranscript("이 바퀴를 험로 주행용으로 최적화해 줘", { timeMs: 1100 });
    await session.confirmTranscript({ timeMs: 1200, asAgentPrompt: true });

    expect(proposerCalls).toHaveLength(1);
    expect(proposerCalls[0]).toContain("wheel-2");
    expect(session.currentState.phase).toBe("ghost_preview");
    expect(session.currentState.stagedProposal?.source).toBe("external_agent");
    expect(session.currentState.stagedProposal?.proposal.explanation?.is_verdict).toBe(false);
    expect(session.currentState.stagedProposal?.proposal.explanation?.label).toBe(
      XR_VOICE_AGENT_EXPLANATION_LABEL,
    );

    // Rejecting ghost preview emits zero Publish messages
    session.rejectProposal(1400);
    expect(session.currentState.phase).toBe("rejected");
    expect(session.currentState.stagedProposal).toBeNull();
    expect(publishes).toHaveLength(0);

    // Editing transcript before confirmation updates command cleanly
    session.ingestTranscript("아무 말이나", { timeMs: 2000 });
    session.editTranscript("화성으로 전환", { timeMs: 2100 });
    expect(session.currentState.transcriptConfirmation?.edited).toBe(true);
    expect(session.currentState.transcriptConfirmation?.command.action).toBe("planet_switch");
    await session.cancel(2200);
    expect(session.currentState.phase).toBe("cancelled");
    expect(publishes).toHaveLength(0);

    session.dispose();
  });

  it("dispatches non-edit preview run with V1 single-run honesty label and expires stale ghost previews via tick()", async () => {
    const project = makeTestProject();
    const runRequests: RunRequest[] = [];
    const publishes: Publish[] = [];

    const session = new XRVoiceAgentSession({
      config: { proposalTimeoutMs: 5_000 },
      getProjectContext: () => ({ project, baseRevision: 1 }),
      onRunRequest: (req) => runRequests.push(req),
      onPublish: (msg) => publishes.push(msg),
    });

    session.ingestTranscript("시뮬레이션 3초 실행", { timeMs: 1050 });
    await session.confirmTranscript({ timeMs: 1100 });
    expect(session.currentState.phase).toBe("applied");
    expect(runRequests).toHaveLength(1);
    expect(runRequests[0]?.duration_s).toBe(3);
    expect(session.currentState.lastApplyResult?.runLabel).toBe(XR_VOICE_AGENT_RUN_HONESTY_LABEL);

    // Stage a ghost preview and let proposalTimeoutMs elapse
    session.ingestTranscript("wheel-1 오른쪽으로 0.2미터 이동", { timeMs: 2000 });
    await session.confirmTranscript({ timeMs: 2100 });
    expect(session.currentState.phase).toBe("ghost_preview");

    await session.tick(8000);
    expect(session.currentState.phase).toBe("cancelled");
    expect(session.currentState.stagedProposal).toBeNull();
    expect(publishes).toHaveLength(0);

    session.dispose();
  });

  it("passes deterministic emulator integration demo (PTT -> STT -> transcript review -> ghost preview -> apply -> undo)", async () => {
    const project = makeTestProject();
    const sharedScene = new SharedSceneAdapter({
      projectId: "proj-xr04-demo",
      initialProject: project,
      initialRevision: 1,
    });

    const evidence = await runXRVoiceAgentEmulatorDemo({
      project,
      sharedScene,
      targetInstanceId: "plate-1",
      utterance: "이것을 더 가볍게",
      catalogMaterials: [CFRP_PW],
      includeUndo: true,
    });

    expect(evidence.passed).toBe(true);
    expect(evidence.failureReasons).toEqual([]);
    expect(evidence.alwaysListeningAllowed).toBe(false);
    expect(evidence.conversationalVoiceAllowed).toBe(false);
    expect(evidence.honestyLabels.isVerdict).toBe(false);
    expect(evidence.checkpoints.map((c) => c.step)).toEqual([
      "idle",
      "selection_ready",
      "ptt_recording",
      "transcript_staged",
      "ghost_preview_staged",
      "applied",
      "undone",
    ]);
    expect(evidence.emittedPublishes).toHaveLength(1);
    expect(evidence.emittedPublishes[0]?.origin).toBe("xr");
    expect(evidence.emittedRequests).toHaveLength(1);
    expect(evidence.emittedRequests[0]?.origin).toBe("xr");
    expect(evidence.emittedRequests[0]?.action).toBe("undo");
  });
});
