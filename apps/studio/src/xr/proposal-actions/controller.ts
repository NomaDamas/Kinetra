import type { Publish, Request } from "@kinetra/schemas";
import {
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
} from "../../gizmo/commands.ts";
import {
  computeProposalGhostDiff,
  PROPOSAL_EXPLANATION_LABEL,
  type AgentProposal,
  type NumericDeltaRow,
} from "../../proposal/index.ts";
import {
  buildProposalAcceptPlan,
  createProposalActionState,
  evaluateAcceptGate,
  proposalActionReducer,
  type ProposalAcceptMode,
  type ProposalAcceptPlan,
  type ProposalActionState,
} from "../../proposal-actions/index.ts";
import type { XRPoseTransform } from "../contract.ts";
import type { XRGrabHand, XRGrabInputSample } from "../grab/contract.ts";
import {
  IDENTITY_WORKBENCH_TRANSFORM,
  isFinitePose,
  resolveGrabInputPointer,
} from "../grab/math.ts";
import type { SharedSceneAdapter } from "../sharedScene.ts";
import type { WorkbenchTransform } from "../workbench/contract.ts";
import type { XRWorkbenchController } from "../workbench/controller.ts";
import {
  DEFAULT_XR_PROPOSAL_ACTION_CONFIG,
  type XRProposalActionConfig,
  type XRProposalActionControllerOptions,
  type XRProposalActionControllerState,
  type XRProposalActionOutcome,
  type XRProposalActivePress,
  type XRProposalAnchorMode,
  type XRProposalCardEntry,
  type XRProposalExceptionBanner,
  type XRProposalInteractionAction,
  type XRSpatialGhostScene,
} from "./contract.ts";
import {
  computeProposalCardPoseYUp,
  computeProposalSpatialButtons,
  hitTestProposalButtons,
  projectProposalGhostToStageYUp,
} from "./spatial.ts";

/**
 * Stateful WebXR Proposal Action Controller (`XR-03c`, Issue #216).
 *
 * Manages:
 * 1. Queue of unapplied `AgentProposal` cards (SC-11 S11 summary tabs; 1 active card at a time).
 * 2. Non-mutating 3D spatial ghost preview projection in XR stage `+Y-up` room coordinates
 *    (`WorkbenchTransform`-aware, `projectMutated: false`).
 * 3. World-anchored spatial card positioning (`headLocked: false`, SC-11 §6).
 * 4. Hand-tracking pinch & tracked-controller trigger spatial button interaction with strict
 *    press-and-release ("뗄 때 확정") semantics (hover never executes; moving pointer off button
 *    before release cancels the press; SC-11 §2 / S16).
 * 5. Confirmation gates (deletions + out-of-catalog findings `G-04`), dependency-safe partial
 *    accept (`G-03c`), atomic `Publish` with `origin: "xr"`, zero-mutation reject, and single-step
 *    `Request(action: "undo", origin: "xr")`.
 */

export interface XRProposalStepInputOptions {
  readonly timeMs?: number;
  readonly workbenchTransform?: WorkbenchTransform;
}

export interface XRProposalAcceptOptions {
  readonly proposalId?: string;
  readonly forceConfirmRemovals?: boolean;
  readonly forceConfirmOutOfCatalog?: boolean;
}

export interface XRProposalSetProposalOptions {
  readonly activate?: boolean;
  readonly initialGhostVisible?: boolean;
  readonly exceptionBanner?: XRProposalExceptionBanner | null;
  readonly viewerPoseYUp?: XRPoseTransform | null;
}

function normalizeHonestProposal(proposal: AgentProposal): AgentProposal {
  const existing = proposal.explanation;
  return {
    ...proposal,
    explanation: {
      by: "agent",
      is_verdict: false,
      label:
        existing?.label && existing.label.trim().length > 0
          ? existing.label
          : PROPOSAL_EXPLANATION_LABEL,
      text:
        existing?.text && existing.text.trim().length > 0
          ? existing.text
          : `${proposal.title} 변경안입니다. 수락하기 전까지 설계는 바뀌지 않습니다.`,
      ...(existing?.notice ? { notice: existing.notice } : {}),
      ...(existing?.verdict_like_removed !== undefined
        ? { verdict_like_removed: existing.verdict_like_removed }
        : {}),
    },
  };
}

function createCardEntry(
  rawProposal: AgentProposal,
  options: {
    readonly initialGhostVisible: boolean;
    readonly exceptionBanner?: XRProposalExceptionBanner | null;
  },
): XRProposalCardEntry {
  const proposal = normalizeHonestProposal(rawProposal);
  const diff = computeProposalGhostDiff(proposal);
  const actionState = createProposalActionState(proposal);
  return {
    id: proposal.id,
    proposal,
    diff,
    actionState,
    ghostVisible: options.initialGhostVisible,
    partialModeOpen: false,
    commandsExpanded: false,
    highlightedInstanceId: null,
    exceptionBanner: options.exceptionBanner ?? null,
  };
}

export class XRProposalActionController {
  private readonly config: XRProposalActionConfig;
  private readonly sharedScene: SharedSceneAdapter | null;
  private readonly workbench: XRWorkbenchController | null;
  private readonly getWorkbenchTransformFn?: () => WorkbenchTransform;
  private readonly idGen: CommandIdGenerator;
  private readonly onPublish?: (
    message: Publish,
    plan: ProposalAcceptPlan,
    proposal: AgentProposal,
  ) => void;
  private readonly onReject?: (proposal: AgentProposal) => void;
  private readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  private readonly onGhostChange?: (ghostScene: XRSpatialGhostScene | null) => void;
  private readonly onStateChange?: (state: XRProposalActionControllerState) => void;
  private readonly listeners = new Set<(state: XRProposalActionControllerState) => void>();
  private readonly handEngaged: Record<XRGrabHand, boolean> = { left: false, right: false };

  private state: XRProposalActionControllerState;
  private lastViewerPoseYUp: XRPoseTransform | null = null;
  private lastHandPoseYUp: XRPoseTransform | null = null;
  private workbenchUnsubscribe: (() => void) | null = null;

  constructor(options: XRProposalActionControllerOptions = {}) {
    this.config = {
      ...DEFAULT_XR_PROPOSAL_ACTION_CONFIG,
      ...options.config,
      autoApplyAllowed: false,
      metrics: {
        ...DEFAULT_XR_PROPOSAL_ACTION_CONFIG.metrics,
        ...options.config?.metrics,
      },
    };
    this.sharedScene = options.sharedScene ?? null;
    this.workbench = options.workbench ?? null;
    this.getWorkbenchTransformFn = options.getWorkbenchTransform;
    this.idGen = options.idGenerator ?? createSequentialCommandIdGenerator("xr-proposal");
    this.onPublish = options.onPublish;
    this.onReject = options.onReject;
    this.onUndo = options.onUndo;
    this.onGhostChange = options.onGhostChange;
    this.onStateChange = options.onStateChange;

    const initialEntries = (options.proposals ?? []).map((proposal) =>
      createCardEntry(proposal, {
        initialGhostVisible: this.config.initialGhostVisible,
      }),
    );

    const activeProposalId =
      options.initialActiveProposalId &&
      initialEntries.some((entry) => entry.id === options.initialActiveProposalId)
        ? options.initialActiveProposalId
        : (initialEntries[0]?.id ?? null);

    this.state = {
      entries: initialEntries,
      activeProposalId,
      activeEntry: null,
      ghostScene: null,
      panelPoseStageYUp: null,
      anchorMode: this.config.anchorMode,
      headLocked: false,
      autoApplyAllowed: false,
      primaryButtonCount: 0,
      spatialButtons: [],
      hoveredButtonByHand: { left: null, right: null },
      activePressByHand: { left: null, right: null },
      inspectedDeltaRow: null,
      lastOutcome: null,
      emittedPublishCount: 0,
      emittedUndoCount: 0,
      revision: 0,
    };

    this.state = this.buildDerivedState(this.state);

    if (this.workbench) {
      this.workbenchUnsubscribe = this.workbench.subscribe(() => {
        this.refreshGhostProjection();
      });
    }
  }

  get currentState(): XRProposalActionControllerState {
    return this.state;
  }

  subscribe(listener: (state: XRProposalActionControllerState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  dispose(): void {
    this.workbenchUnsubscribe?.();
    this.workbenchUnsubscribe = null;
    this.listeners.clear();
  }

  // -------------------------------------------------------------------------
  // Proposal queue & tab management (SC-11 S11)
  // -------------------------------------------------------------------------

  addProposal(
    proposal: AgentProposal,
    options: XRProposalSetProposalOptions = {},
  ): XRProposalActionControllerState {
    const entry = createCardEntry(proposal, {
      initialGhostVisible: options.initialGhostVisible ?? this.config.initialGhostVisible,
      exceptionBanner: options.exceptionBanner ?? null,
    });

    const existingIdx = this.state.entries.findIndex((e) => e.id === entry.id);
    const nextEntries =
      existingIdx >= 0
        ? this.state.entries.map((e, idx) => (idx === existingIdx ? entry : e))
        : [...this.state.entries, entry];

    const shouldActivate = options.activate ?? (this.state.activeProposalId === null || existingIdx >= 0);
    const nextActiveId = shouldActivate ? entry.id : this.state.activeProposalId;

    if (isFinitePose(options.viewerPoseYUp)) {
      this.lastViewerPoseYUp = options.viewerPoseYUp;
    }

    let nextPanelPose = this.state.panelPoseStageYUp;
    if (!nextPanelPose && this.lastViewerPoseYUp) {
      nextPanelPose = computeProposalCardPoseYUp({
        anchorMode: this.state.anchorMode,
        viewerPoseYUp: this.lastViewerPoseYUp,
        handPoseYUp: this.lastHandPoseYUp,
        metrics: this.config.metrics,
      });
    }

    return this.commitDerived({
      ...this.state,
      entries: nextEntries,
      activeProposalId: nextActiveId,
      panelPoseStageYUp: nextPanelPose,
      inspectedDeltaRow: null,
      activePressByHand: { left: null, right: null },
    });
  }

  setProposals(
    proposals: readonly AgentProposal[],
    activeProposalId?: string | null,
  ): XRProposalActionControllerState {
    const nextEntries = proposals.map((proposal) =>
      createCardEntry(proposal, {
        initialGhostVisible: this.config.initialGhostVisible,
      }),
    );
    const resolvedActiveId =
      activeProposalId && nextEntries.some((entry) => entry.id === activeProposalId)
        ? activeProposalId
        : (nextEntries[0]?.id ?? null);

    return this.commitDerived({
      ...this.state,
      entries: nextEntries,
      activeProposalId: resolvedActiveId,
      inspectedDeltaRow: null,
      activePressByHand: { left: null, right: null },
      hoveredButtonByHand: { left: null, right: null },
    });
  }

  selectProposalTab(proposalId: string): XRProposalActionControllerState {
    if (
      proposalId === this.state.activeProposalId ||
      !this.state.entries.some((entry) => entry.id === proposalId)
    ) {
      return this.state;
    }
    return this.commitDerived({
      ...this.state,
      activeProposalId: proposalId,
      inspectedDeltaRow: null,
      activePressByHand: { left: null, right: null },
    });
  }

  setExceptionBanner(
    banner: XRProposalExceptionBanner | null,
    proposalId?: string,
  ): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => ({
      ...entry,
      exceptionBanner: banner,
    }));
  }

  // -------------------------------------------------------------------------
  // Spatial placement & workbench-aware ghost projection (SC-11 §6)
  // -------------------------------------------------------------------------

  /**
   * Anchor or recenter the floating spatial proposal card in XR stage `+Y-up` space.
   * Called on demand (open / recenter / mode switch) — NEVER head-locked per frame.
   */
  recenterCard(params: {
    readonly viewerPoseYUp?: XRPoseTransform | null;
    readonly handPoseYUp?: XRPoseTransform | null;
    readonly anchorMode?: XRProposalAnchorMode;
  } = {}): XRProposalActionControllerState {
    if (isFinitePose(params.viewerPoseYUp)) {
      this.lastViewerPoseYUp = params.viewerPoseYUp;
    }
    if (isFinitePose(params.handPoseYUp)) {
      this.lastHandPoseYUp = params.handPoseYUp;
    }
    const anchorMode = params.anchorMode ?? this.state.anchorMode;
    const pose = computeProposalCardPoseYUp({
      anchorMode,
      viewerPoseYUp: this.lastViewerPoseYUp,
      ghostStageCenterYUp: this.state.ghostScene?.stageCenterYUp ?? null,
      handPoseYUp: this.lastHandPoseYUp,
      metrics: this.config.metrics,
    });

    return this.commitDerived({
      ...this.state,
      anchorMode,
      panelPoseStageYUp: pose ?? this.state.panelPoseStageYUp,
    });
  }

  setPanelPoseStageYUp(pose: XRPoseTransform | null): XRProposalActionControllerState {
    return this.commitDerived({
      ...this.state,
      panelPoseStageYUp: pose,
    });
  }

  refreshGhostProjection(workbenchTransform?: WorkbenchTransform): XRProposalActionControllerState {
    return this.commitDerived(this.state, workbenchTransform);
  }

  // -------------------------------------------------------------------------
  // Ghost preview, inspection & partial-selection controls (SC-11 S11-S13)
  // -------------------------------------------------------------------------

  toggleGhostPreview(visible?: boolean, proposalId?: string): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => {
      if (entry.actionState.status !== "pending") return entry;
      const nextVisible = visible ?? !entry.ghostVisible;
      return {
        ...entry,
        ghostVisible: nextVisible,
      };
    });
  }

  highlightInstance(instanceId: string | null, proposalId?: string): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => ({
      ...entry,
      highlightedInstanceId: instanceId,
    }));
  }

  setPartialModeOpen(open: boolean, proposalId?: string): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => {
      if (entry.actionState.status !== "pending") return entry;
      return {
        ...entry,
        partialModeOpen: open,
      };
    });
  }

  toggleCommandsExpanded(expanded?: boolean, proposalId?: string): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => ({
      ...entry,
      commandsExpanded: expanded ?? !entry.commandsExpanded,
    }));
  }

  inspectDeltaRow(row: NumericDeltaRow | null): XRProposalActionControllerState {
    if (this.state.inspectedDeltaRow === row) return this.state;
    return this.commitDerived({
      ...this.state,
      inspectedDeltaRow: row,
    });
  }

  toggleItem(itemId: string, selected?: boolean, proposalId?: string): XRProposalActionControllerState {
    return this.updateActionState(proposalId, (actionState) =>
      proposalActionReducer(actionState, {
        type: "toggle_item",
        itemId,
        selected,
      }),
    );
  }

  selectAllItems(proposalId?: string): XRProposalActionControllerState {
    return this.updateActionState(proposalId, (actionState) =>
      proposalActionReducer(actionState, { type: "select_all" }),
    );
  }

  deselectAllItems(proposalId?: string): XRProposalActionControllerState {
    return this.updateActionState(proposalId, (actionState) =>
      proposalActionReducer(actionState, { type: "deselect_all" }),
    );
  }

  confirmRemovals(confirmed = true, proposalId?: string): XRProposalActionControllerState {
    return this.updateActionState(proposalId, (actionState) =>
      proposalActionReducer(actionState, {
        type: "set_removals_confirmed",
        confirmed,
      }),
    );
  }

  confirmOutOfCatalog(
    findingId: string,
    confirmed = true,
    proposalId?: string,
  ): XRProposalActionControllerState {
    return this.updateActionState(proposalId, (actionState) =>
      proposalActionReducer(actionState, {
        type: "toggle_ooc_confirmed",
        findingId,
        confirmed,
      }),
    );
  }

  confirmAllOutOfCatalog(proposalId?: string): XRProposalActionControllerState {
    return this.updateActionState(proposalId, (actionState) =>
      proposalActionReducer(actionState, { type: "confirm_all_ooc" }),
    );
  }

  // -------------------------------------------------------------------------
  // Accept (all / partial), reject, undo, reopen (`origin: "xr"`)
  // -------------------------------------------------------------------------

  acceptAll(options: XRProposalAcceptOptions = {}): XRProposalActionOutcome {
    return this.executeAccept("all", options);
  }

  acceptPartial(options: XRProposalAcceptOptions = {}): XRProposalActionOutcome {
    return this.executeAccept("partial", options);
  }

  reject(proposalId?: string): XRProposalActionOutcome {
    const entry = this.resolveTargetEntry(proposalId);
    if (!entry || entry.actionState.status !== "pending") {
      return this.makeNoopOutcome(entry?.id ?? null, "거절할 대기 중인 변경안이 없습니다.");
    }

    const nextActionState = proposalActionReducer(entry.actionState, { type: "reject" });
    const outcome: XRProposalActionOutcome = {
      kind: "rejected",
      ok: true,
      proposalId: entry.id,
      gate: null,
      plan: null,
      publish: null,
      undoRequest: null,
      command: null,
      origin: null,
      message: `${entry.proposal.title} 변경안을 거절했습니다. 설계는 변경되지 않았습니다.`,
    };

    const nextEntries = this.state.entries.map((item) =>
      item.id === entry.id
        ? {
            ...item,
            actionState: nextActionState,
            ghostVisible: false,
            partialModeOpen: false,
            highlightedInstanceId: null,
          }
        : item,
    );

    this.commitDerived({
      ...this.state,
      entries: nextEntries,
      lastOutcome: outcome,
      activePressByHand: { left: null, right: null },
    });

    this.onReject?.(entry.proposal);
    return outcome;
  }

  undo(proposalId?: string): XRProposalActionOutcome {
    const entry = this.resolveTargetEntry(proposalId);
    if (
      !entry ||
      (entry.actionState.status !== "accepted_all" &&
        entry.actionState.status !== "accepted_partial")
    ) {
      return this.makeNoopOutcome(entry?.id ?? null, "되돌릴 수락된 변경안이 없습니다.");
    }

    const requestId = this.idGen.next("xr-proposal-undo");
    const nextActionState = proposalActionReducer(entry.actionState, {
      type: "request_undo",
      requestId,
      origin: "xr",
    });

    const undoRequest = nextActionState.emittedUndo;
    if (!undoRequest) {
      return this.makeNoopOutcome(entry.id, "되돌리기 요청을 생성할 수 없습니다.");
    }

    if (this.sharedScene) {
      this.sharedScene.requestXrHistory("undo", undoRequest.id);
    }

    const outcome: XRProposalActionOutcome = {
      kind: "undone",
      ok: true,
      proposalId: entry.id,
      gate: null,
      plan: null,
      publish: null,
      undoRequest,
      command: null,
      origin: "xr",
      message: `${entry.proposal.title} 변경 묶음을 한 번에 되돌렸습니다.`,
    };

    const nextEntries = this.state.entries.map((item) =>
      item.id === entry.id
        ? {
            ...item,
            actionState: nextActionState,
            ghostVisible: false,
            partialModeOpen: false,
          }
        : item,
    );

    this.commitDerived({
      ...this.state,
      entries: nextEntries,
      lastOutcome: outcome,
      emittedUndoCount: this.state.emittedUndoCount + 1,
      activePressByHand: { left: null, right: null },
    });

    this.onUndo?.(undoRequest, entry.proposal);
    return outcome;
  }

  reopen(proposalId?: string): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => {
      if (entry.actionState.status !== "rejected" && entry.actionState.status !== "undone") {
        return entry;
      }
      return {
        ...entry,
        actionState: proposalActionReducer(entry.actionState, { type: "reopen" }),
        ghostVisible: true,
        partialModeOpen: false,
      };
    });
  }

  // -------------------------------------------------------------------------
  // Spatial hand-pinch & controller-trigger interaction (SC-11 §2 / S16)
  // -------------------------------------------------------------------------

  /**
   * Process one hand-tracking or tracked-controller input frame against the spatial proposal card.
   *
   * Strictly implements SC-11 §2 "뗄 때 확정" (confirm on release):
   * - Hovering over a button updates `hoveredButtonByHand` only (NEVER executes an action).
   * - Engaging pinch/trigger over an enabled button starts an active press.
   * - Moving the pointer off the button before release marks `insideButton: false` so releasing
   *   cancels safely without executing.
   * - Releasing while still inside the same button triggers the button's action.
   * - Hand tracking (`hand-pinch`) and controllers (`controller-grip`) follow the exact same path.
   */
  stepInput(
    sample: XRGrabInputSample,
    options: XRProposalStepInputOptions = {},
  ): XRProposalActionOutcome | null {
    const hand = sample.hand;
    const prevEngaged = this.handEngaged[hand];
    const resolved = resolveGrabInputPointer(sample, prevEngaged);
    this.handEngaged[hand] = resolved.tracked ? resolved.engaged : false;
    const nowMs = options.timeMs ?? 0;

    if (!resolved.tracked || resolved.cancelPressed) {
      if (this.state.activePressByHand[hand] || this.state.hoveredButtonByHand[hand]) {
        this.commitDerived(
          {
            ...this.state,
            hoveredButtonByHand: { ...this.state.hoveredButtonByHand, [hand]: null },
            activePressByHand: { ...this.state.activePressByHand, [hand]: null },
          },
          options.workbenchTransform,
        );
      }
      return null;
    }

    const hit = hitTestProposalButtons({
      buttons: this.state.spatialButtons,
      panelPoseStageYUp: this.state.panelPoseStageYUp,
      pointerStagePoseYUp: resolved.poseStageYUp,
      rayStageYUp: resolved.rayStageYUp,
      metrics: this.config.metrics,
    });

    const hoveredId = hit?.button.id ?? null;
    const existingPress = this.state.activePressByHand[hand];

    // Transition: idle -> engaged (press down)
    if (!prevEngaged && resolved.engaged) {
      const nextPress: XRProposalActivePress | null =
        hit && hit.button.enabled
          ? {
              hand,
              inputKind: resolved.inputKind,
              buttonId: hit.button.id,
              startedAtMs: nowMs,
              insideButton: true,
            }
          : null;

      this.commitDerived(
        {
          ...this.state,
          hoveredButtonByHand: { ...this.state.hoveredButtonByHand, [hand]: hoveredId },
          activePressByHand: { ...this.state.activePressByHand, [hand]: nextPress },
        },
        options.workbenchTransform,
      );
      return null;
    }

    // Holding: track whether pointer stays inside the pressed button
    if (resolved.engaged && existingPress) {
      const stillInside = hoveredId === existingPress.buttonId;
      if (
        stillInside !== existingPress.insideButton ||
        hoveredId !== this.state.hoveredButtonByHand[hand]
      ) {
        this.commitDerived(
          {
            ...this.state,
            hoveredButtonByHand: { ...this.state.hoveredButtonByHand, [hand]: hoveredId },
            activePressByHand: {
              ...this.state.activePressByHand,
              [hand]: { ...existingPress, insideButton: stillInside },
            },
          },
          options.workbenchTransform,
        );
      }
      return null;
    }

    // Transition: engaged -> released ("뗄 때 확정")
    if (prevEngaged && !resolved.engaged && existingPress) {
      const shouldCommit = hoveredId === existingPress.buttonId && existingPress.insideButton;
      const targetButton = this.state.spatialButtons.find((b) => b.id === existingPress.buttonId);

      this.commitDerived(
        {
          ...this.state,
          hoveredButtonByHand: { ...this.state.hoveredButtonByHand, [hand]: hoveredId },
          activePressByHand: { ...this.state.activePressByHand, [hand]: null },
        },
        options.workbenchTransform,
      );

      if (shouldCommit && targetButton?.enabled) {
        return this.triggerSpatialAction(existingPress.buttonId);
      }
      return null;
    }

    // Plain hover update (never executes any action)
    if (hoveredId !== this.state.hoveredButtonByHand[hand]) {
      this.commitDerived(
        {
          ...this.state,
          hoveredButtonByHand: { ...this.state.hoveredButtonByHand, [hand]: hoveredId },
        },
        options.workbenchTransform,
      );
    }

    return null;
  }

  /** Execute a spatial button action by ID (shared between 3D hand/ray hits and React UI clicks). */
  triggerSpatialAction(action: XRProposalInteractionAction): XRProposalActionOutcome | null {
    switch (action) {
      case "toggle_ghost":
        this.toggleGhostPreview();
        return null;
      case "accept_all":
        return this.acceptAll();
      case "open_partial":
        this.setPartialModeOpen(true);
        return null;
      case "accept_partial":
        return this.acceptPartial();
      case "cancel_partial":
        this.setPartialModeOpen(false);
        return null;
      case "reject":
        return this.reject();
      case "undo":
        return this.undo();
      case "reopen":
        this.reopen();
        return null;
      case "toggle_commands":
        this.toggleCommandsExpanded();
        return null;
      case "confirm_removals":
        this.confirmRemovals(true);
        return null;
      case "confirm_all_ooc":
        this.confirmAllOutOfCatalog();
        return null;
    }
  }

  // -------------------------------------------------------------------------
  // Internal helpers
  // -------------------------------------------------------------------------

  private executeAccept(
    mode: ProposalAcceptMode,
    options: XRProposalAcceptOptions,
  ): XRProposalActionOutcome {
    const entry = this.resolveTargetEntry(options.proposalId);
    if (!entry) {
      return this.makeNoopOutcome(null, "수락할 변경안이 없습니다.");
    }

    const actionState = entry.actionState;
    const targetIds =
      mode === "all"
        ? actionState.graph.items.map((item) => item.id)
        : actionState.selectedItemIds;

    const previewActionState: ProposalActionState = {
      ...actionState,
      selectedItemIds: targetIds,
      removalsConfirmed: options.forceConfirmRemovals ? true : actionState.removalsConfirmed,
      confirmedOutOfCatalogIds: options.forceConfirmOutOfCatalog
        ? [
            ...new Set([
              ...actionState.confirmedOutOfCatalogIds,
              ...entry.diff.outOfCatalog.map((f) => f.id),
            ]),
          ]
        : actionState.confirmedOutOfCatalogIds,
    };

    const gate = evaluateAcceptGate(previewActionState, mode);
    if (!gate.allowed) {
      const blockedActionState: ProposalActionState = {
        ...previewActionState,
        lastGateError: gate.reason,
      };
      const outcome: XRProposalActionOutcome = {
        kind: "blocked",
        ok: false,
        proposalId: entry.id,
        gate,
        plan: null,
        publish: null,
        undoRequest: null,
        command: null,
        origin: null,
        message: gate.reason ?? "수락 전 확인이 필요합니다.",
      };
      const nextEntries = this.state.entries.map((item) =>
        item.id === entry.id ? { ...item, actionState: blockedActionState } : item,
      );
      this.commitDerived({
        ...this.state,
        entries: nextEntries,
        lastOutcome: outcome,
      });
      return outcome;
    }

    const commandId = this.idGen.next(
      mode === "all" ? "xr-proposal-accept" : "xr-proposal-partial",
    );
    const plan = buildProposalAcceptPlan({
      graph: actionState.graph,
      selectedItemIds: targetIds,
      baseRevision: entry.proposal.baseRevision,
      commandId,
      origin: "xr",
      forceBatch: this.config.forceBatch,
    });

    const nextActionState = proposalActionReducer(actionState, {
      type: mode === "all" ? "accept_all" : "accept_partial",
      commandId,
      origin: "xr",
      forceBatch: this.config.forceBatch,
      forceConfirmRemovals: options.forceConfirmRemovals,
      forceConfirmOutOfCatalog: options.forceConfirmOutOfCatalog,
    });

    const publish = nextActionState.emittedPublish;
    if (!publish || !plan.command) {
      return {
        kind: "blocked",
        ok: false,
        proposalId: entry.id,
        gate,
        plan: null,
        publish: null,
        undoRequest: null,
        command: null,
        origin: null,
        message: nextActionState.lastGateError ?? "적용할 명령이 비어 있습니다.",
      };
    }

    // Emit over shared Core Hub protocol with `origin: "xr"`
    if (this.sharedScene) {
      this.sharedScene.publishXrCommand(publish.command, publish.id);
    }

    const outcomeKind = plan.mode === "all" ? "accepted_all" : "accepted_partial";
    const outcome: XRProposalActionOutcome = {
      kind: outcomeKind,
      ok: true,
      proposalId: entry.id,
      gate,
      plan,
      publish,
      undoRequest: null,
      command: publish.command,
      origin: "xr",
      message:
        outcomeKind === "accepted_all"
          ? `${entry.proposal.title} 전체 변경안을 명령 묶음(${plan.commands.length}건)으로 수락했습니다.`
          : `${entry.proposal.title} 중 ${plan.selectedItemIds.length}개 항목(${plan.commands.length}건)을 부분 수락했습니다.`,
    };

    const nextEntries = this.state.entries.map((item) =>
      item.id === entry.id
        ? {
            ...item,
            actionState: nextActionState,
            ghostVisible: false,
            partialModeOpen: false,
            highlightedInstanceId: null,
          }
        : item,
    );

    this.commitDerived({
      ...this.state,
      entries: nextEntries,
      lastOutcome: outcome,
      emittedPublishCount: this.state.emittedPublishCount + 1,
      activePressByHand: { left: null, right: null },
    });

    this.onPublish?.(publish, plan, entry.proposal);
    return outcome;
  }

  private resolveTargetEntry(proposalId?: string): XRProposalCardEntry | null {
    const id = proposalId ?? this.state.activeProposalId;
    if (!id) return null;
    return this.state.entries.find((entry) => entry.id === id) ?? null;
  }

  private updateEntry(
    proposalId: string | undefined,
    updater: (entry: XRProposalCardEntry) => XRProposalCardEntry,
  ): XRProposalActionControllerState {
    const target = this.resolveTargetEntry(proposalId);
    if (!target) return this.state;
    const updated = updater(target);
    if (updated === target) return this.state;
    const nextEntries = this.state.entries.map((entry) =>
      entry.id === target.id ? updated : entry,
    );
    return this.commitDerived({
      ...this.state,
      entries: nextEntries,
    });
  }

  private updateActionState(
    proposalId: string | undefined,
    updater: (actionState: ProposalActionState) => ProposalActionState,
  ): XRProposalActionControllerState {
    return this.updateEntry(proposalId, (entry) => {
      const nextAction = updater(entry.actionState);
      if (nextAction === entry.actionState) return entry;
      return {
        ...entry,
        actionState: nextAction,
      };
    });
  }

  private resolveWorkbenchTransform(override?: WorkbenchTransform): WorkbenchTransform {
    if (override) return override;
    if (this.getWorkbenchTransformFn) return this.getWorkbenchTransformFn();
    if (this.workbench) return this.workbench.currentState.transform;
    return IDENTITY_WORKBENCH_TRANSFORM;
  }

  private makeNoopOutcome(proposalId: string | null, message: string): XRProposalActionOutcome {
    return {
      kind: "noop",
      ok: false,
      proposalId,
      gate: null,
      plan: null,
      publish: null,
      undoRequest: null,
      command: null,
      origin: null,
      message,
    };
  }

  private buildDerivedState(
    base: XRProposalActionControllerState,
    workbenchTransformOverride?: WorkbenchTransform,
  ): XRProposalActionControllerState {
    const activeEntry =
      base.activeProposalId !== null
        ? (base.entries.find((entry) => entry.id === base.activeProposalId) ??
          base.entries[0] ??
          null)
        : (base.entries[0] ?? null);

    const activeProposalId = activeEntry?.id ?? null;
    const workbenchTransform = this.resolveWorkbenchTransform(workbenchTransformOverride);

    const ghostScene = activeEntry
      ? projectProposalGhostToStageYUp({
          proposalId: activeEntry.id,
          diff: activeEntry.diff,
          actionState: activeEntry.actionState,
          visible: activeEntry.ghostVisible && activeEntry.actionState.status === "pending",
          highlightedInstanceId: activeEntry.highlightedInstanceId,
          workbenchTransform,
        })
      : null;

    const spatialButtons = computeProposalSpatialButtons({
      entry: activeEntry,
      panelPoseStageYUp: base.panelPoseStageYUp,
      metrics: this.config.metrics,
    });

    return {
      ...base,
      activeProposalId,
      activeEntry,
      ghostScene,
      spatialButtons,
      headLocked: false,
      autoApplyAllowed: false,
      primaryButtonCount: 0,
    };
  }

  private commitDerived(
    next: XRProposalActionControllerState,
    workbenchTransformOverride?: WorkbenchTransform,
  ): XRProposalActionControllerState {
    const prevGhost = this.state.ghostScene;
    const derived = this.buildDerivedState(next, workbenchTransformOverride);
    const committed: XRProposalActionControllerState = {
      ...derived,
      revision: this.state.revision + 1,
    };
    this.state = committed;

    if (
      prevGhost?.proposalId !== committed.ghostScene?.proposalId ||
      prevGhost?.visible !== committed.ghostScene?.visible ||
      prevGhost?.nodes.length !== committed.ghostScene?.nodes.length ||
      prevGhost?.workbenchScale !== committed.ghostScene?.workbenchScale
    ) {
      this.onGhostChange?.(committed.ghostScene);
    }

    this.onStateChange?.(committed);
    for (const listener of this.listeners) {
      listener(committed);
    }
    return committed;
  }
}
