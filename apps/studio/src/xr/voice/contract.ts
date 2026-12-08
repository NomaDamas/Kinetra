import type {
  Badge,
  Command,
  Project,
  Publish,
  Reason,
  Request,
  RunRequest,
  Source,
} from "@kinetra/schemas";
import type { PlanetId } from "../../state.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import type { XRControllerButtonName } from "../actions/contract.ts";

/**
 * WebXR Push-to-Talk -> STT -> Agent Command Pipeline Contract (`XR-04a`, Issue #218).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` C1, C4, D1, D7, I1, I2, I6;
 * `docs/decisions/stt.md`; `packages/engine/src/kinetra_engine/stt/commands.py` I-01b; V1, V2, V5):
 * - Strictly Push-to-Talk (hold pinch or button while speaking): always-on listening and
 *   conversational voice loops are explicitly forbidden (`alwaysListeningAllowed: false`).
 * - Raw audio bytes go only to local STT (`kinetra_engine.stt.Transcriber`) and are never
 *   persisted or logged (I6).
 * - STT transcripts are untrusted text. Nothing mutates the `Project` or emits a Core Hub
 *   `Command` until the recognized transcript is displayed in XR space and explicitly confirmed
 *   by the user (I6, DoD #2).
 * - Destructive `delete` commands always require 2 explicit confirmations (`requiredConfirmations: 2`).
 * - Ambiguous, empty, very short (`< 0.5 s`), hallucinated, incomplete, or low-confidence
 *   utterances surface `[확인 필요]` (`status: "needs_review"`) and cannot execute until edited.
 * - Forbidden attempts to tamper with planet constants, material catalogs, or verdicts are
 *   refused (`status: "rejected"`, `ReasonCode: "forbidden"`). Planet switches use canonical
 *   IDs (`"earth" | "mars" | "moon"`) only — zero hardcoded physics constants (V1, V5).
 * - Confirmed actions publish through the exact same validated Core Hub protocol with
 *   `origin: "xr"` and/or forward the confirmed utterance through the validated agent path.
 */

export const XR_VOICE_NEEDS_REVIEW_TAG = "[확인 필요]" as const;
export const XR_VOICE_RUN_HONESTY_LABEL = "1회 실행. 판정이 아닙니다" as const;
export const XR_VOICE_DECLARED_BY = "xr voice ptt controller (XR-04a)" as const;

export const XR_VOICE_PTT_INPUT_SOURCES = [
  "hand-pinch",
  "controller-button",
  "openxr-action",
  "ui-button",
  "imperative",
] as const;
export type XRVoicePTTInputSource = (typeof XR_VOICE_PTT_INPUT_SOURCES)[number];

export const XR_VOICE_PHASES = [
  "idle",
  "recording",
  "transcribing",
  "awaiting_confirmation",
  "awaiting_second_confirmation",
  "needs_review",
  "rejected",
  "dispatching",
  "dispatched",
  "cancelled",
  "error",
] as const;
export type XRVoicePhase = (typeof XR_VOICE_PHASES)[number];

export const XR_VOICE_ACTION_KINDS = [
  "add",
  "move",
  "rotate",
  "delete",
  "duplicate",
  "planet_switch",
  "run",
  "undo",
  "redo",
  "agent_prompt",
  "needs_review",
  "rejected",
] as const;
export type XRVoiceActionKind = (typeof XR_VOICE_ACTION_KINDS)[number];

export const XR_VOICE_EXECUTABLE_ACTIONS: readonly XRVoiceActionKind[] = Object.freeze([
  "add",
  "move",
  "rotate",
  "delete",
  "duplicate",
  "planet_switch",
  "run",
  "undo",
  "redo",
  "agent_prompt",
]);

export type XRVoiceParseStatus = "parsed" | "needs_review" | "rejected";
export type XRVoiceLanguage = "ko" | "en" | "mixed" | "unknown";

/** Audio limits matching `kinetra_engine.stt.transcriber` (`MAX_AUDIO_BYTES`, `MAX_AUDIO_SECONDS`). */
export const XR_VOICE_MAX_AUDIO_BYTES = 25 * 1024 * 1024;
export const XR_VOICE_MAX_AUDIO_SECONDS = 60.0;
export const XR_VOICE_MS_PER_SECOND = 1e3;
export const XR_VOICE_MIN_RELIABLE_AUDIO_S = 0.5;
export const XR_VOICE_DEFAULT_CONFIDENCE_THRESHOLD = 0.65;
export const XR_VOICE_DEFAULT_RUN_DURATION_S = 5.0;
export const XR_VOICE_MAX_DUPLICATE_COUNT = 20;

/**
 * Provenance metadata for XR voice PTT ergonomic defaults (DoD #7 / V5).
 * These thresholds are interaction/UI defaults (pinch hysteresis, confirmation window,
 * spatial panel placement offset, confidence cutoff), not physical material or planet constants.
 */
export interface XRVoiceDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_VOICE_DEFAULT_PROVENANCE: XRVoiceDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra XR-04a ergonomic voice push-to-talk defaults (pinch/button hold thresholds, spatial confirmation panel offset, STT confidence cutoff, confirmation expiry)",
  }),
});

export interface XRVoicePTTConfig {
  /** Always `false`: always-on listening is out of scope and forbidden by XR-04a. */
  readonly alwaysListeningAllowed: false;
  /** Default STT language hint passed to `kinetra_engine.stt.Transcriber` (default `"ko"`). */
  readonly language: string;
  /** Minimum extraction confidence in `[0, 1]` before falling back to `[확인 필요]` (default `0.65`). */
  readonly confidenceThreshold: number;
  /** Audio recordings shorter than this [s] carry a `[확인 필요]` warning and confidence penalty (default `0.5` s). */
  readonly minReliableAudioS: number;
  /** Maximum single PTT recording length [ms] before auto-stopping and submitting to STT (default `60000` ms). */
  readonly maxRecordingDurationMs: number;
  /** Maximum audio payload size [bytes] accepted before local rejection (default 25 MiB). */
  readonly maxAudioBytes: number;
  /** Spatial confirmation expiry window [ms] before pending confirmation auto-cancels (default `20000` ms). */
  readonly confirmationTimeoutMs: number;
  /** Preferred XR hand for hand-pinch & controller PTT bindings (default `"left"`, matching OpenXR `voice_push_to_talk`). */
  readonly pttHand: XRGrabHand;
  /** Controller button bound to push-to-talk hold (default `"thumbstick-press"`). */
  readonly pttControllerButton: XRControllerButtonName;
  /** Thumb-to-index tip distance [m] in XR stage space at or below which PTT pinch engages (default `0.025` m). */
  readonly pinchEngageDistanceM: number;
  /** Thumb-to-index tip distance [m] in XR stage space above which PTT pinch releases (default `0.04` m). */
  readonly pinchReleaseDistanceM: number;
  /** Normalized pinch strength [0..1] at or above which PTT pinch engages when joints are omitted (default `0.75`). */
  readonly pinchEngageStrength: number;
  /** Normalized pinch strength [0..1] below which PTT pinch releases (default `0.45`). */
  readonly pinchReleaseStrength: number;
  /** Distance [m] in front of the viewer head where the spatial confirmation card is anchored (default `0.85` m). */
  readonly spatialPanelDistanceM: number;
  /** Vertical eye-level offset [m] for the spatial confirmation card in XR +Y-up space (default `-0.10` m). */
  readonly spatialPanelVerticalOffsetM: number;
  /**
   * When `true`, unrecognized non-hallucination utterances that are not forbidden are staged as
   * `action: "agent_prompt"` (still requiring explicit user confirmation in space) instead of
   * blocking as `needs_review`. Default `false` (strict I-01b `[확인 필요]` fallback).
   */
  readonly allowFreeformAgentPrompt: boolean;
}

export const DEFAULT_XR_VOICE_PTT_CONFIG: XRVoicePTTConfig = Object.freeze({
  alwaysListeningAllowed: false,
  language: "ko",
  confidenceThreshold: XR_VOICE_DEFAULT_CONFIDENCE_THRESHOLD,
  minReliableAudioS: XR_VOICE_MIN_RELIABLE_AUDIO_S,
  maxRecordingDurationMs: XR_VOICE_MAX_AUDIO_SECONDS * XR_VOICE_MS_PER_SECOND,
  maxAudioBytes: XR_VOICE_MAX_AUDIO_BYTES,
  confirmationTimeoutMs: 20_000,
  pttHand: "left",
  pttControllerButton: "thumbstick-press",
  pinchEngageDistanceM: 0.025,
  pinchReleaseDistanceM: 0.04,
  pinchEngageStrength: 0.75,
  pinchReleaseStrength: 0.45,
  spatialPanelDistanceM: 0.85,
  spatialPanelVerticalOffsetM: -0.1,
  allowFreeformAgentPrompt: false,
});

/** Recorded push-to-talk audio buffer handed directly to local STT and then discarded (never stored). */
export interface XRVoiceAudioSample {
  readonly bytes: Uint8Array;
  readonly mimeType: string;
  readonly durationS: number;
  readonly sampleRateHz?: number;
}

/** Local STT transcription result matching `kinetra_engine.stt.transcriber.Transcript`. */
export interface XRVoiceTranscript {
  readonly text: string;
  readonly language: string;
  readonly durationS: number;
  readonly model: string;
}

/** Pluggable microphone capture adapter (Web Audio / MediaRecorder / deterministic test harness). */
export interface XRVoiceAudioCapture {
  start(options?: { readonly inputSource: XRVoicePTTInputSource }): Promise<void> | void;
  stop(): Promise<XRVoiceAudioSample> | XRVoiceAudioSample;
  abort?(): Promise<void> | void;
}

/** Pluggable STT client bridging to local `kinetra_engine.stt.Transcriber` (I-01a). */
export interface XRVoiceSTTClient {
  transcribe(
    audio: XRVoiceAudioSample,
    options: { readonly language: string },
  ): Promise<XRVoiceTranscript> | XRVoiceTranscript;
}

/** Structured command arguments extracted from an STT transcript. */
export type XRVoiceCommandArguments = Readonly<Record<string, unknown>>;

/** Validated voice command extraction result mirroring `kinetra_engine.stt.commands.VoiceAction`. */
export interface XRVoiceExtractedCommand {
  readonly status: XRVoiceParseStatus;
  readonly action: XRVoiceActionKind;
  readonly transcript: string;
  readonly normalized: string;
  readonly language: XRVoiceLanguage;
  readonly confidence: number;
  readonly arguments: XRVoiceCommandArguments;
  readonly tool: string | null;
  readonly needsConfirmation: true;
  readonly requiresDoubleConfirm: boolean;
  readonly requiredConfirmations: 1 | 2;
  readonly reviewPrompt: string;
  readonly warnings: readonly string[];
  readonly reasons: readonly Reason[];
  readonly candidateAction: XRVoiceActionKind | null;
  readonly audioDurationS: number | null;
  readonly sttModel: string | null;
  readonly isExecutable: boolean;
}

/** Active recording telemetry while the user holds the PTT pinch/button. */
export interface XRVoiceRecordingState {
  readonly active: boolean;
  readonly inputSource: XRVoicePTTInputSource | null;
  readonly startedAtMs: number | null;
  readonly elapsedMs: number;
  readonly maxDurationMs: number;
}

/** Spatial placement of the XR transcript confirmation card in WebXR stage `+Y-up` coordinates. */
export interface XRVoiceSpatialPanelState {
  readonly visible: boolean;
  readonly anchorMode: "viewer-locked" | "hand-anchored";
  readonly poseYUp: XRPoseTransform | null;
  readonly distanceFromViewerM: number;
}

/** Pending confirmation UI state shown in XR space before anything executes (DoD #2, I6). */
export interface XRVoiceConfirmationState {
  readonly token: string;
  readonly displayTranscript: string;
  readonly originalTranscript: string;
  readonly edited: boolean;
  readonly command: XRVoiceExtractedCommand;
  readonly confirmations: number;
  readonly requiredConfirmations: 1 | 2;
  readonly remainingConfirmations: number;
  readonly canConfirm: boolean;
  readonly canConfirmAsAgentPrompt: boolean;
  readonly canEdit: boolean;
  readonly canCancel: boolean;
  readonly stagedAtMs: number;
  readonly expiresAtMs: number;
  readonly selectedInstanceId: string | null;
  readonly summaryLabel: string;
}

/** Confirmed payload delivered to the agent command pipeline (identical boundary to typed text). */
export interface XRVoiceAgentEnvelope {
  readonly id: string;
  readonly origin: "xr";
  readonly inputChannel: "voice";
  readonly confirmedTranscript: string;
  readonly language: XRVoiceLanguage;
  readonly confidence: number;
  readonly selectedInstanceId: string | null;
  readonly extractedCommand: XRVoiceExtractedCommand;
  readonly corePublish: Publish | null;
  readonly coreRequest: Request | null;
  readonly coreRunRequest: RunRequest | null;
  readonly confirmedAtMs: number;
}

/** Result of building Core Hub wire messages from a confirmed `XRVoiceExtractedCommand`. */
export interface XRVoiceCoreBuildResult {
  readonly ok: boolean;
  readonly action: XRVoiceActionKind;
  readonly summary: string;
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly request: Request | null;
  readonly runRequest: RunRequest | null;
  readonly runMode: "preview" | "verdict" | null;
  readonly runLabel: string | null;
  readonly targetPlanet: PlanetId | null;
  readonly reasons: readonly Reason[];
}

/** Outcome emitted when a confirmed XR voice command is dispatched to Core Hub / Agent. */
export interface XRVoiceDispatchResult {
  readonly ok: boolean;
  readonly token: string;
  readonly action: XRVoiceActionKind;
  readonly confirmedTranscript: string;
  readonly publish: Publish | null;
  readonly request: Request | null;
  readonly runRequest: RunRequest | null;
  readonly agentEnvelope: XRVoiceAgentEnvelope | null;
  readonly reasons: readonly Reason[];
  readonly message: string;
  readonly dispatchedAtMs: number;
}

/** Project context snapshot read by `XRVoicePTTController` (never mutated, D1). */
export interface XRVoiceProjectContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
  readonly selectedInstanceId?: string | null;
  readonly libraryPartIds?: readonly string[];
}

/** XR hand-tracking input sample for pinch-to-talk evaluation. */
export interface XRVoiceHandPinchSample {
  readonly hand: XRGrabHand;
  readonly tracked?: boolean;
  readonly thumbTipPositionYUp?: readonly [number, number, number] | null;
  readonly indexTipPositionYUp?: readonly [number, number, number] | null;
  readonly pinchStrength?: number;
  readonly pinchPressed?: boolean;
}

/** XR controller input sample for button push-to-talk evaluation. */
export interface XRVoiceControllerSample {
  readonly hand: XRGrabHand;
  readonly tracked?: boolean;
  readonly buttons: Readonly<Partial<Record<XRControllerButtonName, boolean>>>;
}

/** Observable state snapshot of `XRVoicePTTController`. */
export interface XRVoicePTTState {
  readonly phase: XRVoicePhase;
  readonly alwaysListeningAllowed: false;
  readonly recording: XRVoiceRecordingState;
  readonly spatialPanel: XRVoiceSpatialPanelState;
  readonly confirmation: XRVoiceConfirmationState | null;
  readonly lastTranscript: XRVoiceTranscript | null;
  readonly lastDispatch: XRVoiceDispatchResult | null;
  readonly lastError: string | null;
  readonly emittedPublishCount: number;
  readonly emittedRequestCount: number;
  readonly emittedRunRequestCount: number;
  readonly emittedAgentDispatchCount: number;
  readonly revision: number;
}
