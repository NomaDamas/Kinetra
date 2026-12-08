/**
 * Proposal actions engine (`G-03c`, issue #150):
 * - Full accept (`acceptAll`): emits one atomic `CommandBatch` (or single `EditCommand`) in a `Publish` message.
 * - Partial accept (`acceptPartial`): allows toggling individual proposal change cards while enforcing
 *   causal dependencies (`part_def -> instance -> joint -> actuator -> schedule`, slot releases, cleanup),
 *   collecting only the selected commands in original causal order as one atomic `CommandBatch` `Publish`.
 * - Reject (`reject`): transitions to `"rejected"` with zero wire messages and zero `Project` mutation.
 * - Single-step undo (`requestUndo`): emits one `Request(action: "undo")` reversing the entire accepted
 *   bundle (full or partial) in a single history step (`C-02b`).
 *
 * Invariants (`docs/plan/values.md` V1, V2; `docs/architecture/client-adapter.md` C1, C2, D1, D7):
 * - No auto-accept: every proposal starts in `"pending"` with `emittedPublish === null`.
 * - Confirmation gating: removals (if any selected item deletes an instance) and out-of-catalog findings
 *   (if any selected item carries `out_of_catalog` findings, G-04) must be explicitly confirmed before `Publish`.
 * - Zero `Project` mutation: `baseProject` and `previewProject` are never modified.
 * - Zero hardcoded gravity literals.
 */

import type {
  Command,
  CommandBatch,
  EditCommand,
  Origin,
  Publish,
  Request,
} from "@kinetra/schemas";
import {
  buildAtomicCommand,
  buildPublishMessage,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../gizmo/index.ts";
import type { AgentProposal, OutOfCatalogFinding } from "../proposal/index.ts";
import {
  buildProposalDependencyGraph,
  closeSelectionWithPrerequisites,
  toggleItemWithDependencies,
  validateSelectionDependencies,
  type DependencyReason,
  type ProposalChangeItem,
  type ProposalDependencyGraph,
} from "./dependencyGraph.ts";

export type ProposalActionStatus =
  | "pending"
  | "accepted_all"
  | "accepted_partial"
  | "rejected"
  | "undone";

export type ProposalAcceptMode = "all" | "partial";

export interface ProposalActionGate {
  readonly allowed: boolean;
  readonly reason: string | null;
  readonly missingPrerequisites: readonly DependencyReason[];
  readonly unconfirmedOutOfCatalog: readonly OutOfCatalogFinding[];
  readonly needsRemovalConfirmation: boolean;
}

export interface ProposalAcceptPlan {
  readonly mode: ProposalAcceptMode;
  readonly selectedItemIds: readonly string[];
  readonly skippedItemIds: readonly string[];
  readonly commands: readonly EditCommand[];
  /** Single atomic `Command` (`EditCommand` when 1 edit, `CommandBatch` when N > 1 edits), or `null` when empty. */
  readonly command: Command | null;
  readonly hasRemovals: boolean;
  readonly removedInstanceIds: readonly string[];
  readonly outOfCatalog: readonly OutOfCatalogFinding[];
  readonly publish: Publish | null;
}

export interface ProposalActionState {
  readonly proposal: AgentProposal;
  readonly graph: ProposalDependencyGraph;
  readonly status: ProposalActionStatus;
  /** Currently selected change item IDs (always dependency-closed). */
  readonly selectedItemIds: readonly string[];
  /** Auto-affected item IDs from the most recent toggle (for UI feedback). */
  readonly lastAutoAffectedIds: readonly string[];
  /** Explicit user confirmation for deleting instances in the currently selected items. */
  readonly removalsConfirmed: boolean;
  /** Out-of-catalog finding IDs explicitly confirmed by the user (G-04). */
  readonly confirmedOutOfCatalogIds: readonly string[];
  /** Whether this acceptance was full (`"all"`) or partial (`"partial"`), or `null` before accept. */
  readonly acceptedMode: ProposalAcceptMode | null;
  /** Item IDs actually emitted on accept (preserved for audit/re-inspection). */
  readonly acceptedItemIds: readonly string[];
  /** Wire `Publish` emitted ONLY on explicit accept / partial accept. Never set automatically. */
  readonly emittedPublish: Publish | null;
  /** Wire `Request(undo)` emitted ONLY on explicit undo after accept. */
  readonly emittedUndo: Request | null;
  /** Optional refusal reason from the last blocked accept attempt. */
  readonly lastGateError: string | null;
}

export interface CreateProposalActionStateOptions {
  /** Initial subset of item IDs to select (defaults to all items). Auto-closed over prerequisites. */
  readonly initialSelectedItemIds?: readonly string[];
}

export interface BuildAcceptPlanOptions {
  readonly graph: ProposalDependencyGraph;
  readonly selectedItemIds: readonly string[];
  readonly baseRevision: number;
  readonly commandId?: string;
  readonly origin?: Origin;
  /**
   * When `true` (default), wrap multi-edit or explicit batch proposals as a `CommandBatch`
   * (single edit collapses via `buildAtomicCommand` unless `forceBatch` is true).
   */
  readonly forceBatch?: boolean;
}

/** Collect unique out-of-catalog findings carried by the selected items. */
export function collectSelectedOutOfCatalog(
  graph: ProposalDependencyGraph,
  selectedItemIds: readonly string[],
): readonly OutOfCatalogFinding[] {
  const selected = new Set(selectedItemIds);
  const seen = new Set<string>();
  const findings: OutOfCatalogFinding[] = [];
  for (const item of graph.items) {
    if (!selected.has(item.id)) continue;
    for (const f of item.outOfCatalog) {
      if (seen.has(f.id)) continue;
      seen.add(f.id);
      findings.push(f);
    }
  }
  return findings;
}

/** Collect removed instance IDs across the selected items in deterministic order. */
export function collectSelectedRemovedInstances(
  graph: ProposalDependencyGraph,
  selectedItemIds: readonly string[],
): readonly string[] {
  const selected = new Set(selectedItemIds);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of graph.items) {
    if (!selected.has(item.id)) continue;
    for (const id of item.removedInstanceIds) {
      if (!seen.has(id)) {
        seen.add(id);
        out.push(id);
      }
    }
  }
  return out;
}

/**
 * Assemble an atomic `Command` (`CommandBatch` for >=2 edits or when `forceBatch` is set)
 * and optional wire `Publish` from a dependency-closed selection of proposal items.
 *
 * Throws if `selectedItemIds` violates causal dependencies — callers should keep selections
 * dependency-closed via `toggleItemWithDependencies` / `closeSelectionWithPrerequisites` or
 * check `validateSelectionDependencies` first.
 */
export function buildProposalAcceptPlan(options: BuildAcceptPlanOptions): ProposalAcceptPlan {
  const { graph } = options;
  const depCheck = validateSelectionDependencies(graph, options.selectedItemIds);
  if (!depCheck.valid) {
    const first = depCheck.missingPrerequisites[0]!;
    throw new Error(
      `Cannot build partial accept batch: item '${first.dependentId}' requires prerequisite '${first.prerequisiteId}' (${first.reason})`,
    );
  }

  const selectedSet = new Set(options.selectedItemIds);
  const orderedSelectedIds: string[] = [];
  const skippedItemIds: string[] = [];
  const commands: EditCommand[] = [];

  for (const item of graph.items) {
    if (selectedSet.has(item.id)) {
      orderedSelectedIds.push(item.id);
      commands.push(...item.commands);
    } else {
      skippedItemIds.push(item.id);
    }
  }

  let command: Command | null;
  if (commands.length === 0) {
    command = null;
  } else if (options.forceBatch) {
    command = { type: "batch", commands: [...commands] } satisfies CommandBatch;
  } else {
    command = buildAtomicCommand(commands);
  }

  const outOfCatalog = collectSelectedOutOfCatalog(graph, orderedSelectedIds);
  const removedInstanceIds = collectSelectedRemovedInstances(graph, orderedSelectedIds);
  const mode: ProposalAcceptMode =
    skippedItemIds.length === 0 && orderedSelectedIds.length === graph.items.length
      ? "all"
      : "partial";

  const publish =
    command !== null && options.commandId !== undefined
      ? buildPublishMessage({
          id: options.commandId,
          baseRevision: options.baseRevision,
          command,
          origin: options.origin ?? "agent",
        })
      : null;

  return {
    mode,
    selectedItemIds: orderedSelectedIds,
    skippedItemIds,
    commands,
    command,
    hasRemovals: removedInstanceIds.length > 0,
    removedInstanceIds,
    outOfCatalog,
    publish,
  };
}

/**
 * Create the initial non-mutating action state for an unapplied proposal (`G-03c`).
 * Never auto-accepts; `emittedPublish` is always `null`.
 */
export function createProposalActionState(
  proposal: AgentProposal,
  options: CreateProposalActionStateOptions = {},
): ProposalActionState {
  const graph = buildProposalDependencyGraph(proposal);
  const selectedItemIds =
    options.initialSelectedItemIds !== undefined
      ? closeSelectionWithPrerequisites(graph, options.initialSelectedItemIds)
      : graph.items.map((it) => it.id);

  return {
    proposal,
    graph,
    status: "pending",
    selectedItemIds,
    lastAutoAffectedIds: [],
    removalsConfirmed: false,
    confirmedOutOfCatalogIds: [],
    acceptedMode: null,
    acceptedItemIds: [],
    emittedPublish: null,
    emittedUndo: null,
    lastGateError: null,
  };
}

/** Evaluate whether the current selection (or full proposal) may be accepted right now. */
export function evaluateAcceptGate(
  state: ProposalActionState,
  mode: ProposalAcceptMode = "partial",
): ProposalActionGate {
  if (state.status !== "pending") {
    return {
      allowed: false,
      reason: "이미 처리된 변경안입니다.",
      missingPrerequisites: [],
      unconfirmedOutOfCatalog: [],
      needsRemovalConfirmation: false,
    };
  }

  const effectiveIds =
    mode === "all" ? state.graph.items.map((it) => it.id) : state.selectedItemIds;

  if (effectiveIds.length === 0) {
    return {
      allowed: false,
      reason: "적용할 변경 항목을 하나 이상 선택하세요.",
      missingPrerequisites: [],
      unconfirmedOutOfCatalog: [],
      needsRemovalConfirmation: false,
    };
  }

  const depValidation = validateSelectionDependencies(state.graph, effectiveIds);
  if (!depValidation.valid) {
    return {
      allowed: false,
      reason: `선행 의존 항목이 선택되지 않았습니다: ${depValidation.missingPrerequisites[0]!.reason}`,
      missingPrerequisites: depValidation.missingPrerequisites,
      unconfirmedOutOfCatalog: [],
      needsRemovalConfirmation: false,
    };
  }

  const removedIds = collectSelectedRemovedInstances(state.graph, effectiveIds);
  const needsRemovalConfirmation = removedIds.length > 0 && !state.removalsConfirmed;
  if (needsRemovalConfirmation) {
    return {
      allowed: false,
      reason: `선택된 변경에 부품 삭제(${removedIds.join(", ")})가 포함되어 있어 확인이 필요합니다.`,
      missingPrerequisites: [],
      unconfirmedOutOfCatalog: [],
      needsRemovalConfirmation: true,
    };
  }

  const selectedOoc = collectSelectedOutOfCatalog(state.graph, effectiveIds);
  const confirmed = new Set(state.confirmedOutOfCatalogIds);
  const unconfirmedOutOfCatalog = selectedOoc.filter((f) => !confirmed.has(f.id));
  if (unconfirmedOutOfCatalog.length > 0) {
    return {
      allowed: false,
      reason: `선택된 변경에 카탈로그 밖 항목 ${unconfirmedOutOfCatalog.length}건이 있어 확인이 필요합니다.`,
      missingPrerequisites: [],
      unconfirmedOutOfCatalog,
      needsRemovalConfirmation: false,
    };
  }

  return {
    allowed: true,
    reason: null,
    missingPrerequisites: [],
    unconfirmedOutOfCatalog: [],
    needsRemovalConfirmation: false,
  };
}

export type ProposalActionEvent =
  | { readonly type: "toggle_item"; readonly itemId: string; readonly selected?: boolean }
  | { readonly type: "select_all" }
  | { readonly type: "deselect_all" }
  | { readonly type: "set_selected_items"; readonly itemIds: readonly string[] }
  | { readonly type: "set_removals_confirmed"; readonly confirmed: boolean }
  | {
      readonly type: "toggle_ooc_confirmed";
      readonly findingId: string;
      readonly confirmed?: boolean;
    }
  | { readonly type: "confirm_all_ooc" }
  | {
      readonly type: "accept_all";
      readonly commandId: string;
      readonly origin?: Origin;
      readonly forceBatch?: boolean;
      readonly forceConfirmRemovals?: boolean;
      readonly forceConfirmOutOfCatalog?: boolean;
    }
  | {
      readonly type: "accept_partial";
      readonly commandId: string;
      readonly origin?: Origin;
      readonly forceBatch?: boolean;
      readonly forceConfirmRemovals?: boolean;
      readonly forceConfirmOutOfCatalog?: boolean;
    }
  | { readonly type: "reject" }
  | { readonly type: "request_undo"; readonly requestId: string; readonly origin?: Origin }
  | { readonly type: "reopen" };

/**
 * Pure reducer for proposal accept (all / partial), reject, and single-step undo (`G-03c`).
 */
export function proposalActionReducer(
  state: ProposalActionState,
  event: ProposalActionEvent,
): ProposalActionState {
  switch (event.type) {
    case "toggle_item": {
      if (state.status !== "pending") return state;
      const result = toggleItemWithDependencies(
        state.graph,
        state.selectedItemIds,
        event.itemId,
        event.selected,
      );
      return {
        ...state,
        selectedItemIds: result.selectedItemIds,
        lastAutoAffectedIds: result.autoAffectedIds,
        lastGateError: null,
      };
    }

    case "select_all": {
      if (state.status !== "pending") return state;
      return {
        ...state,
        selectedItemIds: state.graph.items.map((it) => it.id),
        lastAutoAffectedIds: [],
        lastGateError: null,
      };
    }

    case "deselect_all": {
      if (state.status !== "pending") return state;
      return {
        ...state,
        selectedItemIds: [],
        lastAutoAffectedIds: [],
        lastGateError: null,
      };
    }

    case "set_selected_items": {
      if (state.status !== "pending") return state;
      const closed = closeSelectionWithPrerequisites(state.graph, event.itemIds);
      const requestedSet = new Set(event.itemIds);
      const autoAdded = closed.filter((id) => !requestedSet.has(id));
      return {
        ...state,
        selectedItemIds: closed,
        lastAutoAffectedIds: autoAdded,
        lastGateError: null,
      };
    }

    case "set_removals_confirmed": {
      if (state.status !== "pending") return state;
      return {
        ...state,
        removalsConfirmed: event.confirmed,
        lastGateError: null,
      };
    }

    case "toggle_ooc_confirmed": {
      if (state.status !== "pending") return state;
      const next = new Set(state.confirmedOutOfCatalogIds);
      const shouldConfirm = event.confirmed ?? !next.has(event.findingId);
      if (shouldConfirm) {
        next.add(event.findingId);
      } else {
        next.delete(event.findingId);
      }
      return {
        ...state,
        confirmedOutOfCatalogIds: [...next],
        lastGateError: null,
      };
    }

    case "confirm_all_ooc": {
      if (state.status !== "pending") return state;
      const allOoc = collectSelectedOutOfCatalog(
        state.graph,
        state.graph.items.map((it) => it.id),
      );
      return {
        ...state,
        confirmedOutOfCatalogIds: allOoc.map((f) => f.id),
        lastGateError: null,
      };
    }

    case "accept_all":
    case "accept_partial": {
      if (state.status !== "pending") return state;
      const isAll = event.type === "accept_all";
      const targetIds = isAll
        ? state.graph.items.map((it) => it.id)
        : state.selectedItemIds;

      const selectedOoc = collectSelectedOutOfCatalog(state.graph, targetIds);
      const removalsConfirmed = event.forceConfirmRemovals ? true : state.removalsConfirmed;
      const confirmedOutOfCatalogIds = event.forceConfirmOutOfCatalog
        ? [...new Set([...state.confirmedOutOfCatalogIds, ...selectedOoc.map((f) => f.id)])]
        : state.confirmedOutOfCatalogIds;

      const candidate: ProposalActionState = {
        ...state,
        selectedItemIds: targetIds,
        removalsConfirmed,
        confirmedOutOfCatalogIds,
      };

      const gate = evaluateAcceptGate(candidate, isAll ? "all" : "partial");
      if (!gate.allowed) {
        return {
          ...candidate,
          lastGateError: gate.reason,
        };
      }

      const plan = buildProposalAcceptPlan({
        graph: state.graph,
        selectedItemIds: targetIds,
        baseRevision: state.proposal.baseRevision,
        commandId: event.commandId,
        origin: event.origin ?? "agent",
        forceBatch: event.forceBatch ?? true,
      });

      if (!plan.publish) {
        return {
          ...candidate,
          lastGateError: "적용할 명령이 비어 있습니다.",
        };
      }

      return {
        ...candidate,
        status: plan.mode === "all" ? "accepted_all" : "accepted_partial",
        acceptedMode: plan.mode,
        acceptedItemIds: plan.selectedItemIds,
        emittedPublish: plan.publish,
        emittedUndo: null,
        lastGateError: null,
      };
    }

    case "reject": {
      if (state.status !== "pending") return state;
      return {
        ...state,
        status: "rejected",
        acceptedMode: null,
        acceptedItemIds: [],
        emittedPublish: null,
        emittedUndo: null,
        lastGateError: null,
      };
    }

    case "request_undo": {
      if (state.status !== "accepted_all" && state.status !== "accepted_partial") {
        return state;
      }
      const undoRequest = buildUndoRedoRequest({
        id: event.requestId,
        action: "undo",
        origin: event.origin ?? "mouse",
      });
      return {
        ...state,
        status: "undone",
        emittedUndo: undoRequest,
        lastGateError: null,
      };
    }

    case "reopen": {
      if (state.status !== "rejected" && state.status !== "undone") return state;
      return {
        ...state,
        status: "pending",
        acceptedMode: null,
        acceptedItemIds: [],
        emittedPublish: null,
        emittedUndo: null,
        lastGateError: null,
      };
    }
  }
}

// ---------------------------------------------------------------------------
// Transport-agnostic controller (mirrors GizmoController & AssemblyController)
// ---------------------------------------------------------------------------

export interface ProposalActionControllerOptions {
  readonly origin?: Origin;
  readonly undoOrigin?: Origin;
  readonly idGenerator?: CommandIdGenerator;
  readonly forceBatch?: boolean;
  readonly onPublish?: (message: Publish, plan: ProposalAcceptPlan) => void;
  readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  readonly onReject?: (proposal: AgentProposal) => void;
}

export interface ProposalAcceptResult {
  readonly ok: boolean;
  readonly state: ProposalActionState;
  readonly gate: ProposalActionGate;
  readonly plan: ProposalAcceptPlan | null;
  readonly publish: Publish | null;
}

export interface ProposalUndoResult {
  readonly ok: boolean;
  readonly state: ProposalActionState;
  readonly request: Request | null;
}

/**
 * Stateful transport-agnostic controller for `G-03c` proposal actions.
 * Manages selection, dependency-safe toggling, confirmation gates, atomic `Publish`
 * emission for full/partial accept, zero-mutation reject, and single-step undo.
 */
export class ProposalActionController {
  private currentState: ProposalActionState;
  private readonly origin: Origin;
  private readonly undoOrigin: Origin;
  private readonly idGen: CommandIdGenerator;
  private readonly forceBatch: boolean;
  private readonly onPublish?: (message: Publish, plan: ProposalAcceptPlan) => void;
  private readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  private readonly onReject?: (proposal: AgentProposal) => void;

  constructor(
    proposal: AgentProposal,
    options: ProposalActionControllerOptions & CreateProposalActionStateOptions = {},
  ) {
    this.currentState = createProposalActionState(proposal, {
      initialSelectedItemIds: options.initialSelectedItemIds,
    });
    this.origin = options.origin ?? "agent";
    this.undoOrigin = options.undoOrigin ?? "mouse";
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("proposal");
    this.forceBatch = options.forceBatch ?? true;
    this.onPublish = options.onPublish;
    this.onUndo = options.onUndo;
    this.onReject = options.onReject;
  }

  get state(): ProposalActionState {
    return this.currentState;
  }

  get items(): readonly ProposalChangeItem[] {
    return this.currentState.graph.items;
  }

  toggleItem(itemId: string, selected?: boolean): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, {
      type: "toggle_item",
      itemId,
      selected,
    });
    return this.currentState;
  }

  selectAll(): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, { type: "select_all" });
    return this.currentState;
  }

  deselectAll(): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, { type: "deselect_all" });
    return this.currentState;
  }

  setSelectedItems(itemIds: readonly string[]): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, {
      type: "set_selected_items",
      itemIds,
    });
    return this.currentState;
  }

  confirmRemovals(confirmed = true): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, {
      type: "set_removals_confirmed",
      confirmed,
    });
    return this.currentState;
  }

  confirmOutOfCatalog(findingId: string, confirmed = true): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, {
      type: "toggle_ooc_confirmed",
      findingId,
      confirmed,
    });
    return this.currentState;
  }

  confirmAllOutOfCatalog(): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, { type: "confirm_all_ooc" });
    return this.currentState;
  }

  acceptAll(options: {
    readonly forceConfirmRemovals?: boolean;
    readonly forceConfirmOutOfCatalog?: boolean;
  } = {}): ProposalAcceptResult {
    return this.executeAccept("all", options);
  }

  acceptPartial(options: {
    readonly forceConfirmRemovals?: boolean;
    readonly forceConfirmOutOfCatalog?: boolean;
  } = {}): ProposalAcceptResult {
    return this.executeAccept("partial", options);
  }

  reject(): ProposalActionState {
    const prevStatus = this.currentState.status;
    this.currentState = proposalActionReducer(this.currentState, { type: "reject" });
    if (prevStatus === "pending" && this.currentState.status === "rejected") {
      this.onReject?.(this.currentState.proposal);
    }
    return this.currentState;
  }

  undo(): ProposalUndoResult {
    if (
      this.currentState.status !== "accepted_all" &&
      this.currentState.status !== "accepted_partial"
    ) {
      return { ok: false, state: this.currentState, request: null };
    }
    const requestId = this.idGen.next("proposal-undo");
    this.currentState = proposalActionReducer(this.currentState, {
      type: "request_undo",
      requestId,
      origin: this.undoOrigin,
    });
    const request = this.currentState.emittedUndo;
    if (request) {
      this.onUndo?.(request, this.currentState.proposal);
      return { ok: true, state: this.currentState, request };
    }
    return { ok: false, state: this.currentState, request: null };
  }

  reopen(): ProposalActionState {
    this.currentState = proposalActionReducer(this.currentState, { type: "reopen" });
    return this.currentState;
  }

  private executeAccept(
    mode: ProposalAcceptMode,
    options: {
      readonly forceConfirmRemovals?: boolean;
      readonly forceConfirmOutOfCatalog?: boolean;
    },
  ): ProposalAcceptResult {
    const targetIds =
      mode === "all"
        ? this.currentState.graph.items.map((it) => it.id)
        : this.currentState.selectedItemIds;

    // Pre-evaluate gate before consuming an ID
    const selectedOoc = collectSelectedOutOfCatalog(this.currentState.graph, targetIds);
    const previewState: ProposalActionState = {
      ...this.currentState,
      selectedItemIds: targetIds,
      removalsConfirmed: options.forceConfirmRemovals ? true : this.currentState.removalsConfirmed,
      confirmedOutOfCatalogIds: options.forceConfirmOutOfCatalog
        ? [...new Set([...this.currentState.confirmedOutOfCatalogIds, ...selectedOoc.map((f) => f.id)])]
        : this.currentState.confirmedOutOfCatalogIds,
    };

    const gate = evaluateAcceptGate(previewState, mode);
    if (!gate.allowed) {
      this.currentState = { ...previewState, lastGateError: gate.reason };
      return { ok: false, state: this.currentState, gate, plan: null, publish: null };
    }

    const commandId = this.idGen.next(mode === "all" ? "proposal-accept" : "proposal-partial");
    const plan = buildProposalAcceptPlan({
      graph: this.currentState.graph,
      selectedItemIds: targetIds,
      baseRevision: this.currentState.proposal.baseRevision,
      commandId,
      origin: this.origin,
      forceBatch: this.forceBatch,
    });

    this.currentState = proposalActionReducer(this.currentState, {
      type: mode === "all" ? "accept_all" : "accept_partial",
      commandId,
      origin: this.origin,
      forceBatch: this.forceBatch,
      forceConfirmRemovals: options.forceConfirmRemovals,
      forceConfirmOutOfCatalog: options.forceConfirmOutOfCatalog,
    });

    const publish = this.currentState.emittedPublish;
    if (publish) {
      this.onPublish?.(publish, plan);
      return { ok: true, state: this.currentState, gate, plan, publish };
    }
    return { ok: false, state: this.currentState, gate, plan: null, publish: null };
  }
}
