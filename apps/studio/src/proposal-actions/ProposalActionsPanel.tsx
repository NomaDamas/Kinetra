/**
 * Proposal actions panel UI (`G-03c`, issue #150):
 * - Full accept (`전체 수락`): emits one atomic `CommandBatch` `Publish`.
 * - Card-level partial accept (`선택 항목 수락`): lets users toggle individual change items
 *   with automatic causal dependency closure (`part_def -> instance -> joint -> actuator -> schedule`)
 *   and displays dependency links so users understand why items enable/disable together.
 * - Reject (`거절`): discards the proposal with zero wire commands and zero project mutation.
 * - Single-step undo (`되돌리기`): emits one `Request(undo)` reverting the accepted bundle.
 *
 * Rules (`docs/plan/values.md` V1, V2, V5; `design/briefs/design-system.md`):
 * - No auto-accept: starts in `"pending"`, never emits `Publish` on mount.
 * - Accept buttons are `secondary` (or `danger` when deletions are included) — never `primary`
 *   (one primary action per mode rule).
 * - Out-of-catalog findings (`G-04`) and deletions require explicit confirmation only when
 *   included in the currently selected subset.
 * - Agent explanations always show `PROPOSAL_EXPLANATION_LABEL` (`is_verdict: false`, V1).
 */

import type { Origin, Publish, Request } from "@kinetra/schemas";
import { ValueBadge } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useCallback, useEffect, useMemo, useReducer, useRef } from "react";
import { CloseIcon, RewindIcon, WarningIcon } from "../icons.tsx";
import {
  PROPOSAL_EXPLANATION_LABEL,
  PROPOSAL_VERDICT_NOTICE,
  type AgentProposal,
} from "../proposal/index.ts";
import {
  buildProposalAcceptPlan,
  collectSelectedOutOfCatalog,
  collectSelectedRemovedInstances,
  createProposalActionState,
  evaluateAcceptGate,
  proposalActionReducer,
  type ProposalAcceptPlan,
  type ProposalActionState,
  type ProposalActionStatus,
} from "./actions.ts";
import type { ProposalChangeCategory } from "./dependencyGraph.ts";

const STATUS_LABELS: Readonly<Record<ProposalActionStatus, string>> = {
  pending: "검토 중",
  accepted_all: "전체 수락됨",
  accepted_partial: "부분 수락됨",
  rejected: "거절됨",
  undone: "되돌림",
};

const CATEGORY_LABELS: Readonly<Record<ProposalChangeCategory, string>> = {
  definition: "정의",
  instance: "부품",
  joint: "결합",
  actuator: "구동기",
  schedule: "스케줄",
  assumption: "가정",
  world: "월드",
  mixed: "복합",
};

export interface ProposalActionsPanelProps {
  readonly proposal: AgentProposal;
  /** Optional externally controlled action state; omit for internal reducer state. */
  readonly state?: ProposalActionState;
  /** Initial subset of selected item IDs in uncontrolled mode (defaults to all items). */
  readonly initialSelectedItemIds?: readonly string[];
  /** Command origin emitted on accept. Defaults to `"agent"`. */
  readonly origin?: Origin;
  /** Wrap accepted commands in a `CommandBatch`. Defaults to `true`. */
  readonly forceBatch?: boolean;
  /** Deterministic command/request ID generator. */
  readonly createCommandId?: (kind: "accept_all" | "accept_partial" | "undo") => string;
  /** Fired ONLY when the user explicitly clicks full accept or partial accept. */
  readonly onAccept?: (publish: Publish, plan: ProposalAcceptPlan, proposal: AgentProposal) => void;
  /** Fired when the user explicitly clicks reject (zero mutations). */
  readonly onReject?: (proposal: AgentProposal) => void;
  /** Fired when the user clicks undo after accepting. */
  readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  /** Fired whenever the dependency-safe selection changes. */
  readonly onSelectionChange?: (selectedItemIds: readonly string[]) => void;
}

export function ProposalActionsPanel({
  proposal,
  state: controlledState,
  initialSelectedItemIds,
  origin = "agent",
  forceBatch = true,
  createCommandId,
  onAccept,
  onReject,
  onUndo,
  onSelectionChange,
}: ProposalActionsPanelProps): ReactElement {
  const [internalState, dispatch] = useReducer(
    proposalActionReducer,
    { proposal, initialSelectedItemIds },
    (arg) =>
      createProposalActionState(arg.proposal, {
        initialSelectedItemIds: arg.initialSelectedItemIds,
      }),
  );

  const state = controlledState ?? internalState;
  const { graph } = state;

  const lastPublishRef = useRef<Publish | null>(null);
  const lastUndoRef = useRef<Request | null>(null);
  const lastStatusRef = useRef<ProposalActionStatus>(state.status);
  const lastSelectionKeyRef = useRef<string>(state.selectedItemIds.join(","));

  useEffect(() => {
    if (state.emittedPublish && state.emittedPublish !== lastPublishRef.current) {
      lastPublishRef.current = state.emittedPublish;
      const plan = buildProposalAcceptPlan({
        graph: state.graph,
        selectedItemIds: state.acceptedItemIds,
        baseRevision: state.proposal.baseRevision,
        commandId: state.emittedPublish.id,
        origin: state.emittedPublish.origin,
        forceBatch,
      });
      onAccept?.(state.emittedPublish, plan, state.proposal);
    }
  }, [
    forceBatch,
    onAccept,
    state.acceptedItemIds,
    state.emittedPublish,
    state.graph,
    state.proposal,
  ]);

  useEffect(() => {
    if (state.emittedUndo && state.emittedUndo !== lastUndoRef.current) {
      lastUndoRef.current = state.emittedUndo;
      onUndo?.(state.emittedUndo, state.proposal);
    }
  }, [onUndo, state.emittedUndo, state.proposal]);

  useEffect(() => {
    if (state.status === "rejected" && lastStatusRef.current !== "rejected") {
      onReject?.(state.proposal);
    }
    lastStatusRef.current = state.status;
  }, [onReject, state.proposal, state.status]);

  useEffect(() => {
    const key = state.selectedItemIds.join(",");
    if (key !== lastSelectionKeyRef.current) {
      lastSelectionKeyRef.current = key;
      onSelectionChange?.(state.selectedItemIds);
    }
  }, [onSelectionChange, state.selectedItemIds]);

  const selectedSet = useMemo(() => new Set(state.selectedItemIds), [state.selectedItemIds]);
  const autoAffectedSet = useMemo(
    () => new Set(state.lastAutoAffectedIds),
    [state.lastAutoAffectedIds],
  );
  const confirmedOocSet = useMemo(
    () => new Set(state.confirmedOutOfCatalogIds),
    [state.confirmedOutOfCatalogIds],
  );

  const selectedRemovedIds = useMemo(
    () => collectSelectedRemovedInstances(graph, state.selectedItemIds),
    [graph, state.selectedItemIds],
  );
  const selectedOoc = useMemo(
    () => collectSelectedOutOfCatalog(graph, state.selectedItemIds),
    [graph, state.selectedItemIds],
  );

  const allGate = useMemo(() => evaluateAcceptGate(state, "all"), [state]);
  const partialGate = useMemo(() => evaluateAcceptGate(state, "partial"), [state]);

  const allSelected =
    graph.items.length > 0 && state.selectedItemIds.length === graph.items.length;
  const isPending = state.status === "pending";
  const isAccepted = state.status === "accepted_all" || state.status === "accepted_partial";

  const handleAcceptAll = useCallback((): void => {
    const commandId = createCommandId
      ? createCommandId("accept_all")
      : `proposal-${state.proposal.id}-accept-all`;
    dispatch({ type: "accept_all", commandId, origin, forceBatch });
  }, [createCommandId, forceBatch, origin, state.proposal.id]);

  const handleAcceptPartial = useCallback((): void => {
    const commandId = createCommandId
      ? createCommandId("accept_partial")
      : `proposal-${state.proposal.id}-accept-partial`;
    dispatch({ type: "accept_partial", commandId, origin, forceBatch });
  }, [createCommandId, forceBatch, origin, state.proposal.id]);

  const handleReject = useCallback((): void => {
    dispatch({ type: "reject" });
  }, []);

  const handleUndo = useCallback((): void => {
    const requestId = createCommandId
      ? createCommandId("undo")
      : `proposal-${state.proposal.id}-undo`;
    dispatch({ type: "request_undo", requestId, origin: "mouse" });
  }, [createCommandId, state.proposal.id]);

  const handleReopen = useCallback((): void => {
    dispatch({ type: "reopen" });
  }, []);

  return (
    <article
      className={`kin-proposal-actions kin-proposal-actions--${state.status}`}
      role="region"
      aria-label={`변경안 수락·거절: ${state.proposal.title}`}
      data-proposal-actions={state.proposal.id}
      data-proposal-action-status={state.status}
      data-selected-count={state.selectedItemIds.length}
      data-total-count={graph.items.length}
    >
      <header className="kin-proposal-actions__header">
        <div className="kin-proposal-actions__title-wrap">
          <h3 className="kin-proposal-actions__title">{state.proposal.title}</h3>
          <span className="kin-proposal-actions__meta">
            기준 개정 {state.proposal.baseRevision} · 선택 {state.selectedItemIds.length}/
            {graph.items.length}
          </span>
        </div>
        <span className="kin-proposal-actions__pill" data-action-status-pill="1">
          {STATUS_LABELS[state.status]}
        </span>
      </header>

      {/* Agent explanation structurally marked as non-verdict (V1) */}
      {state.proposal.explanation && (
        <div
          className="kin-proposal-actions__explanation"
          data-proposal-explanation="1"
          data-is-verdict="false"
        >
          {state.proposal.explanation.text && <p>{state.proposal.explanation.text}</p>}
          {state.proposal.explanation.notice && (
            <p data-verdict-notice="1">
              {state.proposal.explanation.notice || PROPOSAL_VERDICT_NOTICE}
            </p>
          )}
          <span data-explanation-label="1">
            {state.proposal.explanation.label || PROPOSAL_EXPLANATION_LABEL}
          </span>
        </div>
      )}

      {/* Card-level change checklist with dependency badges */}
      <section
        className="kin-proposal-actions__list-section"
        aria-label="변경 항목 선택"
        data-proposal-items="1"
      >
        <div className="kin-proposal-actions__list-head">
          <span>변경 카드 목록 (의존 항목 자동 연동)</span>
          {isPending && (
            <div className="kin-proposal-actions__bulk">
              <button
                type="button"
                className="kin-proposal-actions__link"
                data-action-ctl="select-all"
                onClick={() => dispatch({ type: "select_all" })}
                disabled={allSelected}
              >
                모두 선택
              </button>
              <button
                type="button"
                className="kin-proposal-actions__link"
                data-action-ctl="deselect-all"
                onClick={() => dispatch({ type: "deselect_all" })}
                disabled={state.selectedItemIds.length === 0}
              >
                선택 해제
              </button>
            </div>
          )}
        </div>

        <ul className="kin-proposal-actions__list">
          {graph.items.map((item) => {
            const checked = selectedSet.has(item.id);
            const prereqs = graph.prerequisites[item.id] ?? [];
            const deps = graph.dependents[item.id] ?? [];
            const wasAutoAffected = autoAffectedSet.has(item.id);
            return (
              <li
                key={item.id}
                data-change-item={item.id}
                data-change-selected={checked ? "true" : "false"}
                data-change-category={item.category}
                data-auto-affected={wasAutoAffected ? "true" : "false"}
                className={[
                  "kin-proposal-actions__item",
                  checked ? "kin-proposal-actions__item--selected" : "",
                  wasAutoAffected ? "kin-proposal-actions__item--auto" : "",
                ]
                  .filter(Boolean)
                  .join(" ")}
              >
                <label className="kin-proposal-actions__item-label">
                  <input
                    type="checkbox"
                    data-change-toggle={item.id}
                    checked={checked}
                    disabled={!isPending}
                    onChange={(e) =>
                      dispatch({
                        type: "toggle_item",
                        itemId: item.id,
                        selected: e.target.checked,
                      })
                    }
                  />
                  <span className="kin-proposal-actions__tag">
                    {CATEGORY_LABELS[item.category]}
                  </span>
                  <span className="kin-proposal-actions__summary">{item.summary}</span>
                  <span className="kin-proposal-actions__cmd-count">
                    명령 {item.commands.length}건
                  </span>
                </label>

                {(prereqs.length > 0 || deps.length > 0) && (
                  <div className="kin-proposal-actions__deps" data-change-deps={item.id}>
                    {prereqs.length > 0 && (
                      <span data-prereqs={prereqs.join(",")}>선행 필요: {prereqs.join(", ")}</span>
                    )}
                    {deps.length > 0 && (
                      <span data-dependents={deps.join(",")}>후속 의존: {deps.join(", ")}</span>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {/* Removal confirmation (only when selected items include deletions) */}
      {isPending && selectedRemovedIds.length > 0 && (
        <div
          className="kin-proposal-actions__alert"
          role="alert"
          data-action-removal-alert="1"
        >
          <WarningIcon />
          <div>
            <span>
              선택한 항목에 부품 삭제가 포함되어 있습니다:{" "}
              <strong>{selectedRemovedIds.join(", ")}</strong>
            </span>
            <label>
              <input
                type="checkbox"
                data-action-ctl="confirm-removals"
                checked={state.removalsConfirmed}
                onChange={(e) =>
                  dispatch({ type: "set_removals_confirmed", confirmed: e.target.checked })
                }
              />
              <span>삭제되는 부품을 확인했습니다</span>
            </label>
          </div>
        </div>
      )}

      {/* Out-of-catalog confirmation for selected items (G-04, V5) */}
      {isPending && selectedOoc.length > 0 && (
        <section
          className="kin-proposal-actions__ooc"
          aria-label="카탈로그 밖 항목 확인"
          data-action-ooc="1"
        >
          <div className="kin-proposal-actions__ooc-head">
            <span>카탈로그 밖 항목 확인 ({selectedOoc.length}건)</span>
            <ValueBadge
              kind="declared"
              modifier="카탈로그 밖"
              aria-label="카탈로그 밖 사용자 선언 배지"
            />
          </div>
          <ul>
            {selectedOoc.map((finding) => (
              <li key={finding.id} data-action-ooc-id={finding.id}>
                <label>
                  <input
                    type="checkbox"
                    data-action-ooc-check={finding.id}
                    checked={confirmedOocSet.has(finding.id)}
                    onChange={(e) =>
                      dispatch({
                        type: "toggle_ooc_confirmed",
                        findingId: finding.id,
                        confirmed: e.target.checked,
                      })
                    }
                  />
                  <span>
                    <strong>{finding.instance}</strong> · {finding.label}: {finding.message}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        </section>
      )}

      {state.lastGateError && (
        <div className="kin-proposal-actions__error" role="alert" data-action-gate-error="1">
          {state.lastGateError}
        </div>
      )}

      {/* Post-action status banner */}
      {isAccepted && (
        <div className="kin-proposal-actions__note" data-action-accepted-note="1">
          {state.status === "accepted_all"
            ? "전체 변경안을 원자적 명령 묶음으로 발행했습니다. 되돌리기 한 번으로 원복할 수 있습니다."
            : `선택한 ${state.acceptedItemIds.length}개 항목을 원자적 명령 묶음으로 부분 수락했습니다. 되돌리기 한 번으로 원복할 수 있습니다.`}
        </div>
      )}
      {state.status === "rejected" && (
        <div className="kin-proposal-actions__note" data-action-rejected-note="1">
          변경안을 거절했습니다. 설계에는 아무 변경도 적용되지 않았습니다.
        </div>
      )}
      {state.status === "undone" && (
        <div className="kin-proposal-actions__note" data-action-undone-note="1">
          수락한 변경 묶음을 한 번에 되돌렸습니다.
        </div>
      )}

      {/* Action bar — never uses primary style (one primary action per mode rule) */}
      <footer className="kin-proposal-actions__footer">
        {isPending && (
          <>
            <button
              type="button"
              className="kin-proposal-actions__btn kin-proposal-actions__btn--secondary"
              data-action-ctl="accept-all"
              disabled={!allGate.allowed}
              title={allGate.reason ?? "모든 변경 항목을 원자적 CommandBatch로 수락합니다"}
              onClick={handleAcceptAll}
            >
              전체 수락
            </button>

            <button
              type="button"
              className={
                selectedRemovedIds.length > 0
                  ? "kin-proposal-actions__btn kin-proposal-actions__btn--danger"
                  : "kin-proposal-actions__btn kin-proposal-actions__btn--secondary"
              }
              data-action-ctl="accept-partial"
              disabled={!partialGate.allowed || allSelected}
              title={
                allSelected
                  ? "모든 항목이 선택되어 있습니다. 일부 항목을 해제하면 부분 수락할 수 있습니다."
                  : (partialGate.reason ?? "선택한 변경 항목만 원자적 CommandBatch로 수락합니다")
              }
              onClick={handleAcceptPartial}
            >
              부분 수락 ({state.selectedItemIds.length}/{graph.items.length})
            </button>

            <button
              type="button"
              className="kin-proposal-actions__btn kin-proposal-actions__btn--ghost"
              data-action-ctl="reject"
              onClick={handleReject}
            >
              <CloseIcon />
              <span>거절</span>
            </button>
          </>
        )}

        {isAccepted && (
          <button
            type="button"
            className="kin-proposal-actions__btn kin-proposal-actions__btn--secondary"
            data-action-ctl="undo"
            onClick={handleUndo}
          >
            <RewindIcon />
            <span>되돌리기</span>
          </button>
        )}

        {(state.status === "rejected" || state.status === "undone") && (
          <button
            type="button"
            className="kin-proposal-actions__btn kin-proposal-actions__btn--ghost"
            data-action-ctl="reopen"
            onClick={handleReopen}
          >
            변경안 다시 열기
          </button>
        )}
      </footer>
    </article>
  );
}
