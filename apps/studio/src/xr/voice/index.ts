/**
 * Public entry point for `@kinetra/studio` WebXR Push-to-Talk Voice Agent Pipeline (`XR-04a`, Issue #218).
 *
 * Exports:
 * - Voice PTT contracts, audio/STT adapter types, and ergonomic default provenance (`contract.ts`)
 * - Pure Korean/English voice command extractor with `[확인 필요]` fallback & forbidden guards (`parser.ts`)
 * - Core Hub `origin: "xr"` `Publish` / `Request` / `RunRequest` builders (`commands.ts`)
 * - Stateful `XRVoicePTTController` managing PTT hold recording, local STT ingestion, spatial
 *   confirmation UI state, 2-step delete confirmation, and validated agent/Core Hub dispatch (`controller.ts`)
 * - Self-contained spatial React UI panel (`XRVoicePTTPanel.tsx`)
 */

export {
  DEFAULT_XR_VOICE_PTT_CONFIG,
  XR_VOICE_ACTION_KINDS,
  XR_VOICE_DECLARED_BY,
  XR_VOICE_DEFAULT_CONFIDENCE_THRESHOLD,
  XR_VOICE_DEFAULT_PROVENANCE,
  XR_VOICE_DEFAULT_RUN_DURATION_S,
  XR_VOICE_EXECUTABLE_ACTIONS,
  XR_VOICE_MAX_AUDIO_BYTES,
  XR_VOICE_MAX_AUDIO_SECONDS,
  XR_VOICE_MAX_DUPLICATE_COUNT,
  XR_VOICE_MIN_RELIABLE_AUDIO_S,
  XR_VOICE_NEEDS_REVIEW_TAG,
  XR_VOICE_PHASES,
  XR_VOICE_PTT_INPUT_SOURCES,
  XR_VOICE_RUN_HONESTY_LABEL,
  type XRVoiceActionKind,
  type XRVoiceAgentEnvelope,
  type XRVoiceAudioCapture,
  type XRVoiceAudioSample,
  type XRVoiceCommandArguments,
  type XRVoiceConfirmationState,
  type XRVoiceControllerSample,
  type XRVoiceCoreBuildResult,
  type XRVoiceDefaultProvenance,
  type XRVoiceDispatchResult,
  type XRVoiceExtractedCommand,
  type XRVoiceHandPinchSample,
  type XRVoiceLanguage,
  type XRVoiceParseStatus,
  type XRVoicePhase,
  type XRVoiceProjectContext,
  type XRVoicePTTConfig,
  type XRVoicePTTInputSource,
  type XRVoicePTTState,
  type XRVoiceRecordingState,
  type XRVoiceSpatialPanelState,
  type XRVoiceSTTClient,
  type XRVoiceTranscript,
} from "./contract.ts";

export {
  detectVoiceLanguage,
  extractXRVoiceCommand,
  normalizeVoiceTranscript,
  type ExtractXRVoiceCommandOptions,
} from "./parser.ts";

export {
  buildXrVoiceCoreMessages,
  createXrVoicePoseProvenance,
  DEFAULT_XR_VOICE_SOURCE_REF,
  isXrVoiceOriginMessage,
  type BuildXrVoiceCoreMessagesParams,
} from "./commands.ts";

export {
  XRVoicePTTController,
  type XRVoiceConfirmOptions,
  type XRVoiceIngestOptions,
  type XRVoicePTTControllerOptions,
  type XRVoiceStepOptions,
} from "./controller.ts";

export {
  XRVoicePTTPanel,
  type XRVoicePTTPanelProps,
} from "./XRVoicePTTPanel.tsx";
