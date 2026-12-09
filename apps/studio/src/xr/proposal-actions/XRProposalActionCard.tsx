import type { Publish, Request } from "@kinetra/schemas";
import { ValueBadge, VALUE_BADGE_LABELS, type ValueBadgeKind } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";
import {
  GHOST_PREVIEW_HONESTY_NOTE,
  PROPOSAL_EXPLANATION_LABEL,
  PROPOSAL_VERDICT_NOTICE,
  type AgentProposal,
  type NumericDeltaRow,
} from "../../proposal/index.ts";
import {
  collectSelectedOutOfCatalog,
  collectSelectedRemovedInstances,
  evaluateAcceptGate,
  type ProposalAcceptPlan,
  type ProposalActionStatus,
  type ProposalChangeCategory,
} from "../../proposal-actions/index.ts";
import {
  SC11_XR_PROPOSAL_METRICS,
  XR_PROPOSAL_UI_PROVENANCE,
  type XRProposalActionControllerState,
  type XRProposalActionOutcome,
  type XRProposalInteractionAction,
  type XRSpatialGhostScene,
} from "./contract.ts";
import { XRProposalActionController } from "./controller.ts";
import "./proposal-actions.css";

/**
 * Self-contained React WebXR Spatial Proposal Action Card (`XR-03c`, Issue #216).
 *
 * Implements approved screen brief `design/briefs/sc-11.md` (S11, S12, S13, S16; §0, §2.1, §4, §6):
 * - S11 (Proposed): 560 px opaque `bg.panel` spatial card (`headLocked: false`), summary tabs
 *   when multiple proposals exist, title, non-verdict explanation (`PROPOSAL_EXPLANATION_LABEL`),
 *   collapsible "명령 N개" accordion, numeric delta rows (mass, CoM, part count) with SI units +
 *   V5 `ValueBadge`, ghost preview notice ("고스트가 공간에 표시됩니다"), and 4 spatial action
 *   buttons (`미리보기`, `수락`, `부분 수락`, `거절`) — ALL `secondary`/`ghost`/`danger`, ZERO
 *   `primary` buttons (SC-11 §0 #3).
 * - S12 (Card states):
 *   (a) Previewing (`미리보기 끄기` toggle)
 *   (b) Partial accept mode (large XR checkboxes with causal dependency propagation, "N개 적용", `취소`)
 *   (c) Accepted (`수락됨` + single-step `되돌리기`), Rejected (`거절됨`), Undone (`되돌림`)
 * - S13 (Confirmation gates & exceptions):
 *   (a) Out-of-catalog findings (`카탈로그 밖 · 사용자 선언` + "수락하면 사용자가 선언하는 값이 됩니다")
 *   (b) Validator retry / failed banner
 *   (c) Budget exceeded warning banner
 *   (d) Removal confirmation gate (target instance names + explicit check before accept)
 * - Every accept emits ONE atomic Core Hub `Publish` with `origin: "xr"`.
 * - Every undo emits `Request(action: "undo", origin: "xr")`.
 */

const STATUS_LABELS: Readonly<Record<ProposalActionStatus, string>> = Object.freeze({
  pending: "제안됨",
  accepted_all: "수락됨",
  accepted_partial: "부분 수락됨",
  rejected: "거절됨",
  undone: "되돌림",
});

const CATEGORY_LABELS: Readonly<Record<ProposalChangeCategory, string>> = Object.freeze({
  definition: "정의",
  instance: "부품",
  joint: "결합",
  actuator: "구동기",
  schedule: "스케줄",
  assumption: "가정",
  world: "월드",
  mixed: "복합",
});

const BADGE_HONESTY_NOTES: Readonly<Record<ValueBadgeKind, string>> = Object.freeze({
  cite: "출처와 위치가 기록된 인용 값입니다.",
  default: "사용자가 정하지 않아 시스템이 넣은 기본값입니다.",
  declared: "사용자가 직접 선언한 값입니다. 판정은 이 선언만큼만 맞습니다.",
  estimate: "근사 추정 값입니다. 적용하거나 수정하면 사용자 선언으로 바뀝니다.",
  sim: "엔진 해석 계산으로 얻은 값입니다.",
});

const HEADLINE_DELTA_IDS: Readonly<Record<string, true>> = Object.freeze({ mass: true, com_z: true, part_count: true });

export interface XRProposalActionCardProps {
  /** External controller (preferred for 3D WebXR integration with hand/controller `stepInput`). */
  readonly controller?: XRProposalActionController;
  /** Convenience standalone prop: one proposal when not supplying an external `controller`. */
  readonly proposal?: AgentProposal;
  /** Convenience standalone prop: multiple proposals when not supplying an external `controller`. */
  readonly proposals?: readonly AgentProposal[];
  /** Whether the ghost preview starts visible in standalone mode (default `true`). */
  readonly initialGhostVisible?: boolean;
  /** Wrap accepted commands into an atomic `CommandBatch` in standalone mode (default `true`). */
  readonly forceBatch?: boolean;
  /** Fired ONLY on explicit user accept (all or partial) with `origin: "xr"`. */
  readonly onPublish?: (message: Publish, plan: ProposalAcceptPlan, proposal: AgentProposal) => void;
  /** Fired on explicit user reject (zero wire messages, zero Project mutation). */
  readonly onReject?: (proposal: AgentProposal) => void;
  /** Fired on explicit single-step undo with `origin: "xr"`. */
  readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  /** Fired whenever the projected spatial ghost scene changes. */
  readonly onGhostChange?: (ghostScene: XRSpatialGhostScene | null) => void;
  /** Optional retry callback for validator failure banners (SC-11 S13). */
  readonly onRetryRequest?: (proposal: AgentProposal) => void;
  /** Optional budget detail callback for budget banners (SC-11 S13). */
  readonly onInspectBudget?: () => void;
  /** Show extended CoM X/Y/shift and joint/actuator rows beyond the 3 headline rows. */
  readonly showAllDeltas?: boolean;
  readonly className?: string;
}

export function XRProposalActionCard({
  controller: externalController,
  proposal,
  proposals,
  initialGhostVisible = true,
  forceBatch = true,
  onPublish,
  onReject,
  onUndo,
  onGhostChange,
  onRetryRequest,
  onInspectBudget,
  showAllDeltas = false,
  className,
}: XRProposalActionCardProps): ReactElement | null {
  const internalController = useMemo(() => {
    if (externalController) return null;
    const initialList = proposals ?? (proposal ? [proposal] : []);
    return new XRProposalActionController({
      proposals: initialList,
      config: { initialGhostVisible, forceBatch },
      onPublish,
      onReject,
      onUndo,
      onGhostChange,
    });
    // Re-create internal controller only when standalone mode switches
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalController]);

  const activeController = externalController ?? internalController!;

  useEffect(() => {
    if (!internalController) return;
    const list = proposals ?? (proposal ? [proposal] : []);
    if (list.length > 0) {
      const currentIds = internalController.currentState.entries.map((e) => e.id).join(",");
      const nextIds = list.map((p) => p.id).join(",");
      if (currentIds !== nextIds) {
        internalController.setProposals(list);
      }
    }
  }, [internalController, proposal, proposals]);

  const [state, setState] = useState<XRProposalActionControllerState>(
    () => activeController.currentState,
  );

  useEffect(() => {
    setState(activeController.currentState);
    return activeController.subscribe(setState);
  }, [activeController]);

  const entry = state.activeEntry;
  if (!entry) {
    return null;
  }

  const { actionState, diff, ghostVisible, partialModeOpen, commandsExpanded, exceptionBanner } =
    entry;
  const { graph } = actionState;
  const status = actionState.status;
  const isPending = status === "pending";
  const isAccepted = status === "accepted_all" || status === "accepted_partial";

  const selectedSet = new Set(actionState.selectedItemIds);
  const confirmedOocSet = new Set(actionState.confirmedOutOfCatalogIds);
  const activeTargetIds = partialModeOpen
    ? actionState.selectedItemIds
    : graph.items.map((item) => item.id);

  const activeRemovedIds = collectSelectedRemovedInstances(graph, activeTargetIds);
  const activeOoc = collectSelectedOutOfCatalog(graph, activeTargetIds);

  const allGate = evaluateAcceptGate(actionState, "all");
  const partialGate = evaluateAcceptGate(actionState, "partial");

  const displayedDeltas: readonly NumericDeltaRow[] = showAllDeltas
    ? diff.numericDeltas
    : diff.numericDeltas.filter((row) => HEADLINE_DELTA_IDS[row.id] === true);

  const statusPillLabel =
    isPending && ghostVisible ? "미리보기 중" : STATUS_LABELS[status];

  const hoveredRight = state.hoveredButtonByHand.right;
  const hoveredLeft = state.hoveredButtonByHand.left;
  const isSpatialHovered = (action: XRProposalInteractionAction): boolean =>
    hoveredRight === action || hoveredLeft === action;

  const activeIndex = state.entries.findIndex((item) => item.id === entry.id);

  const handleAction = (action: XRProposalInteractionAction): XRProposalActionOutcome | null =>
    activeController.triggerSpatialAction(action);

  return (
    <article
      className={className ? `kin-xr-proposal ${className}` : "kin-xr-proposal"}
      role="region"
      aria-label={`XR 변경안 카드: ${entry.proposal.title}`}
      data-testid="xr-proposal-card"
      data-proposal-id={entry.id}
      data-proposal-status={status}
      data-ghost-visible={ghostVisible && isPending ? "true" : "false"}
      data-partial-mode={partialModeOpen ? "true" : "false"}
      data-anchor-mode={state.anchorMode}
      data-head-locked="false"
      data-auto-apply-allowed="false"
      data-primary-button-count="0"
      data-min-hit-px={SC11_XR_PROPOSAL_METRICS.minHitTargetPx}
      data-panel-width-px={SC11_XR_PROPOSAL_METRICS.panelWidthPx}
      data-ui-library={XR_PROPOSAL_UI_PROVENANCE.libraryName}
      data-ui-license={XR_PROPOSAL_UI_PROVENANCE.license}
    >
      {/* SC-11 S11: Multi-proposal summary tabs (1 active card at a time) */}
      {state.entries.length > 1 ? (
        <div
          className="kin-xr-proposal__tabs"
          role="tablist"
          aria-label="변경안 목록"
          data-testid="xr-proposal-tabs"
        >
          {state.entries.map((item, idx) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              className="kin-xr-proposal__tab"
              data-testid={`xr-proposal-tab-${item.id}`}
              aria-selected={item.id === entry.id}
              onClick={() => activeController.selectProposalTab(item.id)}
            >
              {idx + 1}. {item.proposal.title}
            </button>
          ))}
        </div>
      ) : null}

      {/* Header */}
      <header className="kin-xr-proposal__header">
        <div className="kin-xr-proposal__title-wrap">
          <h2 className="kin-xr-proposal__title" data-testid="xr-proposal-title">
            {entry.proposal.title}
          </h2>
          <span className="kin-xr-proposal__meta" data-testid="xr-proposal-meta">
            {state.entries.length > 1
              ? `${activeIndex + 1}/${state.entries.length} · `
              : ""}
            기준 개정 {entry.proposal.baseRevision} · 명령 {diff.commandCount}개
          </span>
        </div>
        <span
          className="kin-xr-proposal__status-pill"
          data-testid="xr-proposal-status-pill"
        >
          {statusPillLabel}
        </span>
      </header>

      {/* SC-11 S13: Optional validator retry / failure / budget exception banners */}
      {exceptionBanner?.kind === "validator_retry" ? (
        <div
          className="kin-xr-proposal__banner"
          role="status"
          data-testid="xr-proposal-validator-retry"
        >
          <strong>
            검증기 재시도 {exceptionBanner.attempt}/{exceptionBanner.maxAttempts}
          </strong>
          <span>{exceptionBanner.reason}</span>
        </div>
      ) : null}

      {exceptionBanner?.kind === "validator_failed" ? (
        <div
          className="kin-xr-proposal__banner kin-xr-proposal__banner--danger"
          role="alert"
          data-testid="xr-proposal-validator-failed"
        >
          <strong>검증기 거부로 변경안을 적용할 수 없습니다 ({exceptionBanner.code})</strong>
          <span>{exceptionBanner.reason}</span>
          {onRetryRequest ? (
            <button
              type="button"
              className="kin-xr-proposal__btn"
              data-testid="xr-proposal-retry-btn"
              onClick={() => onRetryRequest(entry.proposal)}
            >
              다시 요청
            </button>
          ) : null}
        </div>
      ) : null}

      {exceptionBanner?.kind === "budget_exceeded" ? (
        <div
          className="kin-xr-proposal__banner kin-xr-proposal__banner--warning"
          role="alert"
          data-testid="xr-proposal-budget-warning"
        >
          <strong>예산 초과로 요청을 거절했습니다</strong>
          <span>{exceptionBanner.message}</span>
          {exceptionBanner.detail ? <span>{exceptionBanner.detail}</span> : null}
          {onInspectBudget ? (
            <button
              type="button"
              className="kin-xr-proposal__btn"
              data-testid="xr-proposal-budget-detail-btn"
              onClick={onInspectBudget}
            >
              내역 보기
            </button>
          ) : null}
        </div>
      ) : null}

      {/* V1 Honest non-verdict explanation */}
      {entry.proposal.explanation ? (
        <div
          className="kin-xr-proposal__explanation"
          data-testid="xr-proposal-explanation"
          data-is-verdict="false"
        >
          <p className="kin-xr-proposal__explanation-text">
            {entry.proposal.explanation.text}
          </p>
          {entry.proposal.explanation.notice ? (
            <span
              className="kin-xr-proposal__explanation-label"
              data-testid="xr-proposal-verdict-notice"
            >
              {entry.proposal.explanation.notice || PROPOSAL_VERDICT_NOTICE}
            </span>
          ) : null}
          <span
            className="kin-xr-proposal__explanation-label"
            data-testid="xr-proposal-explanation-label"
          >
            {entry.proposal.explanation.label || PROPOSAL_EXPLANATION_LABEL}
          </span>
        </div>
      ) : null}

      {/* Spatial ghost preview status strip (SC-11 S11) */}
      {isPending ? (
        <div
          className={
            ghostVisible
              ? "kin-xr-proposal__ghost-bar kin-xr-proposal__ghost-bar--active"
              : "kin-xr-proposal__ghost-bar"
          }
          role="status"
          data-testid="xr-proposal-ghost-status"
          data-ghost-node-count={state.ghostScene?.nodes.length ?? 0}
        >
          <span>
            {ghostVisible
              ? `고스트가 공간에 표시됩니다 · 추가 ${diff.added.length} · 이동 ${diff.moved.length} · 변경 ${diff.modified.length} · 삭제 ${diff.removed.length}`
              : "고스트 미리보기가 꺼져 있습니다 · 수락 전까지 설계는 바뀌지 않습니다"}
          </span>
          <span data-testid="xr-proposal-ghost-honesty">{GHOST_PREVIEW_HONESTY_NOTE}</span>
        </div>
      ) : null}

      {/* Numeric delta summary rows (mass, CoM, part count; value · unit · V5 ValueBadge) */}
      <section
        className="kin-xr-proposal__deltas"
        aria-label="수치 변화 요약"
        data-testid="xr-proposal-deltas"
      >
        {displayedDeltas.map((row) => (
          <div
            key={row.id}
            className="kin-xr-proposal__delta-row"
            data-testid={`xr-proposal-delta-${row.id}`}
          >
            <span className="kin-xr-proposal__delta-label">{row.label}</span>
            <span className="kin-xr-proposal__delta-values">
              <span className="kin-xr-proposal__mono">
                {row.beforeFormatted} → {row.afterFormatted} ({row.deltaFormatted})
              </span>
              <span className="kin-xr-proposal__unit">{row.unit}</span>
              <ValueBadge
                kind={row.badge}
                modifier={row.badgeModifier}
                data-testid={`xr-proposal-delta-badge-${row.id}`}
                aria-label={`${VALUE_BADGE_LABELS[row.badge]}. ${row.label} 근거 열기`}
                onClick={() => activeController.inspectDeltaRow(row)}
              />
            </span>
          </div>
        ))}
      </section>

      {/* V5 Provenance inspection popover for clicked numeric delta ValueBadge */}
      {state.inspectedDeltaRow ? (
        <div
          className="kin-xr-proposal__popover"
          role="dialog"
          aria-label="수치 출처 및 근거"
          data-testid="xr-proposal-delta-popover"
        >
          <div className="kin-xr-proposal__gate-head">
            <strong>
              {state.inspectedDeltaRow.label} ·{" "}
              {VALUE_BADGE_LABELS[state.inspectedDeltaRow.badge]}
            </strong>
            <button
              type="button"
              className="kin-xr-proposal__btn kin-xr-proposal__btn--ghost"
              data-testid="xr-proposal-close-popover-btn"
              onClick={() => activeController.inspectDeltaRow(null)}
            >
              닫기
            </button>
          </div>
          <span>{BADGE_HONESTY_NOTES[state.inspectedDeltaRow.badge]}</span>
          <span>근거: {state.inspectedDeltaRow.sourceNote}</span>
        </div>
      ) : null}

      {/* Progressive disclosure: Collapsible command list (SC-11 §0 #5, S11) or partial checklist (S12b) */}
      {partialModeOpen && isPending ? (
        <section
          aria-label="부분 수락 명령 선택"
          data-testid="xr-proposal-partial-list"
        >
          <div className="kin-xr-proposal__gate-head">
            <span>
              적용할 변경 항목 선택 ({actionState.selectedItemIds.length}/{graph.items.length})
            </span>
            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                className="kin-xr-proposal__btn kin-xr-proposal__btn--ghost"
                data-testid="xr-proposal-select-all-btn"
                onClick={() => activeController.selectAllItems()}
              >
                모두 선택
              </button>
              <button
                type="button"
                className="kin-xr-proposal__btn kin-xr-proposal__btn--ghost"
                data-testid="xr-proposal-deselect-all-btn"
                onClick={() => activeController.deselectAllItems()}
              >
                선택 해제
              </button>
            </div>
          </div>

          <ul className="kin-xr-proposal__cmd-list">
            {graph.items.map((item) => {
              const checked = selectedSet.has(item.id);
              const prereqs = graph.prerequisites[item.id] ?? [];
              const deps = graph.dependents[item.id] ?? [];
              return (
                <li
                  key={item.id}
                  className={
                    checked
                      ? "kin-xr-proposal__cmd-item kin-xr-proposal__cmd-item--selected"
                      : "kin-xr-proposal__cmd-item"
                  }
                  data-testid={`xr-proposal-item-${item.id}`}
                  data-item-selected={checked ? "true" : "false"}
                >
                  <label className="kin-xr-proposal__check-row">
                    <input
                      type="checkbox"
                      className="kin-xr-proposal__checkbox"
                      data-testid={`xr-proposal-item-check-${item.id}`}
                      checked={checked}
                      onChange={(e) => activeController.toggleItem(item.id, e.target.checked)}
                    />
                    <span>
                      [{CATEGORY_LABELS[item.category]}] {item.summary} (명령{" "}
                      {item.commands.length}건)
                    </span>
                  </label>
                  {prereqs.length > 0 || deps.length > 0 ? (
                    <div className="kin-xr-proposal__deps">
                      {prereqs.length > 0 ? (
                        <span>선행 필요: {prereqs.join(", ")}</span>
                      ) : null}
                      {deps.length > 0 ? <span>후속 의존: {deps.join(", ")}</span> : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        </section>
      ) : (
        <div>
          <button
            type="button"
            className="kin-xr-proposal__accordion-btn"
            data-testid="xr-proposal-commands-toggle"
            aria-expanded={commandsExpanded}
            onClick={() => handleAction("toggle_commands")}
          >
            <span>명령 {diff.commandCount}개</span>
            <span>{commandsExpanded ? "▾" : "▸"}</span>
          </button>

          {commandsExpanded ? (
            <ul className="kin-xr-proposal__cmd-list" data-testid="xr-proposal-commands-list">
              {graph.items.map((item) => (
                <li
                  key={item.id}
                  className="kin-xr-proposal__cmd-item"
                  data-testid={`xr-proposal-cmd-row-${item.id}`}
                >
                  <span>
                    [{CATEGORY_LABELS[item.category]}] {item.summary} (명령 {item.commands.length}건)
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      )}

      {/* SC-11 S13(d): Explicit deletion confirmation gate */}
      {isPending && activeRemovedIds.length > 0 ? (
        <div
          className="kin-xr-proposal__gate-box kin-xr-proposal__gate-box--danger"
          role="alert"
          data-testid="xr-proposal-removal-gate"
        >
          <strong>
            삭제 포함 변경 확인 · 삭제 대상: {activeRemovedIds.join(", ")}
          </strong>
          <label className="kin-xr-proposal__check-row">
            <input
              type="checkbox"
              className="kin-xr-proposal__checkbox"
              data-testid="xr-proposal-confirm-removals"
              checked={actionState.removalsConfirmed}
              onChange={(e) => activeController.confirmRemovals(e.target.checked)}
            />
            <span>삭제되는 부품을 확인했습니다</span>
          </label>
        </div>
      ) : null}

      {/* SC-11 S13(a): Explicit out-of-catalog confirmation gate (G-04, V5) */}
      {isPending && activeOoc.length > 0 ? (
        <div
          className="kin-xr-proposal__gate-box"
          role="region"
          aria-label="카탈로그 밖 항목 확인"
          data-testid="xr-proposal-ooc-gate"
        >
          <div className="kin-xr-proposal__gate-head">
            <strong>카탈로그 밖 항목 ({activeOoc.length}건)</strong>
            <ValueBadge
              kind="declared"
              modifier="카탈로그 밖"
              data-testid="xr-proposal-ooc-badge"
              aria-label="카탈로그 밖 · 사용자 선언"
            />
          </div>
          <span>수락하면 사용자가 선언하는 값이 됩니다</span>
          {activeOoc.map((finding) => (
            <label key={finding.id} className="kin-xr-proposal__check-row">
              <input
                type="checkbox"
                className="kin-xr-proposal__checkbox"
                data-testid={`xr-proposal-ooc-check-${finding.id}`}
                checked={confirmedOocSet.has(finding.id)}
                onChange={(e) =>
                  activeController.confirmOutOfCatalog(finding.id, e.target.checked)
                }
              />
              <span>
                <strong>{finding.instance}</strong> · {finding.label}: {finding.message}
              </span>
            </label>
          ))}
        </div>
      ) : null}

      {/* Gate refusal notice if user attempted accept while blocked */}
      {actionState.lastGateError ? (
        <div
          className="kin-xr-proposal__banner kin-xr-proposal__banner--danger"
          role="alert"
          data-testid="xr-proposal-gate-error"
        >
          {actionState.lastGateError}
        </div>
      ) : null}

      {/* SC-11 S12(c): Post-action honest status notes */}
      {isAccepted ? (
        <p className="kin-xr-proposal__note" data-testid="xr-proposal-accepted-note">
          {status === "accepted_all"
            ? "전체 변경안을 원자적 명령 묶음(origin: xr)으로 적용했습니다. 되돌리기 한 번으로 원복할 수 있습니다."
            : `선택한 ${actionState.acceptedItemIds.length}개 항목을 원자적 명령 묶음(origin: xr)으로 부분 수락했습니다. 되돌리기 한 번으로 원복할 수 있습니다.`}
        </p>
      ) : null}

      {status === "rejected" ? (
        <p className="kin-xr-proposal__note" data-testid="xr-proposal-rejected-note">
          변경안을 거절했습니다. 설계에는 아무 변경도 적용되지 않았습니다.
        </p>
      ) : null}

      {status === "undone" ? (
        <p className="kin-xr-proposal__note" data-testid="xr-proposal-undone-note">
          수락한 변경 묶음을 한 번에 되돌렸습니다.
        </p>
      ) : null}

      {/* Action footer — ZERO primary buttons (SC-11 §0 #3) */}
      <footer className="kin-xr-proposal__footer" data-testid="xr-proposal-footer">
        {isPending && !partialModeOpen ? (
          <>
            <button
              type="button"
              className={[
                "kin-xr-proposal__btn",
                isSpatialHovered("toggle_ghost") ? "kin-xr-proposal__btn--hovered" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-testid="xr-proposal-preview-btn"
              data-button-variant="secondary"
              aria-pressed={ghostVisible}
              onClick={() => handleAction("toggle_ghost")}
            >
              {ghostVisible ? "미리보기 끄기" : "미리보기"}
            </button>

            <button
              type="button"
              className={[
                "kin-xr-proposal__btn",
                activeRemovedIds.length > 0 ? "kin-xr-proposal__btn--danger" : "",
                isSpatialHovered("accept_all") ? "kin-xr-proposal__btn--hovered" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-testid="xr-proposal-accept-btn"
              data-button-variant={activeRemovedIds.length > 0 ? "danger" : "secondary"}
              disabled={!allGate.allowed}
              title={allGate.reason ?? "전체 변경안을 원자적 명령 묶음으로 수락합니다"}
              onClick={() => handleAction("accept_all")}
            >
              수락
            </button>

            <button
              type="button"
              className={[
                "kin-xr-proposal__btn",
                isSpatialHovered("open_partial") ? "kin-xr-proposal__btn--hovered" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-testid="xr-proposal-partial-btn"
              data-button-variant="secondary"
              disabled={graph.items.length === 0}
              onClick={() => handleAction("open_partial")}
            >
              부분 수락
            </button>

            <button
              type="button"
              className={[
                "kin-xr-proposal__btn kin-xr-proposal__btn--ghost",
                isSpatialHovered("reject") ? "kin-xr-proposal__btn--hovered" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-testid="xr-proposal-reject-btn"
              data-button-variant="ghost"
              onClick={() => handleAction("reject")}
            >
              거절
            </button>
          </>
        ) : null}

        {isPending && partialModeOpen ? (
          <>
            <button
              type="button"
              className={[
                "kin-xr-proposal__btn",
                activeRemovedIds.length > 0 ? "kin-xr-proposal__btn--danger" : "",
                isSpatialHovered("accept_partial") ? "kin-xr-proposal__btn--hovered" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-testid="xr-proposal-apply-partial-btn"
              data-button-variant={activeRemovedIds.length > 0 ? "danger" : "secondary"}
              disabled={!partialGate.allowed}
              title={partialGate.reason ?? "선택한 항목만 원자적 명령 묶음으로 적용합니다"}
              onClick={() => handleAction("accept_partial")}
            >
              {actionState.selectedItemIds.length}개 적용
            </button>

            <button
              type="button"
              className={[
                "kin-xr-proposal__btn kin-xr-proposal__btn--ghost",
                isSpatialHovered("cancel_partial") ? "kin-xr-proposal__btn--hovered" : "",
              ]
                .filter(Boolean)
                .join(" ")}
              data-testid="xr-proposal-cancel-partial-btn"
              data-button-variant="ghost"
              onClick={() => handleAction("cancel_partial")}
            >
              취소
            </button>
          </>
        ) : null}

        {isAccepted ? (
          <button
            type="button"
            className={[
              "kin-xr-proposal__btn",
              isSpatialHovered("undo") ? "kin-xr-proposal__btn--hovered" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            data-testid="xr-proposal-undo-btn"
            data-button-variant="secondary"
            onClick={() => handleAction("undo")}
          >
            되돌리기
          </button>
        ) : null}

        {status === "rejected" || status === "undone" ? (
          <button
            type="button"
            className={[
              "kin-xr-proposal__btn kin-xr-proposal__btn--ghost",
              isSpatialHovered("reopen") ? "kin-xr-proposal__btn--hovered" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            data-testid="xr-proposal-reopen-btn"
            data-button-variant="ghost"
            onClick={() => handleAction("reopen")}
          >
            다시 열기
          </button>
        ) : null}
      </footer>
    </article>
  );
}
