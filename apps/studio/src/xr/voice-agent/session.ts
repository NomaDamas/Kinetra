import type { Material, Project, Publish, Reason, Request, RunRequest } from "@kinetra/schemas";
import {
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../../gizmo/commands.ts";
import {
  computeProposalGhostDiff,
  type AgentProposal,
  type ProposalGhostDiff,
} from "../../proposal/index.ts";
import {
  ProposalActionController,
  type ProposalAcceptMode,
  type ProposalActionState,
} from "../../proposal-actions/index.ts";
import { distance3, normalizeQuat, rotateVec3ByQuat } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import type { XRGrabController } from "../grab/controller.ts";
import { IDENTITY_WORKBENCH_TRANSFORM, isFinitePose } from "../grab/math.ts";
import { XRSelectionContextBridge } from "../selection-context/bridge.ts";
import type {
  XRAgentRequestEnvelope,
  XRContextualProposalResult,
  XRGazeSample,
  XRPointSample,
  XRSelectionContextConfig,
  XRSelectionContextSnapshot,
  XRSelectionProjectContext,
} from "../selection-context/contract.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import { buildXrVoiceCoreMessages } from "../voice/commands.ts";
import type {
  XRVoiceActionKind,
  XRVoiceAgentEnvelope,
  XRVoiceAudioCapture,
  XRVoiceAudioSample,
  XRVoiceControllerSample,
  XRVoiceHandPinchSample,
  XRVoiceProjectContext,
  XRVoicePTTConfig,
  XRVoicePTTInputSource,
  XRVoicePTTState,
  XRVoiceSTTClient,
  XRVoiceTranscript,
} from "../voice/contract.ts";
import {
  XRVoicePTTController,
  type XRVoiceIngestOptions,
  type XRVoiceStepOptions,
} from "../voice/controller.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import { kinetraPointToStageYUp } from "../workbench/math.ts";
import {
  DEFAULT_XR_VOICE_AGENT_CONFIG,
  XR_VOICE_AGENT_DECLARED_BY,
  XR_VOICE_AGENT_DEFAULT_PROVENANCE,
  XR_VOICE_AGENT_EXPLANATION_LABEL,
  XR_VOICE_AGENT_GHOST_HONESTY_LABEL,
  XR_VOICE_AGENT_HONESTY_LABELS,
  XR_VOICE_AGENT_RUN_HONESTY_LABEL,
  type XRVoiceAgentAnchorMode,
  type XRVoiceAgentApplyResult,
  type XRVoiceAgentConfig,
  type XRVoiceAgentPhase,
  type XRVoiceAgentProposer,
  type XRVoiceAgentSessionState,
  type XRVoiceAgentSpatialAnchor,
  type XRVoiceAgentStagedProposal,
  type XRVoiceAgentTurnRecord,
  type XRVoiceAgentUndoResult,
} from "./contract.ts";
import {
  buildDirectVoiceProposal,
  enforceHonestProposalExplanation,
  extractTargetInstanceIdsFromCommand,
} from "./preview.ts";

/**
 * Unified In-Headset XR Voice Agent Orchestrator (`XR-04`, Issue #217).
 *
 * Orchestrates the complete end-to-end voice workflow inside XR without ever enabling
 * always-on listening or conversational voice loops:
 *
 *   1. **PTT Hold** (`startRecording` / `stepHandPinch` / `stepControllerButton` / `stepOpenXRPTT`)
 *      -> strict push-to-talk recording; raw audio bytes go directly to local STT and are never stored.
 *   2. **STT & Spatial Transcript Review** (`stopRecording` / `ingestAudioSample` / `ingestTranscript` / `editTranscript`)
 *      -> recognized text appears on the spatially anchored XR card (`viewer-locked`,
 *         `selection-anchored`, or `hand-anchored`); user may edit or cancel before proposing.
 *   3. **Agent Proposal + Ghost Preview** (`confirmTranscript`)
 *      -> attaches the active `XRSelectionContextBridge` snapshot (grab / point / gaze / explicit),
 *         builds an unapplied `AgentProposal` + `ProposalGhostDiff` (contextual deictic edit,
 *         external `XRVoiceAgentProposer`, or direct structured voice edit), and displays it in
 *         `ghost_preview` with V1 honesty labels (`isVerdict: false`). Zero `Project` mutation and
 *         zero Core Hub `Publish` messages happen at this stage.
 *   4. **Confirm & Apply** (`applyStagedProposal` / `applyPartialProposal`)
 *      -> enforces removal confirmation (2-step) and out-of-catalog confirmation gates via
 *         `ProposalActionController`, then publishes ONE atomic Core Hub `Publish` with
 *         `origin: "xr"` through `SharedSceneAdapter` / `onPublish`.
 *   5. **Single-Step Undo / Reject / Cancel** (`undoLastApplied`, `rejectProposal`, `cancel`)
 *      -> `undoLastApplied` emits ONE `Request(action: "undo", origin: "xr")` reversing the entire
 *         applied bundle; `rejectProposal` / `cancel` discard cleanly with zero wire emissions.
 */

export interface XRVoiceAgentSessionOptions {
  readonly config?: Partial<Omit<XRVoiceAgentConfig, "alwaysListeningAllowed" | "conversationalVoiceAllowed" | "autoApplyAllowed">>;
  readonly voiceConfig?: Partial<Omit<XRVoicePTTConfig, "alwaysListeningAllowed">>;
  readonly selectionConfig?: Partial<Omit<XRSelectionContextConfig, "alwaysListeningAllowed">>;
  readonly audioCapture?: XRVoiceAudioCapture | null;
  readonly sttClient?: XRVoiceSTTClient | null;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly grabController?: XRGrabController | null;
  readonly workbench?: XRWorkbenchController | null;
  readonly voiceController?: XRVoicePTTController | null;
  readonly selectionBridge?: XRSelectionContextBridge | null;
  readonly proposer?: XRVoiceAgentProposer | null;
  readonly catalogMaterials?: readonly Material[];
  readonly getProjectContext?: () => XRVoiceProjectContext & { readonly projectId?: string | null };
  readonly getWorkbenchTransform?: () => WorkbenchTransform;
  readonly idGenerator?: CommandIdGenerator;
  readonly declaredBy?: string;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
  readonly onRunRequest?: (message: RunRequest) => void;
  readonly onProposalStaged?: (staged: XRVoiceAgentStagedProposal) => void;
  readonly onApplyResult?: (result: XRVoiceAgentApplyResult) => void;
  readonly onStateChange?: (state: XRVoiceAgentSessionState) => void;
}

export interface XRVoiceAgentConfirmTranscriptOptions {
  readonly timeMs?: number;
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly declaredAt?: string;
  readonly asAgentPrompt?: boolean;
}

export interface XRVoiceAgentApplyOptions {
  readonly mode?: ProposalAcceptMode;
  readonly confirmRemovals?: boolean;
  readonly confirmOutOfCatalog?: boolean;
  readonly timeMs?: number;
  readonly baseRevision?: number;
}

export interface XRVoiceAgentAnchorOptions {
  readonly mode?: XRVoiceAgentAnchorMode;
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly handPoseYUp?: XRPoseTransform | null;
  readonly hand?: XRGrabHand | null;
  readonly workbenchTransform?: WorkbenchTransform;
}

function round6(value: number): number {
  const r = Math.round(value * 1e6) / 1e6;
  return Object.is(r, -0) ? 0 : r;
}

function computeViewerLockedPose(
  viewerPoseYUp: XRPoseTransform,
  distanceM: number,
  verticalOffsetM: number,
): XRPoseTransform {
  const q = normalizeQuat(viewerPoseYUp.orientation);
  const forward = rotateVec3ByQuat({ x: 0, y: 0, z: -1 }, q);
  return {
    position: {
      x: round6(viewerPoseYUp.position.x + forward.x * distanceM),
      y: round6(viewerPoseYUp.position.y + forward.y * distanceM + verticalOffsetM),
      z: round6(viewerPoseYUp.position.z + forward.z * distanceM),
    },
    orientation: q,
  };
}

export class XRVoiceAgentSession {
  private config: XRVoiceAgentConfig;
  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly grabController: XRGrabController | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly voiceController: XRVoicePTTController;
  private readonly selectionBridge: XRSelectionContextBridge;
  private readonly proposer: XRVoiceAgentProposer | null;
  private readonly catalogMaterials: readonly Material[];
  private readonly getProjectContextFn?: () => XRVoiceProjectContext & { readonly projectId?: string | null };
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly idGen: CommandIdGenerator;
  private readonly declaredBy: string;

  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly onRunRequest?: (message: RunRequest) => void;
  private readonly onProposalStaged?: (staged: XRVoiceAgentStagedProposal) => void;
  private readonly onApplyResult?: (result: XRVoiceAgentApplyResult) => void;
  private readonly onStateChange?: (state: XRVoiceAgentSessionState) => void;

  private readonly listeners = new Set<(state: XRVoiceAgentSessionState) => void>();
  private readonly unsubscribers: Array<() => void> = [];

  private anchorMode: XRVoiceAgentAnchorMode;
  private latestViewerPoseYUp: XRPoseTransform | null = null;
  private latestHandPoseYUp: XRPoseTransform | null = null;
  private latestHand: XRGrabHand | null = null;
  private latestInputSource: XRVoicePTTInputSource | "external" = "external";

  private activeActionController: ProposalActionController | null = null;
  private lastAppliedActionController: ProposalActionController | null = null;
  private lastAppliedProposalId: string | null = null;
  private proposeEpoch = 0;
  private turnCounter = 0;

  private state: XRVoiceAgentSessionState;

  constructor(options: XRVoiceAgentSessionOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_XR_VOICE_AGENT_CONFIG,
      ...options.config,
      alwaysListeningAllowed: false as const,
      conversationalVoiceAllowed: false as const,
      autoApplyAllowed: false as const,
    });

    this.sharedScene = options.sharedScene ?? null;
    this.grabController = options.grabController ?? null;
    this.workbench = options.workbench ?? null;
    this.proposer = options.proposer ?? null;
    this.catalogMaterials = options.catalogMaterials ?? [];
    this.getProjectContextFn = options.getProjectContext;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-va");
    this.declaredBy = options.declaredBy ?? XR_VOICE_AGENT_DECLARED_BY;
    this.anchorMode = this.config.defaultAnchorMode;

    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
    this.onRunRequest = options.onRunRequest;
    this.onProposalStaged = options.onProposalStaged;
    this.onApplyResult = options.onApplyResult;
    this.onStateChange = options.onStateChange;

    // Note: `voiceController` is intentionally NOT passed `sharedScene` or `onPublish` directly
    // when created internally, because `XRVoiceAgentSession` owns the ghost-preview & apply gate
    // so that NOTHING publishes to Core Hub until the ghost preview is explicitly confirmed.
    this.voiceController =
      options.voiceController ??
      new XRVoicePTTController({
        config: {
          ...options.voiceConfig,
          alwaysListeningAllowed: false,
        },
        audioCapture: options.audioCapture,
        sttClient: options.sttClient,
        grabController: options.grabController,
        getProjectContext: () => this.resolveVoiceProjectContext(),
        idGenerator: this.idGen,
        declaredBy: this.declaredBy,
      });

    this.selectionBridge =
      options.selectionBridge ??
      new XRSelectionContextBridge({
        config: {
          ...options.selectionConfig,
          alwaysListeningAllowed: false,
        },
        sharedScene: this.sharedScene,
        grabController: this.grabController,
        workbench: this.workbench,
        voiceController: this.voiceController,
        getWorkbenchTransform: this.getWorkbenchTransformFn,
        getProjectContext: () => this.resolveSelectionProjectContext(),
        catalogMaterials: this.catalogMaterials,
        idGenerator: this.idGen,
        declaredBy: this.declaredBy,
      });

    const initialSelection = this.selectionBridge.currentSnapshot;
    const initialVoice = this.voiceController.currentState;

    this.state = {
      phase: "idle",
      alwaysListeningAllowed: false,
      conversationalVoiceAllowed: false,
      autoApplyAllowed: false,
      honesty: XR_VOICE_AGENT_HONESTY_LABELS,
      spatialAnchor: this.computeSpatialAnchor(false, initialSelection),
      voice: initialVoice,
      selectionSnapshot: initialSelection,
      selectionContext: initialSelection.agent,
      transcriptConfirmation: initialVoice.confirmation,
      stagedProposal: null,
      lastTranscript: initialVoice.lastTranscript,
      lastRequestEnvelope: null,
      lastApplyResult: null,
      lastUndoResult: null,
      lastCommand: null,
      lastPublish: null,
      lastRequest: null,
      lastRunRequest: null,
      lastError: null,
      emittedPublishCount: 0,
      emittedRequestCount: 0,
      emittedRunRequestCount: 0,
      turnHistory: [],
      revision: 0,
    };

    this.unsubscribers.push(
      this.voiceController.subscribe((voiceState) => {
        this.syncFromVoiceState(voiceState);
      }),
    );

    this.unsubscribers.push(
      this.selectionBridge.subscribe((snapshot) => {
        this.syncFromSelectionSnapshot(snapshot);
      }),
    );
  }

  get currentState(): XRVoiceAgentSessionState {
    return this.state;
  }

  get currentConfig(): XRVoiceAgentConfig {
    return this.config;
  }

  get voice(): XRVoicePTTController {
    return this.voiceController;
  }

  get selection(): XRSelectionContextBridge {
    return this.selectionBridge;
  }

  subscribe(listener: (state: XRVoiceAgentSessionState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.proposeEpoch += 1;
    for (const unsub of this.unsubscribers) {
      unsub();
    }
    this.unsubscribers.length = 0;
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Spatial Panel Anchoring
  // -------------------------------------------------------------------------

  setAnchorMode(
    mode: XRVoiceAgentAnchorMode,
    options: Omit<XRVoiceAgentAnchorOptions, "mode"> = {},
  ): XRVoiceAgentSpatialAnchor {
    this.anchorMode = mode;
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
      this.voiceController.updateViewerPose(options.viewerPoseYUp);
    }
    if (options.handPoseYUp !== undefined) {
      this.latestHandPoseYUp = options.handPoseYUp;
    }
    if (options.hand !== undefined) {
      this.latestHand = options.hand;
    }
    const anchor = this.computeSpatialAnchor(
      this.shouldPanelBeVisible(this.state.phase),
      this.selectionBridge.currentSnapshot,
      options.workbenchTransform,
    );
    this.commitState({ spatialAnchor: anchor });
    return anchor;
  }

  updateSpatialPoses(options: XRVoiceAgentAnchorOptions = {}): XRVoiceAgentSpatialAnchor {
    if (options.mode) {
      this.anchorMode = options.mode;
    }
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
      this.voiceController.updateViewerPose(options.viewerPoseYUp);
    }
    if (options.handPoseYUp !== undefined) {
      this.latestHandPoseYUp = options.handPoseYUp;
    }
    if (options.hand !== undefined) {
      this.latestHand = options.hand;
    }
    const anchor = this.computeSpatialAnchor(
      this.shouldPanelBeVisible(this.state.phase),
      this.selectionBridge.currentSnapshot,
      options.workbenchTransform,
    );
    this.commitState({ spatialAnchor: anchor });
    return anchor;
  }

  // -------------------------------------------------------------------------
  // XR Selection Context Delegation (grab / point / gaze / explicit)
  // -------------------------------------------------------------------------

  stepPoint(sample: XRPointSample, timeMs?: number): XRSelectionContextSnapshot {
    return this.selectionBridge.stepPoint(sample, { timeMs });
  }

  stepGaze(sample: XRGazeSample, timeMs?: number): XRSelectionContextSnapshot {
    return this.selectionBridge.stepGaze(sample, { timeMs });
  }

  selectInstance(instanceId: string | null, timeMs?: number): XRSelectionContextSnapshot {
    return this.selectionBridge.selectInstance(instanceId, { timeMs });
  }

  // -------------------------------------------------------------------------
  // Step 1 & 2: Push-to-Talk -> Local STT -> Spatial Transcript Review
  // -------------------------------------------------------------------------

  async startRecording(
    inputSource: XRVoicePTTInputSource = "ui-button",
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoiceAgentSessionState> {
    this.latestInputSource = inputSource;
    this.proposeEpoch += 1;
    this.activeActionController = null;
    this.captureAnchorPosesFromStep(options);
    await this.voiceController.startRecording(inputSource, options);
    return this.state;
  }

  async stopRecording(
    options: XRVoiceIngestOptions & { readonly audioSample?: XRVoiceAudioSample } = {},
  ): Promise<XRVoiceAgentSessionState> {
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }
    await this.voiceController.stopRecording(options);
    return this.state;
  }

  async stepHandPinch(
    sample: XRVoiceHandPinchSample,
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoiceAgentSessionState> {
    this.latestInputSource = "hand-pinch";
    this.latestHand = sample.hand;
    this.captureAnchorPosesFromStep(options);
    await this.voiceController.stepHandPinch(sample, options);
    return this.state;
  }

  async stepControllerButton(
    sample: XRVoiceControllerSample,
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoiceAgentSessionState> {
    this.latestInputSource = "controller-button";
    this.latestHand = sample.hand;
    this.captureAnchorPosesFromStep(options);
    await this.voiceController.stepControllerButton(sample, options);
    return this.state;
  }

  async stepOpenXRPTT(
    pressed: boolean,
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoiceAgentSessionState> {
    this.latestInputSource = "openxr-action";
    this.captureAnchorPosesFromStep(options);
    await this.voiceController.stepOpenXRPTT(pressed, options);
    return this.state;
  }

  async ingestAudioSample(
    sample: XRVoiceAudioSample,
    options: XRVoiceIngestOptions = {},
  ): Promise<XRVoiceAgentSessionState> {
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }
    await this.voiceController.ingestAudioSample(sample, options);
    return this.state;
  }

  ingestTranscript(
    transcript: XRVoiceTranscript | string,
    options: XRVoiceIngestOptions = {},
  ): XRVoiceAgentSessionState {
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }
    this.proposeEpoch += 1;
    this.activeActionController = null;
    this.voiceController.ingestTranscript(transcript, options);
    return this.state;
  }

  editTranscript(
    newText: string,
    options: XRVoiceIngestOptions = {},
  ): XRVoiceAgentSessionState {
    this.voiceController.editTranscript(newText, options);
    return this.state;
  }

  // -------------------------------------------------------------------------
  // Step 3: Transcript Confirmation -> Agent Proposal + Ghost Preview
  // -------------------------------------------------------------------------

  /**
   * Explicitly confirm the displayed spatial STT transcript and advance to proposal + ghost
   * preview (for design edits) or validated non-edit dispatch (`undo`/`redo`/`run`).
   *
   * Invariants:
   * - Design edits NEVER publish directly here — they always stage an unapplied `AgentProposal`
   *   with `ProposalGhostDiff` (`phase: "ghost_preview"`), requiring explicit confirmation in
   *   `applyStagedProposal` before any Core Hub `Publish` (`origin: "xr"`) is emitted.
   * - Forbidden (`rejected`) utterances are blocked cleanly with `code: "forbidden"`.
   */
  async confirmTranscript(
    options: XRVoiceAgentConfirmTranscriptOptions = {},
  ): Promise<XRVoiceAgentSessionState> {
    const now = options.timeMs ?? Date.now();
    const pending = this.voiceController.currentState.confirmation;
    if (!pending) {
      return this.state;
    }

    if (now > pending.expiresAtMs) {
      this.voiceController.cancel();
      this.recordTurn({
        transcript: pending.displayTranscript,
        actionKind: pending.command.action,
        outcome: "cancelled",
        targetInstanceIds: [],
        proposalId: null,
        emittedOrigin: null,
        summary: "인식문 확인 시간이 만료되어 취소되었습니다.",
        completedAtMs: now,
      });
      return this.commitState({
        phase: "cancelled",
        transcriptConfirmation: null,
        stagedProposal: null,
        lastError: "확인 시간이 만료되어 음성 명령이 취소되었습니다.",
        spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
      });
    }

    if (pending.command.status === "rejected") {
      const reasonMsg =
        pending.command.reasons[0]?.message ??
        "행성 상수·물성 카탈로그·판정 결과를 변경할 수 없습니다.";
      this.recordTurn({
        transcript: pending.displayTranscript,
        actionKind: "rejected",
        outcome: "rejected",
        targetInstanceIds: [],
        proposalId: null,
        emittedOrigin: null,
        summary: reasonMsg,
        completedAtMs: now,
      });
      return this.commitState({
        phase: "rejected",
        stagedProposal: null,
        lastError: reasonMsg,
      });
    }

    const ctx = this.resolveProjectContext(options.project, options.baseRevision);
    const project = ctx.project;
    const baseRevision = ctx.baseRevision;

    // Build XR selection-context request envelope regardless of whether the utterance parsed
    // as a direct command or a contextual/freeform agent request (XR-04b).
    const requestEnvelope = this.selectionBridge.createAgentRequest(pending.displayTranscript, {
      timeMs: now,
      project,
      baseRevision,
      inputChannel: "voice",
    });

    const voiceEnvelope: XRVoiceAgentEnvelope = {
      id: this.idGen.next("xr-vmsg"),
      origin: "xr",
      inputChannel: "voice",
      confirmedTranscript: pending.displayTranscript,
      language: pending.command.language,
      confidence: pending.command.confidence,
      selectedInstanceId:
        requestEnvelope.deictic.primaryInstanceId ?? pending.selectedInstanceId ?? null,
      extractedCommand: pending.command,
      corePublish: null,
      coreRequest: null,
      coreRunRequest: null,
      confirmedAtMs: now,
    };

    const requestWithVoice: XRAgentRequestEnvelope = {
      ...requestEnvelope,
      voiceEnvelope,
    };

    // Fast path for non-edit commands (undo / redo / preview run / verdict request) when
    // parsed directly and not overridden as freeform prompt.
    if (
      !options.asAgentPrompt &&
      pending.command.status === "parsed" &&
      (pending.command.action === "undo" ||
        pending.command.action === "redo" ||
        pending.command.action === "run")
    ) {
      return this.dispatchNonEditVoiceCommand(
        pending.displayTranscript,
        pending.command,
        requestWithVoice,
        project,
        baseRevision,
        options.declaredAt,
        now,
      );
    }

    const epoch = ++this.proposeEpoch;
    this.commitState({
      phase: "proposing",
      lastRequestEnvelope: requestWithVoice,
      lastError: null,
      spatialAnchor: this.computeSpatialAnchor(true, this.selectionBridge.currentSnapshot),
    });

    // Check if there is an active project before synthesizing proposals.
    if (!project) {
      const msg = "열린 프로젝트가 없어 변경안을 생성할 수 없습니다.";
      this.recordTurn({
        transcript: pending.displayTranscript,
        actionKind: pending.command.action,
        outcome: "error",
        targetInstanceIds: [],
        proposalId: null,
        emittedOrigin: null,
        summary: msg,
        completedAtMs: now,
      });
      return this.commitState({
        phase: "error",
        stagedProposal: null,
        lastError: msg,
      });
    }

    // 1. Contextual deictic proposal path (`XR-04b`, e.g. "이것을 더 가볍게", "이 부품 재질을 탄소섬유로"):
    //    Attempt contextual proposal first when the voice parser yielded `needs_review` / `agent_prompt`
    //    OR when the user explicitly asked for freeform agent proposal (`asAgentPrompt: true`).
    const shouldTryContextualFirst =
      Boolean(options.asAgentPrompt) ||
      pending.command.status === "needs_review" ||
      pending.command.action === "agent_prompt";

    if (shouldTryContextualFirst) {
      const contextual = this.selectionBridge.proposeFromVoiceEnvelope(voiceEnvelope, {
        project,
        baseRevision,
        timeMs: now,
        catalogMaterials: this.catalogMaterials,
        declaredAt: options.declaredAt,
      });

      if (epoch !== this.proposeEpoch) {
        return this.state;
      }

      if (contextual.status === "rejected") {
        const msg = contextual.reasons[0]?.message ?? contextual.summary;
        this.recordTurn({
          transcript: pending.displayTranscript,
          actionKind: "rejected",
          outcome: "rejected",
          targetInstanceIds: contextual.targetInstanceIds,
          proposalId: null,
          emittedOrigin: null,
          summary: msg,
          completedAtMs: now,
        });
        return this.commitState({
          phase: "rejected",
          lastRequestEnvelope: contextual.requestEnvelope,
          stagedProposal: null,
          lastError: msg,
        });
      }

      if (contextual.status === "proposed" && contextual.proposal && contextual.ghostDiff) {
        return this.stageProposal({
          source: "deictic_context",
          actionKind: "agent_prompt",
          confirmedTranscript: pending.displayTranscript,
          proposal: contextual.proposal,
          ghostDiff: contextual.ghostDiff,
          targetInstanceIds: contextual.targetInstanceIds,
          requestEnvelope: contextual.requestEnvelope,
          voiceEnvelope,
          contextualResult: contextual,
          requiresDoubleConfirm: contextual.ghostDiff.hasRemovals,
          now,
        });
      }

      if (contextual.status === "needs_selection" && !this.proposer) {
        const msg = contextual.reasons[0]?.message ?? contextual.summary;
        this.recordTurn({
          transcript: pending.displayTranscript,
          actionKind: pending.command.action,
          outcome: "needs_selection",
          targetInstanceIds: [],
          proposalId: null,
          emittedOrigin: null,
          summary: msg,
          completedAtMs: now,
        });
        return this.commitState({
          phase: "transcript_review",
          lastRequestEnvelope: contextual.requestEnvelope,
          stagedProposal: null,
          lastError: msg,
        });
      }

      // Fall through to external `XRVoiceAgentProposer` if wired.
      if (this.proposer) {
        return this.invokeExternalProposer({
          epoch,
          actionKind: "agent_prompt",
          confirmedTranscript: pending.displayTranscript,
          requestEnvelope: contextual.requestEnvelope,
          voiceEnvelope,
          project,
          baseRevision,
          contextualResult: contextual,
          now,
        });
      }

      const fallbackMsg =
        contextual.reasons[0]?.message ??
        (pending.command.reviewPrompt || "인식문으로 변경안을 만들지 못했습니다. 문구를 수정하거나 부품을 선택해 주세요.");
      return this.commitState({
        phase: "transcript_review",
        lastRequestEnvelope: contextual.requestEnvelope,
        stagedProposal: null,
        lastError: fallbackMsg,
      });
    }

    // 2. Direct structured voice edit path (`add`, `move`, `rotate`, `delete`, `duplicate`, `planet_switch`):
    //    Translate into Core Command -> project into non-mutating `AgentProposal` + `ProposalGhostDiff`
    //    so the user ALWAYS sees a spatial ghost preview before anything is published!
    const commandId = this.idGen.next("xr-cmd");
    const built = buildXrVoiceCoreMessages({
      extracted: pending.command,
      project,
      baseRevision,
      commandId,
      declaredBy: this.declaredBy,
      declaredAt: options.declaredAt,
    });

    if (!built.ok || !built.command) {
      // If direct build failed (e.g. needs external proposer), try external proposer if present.
      if (this.proposer) {
        return this.invokeExternalProposer({
          epoch,
          actionKind: pending.command.action,
          confirmedTranscript: pending.displayTranscript,
          requestEnvelope: requestWithVoice,
          voiceEnvelope,
          project,
          baseRevision,
          contextualResult: null,
          now,
        });
      }
      const msg = built.reasons[0]?.message ?? built.summary;
      return this.commitState({
        phase: "error",
        stagedProposal: null,
        lastError: msg,
      });
    }

    const proposalId = this.idGen.next("xr-prop");
    const directBuilt = buildDirectVoiceProposal({
      proposalId,
      baseProject: project,
      baseRevision,
      extracted: pending.command,
      built,
      requestEnvelope: requestWithVoice,
    });

    if (!directBuilt) {
      return this.commitState({
        phase: "error",
        stagedProposal: null,
        lastError: "변경안 고스트 미리보기를 구성할 수 없습니다.",
      });
    }

    return this.stageProposal({
      source: "direct_voice_command",
      actionKind: pending.command.action,
      confirmedTranscript: pending.displayTranscript,
      proposal: directBuilt.proposal,
      ghostDiff: directBuilt.ghostDiff,
      targetInstanceIds: directBuilt.targetInstanceIds,
      requestEnvelope: requestWithVoice,
      voiceEnvelope,
      contextualResult: null,
      requiresDoubleConfirm: pending.command.requiresDoubleConfirm || directBuilt.ghostDiff.hasRemovals,
      now,
    });
  }

  // -------------------------------------------------------------------------
  // Step 4: Ghost Preview Controls & Explicit Apply -> Core Hub `origin: "xr"`
  // -------------------------------------------------------------------------

  /** Toggle one change item in the staged ghost preview (dependency-closed partial accept). */
  toggleProposalItem(itemId: string, selected?: boolean): XRVoiceAgentSessionState {
    if (!this.activeActionController || !this.state.stagedProposal) {
      return this.state;
    }
    const nextActionState = this.activeActionController.toggleItem(itemId, selected);
    return this.commitState({
      stagedProposal: {
        ...this.state.stagedProposal,
        actionState: nextActionState,
      },
      lastError: null,
    });
  }

  /** Explicitly confirm destructive instance removals in the staged ghost preview. */
  confirmProposalRemovals(confirmed = true): XRVoiceAgentSessionState {
    if (!this.activeActionController || !this.state.stagedProposal) {
      return this.state;
    }
    const nextActionState = this.activeActionController.confirmRemovals(confirmed);
    return this.commitState({
      stagedProposal: {
        ...this.state.stagedProposal,
        actionState: nextActionState,
        removalConfirmationStep: confirmed
          ? Math.max(1, this.state.stagedProposal.removalConfirmationStep)
          : 0,
      },
      lastError: null,
    });
  }

  /** Explicitly confirm out-of-catalog findings in the staged ghost preview (G-04 / V5). */
  confirmProposalOutOfCatalog(findingId?: string): XRVoiceAgentSessionState {
    if (!this.activeActionController || !this.state.stagedProposal) {
      return this.state;
    }
    const nextActionState = findingId
      ? this.activeActionController.confirmOutOfCatalog(findingId, true)
      : this.activeActionController.confirmAllOutOfCatalog();
    return this.commitState({
      stagedProposal: {
        ...this.state.stagedProposal,
        actionState: nextActionState,
      },
      lastError: null,
    });
  }

  /**
   * Explicitly confirm & apply the staged ghost preview, publishing ONE atomic Core Hub
   * `Publish` message with `origin: "xr"`.
   *
   * - Destructive removal proposals require 2 explicit confirmations (unless `confirmRemovals: true`
   *   was already acknowledged on the first step).
   * - Out-of-catalog findings require explicit confirmation (G-04).
   * - Never mutates `Project` directly (D1).
   */
  applyStagedProposal(options: XRVoiceAgentApplyOptions = {}): XRVoiceAgentApplyResult {
    const now = options.timeMs ?? Date.now();
    const staged = this.state.stagedProposal;
    const controller = this.activeActionController;

    if (!staged || !controller || this.state.phase !== "ghost_preview") {
      return {
        ok: false,
        phase: this.state.phase,
        proposalId: staged?.proposalId ?? null,
        actionKind: staged?.actionKind ?? null,
        confirmedTranscript: staged?.confirmedTranscript ?? "",
        publish: null,
        request: null,
        runRequest: null,
        runLabel: null,
        targetInstanceIds: [],
        reasons: [{ code: "invalid_command", message: "적용할 변경안 고스트 미리보기가 없습니다." }],
        message: "적용할 변경안 고스트 미리보기가 없습니다.",
        appliedAtMs: now,
      };
    }

    if (now > staged.expiresAtMs) {
      this.activeActionController = null;
      this.recordTurn({
        transcript: staged.confirmedTranscript,
        actionKind: staged.actionKind,
        outcome: "cancelled",
        targetInstanceIds: staged.targetInstanceIds,
        proposalId: staged.proposalId,
        emittedOrigin: null,
        summary: "변경안 미리보기 시간이 만료되어 취소되었습니다.",
        completedAtMs: now,
      });
      this.commitState({
        phase: "cancelled",
        stagedProposal: null,
        spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
        lastError: "변경안 미리보기 시간이 만료되어 취소되었습니다.",
      });
      const expired: XRVoiceAgentApplyResult = {
        ok: false,
        phase: "cancelled",
        proposalId: staged.proposalId,
        actionKind: staged.actionKind,
        confirmedTranscript: staged.confirmedTranscript,
        publish: null,
        request: null,
        runRequest: null,
        runLabel: null,
        targetInstanceIds: staged.targetInstanceIds,
        reasons: [{ code: "invalid_command", message: "변경안 미리보기 시간이 만료되었습니다." }],
        message: "변경안 미리보기 시간이 만료되어 취소되었습니다.",
        appliedAtMs: now,
      };
      this.onApplyResult?.(expired);
      return expired;
    }

    // Two-step confirmation gate for destructive removals (`delete` / `ghostDiff.hasRemovals`).
    const hasSelectedRemovals =
      staged.requiresDoubleConfirm ||
      staged.ghostDiff.hasRemovals;
    if (hasSelectedRemovals && !controller.state.removalsConfirmed) {
      if (options.confirmRemovals) {
        controller.confirmRemovals(true);
      } else if (staged.removalConfirmationStep === 0) {
        const nextActionState = controller.confirmRemovals(true);
        const msg = "삭제가 포함된 변경안입니다. 한 번 더 확인해 최종 적용해 주세요 (1/2).";
        this.commitState({
          stagedProposal: {
            ...staged,
            actionState: nextActionState,
            removalConfirmationStep: 1,
          },
          lastError: null,
        });
        const pendingSecond: XRVoiceAgentApplyResult = {
          ok: false,
          phase: "ghost_preview",
          proposalId: staged.proposalId,
          actionKind: staged.actionKind,
          confirmedTranscript: staged.confirmedTranscript,
          publish: null,
          request: null,
          runRequest: null,
          runLabel: null,
          targetInstanceIds: staged.targetInstanceIds,
          reasons: [{ code: "invalid_command", message: msg }],
          message: msg,
          appliedAtMs: now,
        };
        this.onApplyResult?.(pendingSecond);
        return pendingSecond;
      }
    }

    if (options.confirmOutOfCatalog) {
      controller.confirmAllOutOfCatalog();
    }

    const mode: ProposalAcceptMode = options.mode ?? "all";
    const acceptResult =
      mode === "partial"
        ? controller.acceptPartial({
            forceConfirmRemovals: options.confirmRemovals,
            forceConfirmOutOfCatalog: options.confirmOutOfCatalog,
          })
        : controller.acceptAll({
            forceConfirmRemovals: options.confirmRemovals,
            forceConfirmOutOfCatalog: options.confirmOutOfCatalog,
          });

    if (!acceptResult.ok || !acceptResult.publish || !acceptResult.plan?.command) {
      const msg =
        acceptResult.gate.reason ??
        acceptResult.state.lastGateError ??
        "변경안 적용 조건을 충족하지 못했습니다.";
      this.commitState({
        stagedProposal: {
          ...staged,
          actionState: acceptResult.state,
        },
        lastError: msg,
      });
      const blocked: XRVoiceAgentApplyResult = {
        ok: false,
        phase: "ghost_preview",
        proposalId: staged.proposalId,
        actionKind: staged.actionKind,
        confirmedTranscript: staged.confirmedTranscript,
        publish: null,
        request: null,
        runRequest: null,
        runLabel: null,
        targetInstanceIds: staged.targetInstanceIds,
        reasons: [{ code: "invalid_command", message: msg }],
        message: msg,
        appliedAtMs: now,
      };
      this.onApplyResult?.(blocked);
      return blocked;
    }

    this.commitState({ phase: "applying", lastError: null });

    const command = acceptResult.plan.command;
    const baseRevision =
      options.baseRevision ??
      this.sharedScene?.documentState.revision ??
      this.getProjectContextFn?.().baseRevision ??
      staged.proposal.baseRevision;

    let publish: Publish;
    if (this.sharedScene) {
      publish = this.sharedScene.publishXrCommand(command, acceptResult.publish.id);
    } else {
      publish = buildPublishMessage({
        id: acceptResult.publish.id,
        baseRevision,
        command,
        origin: "xr",
      });
    }

    this.onPublish?.(publish);

    // Clear PTT confirmation state cleanly now that the turn has been applied.
    this.voiceController.reset();

    this.lastAppliedActionController = controller;
    this.lastAppliedProposalId = staged.proposalId;
    this.activeActionController = null;

    const summary =
      mode === "partial"
        ? `${staged.proposal.title} 일부 적용 완료 (${acceptResult.plan.selectedItemIds.length}개 항목)`
        : `${staged.proposal.title} 적용 완료`;

    const result: XRVoiceAgentApplyResult = {
      ok: true,
      phase: "applied",
      proposalId: staged.proposalId,
      actionKind: staged.actionKind,
      confirmedTranscript: staged.confirmedTranscript,
      publish,
      request: null,
      runRequest: null,
      runLabel: null,
      targetInstanceIds: staged.targetInstanceIds,
      reasons: [],
      message: summary,
      appliedAtMs: now,
    };

    this.recordTurn({
      transcript: staged.confirmedTranscript,
      actionKind: staged.actionKind,
      outcome: "applied",
      targetInstanceIds: staged.targetInstanceIds,
      proposalId: staged.proposalId,
      emittedOrigin: "xr",
      summary,
      completedAtMs: now,
    });

    this.commitState({
      phase: "applied",
      transcriptConfirmation: null,
      stagedProposal: null,
      lastApplyResult: result,
      lastCommand: command,
      lastPublish: publish,
      lastError: null,
      emittedPublishCount: this.state.emittedPublishCount + 1,
      spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
    });

    this.onApplyResult?.(result);
    return result;
  }

  /**
   * Request a single-step Core Hub `undo` (`origin: "xr"`) reversing the entire last applied
   * XR voice agent bundle (`G-03c` / `C-02b`).
   */
  undoLastApplied(timeMs: number = Date.now()): XRVoiceAgentUndoResult {
    const controller = this.lastAppliedActionController;
    const proposalId = this.lastAppliedProposalId;

    if (!controller || !proposalId) {
      return {
        ok: false,
        proposalId: null,
        request: null,
        message: "되돌릴 수 있는 최근 적용 변경안이 없습니다.",
        undoneAtMs: timeMs,
      };
    }

    const undoRes = controller.undo();
    if (!undoRes.ok || !undoRes.request) {
      return {
        ok: false,
        proposalId,
        request: null,
        message: "변경안 되돌리기 요청을 생성할 수 없습니다.",
        undoneAtMs: timeMs,
      };
    }

    const request: Request = this.sharedScene
      ? this.sharedScene.requestXrHistory("undo", undoRes.request.id)
      : buildUndoRedoRequest({
          id: undoRes.request.id,
          action: "undo",
          origin: "xr",
        });

    this.onRequest?.(request);
    this.lastAppliedActionController = null;
    this.lastAppliedProposalId = null;

    const result: XRVoiceAgentUndoResult = {
      ok: true,
      proposalId,
      request,
      message: "방금 적용한 변경안을 1단계로 되돌렸습니다.",
      undoneAtMs: timeMs,
    };

    this.recordTurn({
      transcript: this.state.lastApplyResult?.confirmedTranscript ?? "undo",
      actionKind: "undo",
      outcome: "undone",
      targetInstanceIds: this.state.lastApplyResult?.targetInstanceIds ?? [],
      proposalId,
      emittedOrigin: "xr",
      summary: result.message,
      completedAtMs: timeMs,
    });

    this.commitState({
      phase: "undone",
      lastUndoResult: result,
      lastRequest: request,
      emittedRequestCount: this.state.emittedRequestCount + 1,
      lastError: null,
    });

    return result;
  }

  /** Reject the staged ghost preview with zero Core Hub emissions and zero `Project` mutation. */
  rejectProposal(timeMs: number = Date.now()): XRVoiceAgentSessionState {
    const staged = this.state.stagedProposal;
    if (!staged) return this.state;

    this.activeActionController?.reject();
    this.activeActionController = null;
    this.voiceController.reset();

    this.recordTurn({
      transcript: staged.confirmedTranscript,
      actionKind: staged.actionKind,
      outcome: "rejected",
      targetInstanceIds: staged.targetInstanceIds,
      proposalId: staged.proposalId,
      emittedOrigin: null,
      summary: `${staged.proposal.title} 거절됨`,
      completedAtMs: timeMs,
    });

    return this.commitState({
      phase: "rejected",
      transcriptConfirmation: null,
      stagedProposal: null,
      lastError: null,
      spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
    });
  }

  /** Cancel any active recording, transcription, transcript review, or ghost preview cleanly. */
  async cancel(timeMs: number = Date.now()): Promise<XRVoiceAgentSessionState> {
    this.proposeEpoch += 1;
    const prevTranscript =
      this.state.stagedProposal?.confirmedTranscript ??
      this.state.transcriptConfirmation?.displayTranscript ??
      "";
    const prevAction =
      this.state.stagedProposal?.actionKind ??
      this.state.transcriptConfirmation?.command.action ??
      null;
    const prevProposalId = this.state.stagedProposal?.proposalId ?? null;
    const prevTargets = this.state.stagedProposal?.targetInstanceIds ?? [];

    this.activeActionController = null;
    if (this.voiceController.currentState.recording.active) {
      await this.voiceController.cancelRecording(timeMs);
    } else {
      this.voiceController.cancel();
    }

    if (prevTranscript.length > 0 || prevProposalId !== null) {
      this.recordTurn({
        transcript: prevTranscript,
        actionKind: prevAction,
        outcome: "cancelled",
        targetInstanceIds: prevTargets,
        proposalId: prevProposalId,
        emittedOrigin: null,
        summary: "XR 음성 에이전트 요청 취소됨",
        completedAtMs: timeMs,
      });
    }

    return this.commitState({
      phase: "cancelled",
      transcriptConfirmation: null,
      stagedProposal: null,
      lastError: null,
      spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
    });
  }

  /** Return session cleanly to `idle`. */
  reset(): XRVoiceAgentSessionState {
    this.proposeEpoch += 1;
    this.activeActionController = null;
    this.voiceController.reset();
    return this.commitState({
      phase: "idle",
      transcriptConfirmation: null,
      stagedProposal: null,
      lastError: null,
      spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
    });
  }

  /** Advance clock-driven timers (recording max length, transcript timeout, ghost preview expiry). */
  async tick(timeMs: number = Date.now()): Promise<XRVoiceAgentSessionState> {
    await this.voiceController.tick(timeMs);

    const staged = this.state.stagedProposal;
    if (staged && timeMs > staged.expiresAtMs) {
      this.activeActionController = null;
      this.recordTurn({
        transcript: staged.confirmedTranscript,
        actionKind: staged.actionKind,
        outcome: "cancelled",
        targetInstanceIds: staged.targetInstanceIds,
        proposalId: staged.proposalId,
        emittedOrigin: null,
        summary: "변경안 미리보기 시간이 만료되어 취소되었습니다.",
        completedAtMs: timeMs,
      });
      return this.commitState({
        phase: "cancelled",
        stagedProposal: null,
        lastError: "변경안 미리보기 시간이 만료되어 취소되었습니다.",
        spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
      });
    }

    return this.state;
  }

  // -------------------------------------------------------------------------
  // Internal orchestration helpers
  // -------------------------------------------------------------------------

  private async invokeExternalProposer(params: {
    readonly epoch: number;
    readonly actionKind: XRVoiceActionKind;
    readonly confirmedTranscript: string;
    readonly requestEnvelope: XRAgentRequestEnvelope;
    readonly voiceEnvelope: XRVoiceAgentEnvelope;
    readonly project: Project;
    readonly baseRevision: number;
    readonly contextualResult: XRContextualProposalResult | null;
    readonly now: number;
  }): Promise<XRVoiceAgentSessionState> {
    if (!this.proposer) return this.state;

    let rawProposal: AgentProposal | null;
    try {
      rawProposal = await this.proposer.propose({
        requestEnvelope: params.requestEnvelope,
        voiceEnvelope: params.voiceEnvelope,
        project: params.project,
        baseRevision: params.baseRevision,
      });
    } catch (err) {
      if (params.epoch !== this.proposeEpoch) return this.state;
      const msg = err instanceof Error ? err.message : "에이전트 변경안 생성 중 오류가 발생했습니다.";
      this.recordTurn({
        transcript: params.confirmedTranscript,
        actionKind: params.actionKind,
        outcome: "error",
        targetInstanceIds: params.requestEnvelope.deictic.targetInstanceIds,
        proposalId: null,
        emittedOrigin: null,
        summary: msg,
        completedAtMs: params.now,
      });
      return this.commitState({
        phase: "error",
        stagedProposal: null,
        lastError: msg,
      });
    }

    if (params.epoch !== this.proposeEpoch) {
      return this.state;
    }

    if (!rawProposal) {
      const msg = "에이전트가 적용 가능한 변경안을 반환하지 않았습니다.";
      return this.commitState({
        phase: "transcript_review",
        stagedProposal: null,
        lastError: msg,
      });
    }

    const honestProposal = enforceHonestProposalExplanation(rawProposal);
    const ghostDiff = computeProposalGhostDiff(honestProposal);
    const targetIds = extractTargetInstanceIdsFromCommand(honestProposal.command);

    return this.stageProposal({
      source: "external_agent",
      actionKind: params.actionKind,
      confirmedTranscript: params.confirmedTranscript,
      proposal: honestProposal,
      ghostDiff,
      targetInstanceIds:
        targetIds.length > 0 ? targetIds : params.requestEnvelope.deictic.targetInstanceIds,
      requestEnvelope: params.requestEnvelope,
      voiceEnvelope: params.voiceEnvelope,
      contextualResult: params.contextualResult,
      requiresDoubleConfirm: ghostDiff.hasRemovals,
      now: params.now,
    });
  }

  private stageProposal(params: {
    readonly source: XRVoiceAgentStagedProposal["source"];
    readonly actionKind: XRVoiceActionKind;
    readonly confirmedTranscript: string;
    readonly proposal: AgentProposal;
    readonly ghostDiff: ProposalGhostDiff;
    readonly targetInstanceIds: readonly string[];
    readonly requestEnvelope: XRAgentRequestEnvelope;
    readonly voiceEnvelope: XRVoiceAgentEnvelope;
    readonly contextualResult: XRContextualProposalResult | null;
    readonly requiresDoubleConfirm: boolean;
    readonly now: number;
  }): XRVoiceAgentSessionState {
    const honestProposal = enforceHonestProposalExplanation(params.proposal);
    const actionController = new ProposalActionController(honestProposal, {
      origin: "xr",
      undoOrigin: "xr",
      idGenerator: this.idGen,
      forceBatch: false,
    });
    this.activeActionController = actionController;

    const actionState: ProposalActionState = actionController.state;
    const staged: XRVoiceAgentStagedProposal = {
      proposalId: honestProposal.id,
      source: params.source,
      actionKind: params.actionKind,
      confirmedTranscript: params.confirmedTranscript,
      proposal: honestProposal,
      ghostDiff: params.ghostDiff,
      actionState,
      targetInstanceIds: params.targetInstanceIds,
      requestEnvelope: params.requestEnvelope,
      voiceEnvelope: params.voiceEnvelope,
      contextualResult: params.contextualResult,
      explanationLabel: honestProposal.explanation?.label ?? XR_VOICE_AGENT_EXPLANATION_LABEL,
      ghostHonestyLabel: XR_VOICE_AGENT_GHOST_HONESTY_LABEL,
      requiresDoubleConfirm: params.requiresDoubleConfirm,
      removalConfirmationStep: 0,
      stagedAtMs: params.now,
      expiresAtMs: params.now + this.config.proposalTimeoutMs,
    };

    const anchor = this.computeSpatialAnchor(true, this.selectionBridge.currentSnapshot);
    const nextState = this.commitState({
      phase: "ghost_preview",
      lastRequestEnvelope: params.requestEnvelope,
      stagedProposal: staged,
      lastError: null,
      spatialAnchor: anchor,
    });

    this.onProposalStaged?.(staged);
    return nextState;
  }

  private dispatchNonEditVoiceCommand(
    confirmedTranscript: string,
    extracted: XRVoiceAgentEnvelope["extractedCommand"],
    requestEnvelope: XRAgentRequestEnvelope,
    project: Project | null,
    baseRevision: number,
    declaredAt: string | undefined,
    now: number,
  ): XRVoiceAgentSessionState {
    const commandId = this.idGen.next("xr-cmd");
    const built = buildXrVoiceCoreMessages({
      extracted,
      project,
      baseRevision,
      commandId,
      declaredBy: this.declaredBy,
      declaredAt,
    });

    if (!built.ok) {
      const msg = built.reasons[0]?.message ?? built.summary;
      return this.commitState({
        phase: "error",
        lastError: msg,
      });
    }

    let request = built.request;
    const runRequest = built.runRequest;

    if (request) {
      if (this.sharedScene) {
        request = this.sharedScene.requestXrHistory(request.action, request.id);
      }
      this.onRequest?.(request);
    }

    if (runRequest) {
      this.onRunRequest?.(runRequest);
    }

    const runLabel =
      built.runMode === "preview"
        ? (built.runLabel ?? XR_VOICE_AGENT_RUN_HONESTY_LABEL)
        : null;

    this.voiceController.reset();

    const applyResult: XRVoiceAgentApplyResult = {
      ok: true,
      phase: "applied",
      proposalId: null,
      actionKind: extracted.action,
      confirmedTranscript,
      publish: null,
      request,
      runRequest,
      runLabel,
      targetInstanceIds: [],
      reasons: [],
      message: built.summary,
      appliedAtMs: now,
    };

    this.recordTurn({
      transcript: confirmedTranscript,
      actionKind: extracted.action,
      outcome: "applied",
      targetInstanceIds: [],
      proposalId: null,
      emittedOrigin: request ? "xr" : null,
      summary: built.summary,
      completedAtMs: now,
    });

    const next = this.commitState({
      phase: "applied",
      transcriptConfirmation: null,
      stagedProposal: null,
      lastRequestEnvelope: requestEnvelope,
      lastApplyResult: applyResult,
      lastRequest: request ?? this.state.lastRequest,
      lastRunRequest: runRequest ?? this.state.lastRunRequest,
      lastError: null,
      emittedRequestCount: this.state.emittedRequestCount + (request ? 1 : 0),
      emittedRunRequestCount: this.state.emittedRunRequestCount + (runRequest ? 1 : 0),
      spatialAnchor: this.computeSpatialAnchor(false, this.selectionBridge.currentSnapshot),
    });

    this.onApplyResult?.(applyResult);
    return next;
  }

  private syncFromVoiceState(voiceState: XRVoicePTTState): void {
    // Do not clobber an active ghost preview or applying/applied transition when the voice
    // controller is reset internally by this orchestrator.
    if (
      this.state.stagedProposal &&
      (voiceState.phase === "idle" || voiceState.phase === "dispatched")
    ) {
      return;
    }

    let nextPhase: XRVoiceAgentPhase = this.state.phase;
    switch (voiceState.phase) {
      case "recording":
        nextPhase = "recording";
        break;
      case "transcribing":
        nextPhase = "transcribing";
        break;
      case "awaiting_confirmation":
      case "awaiting_second_confirmation":
      case "needs_review":
        nextPhase = "transcript_review";
        break;
      case "rejected":
        nextPhase = "rejected";
        break;
      case "cancelled":
        if (!this.state.stagedProposal) nextPhase = "cancelled";
        break;
      case "error":
        nextPhase = "error";
        break;
      case "idle":
        if (this.state.phase === "recording" || this.state.phase === "transcribing" || this.state.phase === "transcript_review") {
          nextPhase = "idle";
        }
        break;
      default:
        break;
    }

    const clearStaged =
      nextPhase === "recording" ||
      nextPhase === "transcribing" ||
      nextPhase === "transcript_review" ||
      nextPhase === "rejected" ||
      nextPhase === "error";

    if (clearStaged) {
      this.activeActionController = null;
    }

    const visible = this.shouldPanelBeVisible(nextPhase);
    const anchor = this.computeSpatialAnchor(visible, this.selectionBridge.currentSnapshot);

    this.commitState({
      phase: nextPhase,
      voice: voiceState,
      transcriptConfirmation: voiceState.confirmation,
      stagedProposal: clearStaged ? null : this.state.stagedProposal,
      lastTranscript: voiceState.lastTranscript,
      lastError: voiceState.lastError,
      spatialAnchor: anchor,
    });
  }

  private syncFromSelectionSnapshot(snapshot: XRSelectionContextSnapshot): void {
    const visible = this.shouldPanelBeVisible(this.state.phase);
    const anchor = this.computeSpatialAnchor(visible, snapshot);
    this.commitState({
      selectionSnapshot: snapshot,
      selectionContext: snapshot.agent,
      spatialAnchor: anchor,
    });
  }

  private shouldPanelBeVisible(phase: XRVoiceAgentPhase): boolean {
    return (
      phase === "recording" ||
      phase === "transcribing" ||
      phase === "transcript_review" ||
      phase === "proposing" ||
      phase === "ghost_preview" ||
      phase === "rejected" ||
      phase === "error"
    );
  }

  private computeSpatialAnchor(
    visible: boolean,
    selectionSnapshot: XRSelectionContextSnapshot,
    overrideWorkbench?: WorkbenchTransform,
  ): XRVoiceAgentSpatialAnchor {
    const mode = this.anchorMode;
    const viewerPose = isFinitePose(this.latestViewerPoseYUp) ? this.latestViewerPoseYUp : null;
    const handPose = isFinitePose(this.latestHandPoseYUp) ? this.latestHandPoseYUp : null;
    const wbTransform =
      overrideWorkbench ??
      this.getWorkbenchTransformFn?.() ??
      this.workbench?.currentState.transform ??
      IDENTITY_WORKBENCH_TRANSFORM;

    let poseYUp: XRPoseTransform | null = null;
    let anchoredInstanceId: string | null = null;
    let anchoredHand: XRGrabHand | null = null;

    if (mode === "selection-anchored" && selectionSnapshot.primaryHit?.hitPointKinetra) {
      const stagePos = kinetraPointToStageYUp(
        selectionSnapshot.primaryHit.hitPointKinetra,
        wbTransform,
      );
      const orientation = viewerPose ? normalizeQuat(viewerPose.orientation) : { x: 0, y: 0, z: 0, w: 1 };
      poseYUp = {
        position: {
          x: round6(stagePos.x),
          y: round6(stagePos.y + this.config.selectionPanelVerticalOffsetM),
          z: round6(stagePos.z),
        },
        orientation,
      };
      anchoredInstanceId = selectionSnapshot.primaryHit.instanceId;
    } else if (mode === "hand-anchored" && handPose) {
      const orientation = viewerPose
        ? normalizeQuat(viewerPose.orientation)
        : normalizeQuat(handPose.orientation);
      poseYUp = {
        position: {
          x: round6(handPose.position.x),
          y: round6(handPose.position.y + this.config.handPanelVerticalOffsetM),
          z: round6(handPose.position.z),
        },
        orientation,
      };
      anchoredHand = this.latestHand ?? this.voiceController.currentConfig.pttHand;
    } else if (viewerPose) {
      poseYUp = computeViewerLockedPose(
        viewerPose,
        this.config.viewerPanelDistanceM,
        this.config.viewerPanelVerticalOffsetM,
      );
    }

    const distanceFromViewerM =
      poseYUp && viewerPose ? round6(distance3(poseYUp.position, viewerPose.position)) : null;

    return {
      visible,
      mode,
      poseYUp,
      distanceFromViewerM,
      anchoredInstanceId,
      anchoredHand,
      provenance: XR_VOICE_AGENT_DEFAULT_PROVENANCE,
    };
  }

  private captureAnchorPosesFromStep(options: XRVoiceStepOptions): void {
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }
    if (options.handPoseYUp !== undefined) {
      this.latestHandPoseYUp = options.handPoseYUp;
    }
  }

  private resolveVoiceProjectContext(): XRVoiceProjectContext {
    const provider = this.getProjectContextFn?.();
    const shared = this.sharedScene?.documentState;
    const project = provider?.project ?? shared?.project ?? null;
    const baseRevision = provider?.baseRevision ?? shared?.revision ?? 0;
    const selectedInstanceId =
      this.selectionBridge?.currentSnapshot.selection.primaryId ??
      provider?.selectedInstanceId ??
      null;
    return {
      project,
      baseRevision,
      selectedInstanceId,
      libraryPartIds: provider?.libraryPartIds,
    };
  }

  private resolveSelectionProjectContext(): XRSelectionProjectContext {
    const provider = this.getProjectContextFn?.();
    const shared = this.sharedScene?.documentState;
    return {
      project: provider?.project ?? shared?.project ?? null,
      projectId: provider?.projectId ?? shared?.projectId ?? null,
      baseRevision: provider?.baseRevision ?? shared?.revision ?? 0,
    };
  }

  private resolveProjectContext(
    overrideProject?: Project | null,
    overrideRevision?: number,
  ): { readonly project: Project | null; readonly baseRevision: number } {
    const provider = this.getProjectContextFn?.();
    const shared = this.sharedScene?.documentState;
    const project =
      overrideProject !== undefined
        ? overrideProject
        : provider?.project !== undefined
          ? provider.project
          : shared?.project ?? null;
    const baseRevision =
      overrideRevision !== undefined
        ? overrideRevision
        : provider?.baseRevision !== undefined
          ? provider.baseRevision
          : shared?.revision ?? 0;
    return { project, baseRevision };
  }

  private recordTurn(params: Omit<XRVoiceAgentTurnRecord, "turnId" | "inputSource" | "selectionModality">): void {
    this.turnCounter += 1;
    const record: XRVoiceAgentTurnRecord = {
      turnId: `xr-turn-${this.turnCounter}`,
      inputSource: this.latestInputSource,
      selectionModality: this.selectionBridge.currentSnapshot.activeModality,
      ...params,
    };
    const nextHistory = [...this.state.turnHistory, record].slice(-this.config.maxHistoryEntries);
    this.state = {
      ...this.state,
      turnHistory: nextHistory,
    };
  }

  private commitState(
    patch: Partial<
      Omit<
        XRVoiceAgentSessionState,
        "revision" | "alwaysListeningAllowed" | "conversationalVoiceAllowed" | "autoApplyAllowed" | "honesty"
      >
    >,
  ): XRVoiceAgentSessionState {
    const next: XRVoiceAgentSessionState = {
      ...this.state,
      ...patch,
      alwaysListeningAllowed: false,
      conversationalVoiceAllowed: false,
      autoApplyAllowed: false,
      honesty: XR_VOICE_AGENT_HONESTY_LABELS,
      revision: this.state.revision + 1,
    };
    this.state = next;
    this.onStateChange?.(next);
    for (const listener of this.listeners) {
      listener(next);
    }
    return next;
  }
}
