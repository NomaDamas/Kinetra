import type { Project, Publish, Request, RunRequest } from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../../gizmo/commands.ts";
import { normalizeQuat, rotateVec3ByQuat } from "../../viewport/math.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabController } from "../grab/controller.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import { buildXrVoiceCoreMessages } from "./commands.ts";
import {
  DEFAULT_XR_VOICE_PTT_CONFIG,
  XR_VOICE_MS_PER_SECOND,
  XR_VOICE_NEEDS_REVIEW_TAG,
  type XRVoiceActionKind,
  type XRVoiceAgentEnvelope,
  type XRVoiceAudioCapture,
  type XRVoiceAudioSample,
  type XRVoiceConfirmationState,
  type XRVoiceControllerSample,
  type XRVoiceDispatchResult,
  type XRVoiceExtractedCommand,
  type XRVoiceHandPinchSample,
  type XRVoicePhase,
  type XRVoiceProjectContext,
  type XRVoicePTTConfig,
  type XRVoicePTTInputSource,
  type XRVoicePTTState,
  type XRVoiceSpatialPanelState,
  type XRVoiceSTTClient,
  type XRVoiceTranscript,
} from "./contract.ts";
import { extractXRVoiceCommand } from "./parser.ts";

/**
 * Stateful WebXR Push-to-Talk -> STT -> Agent Command Pipeline Controller (`XR-04a`, Issue #218).
 *
 * Lifecycle:
 * 1. Push-to-talk (`idle` -> `recording`):
 *    Engaged ONLY while the user explicitly holds a pinch gesture (`stepHandPinch`),
 *    controller button (`stepControllerButton`), OpenXR `voice_push_to_talk` boolean
 *    (`stepOpenXRPTT`), or UI hold button (`startRecording` / `stopRecording`).
 *    Always-on listening is structurally forbidden (`alwaysListeningAllowed: false`).
 * 2. Local STT ingestion (`recording` -> `transcribing` -> confirmation state):
 *    Audio bytes are bounded-checked (`maxAudioBytes`, `maxRecordingDurationMs`), handed to the
 *    local `XRVoiceSTTClient` (`kinetra_engine.stt.Transcriber`), and never retained or logged.
 *    Callers may also inject an already-decoded `XRVoiceTranscript` via `ingestTranscript`.
 * 3. Spatial transcript display & confirmation gate (`awaiting_confirmation` |
 *    `awaiting_second_confirmation` | `needs_review` | `rejected`):
 *    Recognized text and extracted command summary are anchored in XR space (`spatialPanel`)
 *    and NEVER execute automatically. The user can edit (`editTranscript`), confirm (`confirm`,
 *    requiring 2 explicit confirmations for destructive `delete`), or cancel (`cancel`).
 * 4. Validated dispatch (`dispatched`):
 *    On final confirmation, builds canonical Core Hub `Publish` / `Request` (`origin: "xr"`)
 *    or `RunRequest`, dispatches through `SharedSceneAdapter` / callbacks, and forwards the
 *    confirmed `XRVoiceAgentEnvelope` to the same validated agent boundary as typed text.
 */

export interface XRVoicePTTControllerOptions {
  readonly config?: Partial<XRVoicePTTConfig>;
  readonly audioCapture?: XRVoiceAudioCapture | null;
  readonly sttClient?: XRVoiceSTTClient | null;
  readonly sharedScene?: SharedSceneAdapter | null;
  readonly grabController?: XRGrabController | null;
  readonly getProjectContext?: () => XRVoiceProjectContext;
  readonly idGenerator?: CommandIdGenerator;
  readonly declaredBy?: string;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
  readonly onRunRequest?: (message: RunRequest) => void;
  readonly onAgentDispatch?: (envelope: XRVoiceAgentEnvelope) => Promise<void> | void;
  readonly onDispatchResult?: (result: XRVoiceDispatchResult) => void;
  readonly onStateChange?: (state: XRVoicePTTState) => void;
}

export interface XRVoiceStepOptions {
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly handPoseYUp?: XRPoseTransform | null;
  readonly timeMs?: number;
}

export interface XRVoiceIngestOptions {
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly selectedInstanceId?: string | null;
  readonly libraryPartIds?: readonly string[];
  readonly viewerPoseYUp?: XRPoseTransform | null;
  readonly timeMs?: number;
}

export interface XRVoiceConfirmOptions {
  readonly project?: Project | null;
  readonly baseRevision?: number;
  readonly timeMs?: number;
  readonly declaredAt?: string;
}

const ACTION_SUMMARY_LABELS: Readonly<Record<XRVoiceActionKind, string>> = Object.freeze({
  add: "부품 추가",
  move: "부품 이동",
  rotate: "부품 회전",
  delete: "부품 삭제 (2단계 확인)",
  duplicate: "부품 복제",
  planet_switch: "행성 전환",
  run: "시뮬레이션 실행",
  undo: "되돌리기",
  redo: "다시 하기",
  agent_prompt: "에이전트 요청",
  needs_review: `${XR_VOICE_NEEDS_REVIEW_TAG} 확인 필요`,
  rejected: "금지된 요청 (거부됨)",
});

function computeSpatialPanelPose(
  viewerPoseYUp: XRPoseTransform | null | undefined,
  distanceM: number,
  verticalOffsetM: number,
): XRPoseTransform | null {
  if (!viewerPoseYUp) return null;
  const q = normalizeQuat(viewerPoseYUp.orientation);
  // In WebXR +Y-up stage coordinates, viewer forward is local -Z.
  const forward = rotateVec3ByQuat({ x: 0, y: 0, z: -1 }, q);
  return {
    position: {
      x: Math.round((viewerPoseYUp.position.x + forward.x * distanceM) * 1e6) / 1e6,
      y: Math.round((viewerPoseYUp.position.y + forward.y * distanceM + verticalOffsetM) * 1e6) / 1e6,
      z: Math.round((viewerPoseYUp.position.z + forward.z * distanceM) * 1e6) / 1e6,
    },
    orientation: q,
  };
}

function formatCommandSummary(command: XRVoiceExtractedCommand): string {
  if (command.status === "rejected") {
    return command.reasons[0]?.message ?? ACTION_SUMMARY_LABELS.rejected;
  }
  if (command.status === "needs_review") {
    return command.reviewPrompt || ACTION_SUMMARY_LABELS.needs_review;
  }
  const base = ACTION_SUMMARY_LABELS[command.action];
  const args = command.arguments;
  switch (command.action) {
    case "add":
      return `${base}: ${String(args.part ?? "")}`;
    case "move":
    case "rotate":
    case "duplicate":
      return `${base}: ${String(args.instance ?? "")}`;
    case "delete":
      return `${base}: ${String(args.instance ?? "")}`;
    case "planet_switch":
      return `${base}: ${String(args.planet ?? "")}`;
    case "run":
      return args.mode === "verdict" ? "판정 요청" : `${base} (${String(args.duration_s ?? 5)}s)`;
    case "agent_prompt":
      return `${base}: "${command.normalized}"`;
    default:
      return base;
  }
}

function phaseForCommand(command: XRVoiceExtractedCommand): XRVoicePhase {
  if (command.status === "rejected") return "rejected";
  if (command.status === "needs_review") return "needs_review";
  return "awaiting_confirmation";
}

export class XRVoicePTTController {
  private config: XRVoicePTTConfig;
  private state: XRVoicePTTState;

  private readonly audioCapture: XRVoiceAudioCapture | null;
  private readonly sttClient: XRVoiceSTTClient | null;
  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly grabController: XRGrabController | null;
  private readonly getProjectContextFn?: () => XRVoiceProjectContext;
  private readonly idGen: CommandIdGenerator;
  private readonly declaredBy?: string;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly onRunRequest?: (message: RunRequest) => void;
  private readonly onAgentDispatch?: (envelope: XRVoiceAgentEnvelope) => Promise<void> | void;
  private readonly onDispatchResult?: (result: XRVoiceDispatchResult) => void;
  private readonly onStateChange?: (state: XRVoicePTTState) => void;
  private readonly listeners = new Set<(state: XRVoicePTTState) => void>();

  private selectedInstanceId: string | null = null;
  private tokenCounter = 0;
  private activeTranscriptionEpoch = 0;
  private pinchHeld = false;
  private controllerButtonHeld = false;
  private openxrActionHeld = false;
  private latestViewerPoseYUp: XRPoseTransform | null = null;

  constructor(options: XRVoicePTTControllerOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_XR_VOICE_PTT_CONFIG,
      ...options.config,
      alwaysListeningAllowed: false as const,
    });
    this.audioCapture = options.audioCapture ?? null;
    this.sttClient = options.sttClient ?? null;
    this.sharedScene = options.sharedScene ?? null;
    this.grabController = options.grabController ?? null;
    this.getProjectContextFn = options.getProjectContext;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-voice");
    this.declaredBy = options.declaredBy;
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
    this.onRunRequest = options.onRunRequest;
    this.onAgentDispatch = options.onAgentDispatch;
    this.onDispatchResult = options.onDispatchResult;
    this.onStateChange = options.onStateChange;

    this.state = {
      phase: "idle",
      alwaysListeningAllowed: false,
      recording: {
        active: false,
        inputSource: null,
        startedAtMs: null,
        elapsedMs: 0,
        maxDurationMs: this.config.maxRecordingDurationMs,
      },
      spatialPanel: {
        visible: false,
        anchorMode: "viewer-locked",
        poseYUp: null,
        distanceFromViewerM: this.config.spatialPanelDistanceM,
      },
      confirmation: null,
      lastTranscript: null,
      lastDispatch: null,
      lastError: null,
      emittedPublishCount: 0,
      emittedRequestCount: 0,
      emittedRunRequestCount: 0,
      emittedAgentDispatchCount: 0,
      revision: 0,
    };
  }

  get currentState(): XRVoicePTTState {
    return this.state;
  }

  get currentConfig(): XRVoicePTTConfig {
    return this.config;
  }

  updateConfig(patch: Partial<Omit<XRVoicePTTConfig, "alwaysListeningAllowed">>): XRVoicePTTConfig {
    this.config = Object.freeze({
      ...this.config,
      ...patch,
      alwaysListeningAllowed: false as const,
    });
    this.commitState({
      recording: {
        ...this.state.recording,
        maxDurationMs: this.config.maxRecordingDurationMs,
      },
      spatialPanel: {
        ...this.state.spatialPanel,
        distanceFromViewerM: this.config.spatialPanelDistanceM,
      },
    });
    return this.config;
  }

  subscribe(listener: (state: XRVoicePTTState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Set explicit selected instance ID used as deictic fallback ("이것", "선택한 부품"). */
  setSelectedInstance(instanceId: string | null): void {
    this.selectedInstanceId = instanceId;
  }

  /** Update spatial anchor pose from the current XR viewer pose (+Y-up stage coordinates). */
  updateViewerPose(viewerPoseYUp: XRPoseTransform | null): XRVoiceSpatialPanelState {
    this.latestViewerPoseYUp = viewerPoseYUp;
    const poseYUp = computeSpatialPanelPose(
      viewerPoseYUp,
      this.config.spatialPanelDistanceM,
      this.config.spatialPanelVerticalOffsetM,
    );
    const nextPanel: XRVoiceSpatialPanelState = {
      ...this.state.spatialPanel,
      poseYUp,
      distanceFromViewerM: this.config.spatialPanelDistanceM,
    };
    this.commitState({ spatialPanel: nextPanel });
    return nextPanel;
  }

  /**
   * Begin push-to-talk recording. Strictly user-initiated on pinch/button press.
   * Clears any stale error or previous completed dispatch, starts `audioCapture` if present.
   */
  async startRecording(
    inputSource: XRVoicePTTInputSource = "ui-button",
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoicePTTState> {
    const now = options.timeMs ?? Date.now();
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }

    if (this.state.recording.active) {
      return this.state;
    }

    // Invalidate any stale in-flight transcription so late responses cannot overwrite a fresh turn.
    this.activeTranscriptionEpoch += 1;

    const panelPose = computeSpatialPanelPose(
      this.latestViewerPoseYUp,
      this.config.spatialPanelDistanceM,
      this.config.spatialPanelVerticalOffsetM,
    );

    if (this.audioCapture) {
      try {
        await this.audioCapture.start({ inputSource });
      } catch (err) {
        const msg = err instanceof Error ? err.message : "마이크 녹음을 시작할 수 없습니다";
        return this.commitState({
          phase: "error",
          recording: {
            active: false,
            inputSource: null,
            startedAtMs: null,
            elapsedMs: 0,
            maxDurationMs: this.config.maxRecordingDurationMs,
          },
          lastError: msg,
        });
      }
    }

    return this.commitState({
      phase: "recording",
      recording: {
        active: true,
        inputSource,
        startedAtMs: now,
        elapsedMs: 0,
        maxDurationMs: this.config.maxRecordingDurationMs,
      },
      spatialPanel: {
        visible: true,
        anchorMode: "viewer-locked",
        poseYUp: panelPose,
        distanceFromViewerM: this.config.spatialPanelDistanceM,
      },
      confirmation: null,
      lastError: null,
    });
  }

  /**
   * Release push-to-talk: stop recording, send audio bytes directly to local STT (never stored),
   * extract the structured command, and stage it for spatial user confirmation.
   */
  async stopRecording(
    options: XRVoiceIngestOptions & { readonly audioSample?: XRVoiceAudioSample } = {},
  ): Promise<XRVoicePTTState> {
    const now = options.timeMs ?? Date.now();
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }

    if (!this.state.recording.active) {
      return this.state;
    }

    const startedAt = this.state.recording.startedAtMs ?? now;
    const elapsedMs = Math.max(0, now - startedAt);
    const epoch = ++this.activeTranscriptionEpoch;

    this.commitState({
      phase: "transcribing",
      recording: {
        active: false,
        inputSource: this.state.recording.inputSource,
        startedAtMs: startedAt,
        elapsedMs,
        maxDurationMs: this.config.maxRecordingDurationMs,
      },
      lastError: null,
    });

    let sample: XRVoiceAudioSample | null = options.audioSample ?? null;
    if (!sample && this.audioCapture) {
      try {
        sample = await this.audioCapture.stop();
      } catch (err) {
        if (epoch !== this.activeTranscriptionEpoch) return this.state;
        const msg = err instanceof Error ? err.message : "녹음 중지 중 오류가 발생했습니다";
        return this.commitState({ phase: "error", lastError: msg });
      }
    }

    if (!sample) {
      // No audio capture adapter supplied: remain in transcribing awaiting external `ingestTranscript`.
      return this.state;
    }

    return this.ingestAudioSample(sample, { ...options, timeMs: now }, epoch);
  }

  /** Abort an active recording or in-flight transcription without sending anything to Core Hub. */
  async cancelRecording(timeMs?: number): Promise<XRVoicePTTState> {
    this.activeTranscriptionEpoch += 1;
    this.pinchHeld = false;
    this.controllerButtonHeld = false;
    this.openxrActionHeld = false;

    if (this.state.recording.active && this.audioCapture) {
      try {
        if (this.audioCapture.abort) {
          await this.audioCapture.abort();
        } else {
          await this.audioCapture.stop();
        }
      } catch {
        // Best-effort abort; never block cancellation.
      }
    }

    const startedAt = this.state.recording.startedAtMs;
    const elapsedMs = startedAt !== null && timeMs !== undefined ? Math.max(0, timeMs - startedAt) : 0;

    return this.commitState({
      phase: "cancelled",
      recording: {
        active: false,
        inputSource: null,
        startedAtMs: null,
        elapsedMs,
        maxDurationMs: this.config.maxRecordingDurationMs,
      },
      spatialPanel: {
        ...this.state.spatialPanel,
        visible: false,
      },
      confirmation: null,
      lastError: null,
    });
  }

  /**
   * Validate and transcribe a recorded audio sample via `sttClient`, then stage the resulting
   * transcript for spatial confirmation. Audio bytes are never retained on controller state (I6).
   */
  async ingestAudioSample(
    sample: XRVoiceAudioSample,
    options: XRVoiceIngestOptions = {},
    existingEpoch?: number,
  ): Promise<XRVoicePTTState> {
    const now = options.timeMs ?? Date.now();
    const epoch = existingEpoch ?? ++this.activeTranscriptionEpoch;

    if (sample.bytes.byteLength === 0) {
      return this.commitState({
        phase: "error",
        lastError: "녹음된 오디오가 비어 있습니다.",
      });
    }
    if (sample.bytes.byteLength > this.config.maxAudioBytes) {
      return this.commitState({
        phase: "error",
        lastError: `오디오 크기(${sample.bytes.byteLength}B)가 한도(${this.config.maxAudioBytes}B)를 초과했습니다.`,
      });
    }
    if (
      !Number.isFinite(sample.durationS) ||
      sample.durationS * XR_VOICE_MS_PER_SECOND > this.config.maxRecordingDurationMs
    ) {
      return this.commitState({
        phase: "error",
        lastError: `녹음 길이(${sample.durationS}s)가 허용 한도(${this.config.maxRecordingDurationMs / XR_VOICE_MS_PER_SECOND}s)를 초과했습니다.`,
      });
    }

    if (!this.sttClient) {
      return this.commitState({
        phase: "error",
        lastError: "로컬 받아쓰기(STT) 클라이언트가 연결돼 있지 않습니다.",
      });
    }

    if (this.state.phase !== "transcribing") {
      this.commitState({ phase: "transcribing", lastError: null });
    }

    let transcript: XRVoiceTranscript;
    try {
      transcript = await this.sttClient.transcribe(sample, { language: this.config.language });
    } catch (err) {
      if (epoch !== this.activeTranscriptionEpoch) return this.state;
      const msg = err instanceof Error ? err.message : "받아쓰기(STT) 요청이 실패했습니다";
      return this.commitState({ phase: "error", lastError: msg });
    }

    if (epoch !== this.activeTranscriptionEpoch) {
      // Cancelled or superseded while STT was running.
      return this.state;
    }

    return this.ingestTranscript(transcript, { ...options, timeMs: now });
  }

  /**
   * Ingest an STT `XRVoiceTranscript` (or raw text) directly into the confirmation pipeline.
   * Extracts the structured command and displays it in XR space — NEVER executes immediately (I6).
   */
  ingestTranscript(
    transcript: XRVoiceTranscript | string,
    options: XRVoiceIngestOptions = {},
  ): XRVoicePTTState {
    const now = options.timeMs ?? Date.now();
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }

    const ctx = this.resolveProjectContext(options);
    const normalizedTranscript: XRVoiceTranscript =
      typeof transcript === "string"
        ? {
            text: transcript,
            language: this.config.language,
            durationS: this.state.recording.elapsedMs > 0 ? this.state.recording.elapsedMs / XR_VOICE_MS_PER_SECOND : 1.0,
            model: "external-transcript",
          }
        : transcript;

    const extracted = extractXRVoiceCommand(normalizedTranscript, {
      project: ctx.project,
      selectedInstanceId: ctx.selectedInstanceId,
      libraryPartIds: ctx.libraryPartIds,
      confidenceThreshold: this.config.confidenceThreshold,
      minReliableAudioS: this.config.minReliableAudioS,
      allowFreeformAgentPrompt: this.config.allowFreeformAgentPrompt,
    });

    const token = this.nextToken();
    const confirmation = this.buildConfirmationState({
      token,
      originalTranscript: normalizedTranscript.text,
      edited: false,
      command: extracted,
      confirmations: 0,
      stagedAtMs: now,
      selectedInstanceId: ctx.selectedInstanceId ?? null,
    });

    const panelPose = computeSpatialPanelPose(
      this.latestViewerPoseYUp,
      this.config.spatialPanelDistanceM,
      this.config.spatialPanelVerticalOffsetM,
    );

    return this.commitState({
      phase: phaseForCommand(extracted),
      recording: {
        ...this.state.recording,
        active: false,
      },
      spatialPanel: {
        visible: true,
        anchorMode: "viewer-locked",
        poseYUp: panelPose,
        distanceFromViewerM: this.config.spatialPanelDistanceM,
      },
      confirmation,
      lastTranscript: normalizedTranscript,
      lastError: null,
    });
  }

  /**
   * Edit the recognized transcript in the spatial confirmation panel before confirming.
   * Re-runs extraction cleanly and resets confirmations back to 0 (I-01b invariant).
   */
  editTranscript(newText: string, options: XRVoiceIngestOptions = {}): XRVoicePTTState {
    const current = this.state.confirmation;
    if (!current || !current.canEdit) {
      return this.state;
    }
    const now = options.timeMs ?? Date.now();
    const ctx = this.resolveProjectContext(options);
    const extracted = extractXRVoiceCommand(newText, {
      project: ctx.project,
      selectedInstanceId: ctx.selectedInstanceId,
      libraryPartIds: ctx.libraryPartIds,
      confidenceThreshold: this.config.confidenceThreshold,
      minReliableAudioS: this.config.minReliableAudioS,
      allowFreeformAgentPrompt: this.config.allowFreeformAgentPrompt,
    });

    const updated = this.buildConfirmationState({
      token: current.token,
      originalTranscript: current.originalTranscript,
      edited: true,
      command: extracted,
      confirmations: 0,
      stagedAtMs: now,
      selectedInstanceId: ctx.selectedInstanceId ?? null,
    });

    return this.commitState({
      phase: phaseForCommand(extracted),
      confirmation: updated,
      lastError: null,
    });
  }

  /**
   * Explicitly confirm the staged transcript displayed in XR space.
   * - Non-destructive parsed commands dispatch on the 1st confirmation.
   * - Destructive `delete` commands advance to `awaiting_second_confirmation` on the 1st click
   *   and dispatch only on the 2nd explicit confirmation.
   * - `needs_review` and `rejected` entries cannot be confirmed directly.
   */
  async confirm(options: XRVoiceConfirmOptions = {}): Promise<XRVoiceDispatchResult | null> {
    const now = options.timeMs ?? Date.now();
    const pending = this.state.confirmation;
    if (!pending) return null;

    if (now > pending.expiresAtMs) {
      this.commitState({
        phase: "cancelled",
        confirmation: null,
        spatialPanel: { ...this.state.spatialPanel, visible: false },
        lastError: "확인 시간이 만료되어 음성 명령이 취소되었습니다.",
      });
      return null;
    }

    if (!pending.canConfirm || !pending.command.isExecutable) {
      return null;
    }

    const nextConfirmations = pending.confirmations + 1;
    if (nextConfirmations < pending.requiredConfirmations) {
      const updated = this.buildConfirmationState({
        token: pending.token,
        originalTranscript: pending.originalTranscript,
        edited: pending.edited,
        command: pending.command,
        confirmations: nextConfirmations,
        stagedAtMs: pending.stagedAtMs,
        selectedInstanceId: pending.selectedInstanceId,
      });
      this.commitState({
        phase: "awaiting_second_confirmation",
        confirmation: updated,
      });
      return null;
    }

    return this.dispatchConfirmedCommand(pending, pending.command, options, now);
  }

  /**
   * Explicitly confirm a non-forbidden `needs_review` utterance as a free-form `agent_prompt`
   * (forwarding the user-confirmed transcript to the agent bar / LLM proposal boundary).
   * Forbidden (`rejected`) or empty utterances are still refused.
   */
  async confirmAsAgentPrompt(
    options: XRVoiceConfirmOptions = {},
  ): Promise<XRVoiceDispatchResult | null> {
    const now = options.timeMs ?? Date.now();
    const pending = this.state.confirmation;
    if (!pending || !pending.canConfirmAsAgentPrompt) return null;

    if (now > pending.expiresAtMs) {
      this.commitState({
        phase: "cancelled",
        confirmation: null,
        spatialPanel: { ...this.state.spatialPanel, visible: false },
        lastError: "확인 시간이 만료되어 음성 명령이 취소되었습니다.",
      });
      return null;
    }

    const promptCommand: XRVoiceExtractedCommand = {
      ...pending.command,
      status: "parsed",
      action: "agent_prompt",
      tool: "agent_prompt",
      arguments: {
        prompt: pending.displayTranscript,
        ...(pending.selectedInstanceId ? { selected_instance: pending.selectedInstanceId } : {}),
      },
      requiresDoubleConfirm: false,
      requiredConfirmations: 1,
      isExecutable: true,
    };

    return this.dispatchConfirmedCommand(pending, promptCommand, options, now);
  }

  /** Cancel the pending spatial confirmation without emitting any Core Hub or agent message. */
  cancel(): XRVoicePTTState {
    if (
      !this.state.confirmation &&
      !this.state.recording.active &&
      this.state.phase !== "transcribing"
    ) {
      return this.state;
    }
    this.activeTranscriptionEpoch += 1;
    return this.commitState({
      phase: "cancelled",
      recording: {
        ...this.state.recording,
        active: false,
        inputSource: null,
        startedAtMs: null,
        elapsedMs: 0,
      },
      spatialPanel: {
        ...this.state.spatialPanel,
        visible: false,
      },
      confirmation: null,
      lastError: null,
    });
  }

  /** Return controller cleanly to `idle` (dismissing previous completion/error banner). */
  reset(): XRVoicePTTState {
    this.activeTranscriptionEpoch += 1;
    this.pinchHeld = false;
    this.controllerButtonHeld = false;
    this.openxrActionHeld = false;
    return this.commitState({
      phase: "idle",
      recording: {
        active: false,
        inputSource: null,
        startedAtMs: null,
        elapsedMs: 0,
        maxDurationMs: this.config.maxRecordingDurationMs,
      },
      spatialPanel: {
        ...this.state.spatialPanel,
        visible: false,
      },
      confirmation: null,
      lastError: null,
    });
  }

  /**
   * Evaluate one XR hand-tracking frame for pinch-to-talk hold with engage/release hysteresis.
   * Press starts recording; release stops recording and triggers STT.
   */
  async stepHandPinch(
    sample: XRVoiceHandPinchSample,
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoicePTTState> {
    if (sample.hand !== this.config.pttHand) {
      return this.state;
    }
    const now = options.timeMs ?? Date.now();
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }

    if (sample.tracked === false) {
      if (this.pinchHeld) {
        this.pinchHeld = false;
        return this.stopRecording({ timeMs: now, viewerPoseYUp: options.viewerPoseYUp });
      }
      return this.state;
    }

    const engaged = this.evaluatePinchEngaged(sample, this.pinchHeld);
    if (engaged && !this.pinchHeld) {
      this.pinchHeld = true;
      return this.startRecording("hand-pinch", { timeMs: now, viewerPoseYUp: options.viewerPoseYUp });
    }
    if (!engaged && this.pinchHeld) {
      this.pinchHeld = false;
      return this.stopRecording({ timeMs: now, viewerPoseYUp: options.viewerPoseYUp });
    }
    if (this.state.recording.active) {
      return this.tick(now);
    }
    return this.state;
  }

  /**
   * Evaluate one XR controller frame for button push-to-talk hold.
   * Press starts recording; release stops recording and triggers STT.
   */
  async stepControllerButton(
    sample: XRVoiceControllerSample,
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoicePTTState> {
    if (sample.hand !== this.config.pttHand) {
      return this.state;
    }
    const now = options.timeMs ?? Date.now();
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }

    const pressed = sample.tracked !== false && Boolean(sample.buttons[this.config.pttControllerButton]);
    if (pressed && !this.controllerButtonHeld) {
      this.controllerButtonHeld = true;
      return this.startRecording("controller-button", {
        timeMs: now,
        viewerPoseYUp: options.viewerPoseYUp,
      });
    }
    if (!pressed && this.controllerButtonHeld) {
      this.controllerButtonHeld = false;
      return this.stopRecording({ timeMs: now, viewerPoseYUp: options.viewerPoseYUp });
    }
    if (this.state.recording.active) {
      return this.tick(now);
    }
    return this.state;
  }

  /**
   * Evaluate OpenXR `voice_push_to_talk` boolean action state (`GD-04` bridge).
   */
  async stepOpenXRPTT(
    pressed: boolean,
    options: XRVoiceStepOptions = {},
  ): Promise<XRVoicePTTState> {
    const now = options.timeMs ?? Date.now();
    if (options.viewerPoseYUp !== undefined) {
      this.latestViewerPoseYUp = options.viewerPoseYUp;
    }

    if (pressed && !this.openxrActionHeld) {
      this.openxrActionHeld = true;
      return this.startRecording("openxr-action", {
        timeMs: now,
        viewerPoseYUp: options.viewerPoseYUp,
      });
    }
    if (!pressed && this.openxrActionHeld) {
      this.openxrActionHeld = false;
      return this.stopRecording({ timeMs: now, viewerPoseYUp: options.viewerPoseYUp });
    }
    if (this.state.recording.active) {
      return this.tick(now);
    }
    return this.state;
  }

  /**
   * Advance clock-driven timers:
   * - Updates `recording.elapsedMs` and auto-stops recording when `maxRecordingDurationMs` is reached.
   * - Auto-cancels expired spatial confirmations after `confirmationTimeoutMs`.
   */
  async tick(timeMs: number = Date.now()): Promise<XRVoicePTTState> {
    if (this.state.recording.active && this.state.recording.startedAtMs !== null) {
      const elapsedMs = Math.max(0, timeMs - this.state.recording.startedAtMs);
      if (elapsedMs >= this.config.maxRecordingDurationMs) {
        this.pinchHeld = false;
        this.controllerButtonHeld = false;
        this.openxrActionHeld = false;
        return this.stopRecording({ timeMs });
      }
      return this.commitState({
        recording: {
          ...this.state.recording,
          elapsedMs,
        },
      });
    }

    if (this.state.confirmation && timeMs > this.state.confirmation.expiresAtMs) {
      return this.commitState({
        phase: "cancelled",
        confirmation: null,
        spatialPanel: {
          ...this.state.spatialPanel,
          visible: false,
        },
        lastError: "확인 시간이 만료되어 음성 명령이 취소되었습니다.",
      });
    }

    return this.state;
  }

  private evaluatePinchEngaged(sample: XRVoiceHandPinchSample, currentlyHeld: boolean): boolean {
    if (sample.thumbTipPositionYUp && sample.indexTipPositionYUp) {
      const dx = sample.thumbTipPositionYUp[0] - sample.indexTipPositionYUp[0];
      const dy = sample.thumbTipPositionYUp[1] - sample.indexTipPositionYUp[1];
      const dz = sample.thumbTipPositionYUp[2] - sample.indexTipPositionYUp[2];
      const dist = Math.hypot(dx, dy, dz);
      return currentlyHeld
        ? dist <= this.config.pinchReleaseDistanceM
        : dist <= this.config.pinchEngageDistanceM;
    }
    if (typeof sample.pinchStrength === "number" && Number.isFinite(sample.pinchStrength)) {
      return currentlyHeld
        ? sample.pinchStrength >= this.config.pinchReleaseStrength
        : sample.pinchStrength >= this.config.pinchEngageStrength;
    }
    return Boolean(sample.pinchPressed);
  }

  private resolveProjectContext(options: {
    readonly project?: Project | null;
    readonly baseRevision?: number;
    readonly selectedInstanceId?: string | null;
    readonly libraryPartIds?: readonly string[];
  }): XRVoiceProjectContext {
    const providerCtx = this.getProjectContextFn?.();
    const sharedSnap = this.sharedScene?.documentState;

    const project =
      options.project !== undefined
        ? options.project
        : providerCtx?.project !== undefined
          ? providerCtx.project
          : sharedSnap?.project ?? null;

    const baseRevision =
      options.baseRevision !== undefined
        ? options.baseRevision
        : providerCtx?.baseRevision !== undefined
          ? providerCtx.baseRevision
          : sharedSnap?.revision ?? 0;

    let selectedInstanceId =
      options.selectedInstanceId !== undefined
        ? options.selectedInstanceId
        : providerCtx?.selectedInstanceId !== undefined
          ? providerCtx.selectedInstanceId
          : this.selectedInstanceId;

    if (!selectedInstanceId && this.grabController) {
      const grabState = this.grabController.currentState;
      selectedInstanceId =
        grabState.activeByHand.right?.instanceId ??
        grabState.activeByHand.left?.instanceId ??
        grabState.hoveredByHand.right?.instanceId ??
        grabState.hoveredByHand.left?.instanceId ??
        null;
    }

    const libraryPartIds = options.libraryPartIds ?? providerCtx?.libraryPartIds;
    return { project, baseRevision, selectedInstanceId, libraryPartIds };
  }

  private buildConfirmationState(params: {
    readonly token: string;
    readonly originalTranscript: string;
    readonly edited: boolean;
    readonly command: XRVoiceExtractedCommand;
    readonly confirmations: number;
    readonly stagedAtMs: number;
    readonly selectedInstanceId: string | null;
  }): XRVoiceConfirmationState {
    const { command, confirmations } = params;
    const requiredConfirmations = command.requiredConfirmations;
    const canConfirm = command.status === "parsed" && command.isExecutable;
    const canConfirmAsAgentPrompt =
      command.status === "needs_review" && command.normalized.length > 0;
    const remainingConfirmations = canConfirm
      ? Math.max(0, requiredConfirmations - confirmations)
      : 0;

    return {
      token: params.token,
      displayTranscript: command.normalized,
      originalTranscript: params.originalTranscript,
      edited: params.edited,
      command,
      confirmations,
      requiredConfirmations,
      remainingConfirmations,
      canConfirm,
      canConfirmAsAgentPrompt,
      canEdit: true,
      canCancel: true,
      stagedAtMs: params.stagedAtMs,
      expiresAtMs: params.stagedAtMs + this.config.confirmationTimeoutMs,
      selectedInstanceId: params.selectedInstanceId,
      summaryLabel: formatCommandSummary(command),
    };
  }

  private async dispatchConfirmedCommand(
    pending: XRVoiceConfirmationState,
    command: XRVoiceExtractedCommand,
    options: XRVoiceConfirmOptions,
    now: number,
  ): Promise<XRVoiceDispatchResult> {
    const ctx = this.resolveProjectContext(options);
    const commandId = this.idGen.next();

    this.commitState({ phase: "dispatching", lastError: null });

    const built = buildXrVoiceCoreMessages({
      extracted: command,
      project: ctx.project,
      baseRevision: ctx.baseRevision,
      commandId,
      declaredBy: this.declaredBy,
      declaredAt: options.declaredAt,
    });

    if (!built.ok) {
      const failed: XRVoiceDispatchResult = {
        ok: false,
        token: pending.token,
        action: command.action,
        confirmedTranscript: pending.displayTranscript,
        publish: null,
        request: null,
        runRequest: null,
        agentEnvelope: null,
        reasons: built.reasons,
        message: built.reasons[0]?.message ?? built.summary,
        dispatchedAtMs: now,
      };
      this.commitState({
        phase: "error",
        lastDispatch: failed,
        lastError: failed.message,
      });
      this.onDispatchResult?.(failed);
      return failed;
    }

    let publish = built.publish;
    let request = built.request;
    const runRequest = built.runRequest;

    if (publish) {
      if (this.sharedScene) {
        publish = this.sharedScene.publishXrCommand(publish.command, publish.id);
      }
      this.onPublish?.(publish);
    }

    if (request) {
      if (this.sharedScene) {
        request = this.sharedScene.requestXrHistory(request.action, request.id);
      }
      this.onRequest?.(request);
    }

    if (runRequest) {
      this.onRunRequest?.(runRequest);
    }

    const agentEnvelope: XRVoiceAgentEnvelope = {
      id: commandId,
      origin: "xr",
      inputChannel: "voice",
      confirmedTranscript: pending.displayTranscript,
      language: command.language,
      confidence: command.confidence,
      selectedInstanceId: pending.selectedInstanceId,
      extractedCommand: command,
      corePublish: publish,
      coreRequest: request,
      coreRunRequest: runRequest,
      confirmedAtMs: now,
    };

    if (this.onAgentDispatch) {
      try {
        await this.onAgentDispatch(agentEnvelope);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "에이전트 전달 중 오류가 발생했습니다";
        const failed: XRVoiceDispatchResult = {
          ok: false,
          token: pending.token,
          action: command.action,
          confirmedTranscript: pending.displayTranscript,
          publish,
          request,
          runRequest,
          agentEnvelope,
          reasons: [{ code: "invalid_command", message: msg }],
          message: msg,
          dispatchedAtMs: now,
        };
        this.commitState({
          phase: "error",
          lastDispatch: failed,
          lastError: msg,
        });
        this.onDispatchResult?.(failed);
        return failed;
      }
    }

    const result: XRVoiceDispatchResult = {
      ok: true,
      token: pending.token,
      action: command.action,
      confirmedTranscript: pending.displayTranscript,
      publish,
      request,
      runRequest,
      agentEnvelope,
      reasons: [],
      message: built.summary,
      dispatchedAtMs: now,
    };

    this.commitState({
      phase: "dispatched",
      confirmation: null,
      spatialPanel: {
        ...this.state.spatialPanel,
        visible: false,
      },
      lastDispatch: result,
      lastError: null,
      emittedPublishCount: this.state.emittedPublishCount + (publish ? 1 : 0),
      emittedRequestCount: this.state.emittedRequestCount + (request ? 1 : 0),
      emittedRunRequestCount: this.state.emittedRunRequestCount + (runRequest ? 1 : 0),
      emittedAgentDispatchCount: this.state.emittedAgentDispatchCount + 1,
    });

    this.onDispatchResult?.(result);
    return result;
  }

  private nextToken(): string {
    this.tokenCounter += 1;
    return `xr-vc-${this.tokenCounter}`;
  }

  private commitState(patch: Partial<Omit<XRVoicePTTState, "revision" | "alwaysListeningAllowed">>): XRVoicePTTState {
    const next: XRVoicePTTState = {
      ...this.state,
      ...patch,
      alwaysListeningAllowed: false,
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
