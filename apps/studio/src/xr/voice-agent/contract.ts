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
import type { AgentProposal, ProposalGhostDiff } from "../../proposal/index.ts";
import type { ProposalActionState } from "../../proposal-actions/index.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand } from "../grab/contract.ts";
import type {
  XRAgentRequestEnvelope,
  XRAgentSelectionContext,
  XRContextualProposalResult,
  XRSelectionContextSnapshot,
  XRSelectionModality,
} from "../selection-context/contract.ts";
import type {
  XRVoiceActionKind,
  XRVoiceAgentEnvelope,
  XRVoiceConfirmationState,
  XRVoiceExtractedCommand,
  XRVoicePTTInputSource,
  XRVoicePTTState,
  XRVoiceTranscript,
} from "../voice/contract.ts";

/**
 * In-Headset XR Voice Agent Orchestrator Contract (`XR-04`, Issue #217).
 *
 * Unifies `XR-04a` (Push-to-Talk -> STT -> spatial transcript confirmation) and `XR-04b`
 * (grab / point / gaze selection-context bridge -> deictic resolution -> non-mutating
 * contextual `AgentProposal` + `ProposalGhostDiff`) with a full spatial ghost-preview
 * and confirmation-before-apply pipeline:
 *
 *   PTT hold -> local STT -> spatial transcript review/confirm -> agent proposal & ghost preview
 *   -> explicit confirm/apply (with 2-step delete / out-of-catalog gates) -> Core Hub `Publish`
 *   with `origin: "xr"` (and single-step `Request(action: "undo", origin: "xr")`).
 *
 * Architectural invariants (`docs/plan/values.md` V1, V2, V5; `docs/architecture/client-adapter.md`
 * C1, C2, C4, D1, D7, I1, I6):
 * - Always-on listening and conversational voice loops are structurally forbidden
 *   (`alwaysListeningAllowed: false`, `conversationalVoiceAllowed: false`).
 * - Raw audio bytes are never retained or logged; STT transcripts are untrusted until confirmed.
 * - Nothing mutates `Project` directly (D1) or emits a Core Hub `Publish` until the user
 *   explicitly confirms the ghost preview / proposal (`autoApplyAllowed: false`).
 * - Destructive removals and out-of-catalog findings always enforce explicit confirmation gates.
 * - Honesty labels (`XR_VOICE_AGENT_EXPLANATION_LABEL`, `XR_VOICE_AGENT_GHOST_HONESTY_LABEL`,
 *   `XR_VOICE_AGENT_RUN_HONESTY_LABEL`) are structurally enforced on every proposal / ghost /
 *   preview run and never claim L2 verdicts (V1).
 * - Zero hardcoded gravity or liquid density literals anywhere (C4, V5).
 */

export const XR_VOICE_AGENT_PHASES = [
  "idle",
  "recording",
  "transcribing",
  "transcript_review",
  "proposing",
  "ghost_preview",
  "applying",
  "applied",
  "undone",
  "rejected",
  "cancelled",
  "error",
] as const;
export type XRVoiceAgentPhase = (typeof XR_VOICE_AGENT_PHASES)[number];

export const XR_VOICE_AGENT_ANCHOR_MODES = [
  "viewer-locked",
  "selection-anchored",
  "hand-anchored",
] as const;
export type XRVoiceAgentAnchorMode = (typeof XR_VOICE_AGENT_ANCHOR_MODES)[number];

/** V1 honesty label for every agent explanation/proposal produced in the XR voice agent session. */
export const XR_VOICE_AGENT_EXPLANATION_LABEL =
  "에이전트 설명이며 판정이 아닙니다. 판정은 실행 뒤 시뮬로만 나옵니다" as const;

/** V1 / D7 honesty label displayed whenever a spatial ghost preview is active in XR. */
export const XR_VOICE_AGENT_GHOST_HONESTY_LABEL =
  "뷰포트에 적용 후 모습을 반투명 고스트로 겹쳐 보여 주는 중입니다. 수락하기 전까지 설계는 바뀌지 않습니다." as const;

/** V1 honesty label for any 1-shot simulation run triggered by voice. */
export const XR_VOICE_AGENT_RUN_HONESTY_LABEL = "1회 실행. 판정이 아닙니다" as const;

export const XR_VOICE_AGENT_DECLARED_BY = "xr voice agent session (XR-04)" as const;

export const XR_VOICE_AGENT_PROVENANCE_REF =
  "Kinetra XR-04 in-headset voice agent spatial panel & preview defaults" as const;

export interface XRVoiceAgentDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_VOICE_AGENT_DEFAULT_PROVENANCE: XRVoiceAgentDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: XR_VOICE_AGENT_PROVENANCE_REF,
  }),
});

/**
 * Ergonomic UI/interaction configuration for `XRVoiceAgentSession` (V5 badge `"default"`,
 * NOT physical material or planetary constants).
 */
export interface XRVoiceAgentConfig {
  /** Structurally forbidden by XR-04 out-of-scope ("상시 청취"). */
  readonly alwaysListeningAllowed: false;
  /** Structurally forbidden by XR-04 out-of-scope ("대화형 음성"). */
  readonly conversationalVoiceAllowed: false;
  /** Structurally forbidden by G-03a/G-03b/I6: proposals NEVER auto-apply without confirmation. */
  readonly autoApplyAllowed: false;
  /** Default spatial panel anchoring strategy (default `"viewer-locked"`). */
  readonly defaultAnchorMode: XRVoiceAgentAnchorMode;
  /** Forward distance [m] from the viewer head for viewer-locked spatial panel (default `0.90` m). */
  readonly viewerPanelDistanceM: number;
  /** Vertical offset [m] in XR +Y-up stage coordinates for viewer-locked panel (default `-0.08` m). */
  readonly viewerPanelVerticalOffsetM: number;
  /** Vertical clearance [m] above a selected part when `selection-anchored` (default `0.28` m). */
  readonly selectionPanelVerticalOffsetM: number;
  /** Vertical clearance [m] above the non-dominant/PTT hand when `hand-anchored` (default `0.14` m). */
  readonly handPanelVerticalOffsetM: number;
  /** Expiry window [ms] for an unconfirmed ghost preview before auto-cancellation (default `60000` ms). */
  readonly proposalTimeoutMs: number;
  /** Maximum number of completed session turns retained in `turnHistory` (default `20`). */
  readonly maxHistoryEntries: number;
}

export const DEFAULT_XR_VOICE_AGENT_CONFIG: XRVoiceAgentConfig = Object.freeze({
  alwaysListeningAllowed: false,
  conversationalVoiceAllowed: false,
  autoApplyAllowed: false,
  defaultAnchorMode: "viewer-locked",
  viewerPanelDistanceM: 0.9,
  viewerPanelVerticalOffsetM: -0.08,
  selectionPanelVerticalOffsetM: 0.28,
  handPanelVerticalOffsetM: 0.14,
  proposalTimeoutMs: 60_000,
  maxHistoryEntries: 20,
});

/** Spatial placement of the unified XR Voice Agent card in WebXR stage `+Y-up` coordinates. */
export interface XRVoiceAgentSpatialAnchor {
  readonly visible: boolean;
  readonly mode: XRVoiceAgentAnchorMode;
  readonly poseYUp: XRPoseTransform | null;
  readonly distanceFromViewerM: number | null;
  readonly anchoredInstanceId: string | null;
  readonly anchoredHand: XRGrabHand | null;
  readonly provenance: XRVoiceAgentDefaultProvenance;
}

/** Honesty label bundle always surfaced in XR spatial UI alongside every session state (V1). */
export interface XRVoiceAgentHonestyLabels {
  readonly explanationLabel: typeof XR_VOICE_AGENT_EXPLANATION_LABEL;
  readonly ghostPreviewLabel: typeof XR_VOICE_AGENT_GHOST_HONESTY_LABEL;
  readonly runLabel: typeof XR_VOICE_AGENT_RUN_HONESTY_LABEL;
  readonly isVerdict: false;
  readonly alwaysListeningAllowed: false;
  readonly conversationalVoiceAllowed: false;
}

export const XR_VOICE_AGENT_HONESTY_LABELS: XRVoiceAgentHonestyLabels = Object.freeze({
  explanationLabel: XR_VOICE_AGENT_EXPLANATION_LABEL,
  ghostPreviewLabel: XR_VOICE_AGENT_GHOST_HONESTY_LABEL,
  runLabel: XR_VOICE_AGENT_RUN_HONESTY_LABEL,
  isVerdict: false,
  alwaysListeningAllowed: false,
  conversationalVoiceAllowed: false,
});

/** External agent proposer hook (e.g. Core/Engine LLM Proposer over HTTP/WS or deterministic test double). */
export interface XRVoiceAgentProposer {
  propose(input: {
    readonly requestEnvelope: XRAgentRequestEnvelope;
    readonly voiceEnvelope: XRVoiceAgentEnvelope;
    readonly project: Project;
    readonly baseRevision: number;
  }): Promise<AgentProposal | null> | AgentProposal | null;
}

/** Staged ghost preview awaiting explicit user confirmation before Core Hub `Publish`. */
export interface XRVoiceAgentStagedProposal {
  readonly proposalId: string;
  readonly source: "direct_voice_command" | "deictic_context" | "external_agent";
  readonly actionKind: XRVoiceActionKind;
  readonly confirmedTranscript: string;
  readonly proposal: AgentProposal;
  readonly ghostDiff: ProposalGhostDiff;
  readonly actionState: ProposalActionState;
  readonly targetInstanceIds: readonly string[];
  readonly requestEnvelope: XRAgentRequestEnvelope;
  readonly voiceEnvelope: XRVoiceAgentEnvelope;
  readonly contextualResult: XRContextualProposalResult | null;
  readonly explanationLabel: string;
  readonly ghostHonestyLabel: string;
  readonly requiresDoubleConfirm: boolean;
  readonly removalConfirmationStep: number;
  readonly stagedAtMs: number;
  readonly expiresAtMs: number;
}

/** Result of confirming/applying a staged proposal (or non-edit action such as undo/run). */
export interface XRVoiceAgentApplyResult {
  readonly ok: boolean;
  readonly phase: XRVoiceAgentPhase;
  readonly proposalId: string | null;
  readonly actionKind: XRVoiceActionKind | null;
  readonly confirmedTranscript: string;
  readonly publish: Publish | null;
  readonly request: Request | null;
  readonly runRequest: RunRequest | null;
  readonly runLabel: string | null;
  readonly targetInstanceIds: readonly string[];
  readonly reasons: readonly Reason[];
  readonly message: string;
  readonly appliedAtMs: number;
}

/** Result of requesting single-step undo of the last applied XR voice agent bundle. */
export interface XRVoiceAgentUndoResult {
  readonly ok: boolean;
  readonly proposalId: string | null;
  readonly request: Request | null;
  readonly message: string;
  readonly undoneAtMs: number;
}

/** Recorded audit entry for one completed turn (never stores raw audio bytes, I6). */
export interface XRVoiceAgentTurnRecord {
  readonly turnId: string;
  readonly inputSource: XRVoicePTTInputSource | "external";
  readonly transcript: string;
  readonly actionKind: XRVoiceActionKind | null;
  readonly outcome: "applied" | "undone" | "rejected" | "cancelled" | "needs_selection" | "error";
  readonly selectionModality: XRSelectionModality;
  readonly targetInstanceIds: readonly string[];
  readonly proposalId: string | null;
  readonly emittedOrigin: "xr" | null;
  readonly summary: string;
  readonly completedAtMs: number;
}

/** Complete observable snapshot of `XRVoiceAgentSession`. */
export interface XRVoiceAgentSessionState {
  readonly phase: XRVoiceAgentPhase;
  readonly alwaysListeningAllowed: false;
  readonly conversationalVoiceAllowed: false;
  readonly autoApplyAllowed: false;
  readonly honesty: XRVoiceAgentHonestyLabels;
  readonly spatialAnchor: XRVoiceAgentSpatialAnchor;
  readonly voice: XRVoicePTTState;
  readonly selectionSnapshot: XRSelectionContextSnapshot;
  readonly selectionContext: XRAgentSelectionContext;
  readonly transcriptConfirmation: XRVoiceConfirmationState | null;
  readonly stagedProposal: XRVoiceAgentStagedProposal | null;
  readonly lastTranscript: XRVoiceTranscript | null;
  readonly lastRequestEnvelope: XRAgentRequestEnvelope | null;
  readonly lastApplyResult: XRVoiceAgentApplyResult | null;
  readonly lastUndoResult: XRVoiceAgentUndoResult | null;
  readonly lastCommand: Command | null;
  readonly lastPublish: Publish | null;
  readonly lastRequest: Request | null;
  readonly lastRunRequest: RunRequest | null;
  readonly lastError: string | null;
  readonly emittedPublishCount: number;
  readonly emittedRequestCount: number;
  readonly emittedRunRequestCount: number;
  readonly turnHistory: readonly XRVoiceAgentTurnRecord[];
  readonly revision: number;
}

/** Stage checkpoint captured during an emulator end-to-end voice agent demonstration. */
export interface XRVoiceAgentDemoCheckpoint {
  readonly step:
    | "idle"
    | "selection_ready"
    | "ptt_recording"
    | "transcript_staged"
    | "ghost_preview_staged"
    | "applied"
    | "undone";
  readonly phase: XRVoiceAgentPhase;
  readonly timeMs: number;
  readonly transcript: string | null;
  readonly proposalId: string | null;
  readonly ghostChangeCount: number;
  readonly emittedPublishCount: number;
  readonly panelPoseYUp: XRPoseTransform | null;
}

/** Reproducible evidence bundle produced by running the XR-04 emulator integration scenario. */
export interface XRVoiceAgentDemoEvidence {
  readonly scenarioId: string;
  readonly passed: boolean;
  readonly alwaysListeningAllowed: false;
  readonly conversationalVoiceAllowed: false;
  readonly checkpoints: readonly XRVoiceAgentDemoCheckpoint[];
  readonly emittedPublishes: readonly Publish[];
  readonly emittedRequests: readonly Request[];
  readonly honestyLabels: XRVoiceAgentHonestyLabels;
  readonly failureReasons: readonly string[];
}

export type XRVoiceAgentCommandKind = XRVoiceExtractedCommand["action"];
