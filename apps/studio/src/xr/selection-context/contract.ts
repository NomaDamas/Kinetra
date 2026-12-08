import type {
  Badge,
  Command,
  Project,
  Publish,
  Reason,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import type { AgentProposal, ProposalGhostDiff } from "../../proposal/index.ts";
import type {
  AgentSelectionContext,
  InspectorSelectionPayload,
  SelectionState,
} from "../../viewport/selection.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand, XRGrabMode } from "../grab/contract.ts";
import type { XRVoiceAgentEnvelope, XRVoicePTTState } from "../voice/contract.ts";
import type { WorkbenchRayYUp } from "../workbench/contract.ts";

/**
 * WebXR Selection-Context Bridge Contract (`XR-04b`, Issue #219).
 *
 * Architectural invariants (`docs/architecture/client-adapter.md` C1, C2, C4, D1, D7, I6;
 * `docs/plan/values.md` V1, V2, V5):
 * - Resolves what "이것" ("this part") refers to in XR from:
 *   1. Actively grabbed parts (`grab` — left/right hand holding via `XRGrabController`),
 *   2. Pointed / ray-aimed parts (`point` — hand/controller pointer ray or grab hover),
 *   3. Gazed parts (`gaze` — viewer head gaze ray dwell / intersection), and
 *   4. Explicit selection overrides (`explicit` — e.g., synced from desktop viewport or UI).
 * - Selection, gaze, and point focus are local client state only (D7) — NEVER persisted in
 *   Project JSON or mutated onto the read-only `Project` copy (D1).
 * - Delivers an atomic `XRSelectionContextSnapshot` containing:
 *   - Canonical desktop-compatible `SelectionState`, `InspectorSelectionPayload`, and
 *     `AgentSelectionContext` (same shape as `src/viewport/selection.ts`),
 *   - XR modality provenance (`XRSelectionModality`, hand, hit distance/point, V5 `Badge` + `Source`),
 *   - Prompt-ready contextual summary & deictic binding metadata for the Agent / Voice pipeline.
 * - Deictic modification requests (e.g. "이것을 더 가볍게" / "make this lighter") resolve strictly
 *   to a non-mutating `AgentProposal` targeting the selected instance(s) with explicit V1
 *   non-verdict labels and V5 provenance; Core Hub `Publish` (`origin: "xr"`) is emitted ONLY
 *   when the user explicitly accepts/confirms the proposal.
 * - Always-on listening and conversational voice loops are structurally out of scope and forbidden
 *   (`alwaysListeningAllowed: false`, matching `XR-04a`).
 */

export const XR_SELECTION_MODALITIES = [
  "grab",
  "point",
  "gaze",
  "explicit",
  "none",
] as const;
export type XRSelectionModality = (typeof XR_SELECTION_MODALITIES)[number];

export const XR_SELECTION_PROVENANCE_REF =
  "Kinetra XR-04b selection-context bridge (grab, point-ray, and gaze selection defaults)" as const;

export const XR_SELECTION_PROPOSAL_DECLARED_BY =
  "xr selection-context bridge (XR-04b)" as const;

/** V1 structural honesty label for any agent proposal produced from XR selection context. */
export const XR_SELECTION_EXPLANATION_LABEL =
  "에이전트 설명이며 판정이 아닙니다. 판정은 실행 뒤 시뮬로만 나옵니다" as const;

/** Provenance metadata for XR selection-context ergonomic defaults (DoD #7 / V5). */
export interface XRSelectionDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

export const XR_SELECTION_DEFAULT_PROVENANCE: XRSelectionDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: XR_SELECTION_PROVENANCE_REF,
  }),
});

/**
 * Ergonomic defaults for XR gaze/point/grab selection resolution (UI/interaction defaults,
 * NOT physical material or planetary constants; V5 badge `"default"`).
 */
export interface XRSelectionContextConfig {
  /** Always `false`: always-on listening / conversational voice loops are out of scope (XR-04b). */
  readonly alwaysListeningAllowed: false;
  /** Maximum pointer ray reach in XR stage metres for point-to-select (default `8.0` m). */
  readonly pointMaxDistanceStageM: number;
  /** Maximum head gaze ray reach in XR stage metres for gaze-to-select (default `10.0` m). */
  readonly gazeMaxDistanceStageM: number;
  /** Minimum continuous gaze dwell time [ms] before gaze promotes an instance to active focus (default `250` ms). */
  readonly gazeDwellMs: number;
  /** Priority hand when both hands simultaneously grab or point at different parts (default `"right"`). */
  readonly dominantHand: XRGrabHand;
  /** Keep the last grabbed/pointed/explicit selection sticky when hands drop to idle (default `true`). */
  readonly retainLastSelection: boolean;
  /** When `true`, grabbing a second part with the other hand adds both to multi-selection (default `true`). */
  readonly allowTwoHandMultiSelect: boolean;
  /** Default scale reduction factor when proposing a geometric lightening tweak (default `0.85`, i.e., -15%). */
  readonly lighterScaleFactor: number;
  /** Default scale increase factor when proposing a geometric reinforcement/heavier tweak (default `1.15`, i.e., +15%). */
  readonly heavierScaleFactor: number;
}

export const DEFAULT_XR_SELECTION_CONTEXT_CONFIG: XRSelectionContextConfig = Object.freeze({
  alwaysListeningAllowed: false,
  pointMaxDistanceStageM: 8.0,
  gazeMaxDistanceStageM: 10.0,
  gazeDwellMs: 250,
  dominantHand: "right",
  retainLastSelection: true,
  allowTwoHandMultiSelect: true,
  lighterScaleFactor: 0.85,
  heavierScaleFactor: 1.15,
});

/** Pointer ray sample from a hand or tracked controller in XR stage `+Y-up` space. */
export interface XRPointSample {
  readonly hand: XRGrabHand;
  readonly tracked?: boolean;
  /** Explicit stage ray; if omitted, derived from `poseStageYUp` forward `-Z`. */
  readonly rayStageYUp?: WorkbenchRayYUp | null;
  readonly poseStageYUp?: XRPoseTransform | null;
  /** Set `true` on pinch-tap / trigger click to lock the pointed part as explicit selection. */
  readonly selectPressed?: boolean;
  /** Set `true` to toggle-select (multi-select) instead of replacing the selection. */
  readonly multiSelectModifier?: boolean;
}

/** Viewer head gaze sample in XR stage `+Y-up` space. */
export interface XRGazeSample {
  readonly tracked?: boolean;
  /** Viewer head pose in XR stage `+Y-up` space (forward is local `-Z`). */
  readonly viewerPoseYUp?: XRPoseTransform | null;
  /** Optional explicit gaze ray override in XR stage `+Y-up` space (e.g. eye-tracking ray). */
  readonly gazeRayYUp?: WorkbenchRayYUp | null;
  /** Set `true` to lock the gazed part immediately without waiting for `gazeDwellMs`. */
  readonly commitPressed?: boolean;
}

/** Resolved hit candidate from gaze, point ray, or grab controller. */
export interface XRSelectionTargetHit {
  readonly instanceId: string;
  readonly partId: string;
  readonly partName: string;
  readonly modality: Exclude<XRSelectionModality, "none">;
  readonly hand: XRGrabHand | null;
  readonly grabMode: XRGrabMode | null;
  readonly distanceStageM: number | null;
  readonly distanceKinetraM: number | null;
  readonly hitPointKinetra: WorldPosition | null;
  readonly locked: boolean;
  readonly dwellMs: number;
  readonly observedAtMs: number;
}

/** V5 provenance attached to every XR selection-context snapshot. */
export interface XRSelectionContextProvenance {
  readonly badge: Badge;
  readonly source: Source;
  readonly modality: XRSelectionModality;
  readonly hand: XRGrabHand | null;
  readonly origin: "xr";
  readonly capturedAtMs: number;
  /** Confirms selection context is client-local (D7) and never mutates `Project` (D1). */
  readonly localClientStateOnly: true;
}

/** Enriched per-part context delivered alongside the Agent request. */
export interface XRSelectedPartContext {
  readonly instance_id: string;
  readonly part_id: string;
  readonly part_name: string;
  readonly role: string | null;
  readonly material_id: string | null;
  readonly material_name: string | null;
  readonly material_density_kg_m3: number | null;
  readonly material_density_badge: Badge | null;
  readonly position_m: WorldPosition;
  readonly modality: Exclude<XRSelectionModality, "none">;
  readonly hand: XRGrabHand | null;
  readonly parameter_names: readonly string[];
  readonly connected_joint_ids: readonly string[];
}

/**
 * XR-augmented Agent selection context extending the desktop `AgentSelectionContext`
 * (`src/viewport/selection.ts`) with XR modality and V5 provenance metadata.
 */
export interface XRAgentSelectionContext extends AgentSelectionContext {
  readonly origin: "xr";
  readonly modality: XRSelectionModality;
  readonly active_hand: XRGrabHand | null;
  readonly grabbed_instance_ids: readonly string[];
  readonly pointed_instance_id: string | null;
  readonly gazed_instance_id: string | null;
  readonly xr_selected_parts: readonly XRSelectedPartContext[];
  readonly provenance: XRSelectionContextProvenance;
}

/**
 * Atomic snapshot emitted by `XRSelectionContextBridge` for the Inspector panel,
 * the Agent bar / LLM request builder, and the XR Voice PTT controller.
 */
export interface XRSelectionContextSnapshot {
  readonly projectId: string | null;
  readonly baseRevision: number;
  readonly selection: SelectionState;
  readonly inspector: InspectorSelectionPayload;
  readonly agent: XRAgentSelectionContext;
  readonly activeModality: XRSelectionModality;
  readonly activeHand: XRGrabHand | null;
  readonly primaryHit: XRSelectionTargetHit | null;
  readonly grabbedByHand: Readonly<Record<XRGrabHand, XRSelectionTargetHit | null>>;
  readonly pointedByHand: Readonly<Record<XRGrabHand, XRSelectionTargetHit | null>>;
  readonly gazed: XRSelectionTargetHit | null;
  readonly provenance: XRSelectionContextProvenance;
  readonly revision: number;
}

/** Supported deictic modification intents resolved locally into structured Agent Proposals. */
export type XRDeicticIntentKind =
  | "make_lighter"
  | "make_heavier"
  | "set_material"
  | "set_parameter"
  | "move"
  | "rotate"
  | "delete"
  | "duplicate"
  | "freeform_agent_prompt";

/** Structured result of resolving deictic references ("이것", "this part") in a user utterance. */
export interface XRDeicticResolution {
  readonly originalText: string;
  readonly normalizedText: string;
  readonly containsDeictic: boolean;
  readonly intent: XRDeicticIntentKind;
  readonly targetInstanceIds: readonly string[];
  readonly primaryInstanceId: string | null;
  readonly resolutionModality: XRSelectionModality;
  readonly resolvedPrompt: string;
  readonly requestedMaterialId: string | null;
  readonly missingTarget: boolean;
  readonly reasons: readonly Reason[];
}

/**
 * Complete XR Agent request payload carrying both the utterance and the resolved
 * XR selection context (`XR-04b` DoD #1).
 */
export interface XRAgentRequestEnvelope {
  readonly id: string;
  readonly origin: "xr";
  readonly inputChannel: "voice" | "text" | "xr_gesture";
  readonly utterance: string;
  readonly resolvedPrompt: string;
  readonly deictic: XRDeicticResolution;
  readonly selectionContext: XRAgentSelectionContext;
  readonly inspectorSnapshot: InspectorSelectionPayload;
  readonly baseRevision: number;
  readonly createdAtMs: number;
  readonly voiceEnvelope: XRVoiceAgentEnvelope | null;
}

/**
 * Result of turning a contextual XR request (e.g. "이것을 더 가볍게") into a validated,
 * unapplied `AgentProposal` + `ProposalGhostDiff` (`XR-04b` DoD #2).
 *
 * Invariants:
 * - Never mutates `baseProject` (D1).
 * - Never auto-applies or emits `Publish` until explicitly confirmed via `publishAcceptedProposal`.
 * - Every explanation carries V1 `is_verdict: false` and `XR_SELECTION_EXPLANATION_LABEL`.
 */
export interface XRContextualProposalResult {
  readonly status: "proposed" | "needs_selection" | "declined" | "rejected";
  readonly requestEnvelope: XRAgentRequestEnvelope;
  readonly proposal: AgentProposal | null;
  readonly ghostDiff: ProposalGhostDiff | null;
  readonly targetInstanceIds: readonly string[];
  readonly summary: string;
  readonly reasons: readonly Reason[];
}

/**
 * Result of explicitly accepting a contextual proposal and publishing ONE atomic Core Hub
 * `Publish` message with `origin: "xr"` (`C1`, `C2`, `V5`).
 */
export interface XRContextualPublishResult {
  readonly ok: boolean;
  readonly proposalId: string;
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly targetInstanceIds: readonly string[];
  readonly reasons: readonly Reason[];
}

/** Project context supplier read by `XRSelectionContextBridge` (never mutated, D1). */
export interface XRSelectionProjectContext {
  readonly project: Project | null | undefined;
  readonly projectId?: string | null;
  readonly baseRevision: number;
}

/** Convenience status exposed alongside voice controller integration. */
export interface XRSelectionBridgeStatus {
  readonly snapshot: XRSelectionContextSnapshot;
  readonly lastRequest: XRAgentRequestEnvelope | null;
  readonly lastProposal: XRContextualProposalResult | null;
  readonly lastPublish: XRContextualPublishResult | null;
  readonly lastVoiceState: XRVoicePTTState | null;
  readonly publishedCount: number;
}
