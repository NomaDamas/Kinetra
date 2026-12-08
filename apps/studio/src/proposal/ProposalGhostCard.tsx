/**
 * Agent proposal ghost-preview & numeric-delta card UI (`G-03b`, issue #149).
 *
 * Implements the approved design system contract (`design/exports/design-system/source/ChangeCard.dc.html`
 * and `design/briefs/design-system.md`):
 * - Card states: `제안됨`, `미리보기 중`, `삭제 확인 필요`, `수락됨`, `거절됨`, `되돌림`.
 * - Numeric delta table (`이전 → 이후 · 변화량 · 단위 · ValueBadge`) for total mass, CoM height/coords,
 *   part count, joint/actuator count, and command count.
 * - Instance-level diff summary (`추가` / `이동` / `변경` / `삭제`) synced with viewport ghost highlight.
 * - Explicit out-of-catalog confirmation (`G-04`, e.g. `카탈로그 밖 · 사용자 선언`) and deletion
 *   confirmation before emitting `Publish`.
 * - Never auto-accepts; `[수락]` is styled as `secondary` (one primary action per mode rule).
 * - Agent explanation ALWAYS carries `PROPOSAL_EXPLANATION_LABEL` (`is_verdict: false`, V1).
 * - Keyboard accessible (`Esc` toggles off ghost preview).
 */

import type { Origin, Publish, Request } from "@kinetra/schemas";
import { ValueBadge } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { CloseIcon, InfoIcon, RewindIcon, WarningIcon } from "../icons.tsx";
import {
  canConfirmProposalApply,
  createProposalReviewState,
  GHOST_PREVIEW_HONESTY_NOTE,
  PROPOSAL_EXPLANATION_LABEL,
  PROPOSAL_VERDICT_NOTICE,
  proposalReviewReducer,
  type AgentProposal,
  type GhostChangeKind,
  type GhostInstanceDiff,
  type NumericDeltaRow,
  type ProposalReviewState,
  type ProposalReviewStatus,
} from "./diff.ts";

const STATUS_LABELS: Readonly<Record<ProposalReviewStatus, string>> = {
  proposed: "제안됨",
  previewing: "미리보기 중",
  accepted: "수락됨",
  rejected: "거절됨",
  undone: "되돌림",
};

const CHANGE_KIND_LABELS: Readonly<Record<GhostChangeKind, string>> = {
  added: "추가",
  moved: "이동",
  modified: "변경",
  removed: "삭제",
};

const CHANGE_KIND_SYMBOLS: Readonly<Record<GhostChangeKind, string>> = {
  added: "+",
  moved: "↔",
  modified: "✎",
  removed: "−",
};

export interface ProposalGhostCardProps {
  readonly proposal: AgentProposal;
  /** Optional externally controlled review state; omit for internal reducer state. */
  readonly state?: ProposalReviewState;
  /** Whether the ghost overlay starts visible in uncontrolled mode. Defaults to `true`. */
  readonly initialGhostVisible?: boolean;
  /** Command origin emitted on confirmation. Defaults to `"agent"`. */
  readonly origin?: Origin;
  /** Deterministic command/request ID generator (defaults to `proposal-<id>-apply` / `-undo`). */
  readonly createCommandId?: (kind: "apply" | "undo") => string;
  /** Fired ONLY when the user explicitly confirms applying the proposal (never auto-called). */
  readonly onApply?: (publish: Publish, proposal: AgentProposal) => void;
  /** Fired when the user explicitly rejects the proposal (zero mutations). */
  readonly onReject?: (proposal: AgentProposal) => void;
  /** Fired when the user requests undo after accepting the proposal. */
  readonly onUndo?: (request: Request, proposal: AgentProposal) => void;
  /** Fired whenever ghost visibility toggles (`true` / `false`) to sync with `GhostViewportOverlay`. */
  readonly onGhostVisibilityChange?: (visible: boolean) => void;
  /** Fired when the user hovers/selects a diff instance row to highlight it in the 3D ghost overlay. */
  readonly onHighlightInstance?: (instanceId: string | null) => void;
  /** Fired when the user clicks a `ValueBadge` to inspect its provenance source. */
  readonly onInspectBadge?: (row: NumericDeltaRow) => void;
  /** Show extended CoM X/Y coordinates alongside CoM Z height and shift. Defaults to `false`. */
  readonly showFullComCoordinates?: boolean;
}

function formatInstanceDiffSummary(item: GhostInstanceDiff): string {
  const parts: string[] = [];
  if (item.kind === "added") {
    parts.push(`${item.partName} 추가`);
  } else if (item.kind === "removed") {
    parts.push(`${item.partName} 삭제`);
  } else {
    if (item.poseChanged) {
      if (item.translationDeltaM > 1e-4) {
        parts.push(`이동 ${item.translationDeltaM.toFixed(3)} m`);
      }
      if (item.rotationDeltaRad > 1e-4) {
        const deg = (item.rotationDeltaRad * 180) / Math.PI;
        parts.push(`회전 ${deg.toFixed(1)}°`);
      }
    }
    if (item.materialChange) {
      parts.push(
        `재질 ${item.materialChange.beforeMaterialId ?? "없음"} → ${item.materialChange.afterMaterialId ?? "없음"}`,
      );
    }
    if (item.partChange) {
      parts.push(`부품 ${item.partChange.beforePartId} → ${item.partChange.afterPartId}`);
    }
    if (item.parameterChanges.length > 0) {
      const names = item.parameterChanges.map((p) => p.name).join(", ");
      parts.push(`매개변수 ${names}`);
    }
  }
  return parts.join(" · ");
}

export function ProposalGhostCard({
  proposal,
  state: controlledState,
  initialGhostVisible = true,
  origin = "agent",
  createCommandId,
  onApply,
  onReject,
  onUndo,
  onGhostVisibilityChange,
  onHighlightInstance,
  onInspectBadge,
  showFullComCoordinates = false,
}: ProposalGhostCardProps): ReactElement {
  const [internalState, dispatch] = useReducer(
    proposalReviewReducer,
    { proposal, initialGhostVisible },
    (arg) => createProposalReviewState(arg.proposal, { initialGhostVisible: arg.initialGhostVisible }),
  );

  const state = controlledState ?? internalState;
  const { diff } = state;

  const lastEmittedPublishRef = useRef<Publish | null>(null);
  const lastEmittedUndoRef = useRef<Request | null>(null);
  const lastStatusRef = useRef<ProposalReviewStatus>(state.status);
  const lastGhostVisibleRef = useRef<boolean>(state.ghostVisible);

  useEffect(() => {
    if (state.emittedPublish && state.emittedPublish !== lastEmittedPublishRef.current) {
      lastEmittedPublishRef.current = state.emittedPublish;
      onApply?.(state.emittedPublish, state.proposal);
    }
  }, [onApply, state.emittedPublish, state.proposal]);

  useEffect(() => {
    if (state.emittedUndo && state.emittedUndo !== lastEmittedUndoRef.current) {
      lastEmittedUndoRef.current = state.emittedUndo;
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
    if (state.ghostVisible !== lastGhostVisibleRef.current) {
      lastGhostVisibleRef.current = state.ghostVisible;
      onGhostVisibilityChange?.(state.ghostVisible);
    }
  }, [onGhostVisibilityChange, state.ghostVisible]);

  const handleToggleGhost = useCallback((): void => {
    dispatch({ type: "toggle_ghost" });
  }, []);

  const handleHighlight = useCallback(
    (instanceId: string | null): void => {
      dispatch({ type: "highlight_instance", instanceId });
      onHighlightInstance?.(instanceId);
    },
    [onHighlightInstance],
  );

  const handleConfirmApply = useCallback(
    (forceConfirmRemovals = false): void => {
      const commandId = createCommandId
        ? createCommandId("apply")
        : `proposal-${state.proposal.id}-apply`;
      dispatch({
        type: "confirm_apply",
        commandId,
        origin,
        forceConfirmRemovals,
      });
    },
    [createCommandId, origin, state.proposal.id],
  );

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

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLElement>): void => {
      if (e.key === "Escape" && state.ghostVisible) {
        e.preventDefault();
        dispatch({ type: "toggle_ghost", visible: false });
      }
    },
    [state.ghostVisible],
  );

  const applyGate = canConfirmProposalApply(state);
  const confirmedOocSet = new Set(state.confirmedOutOfCatalogIds);
  const needsRemovalWarning =
    diff.hasRemovals && (state.status === "proposed" || state.status === "previewing");

  const visibleDeltas = diff.numericDeltas.filter((row) => {
    if (!showFullComCoordinates && (row.id === "com_x" || row.id === "com_y")) {
      return false;
    }
    return true;
  });

  const statusPillLabel = needsRemovalWarning && !state.removalsConfirmed
    ? "삭제 확인 필요"
    : STATUS_LABELS[state.status];

  const cardClass = [
    "kin-proposal-card",
    `kin-proposal-card--${state.status}`,
    needsRemovalWarning && !state.removalsConfirmed ? "kin-proposal-card--removal-warn" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const isPending = state.status === "proposed" || state.status === "previewing";

  return (
    <article
      className={cardClass}
      role="region"
      aria-label={`변경안 카드: ${state.proposal.title}`}
      data-proposal-card={state.proposal.id}
      data-proposal-status={state.status}
      data-ghost-visible={state.ghostVisible ? "true" : "false"}
      data-has-removals={diff.hasRemovals ? "true" : "false"}
      tabIndex={-1}
      onKeyDown={handleKeyDown}
    >
      {/* Header: title + status pill */}
      <header className="kin-proposal-card__header">
        <div className="kin-proposal-card__title-wrap">
          <h3 className="kin-proposal-card__title">{state.proposal.title}</h3>
          <span className="kin-proposal-card__rev kin-proposal__mono">
            기준 개정 {diff.baseRevision}
          </span>
        </div>
        <span
          className={[
            "kin-proposal-pill",
            `kin-proposal-pill--${state.status}`,
            needsRemovalWarning && !state.removalsConfirmed ? "kin-proposal-pill--danger" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-proposal-status-pill="1"
        >
          {statusPillLabel}
        </span>
      </header>

      {/* Honesty notice while ghost preview is active (D1, D7) */}
      {isPending && state.ghostVisible && (
        <div
          className="kin-proposal-banner kin-proposal-banner--preview"
          role="status"
          data-proposal-preview-note="1"
        >
          <InfoIcon />
          <span>{GHOST_PREVIEW_HONESTY_NOTE}</span>
        </div>
      )}

      {/* Agent explanation with mandatory non-verdict label (V1, G-03a) */}
      {state.proposal.explanation && (
        <div
          className="kin-proposal-explanation"
          data-proposal-explanation="1"
          data-is-verdict="false"
        >
          {state.proposal.explanation.text && (
            <p className="kin-proposal-explanation__text">{state.proposal.explanation.text}</p>
          )}
          {state.proposal.explanation.notice && (
            <p className="kin-proposal-explanation__notice" data-verdict-notice="1">
              {state.proposal.explanation.notice || PROPOSAL_VERDICT_NOTICE}
            </p>
          )}
          <span className="kin-proposal-explanation__label" data-explanation-label="1">
            {state.proposal.explanation.label || PROPOSAL_EXPLANATION_LABEL}
          </span>
        </div>
      )}

      {/* Removal confirmation notice */}
      {needsRemovalWarning && (
        <div
          className="kin-proposal-banner kin-proposal-banner--danger"
          role="alert"
          data-proposal-removal-alert="1"
        >
          <WarningIcon />
          <div className="kin-proposal-banner__body">
            <span>
              이 변경안은 부품 {diff.removed.length}개를 삭제합니다:{" "}
              <strong className="kin-proposal__mono">
                {diff.removed.map((r) => r.id).join(", ")}
              </strong>
              . 삭제는 확인한 뒤에만 적용합니다.
            </span>
            <label className="kin-proposal-check">
              <input
                type="checkbox"
                data-proposal-ctl="confirm-removals"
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

      {/* Out-of-catalog findings confirmation (G-04, V5) */}
      {isPending && diff.outOfCatalog.length > 0 && (
        <section
          className="kin-proposal-ooc"
          aria-label="카탈로그 밖 수치 확인"
          data-proposal-ooc="1"
        >
          <div className="kin-proposal-section__head">
            <span className="kin-proposal-section__title">
              카탈로그 밖 항목 확인 ({diff.outOfCatalog.length}건)
            </span>
            <ValueBadge kind="declared" modifier="카탈로그 밖" aria-label="카탈로그 밖 사용자 선언 배지" />
          </div>
          <ul className="kin-proposal-ooc__list">
            {diff.outOfCatalog.map((finding) => {
              const checked = confirmedOocSet.has(finding.id);
              return (
                <li key={finding.id} className="kin-proposal-ooc__item" data-ooc-id={finding.id}>
                  <label className="kin-proposal-check">
                    <input
                      type="checkbox"
                      data-proposal-ooc-check={finding.id}
                      checked={checked}
                      onChange={(e) =>
                        dispatch({
                          type: "toggle_ooc_confirmed",
                          findingId: finding.id,
                          confirmed: e.target.checked,
                        })
                      }
                    />
                    <span className="kin-proposal-ooc__msg">
                      <strong className="kin-proposal__mono">{finding.instance}</strong> ·{" "}
                      {finding.label}: {finding.message}
                    </span>
                  </label>
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Numeric delta table (mass, CoM, part count, joints, commands) with units & ValueBadges */}
      <section
        className="kin-proposal-section"
        aria-label="수치 변화표"
        data-proposal-deltas="1"
      >
        <div className="kin-proposal-section__head">
          <span className="kin-proposal-section__title">수치 변화</span>
          <span className="kin-proposal-section__meta">이전 → 이후 · 단위 · 출처 배지</span>
        </div>

        <table className="kin-proposal-table">
          <thead>
            <tr>
              <th scope="col">항목</th>
              <th scope="col">이전 → 이후</th>
              <th scope="col">변화</th>
              <th scope="col">출처</th>
            </tr>
          </thead>
          <tbody>
            {visibleDeltas.map((row) => (
              <tr
                key={row.id}
                data-delta-row={row.id}
                data-delta-changed={row.changed ? "true" : "false"}
                className={row.changed ? "kin-proposal-table__row--changed" : ""}
              >
                <th scope="row" className="kin-proposal-table__label">
                  {row.label}
                </th>
                <td className="kin-proposal-table__val kin-proposal__mono">
                  {row.beforeValue !== null ? (
                    <>
                      <span className="kin-proposal-table__before">{row.beforeFormatted}</span>
                      <span className="kin-proposal-table__arrow" aria-hidden="true">
                        {" → "}
                      </span>
                      <span className="kin-proposal-table__after">{row.afterFormatted}</span>
                      <span className="kin-proposal-table__unit"> {row.unit}</span>
                    </>
                  ) : (
                    <>
                      <span className="kin-proposal-table__after">{row.afterFormatted}</span>
                      <span className="kin-proposal-table__unit"> {row.unit}</span>
                    </>
                  )}
                </td>
                <td className="kin-proposal-table__delta kin-proposal__mono">
                  {row.deltaValue !== null ? `${row.deltaFormatted} ${row.unit}` : "–"}
                </td>
                <td className="kin-proposal-table__badge">
                  <ValueBadge
                    kind={row.badge}
                    modifier={row.badgeModifier}
                    title={row.sourceNote}
                    aria-label={`${row.label} 출처 배지`}
                    onClick={onInspectBadge ? () => onInspectBadge(row) : undefined}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      {/* Instance diff list (added / moved / modified / removed) */}
      <section
        className="kin-proposal-section"
        aria-label="부품 변경 목록"
        data-proposal-instances="1"
      >
        <div className="kin-proposal-section__head">
          <span className="kin-proposal-section__title">부품 변경</span>
          <span className="kin-proposal-section__meta kin-proposal__mono" data-instance-counts="1">
            추가 {diff.added.length} · 이동 {diff.moved.length} · 변경 {diff.modified.length} · 삭제{" "}
            {diff.removed.length}
          </span>
        </div>

        {diff.allChanges.length === 0 ? (
          <div className="kin-proposal-empty" data-proposal-no-instance-diff="1">
            인스턴스 형상·위치 변화가 없습니다.
          </div>
        ) : (
          <ul className="kin-proposal-diff-list">
            {diff.allChanges.map((item) => {
              const isHighlighted = state.highlightedInstanceId === item.id;
              return (
                <li
                  key={item.id}
                  data-diff-instance={item.id}
                  data-diff-kind={item.kind}
                  className={[
                    "kin-proposal-diff-item",
                    `kin-proposal-diff-item--${item.kind}`,
                    isHighlighted ? "kin-proposal-diff-item--highlighted" : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                >
                  <button
                    type="button"
                    className="kin-proposal-diff-item__btn"
                    onMouseEnter={() => handleHighlight(item.id)}
                    onMouseLeave={() => handleHighlight(null)}
                    onFocus={() => handleHighlight(item.id)}
                    onBlur={() => handleHighlight(null)}
                    onClick={() => handleHighlight(isHighlighted ? null : item.id)}
                  >
                    <span className="kin-proposal-diff-item__tag kin-proposal__mono">
                      {CHANGE_KIND_SYMBOLS[item.kind]} {CHANGE_KIND_LABELS[item.kind]}
                    </span>
                    <span className="kin-proposal-diff-item__id kin-proposal__mono">{item.id}</span>
                    <span className="kin-proposal-diff-item__summary">
                      {formatInstanceDiffSummary(item)}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>

      {/* Post-action status messages */}
      {state.status === "accepted" && (
        <div className="kin-proposal-status-note" data-proposal-accepted-note="1">
          설계에 적용 명령을 발행했습니다. 이전 판정은 무효가 됩니다.
        </div>
      )}
      {state.status === "rejected" && (
        <div className="kin-proposal-status-note" data-proposal-rejected-note="1">
          변경안을 거절했습니다. 설계는 바뀌지 않았습니다.
        </div>
      )}
      {state.status === "undone" && (
        <div className="kin-proposal-status-note" data-proposal-undone-note="1">
          수락을 되돌렸습니다. 설계는 수락하기 전과 같습니다.
        </div>
      )}

      {/* Action bar — [수락] is always secondary (never primary, design-system brief) */}
      <footer className="kin-proposal-card__actions">
        {isPending && (
          <>
            <button
              type="button"
              className="kin-proposal-btn kin-proposal-btn--secondary"
              data-proposal-ctl="toggle-ghost"
              aria-pressed={state.ghostVisible}
              onClick={handleToggleGhost}
            >
              {state.ghostVisible ? "미리보기 끝내기" : "미리보기"}
            </button>

            <button
              type="button"
              className={
                diff.hasRemovals
                  ? "kin-proposal-btn kin-proposal-btn--danger"
                  : "kin-proposal-btn kin-proposal-btn--secondary"
              }
              data-proposal-ctl="apply"
              disabled={!applyGate.allowed}
              title={applyGate.reason ?? "검증된 명령 묶음을 문서에 적용합니다"}
              onClick={() => handleConfirmApply(false)}
            >
              {diff.hasRemovals ? "삭제 포함 수락" : "수락"}
            </button>

            <button
              type="button"
              className="kin-proposal-btn kin-proposal-btn--ghost"
              data-proposal-ctl="reject"
              onClick={handleReject}
            >
              <CloseIcon />
              <span>거절</span>
            </button>
          </>
        )}

        {state.status === "accepted" && (
          <button
            type="button"
            className="kin-proposal-btn kin-proposal-btn--secondary"
            data-proposal-ctl="undo"
            onClick={handleUndo}
          >
            <RewindIcon />
            <span>되돌리기</span>
          </button>
        )}

        {(state.status === "rejected" || state.status === "undone") && (
          <button
            type="button"
            className="kin-proposal-btn kin-proposal-btn--ghost"
            data-proposal-ctl="reopen"
            onClick={handleReopen}
          >
            변경안 다시 열기
          </button>
        )}
      </footer>
    </article>
  );
}
