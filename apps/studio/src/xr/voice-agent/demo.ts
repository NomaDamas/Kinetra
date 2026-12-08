import type { Material, Project, Publish, Request } from "@kinetra/schemas";
import { IDENTITY_QUAT } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import {
  XR_VOICE_MS_PER_SECOND,
  type XRVoiceAudioCapture,
  type XRVoiceAudioSample,
  type XRVoiceSTTClient,
  type XRVoiceTranscript,
} from "../voice/contract.ts";
import {
  XR_VOICE_AGENT_HONESTY_LABELS,
  type XRVoiceAgentDemoCheckpoint,
  type XRVoiceAgentDemoEvidence,
  type XRVoiceAgentProposer,
} from "./contract.ts";
import { XRVoiceAgentSession } from "./session.ts";

/**
 * Deterministic Emulator Integration Scenario for XR-04 (`Issue #217` DoD #2).
 *
 * Reproduces the complete in-headset voice agent demonstration end to end:
 *   1. Focus / select target part in XR space.
 *   2. Hold PTT (`controller-button` or `hand-pinch`), record audio, release PTT.
 *   3. Local STT transcribes -> spatial transcript card appears (`transcript_review`).
 *   4. User confirms transcript -> agent builds unapplied proposal + ghost preview (`ghost_preview`)
 *      with V1 honesty labels (`isVerdict: false`) and ZERO `Publish` emissions.
 *   5. User explicitly confirms ghost preview -> Core Hub `Publish` (`origin: "xr"`) is emitted.
 *   6. Optional single-step undo -> Core Hub `Request(action: "undo", origin: "xr")` is emitted.
 */

export interface RunXRVoiceAgentDemoOptions {
  readonly scenarioId?: string;
  readonly project: Project;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly targetInstanceId?: string | null;
  readonly utterance: string;
  readonly language?: string;
  readonly audioDurationS?: number;
  readonly viewerPoseYUp?: XRPoseTransform;
  readonly catalogMaterials?: readonly Material[];
  readonly proposer?: XRVoiceAgentProposer | null;
  readonly includeUndo?: boolean;
  readonly startTimeMs?: number;
}

export async function runXRVoiceAgentEmulatorDemo(
  options: RunXRVoiceAgentDemoOptions,
): Promise<XRVoiceAgentDemoEvidence> {
  const scenarioId = options.scenarioId ?? "xr04-ptt-stt-ghost-apply";
  const DEFAULT_VIEWER_EYE_HEIGHT_M = 1.5;
  const t0 = options.startTimeMs ?? 1_700_000_000_000;
  const viewerPoseYUp: XRPoseTransform = options.viewerPoseYUp ?? {
    position: { x: 0, y: DEFAULT_VIEWER_EYE_HEIGHT_M, z: 0 },
    orientation: IDENTITY_QUAT,
  };
  const durationS = options.audioDurationS ?? 1.4;

  const emittedPublishes: Publish[] = [];
  const emittedRequests: Request[] = [];
  const checkpoints: XRVoiceAgentDemoCheckpoint[] = [];
  const failureReasons: string[] = [];

  const audioCapture: XRVoiceAudioCapture = {
    start() {
      // Deterministic emulated mic capture
    },
    stop(): XRVoiceAudioSample {
      return {
        bytes: new Uint8Array(1024).fill(1),
        mimeType: "audio/wav",
        durationS,
        sampleRateHz: 16_000,
      };
    },
  };

  const sttClient: XRVoiceSTTClient = {
    transcribe(_audio, sttOpts): XRVoiceTranscript {
      return {
        text: options.utterance,
        language: options.language ?? sttOpts.language,
        durationS,
        model: "whisper-local-emulator",
      };
    },
  };

  const session = new XRVoiceAgentSession({
    audioCapture,
    sttClient,
    sharedScene: options.sharedScene ?? null,
    catalogMaterials: options.catalogMaterials,
    proposer: options.proposer,
    getProjectContext: () => ({
      project: options.project,
      baseRevision: options.sharedScene?.documentState.revision ?? 1,
      selectedInstanceId: options.targetInstanceId ?? null,
    }),
    onPublish: (msg) => emittedPublishes.push(msg),
    onRequest: (req) => emittedRequests.push(req),
  });

  const recordCheckpoint = (step: XRVoiceAgentDemoCheckpoint["step"], timeMs: number): void => {
    const s = session.currentState;
    checkpoints.push({
      step,
      phase: s.phase,
      timeMs,
      transcript:
        s.stagedProposal?.confirmedTranscript ??
        s.transcriptConfirmation?.displayTranscript ??
        s.lastTranscript?.text ??
        null,
      proposalId: s.stagedProposal?.proposalId ?? s.lastApplyResult?.proposalId ?? null,
      ghostChangeCount: s.stagedProposal?.ghostDiff.allChanges.length ?? 0,
      emittedPublishCount: s.emittedPublishCount,
      panelPoseYUp: s.spatialAnchor.poseYUp,
    });
  };

  try {
    session.updateSpatialPoses({ viewerPoseYUp });
    recordCheckpoint("idle", t0);

    if (options.targetInstanceId) {
      session.selectInstance(options.targetInstanceId, t0 + 50);
    }
    recordCheckpoint("selection_ready", t0 + 50);

    // Hold controller PTT button -> recording
    await session.stepControllerButton(
      { hand: "left", tracked: true, buttons: { "thumbstick-press": true } },
      { viewerPoseYUp, timeMs: t0 + 100 },
    );
    recordCheckpoint("ptt_recording", t0 + 100);
    if (session.currentState.phase !== "recording") {
      failureReasons.push(`Expected recording phase after PTT press, got ${session.currentState.phase}`);
    }

    // Release PTT -> STT -> spatial transcript review
    await session.stepControllerButton(
      { hand: "left", tracked: true, buttons: { "thumbstick-press": false } },
      { viewerPoseYUp, timeMs: t0 + Math.round(durationS * XR_VOICE_MS_PER_SECOND) + 100 },
    );
    recordCheckpoint("transcript_staged", t0 + 1600);
    if (session.currentState.phase !== "transcript_review") {
      failureReasons.push(
        `Expected transcript_review phase after PTT release, got ${session.currentState.phase}`,
      );
    }
    if (emittedPublishes.length !== 0) {
      failureReasons.push("Publish emitted prematurely before transcript confirmation");
    }

    // Confirm transcript -> agent proposal + ghost preview (still zero Publish)
    await session.confirmTranscript({ timeMs: t0 + 2000 });
    recordCheckpoint("ghost_preview_staged", t0 + 2000);
    if (session.currentState.phase !== "ghost_preview" || !session.currentState.stagedProposal) {
      failureReasons.push(
        `Expected ghost_preview with stagedProposal, got phase=${session.currentState.phase}`,
      );
    }
    if (emittedPublishes.length !== 0) {
      failureReasons.push("Publish emitted prematurely during ghost_preview before explicit apply");
    }

    // Confirm ghost preview -> apply & emit Core Hub Publish (origin: "xr")
    const applyRes = session.applyStagedProposal({
      confirmRemovals: true,
      confirmOutOfCatalog: true,
      timeMs: t0 + 2500,
    });
    recordCheckpoint("applied", t0 + 2500);
    if (!applyRes.ok || !applyRes.publish || applyRes.publish.origin !== "xr") {
      failureReasons.push(
        `Expected successful apply with origin="xr" publish, got ok=${String(applyRes.ok)}`,
      );
    }

    if (options.includeUndo) {
      const undoRes = session.undoLastApplied(t0 + 3000);
      recordCheckpoint("undone", t0 + 3000);
      if (!undoRes.ok || !undoRes.request || undoRes.request.origin !== "xr") {
        failureReasons.push("Expected single-step undo request with origin='xr'");
      }
    }
  } finally {
    session.dispose();
  }

  return {
    scenarioId,
    passed: failureReasons.length === 0,
    alwaysListeningAllowed: false,
    conversationalVoiceAllowed: false,
    checkpoints,
    emittedPublishes,
    emittedRequests,
    honestyLabels: XR_VOICE_AGENT_HONESTY_LABELS,
    failureReasons,
  };
}
