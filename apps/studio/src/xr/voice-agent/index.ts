/**
 * Public entry point for `@kinetra/studio` In-Headset XR Voice Agent Orchestrator (`XR-04`, Issue #217).
 *
 * Exports:
 * - Voice agent session contracts, spatial anchor shapes, honesty labels, and V5 defaults (`contract.ts`)
 * - Pure non-mutating command-to-proposal ghost-preview projection helpers (`preview.ts`)
 * - Stateful `XRVoiceAgentSession` orchestrating PTT -> STT -> spatial transcript review ->
 *   selection-aware agent proposal & ghost preview -> explicit confirm/apply (`origin: "xr"`)
 *   and single-step undo (`session.ts`)
 * - Deterministic emulator end-to-end verification scenario (`demo.ts`)
 */

export {
  DEFAULT_XR_VOICE_AGENT_CONFIG,
  XR_VOICE_AGENT_ANCHOR_MODES,
  XR_VOICE_AGENT_DECLARED_BY,
  XR_VOICE_AGENT_DEFAULT_PROVENANCE,
  XR_VOICE_AGENT_EXPLANATION_LABEL,
  XR_VOICE_AGENT_GHOST_HONESTY_LABEL,
  XR_VOICE_AGENT_HONESTY_LABELS,
  XR_VOICE_AGENT_PHASES,
  XR_VOICE_AGENT_PROVENANCE_REF,
  XR_VOICE_AGENT_RUN_HONESTY_LABEL,
  type XRVoiceAgentAnchorMode,
  type XRVoiceAgentApplyResult,
  type XRVoiceAgentCommandKind,
  type XRVoiceAgentConfig,
  type XRVoiceAgentDefaultProvenance,
  type XRVoiceAgentDemoCheckpoint,
  type XRVoiceAgentDemoEvidence,
  type XRVoiceAgentHonestyLabels,
  type XRVoiceAgentPhase,
  type XRVoiceAgentProposer,
  type XRVoiceAgentSessionState,
  type XRVoiceAgentSpatialAnchor,
  type XRVoiceAgentStagedProposal,
  type XRVoiceAgentTurnRecord,
  type XRVoiceAgentUndoResult,
} from "./contract.ts";

export {
  applyCommandPreviewProjection,
  buildDirectVoiceProposal,
  enforceHonestProposalExplanation,
  extractTargetInstanceIdsFromCommand,
  type BuildDirectVoiceProposalParams,
} from "./preview.ts";

export {
  XRVoiceAgentSession,
  type XRVoiceAgentAnchorOptions,
  type XRVoiceAgentApplyOptions,
  type XRVoiceAgentConfirmTranscriptOptions,
  type XRVoiceAgentSessionOptions,
} from "./session.ts";

export {
  runXRVoiceAgentEmulatorDemo,
  type RunXRVoiceAgentDemoOptions,
} from "./demo.ts";
