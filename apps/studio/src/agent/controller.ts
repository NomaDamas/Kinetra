/**
 * Agent Bar UI contract & state machine (`G-07`, issue #154, SC-03).
 *
 * Implements the approved SC-03 Agent Bar & Proposal Card specification (`design/briefs/sc-03.md`
 * and `design/exports/sc-03/`) bridging:
 * - `packages/engine/src/kinetra_engine/agent/proposal.py` (`G-03a`: `Proposer` status outcomes,
 *   `DEFAULT_MAX_ATTEMPTS`, `EXPLANATION_LABEL`, `VERDICT_NOTICE`)
 * - `packages/engine/src/kinetra_engine/gateway/budget.py` (`G-01`: per-project call/cost budget)
 * - `apps/studio/src/proposal/` (`G-03b`: `AgentProposal`, `ProposalGhostDiff`, `OutOfCatalogFinding`)
 * - `apps/studio/src/proposal-actions/` (`G-03c`: dependency-safe full/partial accept, reject, undo)
 * - `apps/studio/src/viewport/selection.ts` (`B-05a`: `AgentSelectionContext`)
 *
 * Hard constraints (`design/briefs/sc-03.md` §0, `docs/plan/values.md` V1, V2, V5):
 * 1. S1 idle bar exposes exactly 2 persistent controls: 마이크, 입력창. `보내기` appears only when
 *    text is typed; context chip appears only when parts are selected.
 * 2. Zero `primary` buttons inside the Agent Bar, proposal cards, popovers, or dialogs.
 *    `[수락]` is always `secondary` (or gated by `danger` delete dialog).
 * 3. Only one proposal card is expanded at a time; multiple proposals use summary tabs (←/→ keys).
 * 4. Progressive disclosure: command list, validator details, and cost breakdown start collapsed.
 * 5. V1 honesty: every agent explanation structurally carries `AGENT_BAR_EXPLANATION_LABEL`
 *    (`is_verdict: false`), every numeric metric carries SI unit + `ValueBadgeKind`, and forbidden
 *    verdict/guarantee phrases are audited out.
 * 6. Validator refusal during retry is `retrying` (NOT system error / `status.danger`).
 *    `status.danger` is used ONLY for exhausted failure / gateway error and destructive delete confirmation.
 * 7. Budget exceeded is a limit-reached state (`status.warning`), never hidden or faked.
 * 8. Voice dictation requires explicit transcript confirmation (`보내기` / `고치기` / `취소`) before
 *    sending; permission denied / unsupported states degrade gently to text input with info notice.
 * 9. Zero hardcoded gravity or liquid density literals anywhere in client code.
 */

import type { Origin, Publish, Request } from "@kinetra/schemas";
import type { ValueBadgeKind } from "@kinetra/ui";
import {
  computeProposalGhostDiff,
  FORBIDDEN_PROPOSAL_VERDICT_TERMS,
  PROPOSAL_EXPLANATION_LABEL,
  PROPOSAL_VERDICT_NOTICE,
  type AgentProposal,
  type NumericDeltaRow,
  type OutOfCatalogFinding,
  type ProposalGhostDiff,
} from "../proposal/index.ts";
import {
  buildProposalAcceptPlan,
  createProposalActionState,
  evaluateAcceptGate,
  proposalActionReducer,
  type ProposalAcceptPlan,
  type ProposalActionState,
} from "../proposal-actions/index.ts";
import type { AgentSelectionContext } from "../viewport/selection.ts";

// ---------------------------------------------------------------------------
// Constants & V1 Honesty Contracts
// ---------------------------------------------------------------------------

/** Fixed V1 structural non-verdict explanation label (mirrors `kinetra_engine.agent.proposal.EXPLANATION_LABEL`). */
export const AGENT_BAR_EXPLANATION_LABEL = PROPOSAL_EXPLANATION_LABEL;

/** Fixed V1 fallback notice when verdict-like sentences are stripped. */
export const AGENT_BAR_VERDICT_NOTICE = PROPOSAL_VERDICT_NOTICE;

/** Default maximum validator retry attempts (mirrors `kinetra_engine.agent.proposal.DEFAULT_MAX_ATTEMPTS`). */
export const DEFAULT_AGENT_MAX_ATTEMPTS = 3;

/** Budget warning threshold ratio (SC-03 S11a: show info badge at >= 80% used). */
export const DEFAULT_BUDGET_WARNING_RATIO = 0.8;

/**
 * Terms that must never appear in Agent Bar chrome or unguarded copy (`design/briefs/sc-03.md` §4, §8;
 * `docs/plan/values.md` V1).
 */
export const FORBIDDEN_AGENT_BAR_PHRASES = [
  ...FORBIDDEN_PROPOSAL_VERDICT_TERMS,
  "검증됨",
  "보장",
  "실제와 똑같",
  "에이전트가 가능하다고 판정",
  "판정했습니다",
  "성공 확인",
] as const;

// ---------------------------------------------------------------------------
// Phase, Voice, Validator, Budget, Offline/Error Types
// ---------------------------------------------------------------------------

export type AgentBarPhase =
  | "idle"
  | "thinking"
  | "retrying"
  | "proposals"
  | "declined"
  | "failed"
  | "budget_exceeded"
  | "offline";

export type VoiceDictationStatus =
  | "idle"
  | "listening"
  | "transcribing"
  | "confirm"
  | "permission_denied"
  | "unsupported";

export interface VoiceDictationState {
  readonly status: VoiceDictationStatus;
  /** Partial live text while transcribing or editable/confirmable final transcript. */
  readonly transcript: string;
  /** Whether the user tapped `고치기` to edit the transcript in the main input field. */
  readonly editingInInput: boolean;
}

/** Validator refusal detail reported during retry or final failure (`G-03a` / `C-02c`). */
export interface ValidatorRefusalDetail {
  readonly attempt: number;
  readonly maxAttempts: number;
  readonly code: string;
  readonly message: string;
  /** Optional physical overlap/clearance measurement with explicit unit & V5 badge. */
  readonly metric?: {
    readonly label: string;
    readonly valueFormatted: string;
    readonly unit: string;
    readonly badge: ValueBadgeKind;
  };
}

/** Terminal failure report after retries exhausted or gateway error (`S10b`). */
export interface AgentFailureReport {
  readonly kind: "retries_exhausted" | "gateway_error";
  readonly title: string;
  readonly summary: string;
  readonly errorCode: string;
  readonly lastRefusalReason?: string;
  readonly attempts: readonly ValidatorRefusalDetail[];
  /** Original prompt text so `다시 요청` can resend verbatim. */
  readonly requestText: string;
}

/** Declined response when the agent refuses/declines without commands (`G-03a` `declined`). */
export interface AgentDeclinedReport {
  readonly requestText: string;
  readonly explanationText: string;
  readonly explanationLabel: string;
  readonly notice?: string;
}

/** LLM budget snapshot (`G-01` / SC-03 S11). */
export interface AgentBudgetSnapshot {
  /** Budget unit label (e.g. `"토큰"`, `"호출"`, `"USD"`). */
  readonly unit: string;
  readonly used: number;
  readonly limit: number;
  readonly limitBadge: ValueBadgeKind;
  readonly requestCount: number;
  /** Optional explicit override; otherwise derived from `used >= limit`. */
  readonly exceeded?: boolean;
  /** Optional per-request cost breakdown lines shown in progressive-disclosure drawer. */
  readonly breakdownNote?: string;
}

/** Normalized submission payload delivered to the engine/gateway adapter. */
export interface AgentPromptSubmission {
  readonly requestId: string;
  readonly text: string;
  readonly inputMode: "text" | "voice";
  readonly selectionContext: AgentSelectionContext | null;
}

/**
 * Result returned by an external `AgentRequestHandler` (mirrors `kinetra_engine.agent.proposal.Proposer`
 * `Status`: `"proposed" | "declined" | "retries_exhausted" | "budget_exceeded" | "gateway_error"`).
 */
export type AgentRequestOutcome =
  | {
      readonly status: "proposed";
      readonly proposals: readonly AgentProposal[];
      readonly attempts?: readonly ValidatorRefusalDetail[];
      readonly budget?: AgentBudgetSnapshot;
    }
  | {
      readonly status: "declined";
      readonly explanationText: string;
      readonly notice?: string;
      readonly budget?: AgentBudgetSnapshot;
    }
  | {
      readonly status: "retries_exhausted";
      readonly errorCode: string;
      readonly summary: string;
      readonly lastRefusalReason?: string;
      readonly attempts: readonly ValidatorRefusalDetail[];
      readonly budget?: AgentBudgetSnapshot;
    }
  | {
      readonly status: "budget_exceeded";
      readonly summary?: string;
      readonly budget: AgentBudgetSnapshot;
    }
  | {
      readonly status: "gateway_error";
      readonly errorCode: string;
      readonly summary: string;
      readonly attempts?: readonly ValidatorRefusalDetail[];
      readonly budget?: AgentBudgetSnapshot;
    };

/** Optional progressive disclosure section inside a proposal card (SC-03 §0.4). */
export type ProposalDisclosureKey = "commands" | "validator" | "cost";

/** Per-proposal card state held inside the Agent Bar controller. */
export interface ProposalCardEntry {
  readonly proposal: AgentProposal;
  readonly diff: ProposalGhostDiff;
  readonly actionState: ProposalActionState;
  readonly previewActive: boolean;
  readonly partialSelectMode: boolean;
  readonly openDisclosure: ProposalDisclosureKey | null;
  /** Snapshot of item count applied for S8 one-line accepted/undone summary. */
  readonly lastAppliedCommandCount: number;
  /** Validator attempts recorded for this proposal (shown in `검증기 상세` disclosure). */
  readonly validatorAttempts: readonly ValidatorRefusalDetail[];
}

/** Pending destructive delete confirmation modal state (SC-03 S12). */
export interface DeleteConfirmationModalState {
  readonly proposalId: string;
  readonly mode: "all" | "partial";
  readonly targetNames: readonly string[];
  readonly targetInstanceIds: readonly string[];
}

/** Complete Agent Bar UI state (local client state only, D7). */
export interface AgentBarState {
  readonly phase: AgentBarPhase;
  readonly inputText: string;
  readonly engineOnline: boolean;
  readonly selectionContext: AgentSelectionContext | null;
  readonly voice: VoiceDictationState;
  readonly activeRequestId: string | null;
  readonly activeRequestText: string | null;
  readonly requestSequence: number;
  readonly currentRetry: ValidatorRefusalDetail | null;
  readonly proposals: readonly ProposalCardEntry[];
  readonly activeProposalIndex: number;
  readonly failure: AgentFailureReport | null;
  readonly declined: AgentDeclinedReport | null;
  readonly budget: AgentBudgetSnapshot | null;
  readonly budgetPopoverOpen: boolean;
  readonly deleteModal: DeleteConfirmationModalState | null;
  readonly lastCopiedErrorCode: string | null;
  readonly liveAnnouncement: string;
  /** Latest wire `Publish` produced by an explicit user accept/partial-accept action. */
  readonly lastEmittedPublish: Publish | null;
  /** Latest wire `Request(undo)` produced by an explicit user undo action. */
  readonly lastEmittedUndo: Request | null;
  /** Metadata about the latest emitted accept plan for callbacks/testing. */
  readonly lastEmittedAcceptMeta: {
    readonly proposalId: string;
    readonly plan: ProposalAcceptPlan;
  } | null;
  /** Proposal ID of the latest emitted undo for callbacks/testing. */
  readonly lastEmittedUndoProposalId: string | null;
}

export interface CreateAgentBarStateOptions {
  readonly engineOnline?: boolean;
  readonly selectionContext?: AgentSelectionContext | null;
  readonly proposals?: readonly AgentProposal[];
  readonly activeProposalIndex?: number;
  readonly budget?: AgentBudgetSnapshot | null;
  readonly voiceStatus?: VoiceDictationStatus;
  readonly voiceTranscript?: string;
  readonly phase?: AgentBarPhase;
  readonly inputText?: string;
  readonly currentRetry?: ValidatorRefusalDetail | null;
  readonly failure?: AgentFailureReport | null;
  readonly declined?: AgentDeclinedReport | null;
}

export type AgentBarAction =
  | { readonly type: "set_input"; readonly value: string }
  | { readonly type: "set_engine_online"; readonly online: boolean }
  | { readonly type: "set_selection_context"; readonly context: AgentSelectionContext | null }
  | { readonly type: "clear_selection_context" }
  | { readonly type: "submit_prompt"; readonly inputMode?: "text" | "voice"; readonly textOverride?: string }
  | { readonly type: "cancel_active_request" }
  | { readonly type: "report_validator_retry"; readonly detail: ValidatorRefusalDetail }
  | { readonly type: "resolve_request"; readonly requestId: string; readonly outcome: AgentRequestOutcome }
  | { readonly type: "select_proposal_tab"; readonly index: number }
  | { readonly type: "toggle_preview"; readonly proposalId?: string; readonly force?: boolean }
  | { readonly type: "enter_partial_select"; readonly proposalId?: string }
  | { readonly type: "exit_partial_select"; readonly proposalId?: string }
  | { readonly type: "toggle_partial_item"; readonly proposalId: string; readonly itemId: string }
  | { readonly type: "toggle_disclosure"; readonly proposalId: string; readonly section: ProposalDisclosureKey }
  | { readonly type: "confirm_out_of_catalog"; readonly proposalId: string; readonly findingIds?: readonly string[] }
  | {
      readonly type: "request_accept";
      readonly proposalId: string;
      readonly mode: "all" | "partial";
      readonly origin?: Origin;
      readonly commandId?: string;
    }
  | {
      readonly type: "confirm_delete_and_accept";
      readonly origin?: Origin;
      readonly commandId?: string;
    }
  | { readonly type: "cancel_delete_modal" }
  | { readonly type: "reject_proposal"; readonly proposalId: string }
  | { readonly type: "undo_proposal"; readonly proposalId: string; readonly requestId?: string }
  | { readonly type: "reopen_undone_proposal"; readonly proposalId: string }
  | { readonly type: "dismiss_failure_or_declined" }
  | { readonly type: "mark_error_code_copied"; readonly code: string }
  | { readonly type: "set_budget"; readonly budget: AgentBudgetSnapshot | null }
  | { readonly type: "toggle_budget_popover"; readonly force?: boolean }
  | { readonly type: "voice_start_listening" }
  | { readonly type: "voice_set_transcribing"; readonly partialTranscript?: string }
  | { readonly type: "voice_ready_confirm"; readonly transcript: string }
  | { readonly type: "voice_edit_in_input" }
  | { readonly type: "voice_cancel" }
  | { readonly type: "voice_set_unavailable"; readonly reason: "permission_denied" | "unsupported" }
  | { readonly type: "handle_escape" };

// ---------------------------------------------------------------------------
// Formatting & Honesty Helpers
// ---------------------------------------------------------------------------

/** Check if budget has reached or exceeded its limit. */
export function isBudgetExceeded(budget: AgentBudgetSnapshot | null): boolean {
  if (!budget) return false;
  if (budget.exceeded !== undefined) return budget.exceeded;
  return budget.limit > 0 ? budget.used >= budget.limit : budget.used > 0;
}

/** Return percentage of budget consumed (0..100+ integer rounded). */
export function budgetUsagePercent(budget: AgentBudgetSnapshot | null): number {
  if (!budget || budget.limit <= 0) return 0;
  return Math.round((budget.used / budget.limit) * 100);
}

/** Whether the bar should display the proactive budget info indicator (S11a: >= 80%). */
export function isBudgetNearLimit(
  budget: AgentBudgetSnapshot | null,
  thresholdRatio: number = DEFAULT_BUDGET_WARNING_RATIO,
): boolean {
  if (!budget || budget.limit <= 0) return false;
  return budget.used / budget.limit >= thresholdRatio && !isBudgetExceeded(budget);
}

/** Count proposals still awaiting a decision (status === "pending"). */
export function countPendingProposals(proposals: readonly ProposalCardEntry[]): number {
  let count = 0;
  for (const entry of proposals) {
    if (entry.actionState.status === "pending") {
      count += 1;
    }
  }
  return count;
}

/** Format the selection context chip text (`선택: 차체` or `선택: 차체 외 2개`). */
export function formatSelectionChipLabel(context: AgentSelectionContext | null): string | null {
  if (!context || context.selected_parts.length === 0) return null;
  const primary =
    context.selected_parts.find((p) => p.instance_id === context.primary_instance_id) ??
    context.selected_parts[0]!;
  if (context.selected_parts.length === 1) {
    return `선택: ${primary.part_name}`;
  }
  return `선택: ${primary.part_name} 외 ${context.selected_parts.length - 1}개`;
}

/**
 * Audit rendered UI text against V1 forbidden verdict/guarantee phrases.
 * Returns any matching forbidden terms (empty array = clean).
 */
export function auditAgentBarText(text: string): readonly string[] {
  const found: string[] = [];
  for (const term of FORBIDDEN_AGENT_BAR_PHRASES) {
    if (text.includes(term)) {
      found.push(term);
    }
  }
  return found;
}

/**
 * Select up to 3 primary numeric delta summary rows per SC-03 §0.4 / §2
 * (mass, CoM Z height, part count; falls back to available rows if any are missing).
 */
export function pickSummaryDeltaRows(diff: ProposalGhostDiff): readonly NumericDeltaRow[] {
  const preferredOrder = ["mass", "com_z", "part_count"] as const;
  const picked: NumericDeltaRow[] = [];
  for (const id of preferredOrder) {
    const row = diff.numericDeltas.find((r) => r.id === id);
    if (row) picked.push(row);
  }
  if (picked.length < 3) {
    for (const row of diff.numericDeltas) {
      if (picked.length >= 3) break;
      if (!picked.some((p) => p.id === row.id)) {
        picked.push(row);
      }
    }
  }
  return picked;
}

/** Resolve human-readable target names for instance IDs being deleted in a proposal. */
function resolveRemovalTargetNames(
  entry: ProposalCardEntry,
  removedIds: readonly string[],
): readonly string[] {
  const diffById = new Map(entry.diff.removed.map((r) => [r.id, r.partName]));
  const partMap = new Map((entry.proposal.baseProject.design?.parts ?? []).map((p) => [p.id, p.name]));
  const instMap = new Map((entry.proposal.baseProject.design?.instances ?? []).map((i) => [i.id, i]));
  return removedIds.map((id) => {
    const fromDiff = diffById.get(id);
    if (fromDiff) return fromDiff;
    const inst = instMap.get(id);
    if (inst) return partMap.get(inst.part) ?? inst.id;
    return id;
  });
}

function buildProposalEntry(
  proposal: AgentProposal,
  validatorAttempts: readonly ValidatorRefusalDetail[] = [],
): ProposalCardEntry {
  return {
    proposal,
    diff: computeProposalGhostDiff(proposal),
    actionState: createProposalActionState(proposal),
    previewActive: false,
    partialSelectMode: false,
    openDisclosure: null,
    lastAppliedCommandCount: 0,
    validatorAttempts,
  };
}

function updateProposalAt(
  proposals: readonly ProposalCardEntry[],
  proposalId: string,
  updater: (entry: ProposalCardEntry) => ProposalCardEntry,
): readonly ProposalCardEntry[] {
  let changed = false;
  const next = proposals.map((entry) => {
    if (entry.proposal.id !== proposalId) return entry;
    changed = true;
    return updater(entry);
  });
  return changed ? next : proposals;
}

function resolveActiveProposal(
  state: AgentBarState,
  proposalId?: string,
): ProposalCardEntry | null {
  if (proposalId !== undefined) {
    return state.proposals.find((p) => p.proposal.id === proposalId) ?? null;
  }
  return state.proposals[state.activeProposalIndex] ?? null;
}

/** Collect all out-of-catalog findings for a proposal entry's current selection (or full proposal). */
export function getEntryOutOfCatalogFindings(
  entry: ProposalCardEntry,
  mode: "all" | "partial",
): readonly OutOfCatalogFinding[] {
  const gate = evaluateAcceptGate(entry.actionState, mode);
  if (gate.unconfirmedOutOfCatalog.length > 0) {
    return gate.unconfirmedOutOfCatalog;
  }
  return entry.diff.outOfCatalog;
}

// ---------------------------------------------------------------------------
// Initial State & Pure Reducer (Controller)
// ---------------------------------------------------------------------------

export function createInitialAgentBarState(
  options: CreateAgentBarStateOptions = {},
): AgentBarState {
  const proposals = (options.proposals ?? []).map((p) => buildProposalEntry(p));
  const engineOnline = options.engineOnline ?? true;
  const budget = options.budget ?? null;
  const boundedIndex =
    proposals.length > 0
      ? Math.max(0, Math.min(options.activeProposalIndex ?? 0, proposals.length - 1))
      : 0;

  let derivedPhase: AgentBarPhase;
  if (options.phase) {
    derivedPhase = options.phase;
  } else if (!engineOnline) {
    derivedPhase = "offline";
  } else if (options.failure) {
    derivedPhase = "failed";
  } else if (options.declined) {
    derivedPhase = "declined";
  } else if (options.currentRetry) {
    derivedPhase = "retrying";
  } else if (proposals.length > 0) {
    derivedPhase = "proposals";
  } else if (isBudgetExceeded(budget)) {
    derivedPhase = "budget_exceeded";
  } else {
    derivedPhase = "idle";
  }

  return {
    phase: derivedPhase,
    inputText: options.inputText ?? "",
    engineOnline,
    selectionContext: options.selectionContext ?? null,
    voice: {
      status: options.voiceStatus ?? "idle",
      transcript: options.voiceTranscript ?? "",
      editingInInput: false,
    },
    activeRequestId: derivedPhase === "thinking" || derivedPhase === "retrying" ? "agent-req-0" : null,
    activeRequestText: null,
    requestSequence: 0,
    currentRetry: options.currentRetry ?? null,
    proposals,
    activeProposalIndex: boundedIndex,
    failure: options.failure ?? null,
    declined: options.declined ?? null,
    budget,
    budgetPopoverOpen: false,
    deleteModal: null,
    lastCopiedErrorCode: null,
    liveAnnouncement:
      proposals.length > 0 ? `변경안 ${proposals.length}건` : derivedPhase === "offline" ? "엔진 연결 끊김" : "",
    lastEmittedPublish: null,
    lastEmittedUndo: null,
    lastEmittedAcceptMeta: null,
    lastEmittedUndoProposalId: null,
  };
}

function executeAccept(
  state: AgentBarState,
  entry: ProposalCardEntry,
  mode: "all" | "partial",
  origin: Origin,
  commandId: string | undefined,
  confirmRemovals: boolean,
): AgentBarState {
  let actionState = entry.actionState;

  // If out-of-catalog findings exist in this selection and user explicitly clicked Accept,
  // confirm them explicitly per G-04 / SC-03 S9 ("수락하면 이 값은 사용자가 선언한 값이 되고").
  const preGate = evaluateAcceptGate(actionState, mode);
  if (preGate.unconfirmedOutOfCatalog.length > 0) {
    actionState = proposalActionReducer(actionState, {
      type: "confirm_all_ooc",
    });
  }

  if (confirmRemovals) {
    actionState = proposalActionReducer(actionState, {
      type: "set_removals_confirmed",
      confirmed: true,
    });
  }

  const nextActionState = proposalActionReducer(
    actionState,
    mode === "all"
      ? {
          type: "accept_all",
          commandId: commandId ?? `agent-bar-${entry.proposal.id}-accept-all`,
          origin,
        }
      : {
          type: "accept_partial",
          commandId: commandId ?? `agent-bar-${entry.proposal.id}-accept-partial`,
          origin,
        },
  );

  if (!nextActionState.emittedPublish) {
    const updatedProposals = updateProposalAt(state.proposals, entry.proposal.id, (cur) => ({
      ...cur,
      actionState: nextActionState,
    }));
    return {
      ...state,
      proposals: updatedProposals,
      deleteModal: null,
      liveAnnouncement: nextActionState.lastGateError ?? "변경안을 적용할 수 없습니다",
    };
  }

  const plan = buildProposalAcceptPlan({
    graph: nextActionState.graph,
    selectedItemIds: nextActionState.acceptedItemIds,
    baseRevision: entry.proposal.baseRevision,
    commandId: nextActionState.emittedPublish.id,
    origin: nextActionState.emittedPublish.origin,
    forceBatch: true,
  });

  const appliedCount = plan.commands.length;
  const updatedProposals = updateProposalAt(state.proposals, entry.proposal.id, (cur) => ({
    ...cur,
    actionState: nextActionState,
    previewActive: false,
    partialSelectMode: false,
    openDisclosure: null,
    lastAppliedCommandCount: appliedCount,
  }));

  const remaining = countPendingProposals(updatedProposals);
  return {
    ...state,
    proposals: updatedProposals,
    deleteModal: null,
    lastEmittedPublish: nextActionState.emittedPublish,
    lastEmittedAcceptMeta: {
      proposalId: entry.proposal.id,
      plan,
    },
    liveAnnouncement:
      remaining > 0
        ? `수락됨 · 명령 ${appliedCount}개 적용. 남은 변경안 ${remaining}건`
        : `수락됨 · 명령 ${appliedCount}개 적용`,
  };
}

export function agentBarReducer(state: AgentBarState, action: AgentBarAction): AgentBarState {
  switch (action.type) {
    case "set_input":
      return {
        ...state,
        inputText: action.value,
      };

    case "set_engine_online": {
      if (action.online === state.engineOnline) return state;
      if (!action.online) {
        return {
          ...state,
          engineOnline: false,
          phase: "offline",
          activeRequestId: null,
          currentRetry: null,
          liveAnnouncement: "엔진 연결 끊김. 에이전트 요청을 보낼 수 없습니다",
        };
      }
      const nextPhase: AgentBarPhase =
        state.proposals.length > 0
          ? "proposals"
          : isBudgetExceeded(state.budget)
            ? "budget_exceeded"
            : "idle";
      return {
        ...state,
        engineOnline: true,
        phase: nextPhase,
        liveAnnouncement: "엔진에 다시 연결되었습니다",
      };
    }

    case "set_selection_context":
      return {
        ...state,
        selectionContext: action.context,
      };

    case "clear_selection_context":
      return {
        ...state,
        selectionContext: null,
        liveAnnouncement: "부품 선택 문맥을 해제했습니다",
      };

    case "submit_prompt": {
      const inputMode = action.inputMode ?? "text";
      const rawText =
        action.textOverride !== undefined
          ? action.textOverride
          : inputMode === "voice"
            ? state.voice.transcript
            : state.inputText;
      const trimmed = rawText.trim();
      if (trimmed.length === 0) return state;

      // Offline guard: never lose user text, transition to offline notice
      if (!state.engineOnline) {
        return {
          ...state,
          phase: "offline",
          liveAnnouncement: "엔진에 연결되어 있지 않아 요청을 보낼 수 없습니다",
        };
      }

      // Budget guard (SC-03 S11b): reject honestly without sending or faking proposals
      if (isBudgetExceeded(state.budget)) {
        return {
          ...state,
          phase: "budget_exceeded",
          failure: null,
          declined: null,
          voice:
            inputMode === "voice"
              ? { status: "idle", transcript: "", editingInInput: false }
              : state.voice,
          liveAnnouncement: "예산 초과로 요청을 거절했습니다",
        };
      }

      const nextSeq = state.requestSequence + 1;
      const requestId = `agent-req-${nextSeq}`;
      return {
        ...state,
        phase: "thinking",
        inputText: inputMode === "text" ? "" : state.inputText,
        voice:
          inputMode === "voice"
            ? { status: "idle", transcript: "", editingInInput: false }
            : state.voice,
        activeRequestId: requestId,
        activeRequestText: trimmed,
        requestSequence: nextSeq,
        currentRetry: null,
        failure: null,
        declined: null,
        deleteModal: null,
        budgetPopoverOpen: false,
        liveAnnouncement: "생각 중",
      };
    }

    case "cancel_active_request": {
      if (state.phase !== "thinking" && state.phase !== "retrying") return state;
      const fallbackPhase: AgentBarPhase =
        state.proposals.length > 0 ? "proposals" : "idle";
      return {
        ...state,
        phase: fallbackPhase,
        activeRequestId: null,
        activeRequestText: null,
        currentRetry: null,
        liveAnnouncement: "요청을 취소했습니다. 설계는 바뀌지 않았습니다",
      };
    }

    case "report_validator_retry": {
      if (state.phase !== "thinking" && state.phase !== "retrying") return state;
      return {
        ...state,
        phase: "retrying",
        currentRetry: action.detail,
        liveAnnouncement: `검증기 재시도 ${action.detail.attempt}/${action.detail.maxAttempts}회. ${action.detail.message}`,
      };
    }

    case "resolve_request": {
      // Ignore stale/cancelled responses
      if (state.activeRequestId !== action.requestId) return state;
      const requestText = state.activeRequestText ?? "";
      const nextBudget = action.outcome.budget ?? state.budget;

      switch (action.outcome.status) {
        case "proposed": {
          const attempts = action.outcome.attempts ?? [];
          const entries = action.outcome.proposals.map((p) => buildProposalEntry(p, attempts));
          return {
            ...state,
            phase: entries.length > 0 ? "proposals" : "idle",
            activeRequestId: null,
            activeRequestText: null,
            currentRetry: null,
            proposals: entries,
            activeProposalIndex: 0,
            failure: null,
            declined: null,
            budget: nextBudget,
            deleteModal: null,
            liveAnnouncement:
              entries.length > 0 ? `변경안 ${entries.length}건` : "제안된 변경안이 없습니다",
          };
        }

        case "declined":
          return {
            ...state,
            phase: "declined",
            activeRequestId: null,
            activeRequestText: null,
            currentRetry: null,
            failure: null,
            declined: {
              requestText,
              explanationText: action.outcome.explanationText,
              explanationLabel: AGENT_BAR_EXPLANATION_LABEL,
              notice: action.outcome.notice,
            },
            budget: nextBudget,
            liveAnnouncement: `요청 안내: ${action.outcome.explanationText}`,
          };

        case "retries_exhausted":
          return {
            ...state,
            phase: "failed",
            activeRequestId: null,
            activeRequestText: null,
            currentRetry: null,
            failure: {
              kind: "retries_exhausted",
              title: "변경안을 만들지 못했습니다",
              summary: action.outcome.summary,
              errorCode: action.outcome.errorCode,
              lastRefusalReason: action.outcome.lastRefusalReason,
              attempts: action.outcome.attempts,
              requestText,
            },
            declined: null,
            budget: nextBudget,
            liveAnnouncement: `실패. ${action.outcome.summary}`,
          };

        case "budget_exceeded":
          return {
            ...state,
            phase: "budget_exceeded",
            activeRequestId: null,
            activeRequestText: null,
            currentRetry: null,
            failure: null,
            declined: null,
            budget: { ...action.outcome.budget, exceeded: true },
            liveAnnouncement: "예산 초과로 요청을 거절했습니다",
          };

        case "gateway_error":
          return {
            ...state,
            phase: "failed",
            activeRequestId: null,
            activeRequestText: null,
            currentRetry: null,
            failure: {
              kind: "gateway_error",
              title: "에이전트 응답을 받지 못했습니다",
              summary: action.outcome.summary,
              errorCode: action.outcome.errorCode,
              attempts: action.outcome.attempts ?? [],
              requestText,
            },
            declined: null,
            budget: nextBudget,
            liveAnnouncement: `실패. ${action.outcome.summary}`,
          };
      }
    }

    case "select_proposal_tab": {
      if (state.proposals.length === 0) return state;
      const clamped = Math.max(0, Math.min(action.index, state.proposals.length - 1));
      if (clamped === state.activeProposalIndex) return state;
      const target = state.proposals[clamped]!;
      return {
        ...state,
        activeProposalIndex: clamped,
        deleteModal: null,
        liveAnnouncement: `${clamped + 1}번 변경안: ${target.proposal.title}`,
      };
    }

    case "toggle_preview": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target || target.actionState.status !== "pending") return state;
      const nextPreview = action.force ?? !target.previewActive;
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        previewActive: nextPreview,
      }));
      return {
        ...state,
        proposals: updatedProposals,
        liveAnnouncement: nextPreview
          ? "미리보기 중 · 뷰포트에 고스트가 표시됩니다"
          : "미리보기를 껐습니다",
      };
    }

    case "enter_partial_select": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target || target.actionState.status !== "pending") return state;
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        partialSelectMode: true,
        openDisclosure: "commands",
      }));
      return {
        ...state,
        proposals: updatedProposals,
        liveAnnouncement: "부분 수락 모드. 적용할 명령을 고르세요",
      };
    }

    case "exit_partial_select": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target) return state;
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        partialSelectMode: false,
        openDisclosure: cur.openDisclosure === "commands" ? null : cur.openDisclosure,
      }));
      return {
        ...state,
        proposals: updatedProposals,
      };
    }

    case "toggle_partial_item": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target || target.actionState.status !== "pending") return state;
      const nextAction = proposalActionReducer(target.actionState, {
        type: "toggle_item",
        itemId: action.itemId,
      });
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        actionState: nextAction,
      }));
      return {
        ...state,
        proposals: updatedProposals,
      };
    }

    case "toggle_disclosure": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target) return state;
      const nextOpen = target.openDisclosure === action.section ? null : action.section;
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        openDisclosure: nextOpen,
      }));
      return {
        ...state,
        proposals: updatedProposals,
      };
    }

    case "confirm_out_of_catalog": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target) return state;
      let nextAction = target.actionState;
      if (action.findingIds && action.findingIds.length > 0) {
        for (const findingId of action.findingIds) {
          nextAction = proposalActionReducer(nextAction, {
            type: "toggle_ooc_confirmed",
            findingId,
            confirmed: true,
          });
        }
      } else {
        nextAction = proposalActionReducer(nextAction, { type: "confirm_all_ooc" });
      }
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        actionState: nextAction,
      }));
      return {
        ...state,
        proposals: updatedProposals,
      };
    }

    case "request_accept": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target || target.actionState.status !== "pending") return state;

      // Partial mode with 0 selected items is blocked with clear message (SC-03 S7c)
      if (action.mode === "partial" && target.actionState.selectedItemIds.length === 0) {
        return {
          ...state,
          liveAnnouncement: "적용할 명령을 고르세요",
        };
      }

      // Check deletion gate (SC-03 S12): open alertdialog listing deleted part names
      const gate = evaluateAcceptGate(target.actionState, action.mode);
      if (gate.needsRemovalConfirmation) {
        const selectedIds =
          action.mode === "all"
            ? target.actionState.graph.items.map((it) => it.id)
            : target.actionState.selectedItemIds;
        const plan = buildProposalAcceptPlan({
          graph: target.actionState.graph,
          selectedItemIds: selectedIds,
          baseRevision: target.proposal.baseRevision,
          forceBatch: true,
        });
        const targetNames = resolveRemovalTargetNames(target, plan.removedInstanceIds);
        return {
          ...state,
          deleteModal: {
            proposalId: target.proposal.id,
            mode: action.mode,
            targetNames,
            targetInstanceIds: plan.removedInstanceIds,
          },
          liveAnnouncement: `부품 삭제 확인 필요: ${targetNames.join(", ")}`,
        };
      }

      return executeAccept(
        state,
        target,
        action.mode,
        action.origin ?? "agent",
        action.commandId,
        false,
      );
    }

    case "confirm_delete_and_accept": {
      if (!state.deleteModal) return state;
      const target = resolveActiveProposal(state, state.deleteModal.proposalId);
      if (!target) {
        return { ...state, deleteModal: null };
      }
      return executeAccept(
        state,
        target,
        state.deleteModal.mode,
        action.origin ?? "agent",
        action.commandId,
        true,
      );
    }

    case "cancel_delete_modal":
      if (!state.deleteModal) return state;
      return {
        ...state,
        deleteModal: null,
        liveAnnouncement: "삭제를 취소했습니다. 설계는 바뀌지 않았습니다",
      };

    case "reject_proposal": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target || target.actionState.status !== "pending") return state;
      const nextAction = proposalActionReducer(target.actionState, { type: "reject" });
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        actionState: nextAction,
        previewActive: false,
        partialSelectMode: false,
        openDisclosure: null,
      }));
      return {
        ...state,
        proposals: updatedProposals,
        deleteModal: state.deleteModal?.proposalId === target.proposal.id ? null : state.deleteModal,
        liveAnnouncement: "거절됨 · 설계는 바뀌지 않았습니다",
      };
    }

    case "undo_proposal": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target) return state;
      const nextAction = proposalActionReducer(target.actionState, {
        type: "request_undo",
        requestId: action.requestId ?? `agent-bar-${target.proposal.id}-undo`,
      });
      if (!nextAction.emittedUndo) return state;
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) => ({
        ...cur,
        actionState: nextAction,
      }));
      return {
        ...state,
        proposals: updatedProposals,
        lastEmittedUndo: nextAction.emittedUndo,
        lastEmittedUndoProposalId: target.proposal.id,
        liveAnnouncement: `되돌림 · 명령 ${target.lastAppliedCommandCount}개를 되돌렸습니다`,
      };
    }

    case "reopen_undone_proposal": {
      const target = resolveActiveProposal(state, action.proposalId);
      if (!target || target.actionState.status !== "undone") return state;
      const updatedProposals = updateProposalAt(state.proposals, target.proposal.id, (cur) =>
        buildProposalEntry(cur.proposal, cur.validatorAttempts),
      );
      return {
        ...state,
        proposals: updatedProposals,
        liveAnnouncement: `변경안을 다시 열었습니다: ${target.proposal.title}`,
      };
    }

    case "dismiss_failure_or_declined":
      return {
        ...state,
        phase: state.proposals.length > 0 ? "proposals" : "idle",
        failure: null,
        declined: null,
      };

    case "mark_error_code_copied":
      return {
        ...state,
        lastCopiedErrorCode: action.code,
        liveAnnouncement: "오류 코드를 복사했습니다",
      };

    case "set_budget": {
      const nextPhase =
        isBudgetExceeded(action.budget) && state.phase === "idle"
          ? "budget_exceeded"
          : !isBudgetExceeded(action.budget) && state.phase === "budget_exceeded"
            ? state.proposals.length > 0
              ? "proposals"
              : "idle"
            : state.phase;
      return {
        ...state,
        budget: action.budget,
        phase: nextPhase,
      };
    }

    case "toggle_budget_popover": {
      const nextOpen = action.force ?? !state.budgetPopoverOpen;
      return {
        ...state,
        budgetPopoverOpen: nextOpen,
      };
    }

    case "voice_start_listening":
      if (state.voice.status === "permission_denied" || state.voice.status === "unsupported") {
        return state;
      }
      return {
        ...state,
        voice: {
          status: "listening",
          transcript: "",
          editingInInput: false,
        },
        liveAnnouncement: "듣는 중입니다. 말을 마치면 멈춤을 누르세요",
      };

    case "voice_set_transcribing":
      return {
        ...state,
        voice: {
          status: "transcribing",
          transcript: action.partialTranscript ?? state.voice.transcript,
          editingInInput: false,
        },
        liveAnnouncement: "받아쓰는 중",
      };

    case "voice_ready_confirm":
      return {
        ...state,
        voice: {
          status: "confirm",
          transcript: action.transcript,
          editingInInput: false,
        },
        liveAnnouncement: `인식문 확인: ${action.transcript}`,
      };

    case "voice_edit_in_input":
      if (state.voice.status !== "confirm") return state;
      return {
        ...state,
        inputText: state.voice.transcript,
        voice: {
          status: "idle",
          transcript: "",
          editingInInput: true,
        },
        liveAnnouncement: "인식문을 입력창으로 옮겼습니다",
      };

    case "voice_cancel":
      return {
        ...state,
        voice: {
          status: "idle",
          transcript: "",
          editingInInput: false,
        },
        liveAnnouncement: "음성 입력을 취소했습니다",
      };

    case "voice_set_unavailable":
      return {
        ...state,
        voice: {
          status: action.reason,
          transcript: "",
          editingInInput: false,
        },
        liveAnnouncement:
          action.reason === "permission_denied"
            ? "마이크 권한이 꺼져 있습니다. 글로 입력하세요"
            : "이 브라우저는 음성 입력을 지원하지 않습니다. 글로 입력하세요",
      };

    case "handle_escape": {
      // Priority order: delete modal -> budget popover -> voice flow -> partial select -> preview
      if (state.deleteModal) {
        return agentBarReducer(state, { type: "cancel_delete_modal" });
      }
      if (state.budgetPopoverOpen) {
        return { ...state, budgetPopoverOpen: false };
      }
      if (
        state.voice.status === "listening" ||
        state.voice.status === "transcribing" ||
        state.voice.status === "confirm"
      ) {
        return agentBarReducer(state, { type: "voice_cancel" });
      }
      const active = resolveActiveProposal(state);
      if (active?.partialSelectMode) {
        return agentBarReducer(state, {
          type: "exit_partial_select",
          proposalId: active.proposal.id,
        });
      }
      if (active?.previewActive) {
        return agentBarReducer(state, {
          type: "toggle_preview",
          proposalId: active.proposal.id,
          force: false,
        });
      }
      return state;
    }
  }
}

// ---------------------------------------------------------------------------
// Imperative Controller (for headless / adapter integration & testing)
// ---------------------------------------------------------------------------

export type AgentRequestHandler = (
  submission: AgentPromptSubmission,
  callbacks: {
    readonly onValidatorRetry: (detail: ValidatorRefusalDetail) => void;
    readonly signal: AbortSignal;
  },
) => Promise<AgentRequestOutcome> | AgentRequestOutcome;

export interface AgentBarControllerOptions {
  readonly initialState?: CreateAgentBarStateOptions;
  readonly onSubmitRequest?: AgentRequestHandler;
  readonly onPublish?: (publish: Publish, plan: ProposalAcceptPlan, proposal: AgentProposal) => void;
  readonly onReject?: (proposal: AgentProposal) => void;
  readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  readonly onPreviewChange?: (proposal: AgentProposal, active: boolean) => void;
}

export class AgentBarController {
  private state: AgentBarState;
  private readonly listeners = new Set<(state: AgentBarState) => void>();
  private readonly options: AgentBarControllerOptions;
  private activeAbortController: AbortController | null = null;

  constructor(options: AgentBarControllerOptions = {}) {
    this.options = options;
    this.state = createInitialAgentBarState(options.initialState);
  }

  getState(): AgentBarState {
    return this.state;
  }

  subscribe(listener: (state: AgentBarState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispatch(action: AgentBarAction): AgentBarState {
    const prev = this.state;
    const next = agentBarReducer(prev, action);
    this.state = next;

    // Abort in-flight request when user cancels or goes offline
    if (
      (action.type === "cancel_active_request" ||
        (action.type === "set_engine_online" && !action.online)) &&
      this.activeAbortController
    ) {
      this.activeAbortController.abort();
      this.activeAbortController = null;
    }

    // Fire publish / undo / reject / preview side-effect hooks ONLY on explicit transitions
    if (
      next.lastEmittedPublish &&
      next.lastEmittedPublish !== prev.lastEmittedPublish &&
      next.lastEmittedAcceptMeta
    ) {
      const entry = next.proposals.find(
        (p) => p.proposal.id === next.lastEmittedAcceptMeta?.proposalId,
      );
      if (entry) {
        this.options.onPublish?.(
          next.lastEmittedPublish,
          next.lastEmittedAcceptMeta.plan,
          entry.proposal,
        );
      }
    }

    if (
      next.lastEmittedUndo &&
      next.lastEmittedUndo !== prev.lastEmittedUndo &&
      next.lastEmittedUndoProposalId
    ) {
      const entry = next.proposals.find((p) => p.proposal.id === next.lastEmittedUndoProposalId);
      if (entry) {
        this.options.onUndo?.(next.lastEmittedUndo, entry.proposal);
      }
    }

    if (action.type === "reject_proposal") {
      const entry = next.proposals.find((p) => p.proposal.id === action.proposalId);
      if (entry && entry.actionState.status === "rejected") {
        this.options.onReject?.(entry.proposal);
      }
    }

    if (action.type === "toggle_preview" || action.type === "handle_escape") {
      for (const nextEntry of next.proposals) {
        const prevEntry = prev.proposals.find((p) => p.proposal.id === nextEntry.proposal.id);
        if (prevEntry && prevEntry.previewActive !== nextEntry.previewActive) {
          this.options.onPreviewChange?.(nextEntry.proposal, nextEntry.previewActive);
        }
      }
    }

    for (const listener of this.listeners) {
      listener(this.state);
    }

    // Kick off async request handler if a new prompt was submitted
    if (
      action.type === "submit_prompt" &&
      next.activeRequestId &&
      next.activeRequestId !== prev.activeRequestId &&
      this.options.onSubmitRequest
    ) {
      void this.runAsyncRequest(
        next.activeRequestId,
        next.activeRequestText ?? "",
        action.inputMode ?? "text",
        next.selectionContext,
      );
    }

    return next;
  }

  private async runAsyncRequest(
    requestId: string,
    text: string,
    inputMode: "text" | "voice",
    selectionContext: AgentSelectionContext | null,
  ): Promise<void> {
    if (this.activeAbortController) {
      this.activeAbortController.abort();
    }
    const abortController = new AbortController();
    this.activeAbortController = abortController;

    try {
      const outcome = await this.options.onSubmitRequest!(
        { requestId, text, inputMode, selectionContext },
        {
          onValidatorRetry: (detail) => {
            if (!abortController.signal.aborted && this.state.activeRequestId === requestId) {
              this.dispatch({ type: "report_validator_retry", detail });
            }
          },
          signal: abortController.signal,
        },
      );
      if (!abortController.signal.aborted && this.state.activeRequestId === requestId) {
        this.dispatch({ type: "resolve_request", requestId, outcome });
      }
    } catch (err: unknown) {
      if (abortController.signal.aborted || this.state.activeRequestId !== requestId) {
        return;
      }
      const summary = err instanceof Error ? err.message : "에이전트 연결에 실패했습니다";
      this.dispatch({
        type: "resolve_request",
        requestId,
        outcome: {
          status: "gateway_error",
          errorCode: "AGENT_GATEWAY_ERROR",
          summary,
        },
      });
    } finally {
      if (this.activeAbortController === abortController) {
        this.activeAbortController = null;
      }
    }
  }
}
