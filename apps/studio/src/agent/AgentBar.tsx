/**
 * SC-03 Agent Bar UI (`G-07`, issue #154).
 *
 * Implements the approved `design/briefs/sc-03.md` & `design/exports/sc-03/` UI contract:
 * - S1 idle bar: exactly 2 persistent controls (`마이크`, `입력창`), zero `primary` buttons.
 * - S2 text input + optional selection context chip (`선택: <part>`), `보내기` shown only when typing.
 * - S3 voice dictation trigger & transcript confirmation flow (`듣는 중` -> `받아쓰는 중` -> `인식문 확인`
 *   with `보내기`/`고치기`/`취소`), plus gentle permission-denied / unsupported fallback notices.
 * - S4 thinking state with `취소` (input stays usable for drafting).
 * - S5/S6/S7/S8/S9 proposal card handoff above the bar (max 40% viewport): one card expanded at a time,
 *   summary tabs (`←`/`→`), progressive disclosures (`명령 N개`, `검증기 상세`, `비용 내역`), V1 non-verdict
 *   explanation label, 3-row numeric delta summary with SI units + `ValueBadge`, `[미리보기]`/`[수락]`/`[부분 수락]`/`[거절]`,
 *   partial-accept checkbox selection with dependency closure & `"선택 N개 적용"`, settled one-line `되돌리기`,
 *   and prominent uncollapsed out-of-catalog disclosure (`카탈로그 밖 · 사용자 선언`).
 * - S10 validator retry (`retrying`, NOT `status.danger`) and exhausted failure (`status.danger` + error code copy + `다시 요청`).
 * - S11 budget 80% info indicator, budget exceeded limit banner (`status.warning`), and detail popover (`Esc` to close).
 * - S12 destructive delete confirmation `alertdialog` (lists target names, initial focus on `취소`, `삭제` uses `danger`).
 * - Keyboard accessibility: `/` (or configured focus shortcut) focuses the input, `Enter` submits,
 *   `Esc` closes modals/popovers/voice/partial-select/preview, `←`/`→` switches proposal tabs.
 * - Offline state: displays non-blocking offline notice and disables remote submission without discarding draft text.
 */

import type { Origin, Publish, Request } from "@kinetra/schemas";
import { ValueBadge, type ValueBadgeKind } from "@kinetra/ui";
import type { KeyboardEvent as ReactKeyboardEvent, ReactElement } from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  InfoIcon,
  MicIcon,
  RewindIcon,
  SpinnerIcon,
  WarningIcon,
} from "../icons.tsx";
import type { AgentProposal, NumericDeltaRow } from "../proposal/index.ts";
import type { ProposalAcceptPlan } from "../proposal-actions/index.ts";
import type { AgentSelectionContext } from "../viewport/selection.ts";
import {
  AGENT_BAR_EXPLANATION_LABEL,
  AgentBarController,
  budgetUsagePercent,
  countPendingProposals,
  formatSelectionChipLabel,
  isBudgetExceeded,
  isBudgetNearLimit,
  pickSummaryDeltaRows,
  type AgentBarState,
  type AgentBudgetSnapshot,
  type AgentRequestHandler,
  type CreateAgentBarStateOptions,
  type ProposalCardEntry,
} from "./controller.ts";

// ---------------------------------------------------------------------------
// Local Inline Icons (avoiding gravity/density literals in SVG attributes)
// ---------------------------------------------------------------------------

function IdleDotIcon(): ReactElement {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      stroke="var(--kin-color-text-tertiary)"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <circle cx="5" cy="5" r="3.5" />
    </svg>
  );
}

function CardStackIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 14 14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 2.5h10v7H2zM4.5 12h5" strokeDasharray="2 1.5" />
    </svg>
  );
}

function CheckIcon({ label }: { readonly label?: string }): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <path d="M2 6.5l2.5 2.5L10 3" />
    </svg>
  );
}

function StopSquareIcon(): ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">
      <rect x="2.5" y="2.5" width="7" height="7" rx="1" fill="currentColor" />
    </svg>
  );
}

function EyeIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.3"
      aria-hidden="true"
    >
      <path d="M1 6s2-3.5 5-3.5S11 6 11 6 9 9.5 6 9.5 1 6 1 6z" />
      <circle cx="6" cy="6" r="1.5" />
    </svg>
  );
}

function ErrorOctagonIcon({ label }: { readonly label?: string }): ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
    >
      <path d="M5.3 1.5h5.4l3.8 3.8v5.4l-3.8 3.8H5.3l-3.8-3.8V5.3zM5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4" />
    </svg>
  );
}

function TrashIcon(): ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      role="img"
      aria-label="파괴적 동작"
    >
      <path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.7 9h6.6l.7-9" />
    </svg>
  );
}

function PencilIcon(): ReactElement {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2 10l.6-2.6 5.6-5.6 2 2-5.6 5.6z" />
    </svg>
  );
}

function WaveformBarsIcon(): ReactElement {
  return (
    <svg width="28" height="16" viewBox="0 0 28 16" fill="currentColor" role="img" aria-label="입력 음량">
      <rect x="0" y="6" width="3" height="4" />
      <rect x="6" y="3" width="3" height="10" />
      <rect x="12" y="0" width="3" height="16" />
      <rect x="18" y="4" width="3" height="8" />
      <rect x="24" y="6" width="3" height="4" />
    </svg>
  );
}

// ---------------------------------------------------------------------------
// Props
// ---------------------------------------------------------------------------

export interface AgentBarProps {
  /** Optional externally owned controller (allows parent/engine adapters to drive state). */
  readonly controller?: AgentBarController;
  /** Initial state when running uncontrolled (ignored when `controller` is provided). */
  readonly initialState?: CreateAgentBarStateOptions;
  /** Live selection context synced from the 3D viewport (`B-05a`). */
  readonly selectionContext?: AgentSelectionContext | null;
  /** Live engine connectivity state (`true` = online, `false` = offline). */
  readonly engineOnline?: boolean;
  /** Live LLM budget snapshot (`G-01`). */
  readonly budget?: AgentBudgetSnapshot | null;
  /** Command origin emitted on accept. Defaults to `"agent"`. */
  readonly origin?: Origin;
  /** Keyboard shortcut that focuses the agent bar input when not typing. Defaults to `"/"`. Pass `null` to disable. */
  readonly focusShortcut?: string | null;
  /** Async handler invoked when a prompt is submitted (text or confirmed voice transcript). */
  readonly onSubmitRequest?: AgentRequestHandler;
  /** Fired when the user triggers voice dictation (start / stop / cancel). */
  readonly onVoiceTrigger?: (event: "start" | "stop" | "cancel") => void;
  /** Fired when the user clicks the selection context chip to clear viewport selection. */
  readonly onClearSelection?: () => void;
  /** Fired ONLY when the user explicitly accepts or partially accepts a proposal (never auto-called). */
  readonly onAcceptProposal?: (
    publish: Publish,
    plan: ProposalAcceptPlan,
    proposal: AgentProposal,
  ) => void;
  /** Fired when the user explicitly rejects a proposal (zero mutations). */
  readonly onRejectProposal?: (proposal: AgentProposal) => void;
  /** Fired when the user clicks undo on an accepted proposal. */
  readonly onUndoProposal?: (request: Request, proposal: AgentProposal) => void;
  /** Fired whenever ghost preview toggles on/off for a proposal card. */
  readonly onPreviewChange?: (proposal: AgentProposal, active: boolean) => void;
  /** Fired when the user clicks a `ValueBadge` to inspect provenance evidence. */
  readonly onInspectBadge?: (info: { readonly label: string; readonly kind: ValueBadgeKind; readonly modifier?: string }) => void;
  /** Fired when the user clicks `다시 연결` while offline. */
  readonly onReconnect?: () => void;
  /** Optional custom clipboard copy implementation for error codes. */
  readonly onCopyErrorCode?: (code: string) => void;
}

// ---------------------------------------------------------------------------
// Numeric Delta Row Renderer
// ---------------------------------------------------------------------------

function DeltaSummaryRow({
  row,
  onInspectBadge,
}: {
  readonly row: NumericDeltaRow;
  readonly onInspectBadge?: AgentBarProps["onInspectBadge"];
}): ReactElement {
  return (
    <div className="kin-agent-delta-row" data-delta-id={row.id}>
      <span className="kin-agent-delta-row__label">{row.label}</span>
      <span className="kin-agent-sr">지금</span>
      <span className="kin-agent-delta-row__before">
        {row.beforeFormatted} {row.unit}
      </span>
      <ValueBadge
        kind={row.badge}
        modifier={row.badgeModifier}
        aria-haspopup="dialog"
        aria-label={`값 배지 ${row.label} 이전. 누르면 근거를 엽니다`}
        onClick={() =>
          onInspectBadge?.({ label: `${row.label} 이전`, kind: row.badge, modifier: row.badgeModifier })
        }
      />
      <span aria-hidden="true" className="kin-agent-delta-row__arrow">
        →
      </span>
      <span className="kin-agent-sr">바뀐 뒤</span>
      <span className="kin-agent-delta-row__after">
        {row.afterFormatted} <span className="kin-agent-delta-row__unit">{row.unit}</span>
      </span>
      <ValueBadge
        kind={row.badge}
        modifier={row.badgeModifier}
        aria-haspopup="dialog"
        aria-label={`값 배지 ${row.label} 이후. 누르면 근거를 엽니다`}
        onClick={() =>
          onInspectBadge?.({ label: `${row.label} 이후`, kind: row.badge, modifier: row.badgeModifier })
        }
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// AgentBar Component
// ---------------------------------------------------------------------------

export function AgentBar({
  controller: externalController,
  initialState,
  selectionContext,
  engineOnline,
  budget,
  origin = "agent",
  focusShortcut = "/",
  onSubmitRequest,
  onVoiceTrigger,
  onClearSelection,
  onAcceptProposal,
  onRejectProposal,
  onUndoProposal,
  onPreviewChange,
  onInspectBadge,
  onReconnect,
  onCopyErrorCode,
}: AgentBarProps): ReactElement {
  const uid = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const cancelDeleteBtnRef = useRef<HTMLButtonElement>(null);
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);

  // Keep latest callbacks in refs so the internal controller stays stable across renders
  const callbacksRef = useRef({
    onSubmitRequest,
    onAcceptProposal,
    onRejectProposal,
    onUndoProposal,
    onPreviewChange,
  });
  callbacksRef.current = {
    onSubmitRequest,
    onAcceptProposal,
    onRejectProposal,
    onUndoProposal,
    onPreviewChange,
  };

  const internalControllerRef = useRef<AgentBarController | null>(null);
  if (!externalController && !internalControllerRef.current) {
    internalControllerRef.current = new AgentBarController({
      initialState: {
        ...initialState,
        selectionContext: selectionContext !== undefined ? selectionContext : initialState?.selectionContext,
        engineOnline: engineOnline !== undefined ? engineOnline : initialState?.engineOnline,
        budget: budget !== undefined ? budget : initialState?.budget,
      },
      onSubmitRequest: (submission, cbs) => {
        if (callbacksRef.current.onSubmitRequest) {
          return callbacksRef.current.onSubmitRequest(submission, cbs);
        }
        return {
          status: "declined",
          explanationText: "연결된 에이전트 요청 처리기가 없습니다.",
        };
      },
      onPublish: (publish, plan, proposal) =>
        callbacksRef.current.onAcceptProposal?.(publish, plan, proposal),
      onReject: (proposal) => callbacksRef.current.onRejectProposal?.(proposal),
      onUndo: (request, proposal) => callbacksRef.current.onUndoProposal?.(request, proposal),
      onPreviewChange: (proposal, active) =>
        callbacksRef.current.onPreviewChange?.(proposal, active),
    });
  }

  const ctrl = externalController ?? internalControllerRef.current!;
  const [state, setState] = useState<AgentBarState>(() => ctrl.getState());

  useEffect(() => {
    setState(ctrl.getState());
    return ctrl.subscribe(setState);
  }, [ctrl]);

  // Sync controlled props when explicitly passed
  useEffect(() => {
    if (selectionContext !== undefined) {
      ctrl.dispatch({ type: "set_selection_context", context: selectionContext });
    }
  }, [ctrl, selectionContext]);

  useEffect(() => {
    if (engineOnline !== undefined) {
      ctrl.dispatch({ type: "set_engine_online", online: engineOnline });
    }
  }, [ctrl, engineOnline]);

  useEffect(() => {
    if (budget !== undefined) {
      ctrl.dispatch({ type: "set_budget", budget });
    }
  }, [ctrl, budget]);

  // Move focus to `취소` when destructive delete modal opens (SC-03 S12 safety rule)
  useEffect(() => {
    if (state.deleteModal) {
      cancelDeleteBtnRef.current?.focus();
    }
  }, [state.deleteModal]);

  // Global keyboard shortcuts: `/` focuses input (when not already in an editable field), `Esc` closes transient UI
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        const cur = ctrl.getState();
        const active = cur.proposals[cur.activeProposalIndex];
        const hasEscapable =
          cur.deleteModal !== null ||
          cur.budgetPopoverOpen ||
          cur.voice.status === "listening" ||
          cur.voice.status === "transcribing" ||
          cur.voice.status === "confirm" ||
          Boolean(active?.partialSelectMode) ||
          Boolean(active?.previewActive);
        if (hasEscapable) {
          e.preventDefault();
          if (
            cur.voice.status === "listening" ||
            cur.voice.status === "transcribing" ||
            cur.voice.status === "confirm"
          ) {
            onVoiceTrigger?.("cancel");
          }
          ctrl.dispatch({ type: "handle_escape" });
        }
        return;
      }

      if (
        focusShortcut &&
        e.key === focusShortcut &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey
      ) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable) {
          return;
        }
        if (ctrl.getState().deleteModal) return;
        e.preventDefault();
        inputRef.current?.focus();
      }
    };

    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [ctrl, focusShortcut, onVoiceTrigger]);

  const handleInputKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLInputElement>): void => {
      if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
        if (state.inputText.trim().length > 0) {
          e.preventDefault();
          ctrl.dispatch({ type: "submit_prompt", inputMode: "text" });
        }
      }
    },
    [ctrl, state.inputText],
  );

  const handleMicClick = useCallback((): void => {
    const voiceStatus = state.voice.status;
    if (
      voiceStatus === "transcribing" ||
      voiceStatus === "permission_denied" ||
      voiceStatus === "unsupported"
    ) {
      return;
    }
    if (voiceStatus === "listening") {
      onVoiceTrigger?.("stop");
      ctrl.dispatch({ type: "voice_set_transcribing" });
    } else {
      onVoiceTrigger?.("start");
      ctrl.dispatch({ type: "voice_start_listening" });
    }
  }, [ctrl, onVoiceTrigger, state.voice.status]);

  const handleClearSelection = useCallback((): void => {
    ctrl.dispatch({ type: "clear_selection_context" });
    onClearSelection?.();
  }, [ctrl, onClearSelection]);

  const handleCopyError = useCallback(
    (code: string): void => {
      if (onCopyErrorCode) {
        onCopyErrorCode(code);
      } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        void navigator.clipboard.writeText(code);
      }
      ctrl.dispatch({ type: "mark_error_code_copied", code });
    },
    [ctrl, onCopyErrorCode],
  );

  const handleTabKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
      const count = state.proposals.length;
      if (count <= 1) return;
      let nextIndex: number | null = null;
      if (e.key === "ArrowRight") {
        nextIndex = (index + 1) % count;
      } else if (e.key === "ArrowLeft") {
        nextIndex = (index - 1 + count) % count;
      } else if (e.key === "Home") {
        nextIndex = 0;
      } else if (e.key === "End") {
        nextIndex = count - 1;
      }
      if (nextIndex !== null) {
        e.preventDefault();
        ctrl.dispatch({ type: "select_proposal_tab", index: nextIndex });
        tabRefs.current[nextIndex]?.focus();
      }
    },
    [ctrl, state.proposals.length],
  );

  const activeProposal: ProposalCardEntry | null =
    state.proposals.length > 0 ? (state.proposals[state.activeProposalIndex] ?? null) : null;

  const summaryRows = useMemo(
    () => (activeProposal ? pickSummaryDeltaRows(activeProposal.diff) : []),
    [activeProposal],
  );

  const pendingCount = useMemo(() => countPendingProposals(state.proposals), [state.proposals]);
  const selectionChipText = useMemo(
    () => formatSelectionChipLabel(state.selectionContext),
    [state.selectionContext],
  );
  const hasDraftText = state.inputText.trim().length > 0;
  const budgetExceeded = isBudgetExceeded(state.budget);
  const budgetNearLimit = isBudgetNearLimit(state.budget);
  const budgetPct = budgetUsagePercent(state.budget);

  const hintId = `${uid}-hint`;
  const voiceWhyId = `${uid}-voice-why`;
  const budgetPopId = `${uid}-budget-pop`;
  const partialEmptyHintId = `${uid}-partial-empty`;
  const deleteTitleId = `${uid}-delete-title`;
  const deleteDescId = `${uid}-delete-desc`;

  const inputAriaLabel = selectionChipText
    ? `에이전트에게 요청하기. 선택한 부품: ${selectionChipText.replace(/^선택:\s*/, "")}`
    : "에이전트에게 요청하기";

  const showVoiceUnavailable =
    state.voice.status === "permission_denied" || state.voice.status === "unsupported";

  const isBusy = state.phase === "thinking" || state.phase === "retrying";

  return (
    <div className="kin-agent-bar-root" data-agent-phase={state.phase}>
      {/* Screen-reader live announcement channel */}
      <div className="kin-agent-sr" role="status" aria-live="polite">
        {state.liveAnnouncement}
      </div>

      {/* ---- Offline Notice (never discards user input) ---- */}
      {!state.engineOnline && (
        <div className="kin-agent-notice-tray" role="region" aria-label="오프라인 안내">
          <div className="kin-agent-offline-banner" role="status">
            <span className="kin-agent-budget-banner__icon">
              <WarningIcon />
            </span>
            <strong>엔진 연결 끊김</strong>
            <span className="kin-agent-muted">
              · 엔진에 연결되어야 에이전트 요청을 보낼 수 있습니다. 작성한 글과 기존 설계는 그대로 남습니다.
            </span>
            {onReconnect && (
              <button
                type="button"
                data-ctl="다시 연결"
                className="kin-agent-btn kin-agent-btn--secondary"
                onClick={onReconnect}
              >
                다시 연결
              </button>
            )}
          </div>
        </div>
      )}

      {/* ---- Validator Retrying Banner (S10a — NOT an error / never uses status.danger) ---- */}
      {state.phase === "retrying" && state.currentRetry && (
        <div className="kin-agent-notice-tray" role="region" aria-label="검증기 재시도 안내">
          <div className="kin-agent-retry-banner" role="status">
            <strong>거부 이유</strong>
            <span>{state.currentRetry.message}</span>
            {state.currentRetry.metric && (
              <>
                <span className="kin-agent-muted">· {state.currentRetry.metric.label}</span>
                <span className="kin-agent-mono">
                  {state.currentRetry.metric.valueFormatted}{" "}
                  <span className="kin-agent-muted">{state.currentRetry.metric.unit}</span>
                </span>
                <ValueBadge
                  kind={state.currentRetry.metric.badge}
                  aria-haspopup="dialog"
                  aria-label={`값 배지 ${state.currentRetry.metric.label}. 누르면 근거를 엽니다`}
                  onClick={() =>
                    onInspectBadge?.({
                      label: state.currentRetry!.metric!.label,
                      kind: state.currentRetry!.metric!.badge,
                    })
                  }
                />
              </>
            )}
            <span className="kin-agent-muted">
              · 에이전트가 고쳐서 다시 만드는 중입니다. 오류가 아닙니다
            </span>
          </div>
        </div>
      )}

      {/* ---- Terminal Failure Card (S10b — status.danger icon, error code copy, retry) ---- */}
      {state.phase === "failed" && state.failure && (
        <div className="kin-agent-notice-tray" role="region" aria-label="에이전트 실패 안내">
          <div className="kin-agent-failure-card" role="alert">
            <div className="kin-agent-failure-card__head">
              <span className="kin-agent-failure-card__icon">
                <ErrorOctagonIcon label="시스템 오류" />
              </span>
              <span className="kin-agent-failure-card__title">{state.failure.title}</span>
              <span className="kin-agent-muted">
                · {state.failure.summary}
                {state.failure.lastRefusalReason
                  ? ` 마지막 거부 이유: ${state.failure.lastRefusalReason}.`
                  : ""}{" "}
                설계는 바뀌지 않았습니다
              </span>
            </div>
            <div className="kin-agent-failure-card__meta">
              <span className="kin-agent-muted">오류 코드</span>
              <span className="kin-agent-mono" data-error-code={state.failure.errorCode}>
                {state.failure.errorCode}
              </span>
              <button
                type="button"
                data-ctl="복사"
                aria-label="오류 코드 복사"
                className="kin-agent-btn kin-agent-btn--link"
                onClick={() => handleCopyError(state.failure!.errorCode)}
              >
                {state.lastCopiedErrorCode === state.failure.errorCode ? "복사됨" : "복사"}
              </button>
              <button
                type="button"
                data-ctl="다시 요청"
                title="같은 요청을 다시 보냅니다"
                className="kin-agent-btn kin-agent-btn--secondary"
                onClick={() =>
                  ctrl.dispatch({
                    type: "submit_prompt",
                    inputMode: "text",
                    textOverride: state.failure!.requestText,
                  })
                }
              >
                다시 요청
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ---- Budget Exceeded Banner (S11b — limit reached, status.warning, never faked) ---- */}
      {state.phase === "budget_exceeded" && state.budget && (
        <div className="kin-agent-notice-tray" role="region" aria-label="예산 한도 도달">
          <div className="kin-agent-budget-banner" role="status">
            <span className="kin-agent-budget-banner__icon">
              <WarningIcon />
            </span>
            <strong>예산 초과로 요청을 거절했습니다</strong>
            <span className="kin-agent-muted">
              · 이 요청은 처리하지 않았고 설계는 바뀌지 않았습니다 · 한도
            </span>
            <span className="kin-agent-mono">
              {state.budget.limit.toLocaleString("en-US")}{" "}
              <span className="kin-agent-muted">{state.budget.unit}</span>
            </span>
            <ValueBadge
              kind={state.budget.limitBadge}
              aria-haspopup="dialog"
              aria-label="값 배지 예산 한도. 누르면 근거를 엽니다"
              onClick={() =>
                onInspectBadge?.({ label: "예산 한도", kind: state.budget!.limitBadge })
              }
            />
            <span className="kin-agent-preview-banner__spacer" />
            <button
              type="button"
              data-ctl="내역 보기"
              aria-haspopup="dialog"
              aria-expanded={state.budgetPopoverOpen}
              aria-controls={budgetPopId}
              className="kin-agent-btn kin-agent-btn--secondary"
              onClick={() => ctrl.dispatch({ type: "toggle_budget_popover" })}
            >
              내역 보기
            </button>
          </div>
        </div>
      )}

      {/* ---- Declined Response Card (G-03a declined — carries V1 non-verdict explanation label) ---- */}
      {state.phase === "declined" && state.declined && (
        <div className="kin-agent-notice-tray" role="region" aria-label="에이전트 응답 안내">
          <div className="kin-agent-declined-card" role="status">
            <p className="kin-agent-card__explanation">{state.declined.explanationText}</p>
            {state.declined.notice && (
              <span className="kin-agent-card__v1-label">{state.declined.notice}</span>
            )}
            <span className="kin-agent-card__v1-label" data-v1-label="1">
              {state.declined.explanationLabel}
            </span>
          </div>
        </div>
      )}

      {/* ---- Proposal Card Region (S5 / S6 / S7 / S8 / S9 — max 40% viewport, 1 card open at a time) ---- */}
      {state.proposals.length > 0 && activeProposal && state.phase === "proposals" && (
        <div
          role="region"
          aria-label="변경안 카드 영역"
          className="kin-agent-card-region"
        >
          <section
            aria-label="변경안"
            className={[
              "kin-agent-card",
              activeProposal.previewActive ? "kin-agent-card--previewing" : "",
              activeProposal.actionState.status !== "pending" ? "kin-agent-card--settled" : "",
            ]
              .filter(Boolean)
              .join(" ")}
          >
            {/* Summary Tabs (1 card expanded at a time) */}
            <div className="kin-agent-card__tabbar">
              <div
                role="tablist"
                aria-label={`변경안 ${state.proposals.length}건`}
                data-ctl="요약 탭"
                className="kin-agent-tabs"
              >
                {state.proposals.map((entry, idx) => {
                  const selected = idx === state.activeProposalIndex;
                  const status = entry.actionState.status;
                  const tabId = `${uid}-tab-${idx}`;
                  const panelId = `${uid}-panel-${idx}`;
                  return (
                    <button
                      key={entry.proposal.id}
                      ref={(el) => {
                        tabRefs.current[idx] = el;
                      }}
                      type="button"
                      role="tab"
                      id={tabId}
                      aria-selected={selected}
                      aria-controls={panelId}
                      tabIndex={selected ? 0 : -1}
                      className="kin-agent-tab"
                      onClick={() => ctrl.dispatch({ type: "select_proposal_tab", index: idx })}
                      onKeyDown={(e) => handleTabKeyDown(e, idx)}
                    >
                      <span className="kin-agent-tab__idx">{idx + 1}</span>
                      {entry.proposal.title}
                      {(status === "accepted_all" || status === "accepted_partial") && (
                        <CheckIcon label="수락됨" />
                      )}
                    </button>
                  );
                })}
              </div>

              {activeProposal.actionState.status === "pending" && (
                <span className="kin-agent-card__status-pill">
                  {activeProposal.partialSelectMode
                    ? "부분 선택 · 아직 적용 전"
                    : "제안됨 · 아직 적용 전"}
                </span>
              )}
            </div>

            {/* Active Tab Panel */}
            {activeProposal.actionState.status === "accepted_all" ||
            activeProposal.actionState.status === "accepted_partial" ? (
              <div
                role="tabpanel"
                id={`${uid}-panel-${state.activeProposalIndex}`}
                aria-labelledby={`${uid}-tab-${state.activeProposalIndex}`}
                className="kin-agent-card__settled-row"
              >
                <CheckIcon />
                <span role="status" className="kin-agent-card__settled-title">
                  수락됨 · 명령 {activeProposal.lastAppliedCommandCount}개 적용
                </span>
                <button
                  type="button"
                  data-ctl="되돌리기"
                  title="되돌리기 (Ctrl Z)"
                  aria-keyshortcuts="Control+Z"
                  className="kin-agent-btn kin-agent-btn--secondary"
                  onClick={() =>
                    ctrl.dispatch({ type: "undo_proposal", proposalId: activeProposal.proposal.id })
                  }
                >
                  <RewindIcon />
                  되돌리기
                </button>
              </div>
            ) : activeProposal.actionState.status === "rejected" ? (
              <div
                role="tabpanel"
                id={`${uid}-panel-${state.activeProposalIndex}`}
                aria-labelledby={`${uid}-tab-${state.activeProposalIndex}`}
                className="kin-agent-card__settled-row"
              >
                <CloseIcon />
                <span role="status" className="kin-agent-card__settled-title">
                  거절됨
                </span>
                <span className="kin-agent-card__settled-note">· 설계는 바뀌지 않았습니다</span>
              </div>
            ) : activeProposal.actionState.status === "undone" ? (
              <div
                role="tabpanel"
                id={`${uid}-panel-${state.activeProposalIndex}`}
                aria-labelledby={`${uid}-tab-${state.activeProposalIndex}`}
                className="kin-agent-card__settled-row"
              >
                <RewindIcon />
                <span role="status" className="kin-agent-card__settled-title">
                  되돌림
                </span>
                <span className="kin-agent-card__settled-note">
                  · 명령 {activeProposal.lastAppliedCommandCount}개를 되돌렸습니다. 설계는 수락하기 전과 같습니다
                </span>
                <button
                  type="button"
                  data-ctl="변경안 다시 열기"
                  className="kin-agent-btn kin-agent-btn--link"
                  onClick={() =>
                    ctrl.dispatch({
                      type: "reopen_undone_proposal",
                      proposalId: activeProposal.proposal.id,
                    })
                  }
                >
                  변경안 다시 열기
                </button>
              </div>
            ) : (
              <div
                role="tabpanel"
                id={`${uid}-panel-${state.activeProposalIndex}`}
                aria-labelledby={`${uid}-tab-${state.activeProposalIndex}`}
                className="kin-agent-card__body"
              >
                {/* Preview Active Banner (S6) */}
                {activeProposal.previewActive && (
                  <div role="status" className="kin-agent-preview-banner">
                    <EyeIcon />
                    <span className="kin-agent-preview-banner__lead">미리보기 중</span>
                    <span>
                      · 뷰포트에 고스트가 표시됩니다. 바뀐 뒤 수치는 엔진이 다시 계산했습니다
                    </span>
                    <span className="kin-agent-preview-banner__spacer" />
                    <span className="kin-agent-hint">
                      <kbd className="kin-agent-kbd">Esc</kbd>끄기
                    </span>
                  </div>
                )}

                {/* Summary Copy + V1 Non-Verdict Label + Progressive Disclosure Headers */}
                <div className="kin-agent-card__summary-row">
                  <div className="kin-agent-card__summary-copy">
                    <p className="kin-agent-card__explanation">
                      {activeProposal.proposal.explanation?.text ?? activeProposal.proposal.request}
                    </p>
                    <span className="kin-agent-card__v1-label" data-v1-label="1">
                      {activeProposal.proposal.explanation?.label ?? AGENT_BAR_EXPLANATION_LABEL}
                    </span>
                  </div>

                  <div className="kin-agent-card__disclosures">
                    <button
                      type="button"
                      data-ctl="접힌 머리: 명령"
                      aria-expanded={activeProposal.openDisclosure === "commands"}
                      className="kin-agent-disclosure-btn"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "toggle_disclosure",
                          proposalId: activeProposal.proposal.id,
                          section: "commands",
                        })
                      }
                    >
                      명령 {activeProposal.diff.commandCount}개
                      {activeProposal.openDisclosure === "commands" ? (
                        <ChevronDownIcon />
                      ) : (
                        <ChevronRightIcon />
                      )}
                    </button>

                    <button
                      type="button"
                      data-ctl="접힌 머리: 검증기"
                      aria-expanded={activeProposal.openDisclosure === "validator"}
                      className="kin-agent-disclosure-btn"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "toggle_disclosure",
                          proposalId: activeProposal.proposal.id,
                          section: "validator",
                        })
                      }
                    >
                      검증기 상세
                      {activeProposal.openDisclosure === "validator" ? (
                        <ChevronDownIcon />
                      ) : (
                        <ChevronRightIcon />
                      )}
                    </button>

                    <button
                      type="button"
                      data-ctl="접힌 머리: 비용"
                      aria-expanded={activeProposal.openDisclosure === "cost"}
                      className="kin-agent-disclosure-btn"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "toggle_disclosure",
                          proposalId: activeProposal.proposal.id,
                          section: "cost",
                        })
                      }
                    >
                      비용 내역
                      {activeProposal.openDisclosure === "cost" ? (
                        <ChevronDownIcon />
                      ) : (
                        <ChevronRightIcon />
                      )}
                    </button>
                  </div>
                </div>

                {/* Expanded Progressive Disclosure Panels (non-partial mode) */}
                {!activeProposal.partialSelectMode &&
                  activeProposal.openDisclosure === "commands" && (
                    <div className="kin-agent-disclosure-panel" data-disclosure="commands">
                      <ol className="kin-agent-disclosure-list">
                        {activeProposal.actionState.graph.items.map((item) => (
                          <li key={item.id}>{item.summary}</li>
                        ))}
                      </ol>
                    </div>
                  )}

                {activeProposal.openDisclosure === "validator" && (
                  <div className="kin-agent-disclosure-panel" data-disclosure="validator">
                    {activeProposal.validatorAttempts.length === 0 ? (
                      <span>첫 검증에서 모든 스키마·배치 규칙을 만족했습니다.</span>
                    ) : (
                      <ol className="kin-agent-disclosure-list">
                        {activeProposal.validatorAttempts.map((att) => (
                          <li key={`${att.attempt}-${att.code}`}>
                            시도 {att.attempt}/{att.maxAttempts} ({att.code}): {att.message}
                          </li>
                        ))}
                      </ol>
                    )}
                  </div>
                )}

                {activeProposal.openDisclosure === "cost" && (
                  <div className="kin-agent-disclosure-panel" data-disclosure="cost">
                    {state.budget ? (
                      <span>
                        세션 누적 {state.budget.used.toLocaleString("en-US")} /{" "}
                        {state.budget.limit.toLocaleString("en-US")} {state.budget.unit} (
                        {state.budget.requestCount}회 요청)
                        {state.budget.breakdownNote ? ` · ${state.budget.breakdownNote}` : ""}
                      </span>
                    ) : (
                      <span>이번 요청의 예산 기록이 없습니다.</span>
                    )}
                  </div>
                )}

                {/* Out-of-Catalog Prominent Row & Uncollapsed Notice (S9) */}
                {activeProposal.diff.outOfCatalog.length > 0 && (
                  <div role="note" className="kin-agent-ooc-note" data-ooc-notice="1">
                    <span className="kin-agent-ooc-note__icon">
                      <PencilIcon />
                    </span>
                    <ValueBadge
                      kind="declared"
                      modifier="카탈로그 밖"
                      aria-haspopup="dialog"
                      aria-label="값 배지 카탈로그 밖, 사용자 선언. 누르면 근거를 엽니다"
                      onClick={() =>
                        onInspectBadge?.({
                          label: "카탈로그 밖 제안",
                          kind: "declared",
                          modifier: "카탈로그 밖",
                        })
                      }
                    />
                    <span>
                      {activeProposal.diff.outOfCatalog.map((f) => f.message).join(" · ")} · 수락하면 이 값은 사용자가 선언한 값이 되고, 판정은 그 선언만큼만 맞습니다.
                    </span>
                  </div>
                )}

                {/* Body: either Partial Accept split view (S7) or 3-row Numeric Delta Summary (S5/S6/S9) */}
                {activeProposal.partialSelectMode ? (
                  <div className="kin-agent-partial-grid">
                    <fieldset className="kin-agent-partial-fieldset">
                      <legend className="kin-agent-partial-legend">
                        고르지 않은 명령은 설계에 넣지 않습니다
                      </legend>
                      <div className="kin-agent-partial-list">
                        {activeProposal.actionState.graph.items.map((item, idx) => {
                          const checked = activeProposal.actionState.selectedItemIds.includes(
                            item.id,
                          );
                          return (
                            <label key={item.id} className="kin-agent-partial-item">
                              <input
                                type="checkbox"
                                checked={checked}
                                data-ctl={`명령 ${idx + 1}`}
                                onChange={() =>
                                  ctrl.dispatch({
                                    type: "toggle_partial_item",
                                    proposalId: activeProposal.proposal.id,
                                    itemId: item.id,
                                  })
                                }
                              />
                              <span>{item.summary}</span>
                            </label>
                          );
                        })}
                      </div>
                    </fieldset>

                    <div
                      role="group"
                      aria-label="고른 명령만 적용했을 때 수치 변화"
                      aria-live="polite"
                      className="kin-agent-partial-preview"
                    >
                      <div className="kin-agent-partial-preview__head">
                        {activeProposal.actionState.selectedItemIds.length === 0
                          ? "고른 명령이 없어 지금 값이 그대로입니다"
                          : "고른 명령만 적용하면 · 엔진이 다시 계산한 값"}
                      </div>
                      {summaryRows.map((row) => (
                        <DeltaSummaryRow
                          key={row.id}
                          row={
                            activeProposal.actionState.selectedItemIds.length === 0
                              ? { ...row, afterFormatted: "바뀌지 않음", unit: row.unit }
                              : row
                          }
                          onInspectBadge={onInspectBadge}
                        />
                      ))}
                    </div>
                  </div>
                ) : (
                  <div role="group" aria-label="수치 변화" className="kin-agent-deltas">
                    {summaryRows.map((row) => (
                      <DeltaSummaryRow
                        key={row.id}
                        row={row}
                        onInspectBadge={onInspectBadge}
                      />
                    ))}
                  </div>
                )}

                {/* Card Actions: ZERO primary buttons (SC-03 §0.3) */}
                {activeProposal.partialSelectMode ? (
                  <div className="kin-agent-actions">
                    <button
                      type="button"
                      data-ctl="선택 적용"
                      disabled={activeProposal.actionState.selectedItemIds.length === 0}
                      aria-describedby={
                        activeProposal.actionState.selectedItemIds.length === 0
                          ? partialEmptyHintId
                          : undefined
                      }
                      className="kin-agent-btn kin-agent-btn--secondary"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "request_accept",
                          proposalId: activeProposal.proposal.id,
                          mode: "partial",
                          origin,
                        })
                      }
                    >
                      선택{" "}
                      <span className="kin-agent-mono">
                        {activeProposal.actionState.selectedItemIds.length}
                      </span>
                      개 적용
                    </button>
                    <button
                      type="button"
                      data-ctl="취소"
                      title="취소: 부분 선택을 닫고 카드로 돌아갑니다"
                      className="kin-agent-btn kin-agent-btn--ghost"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "exit_partial_select",
                          proposalId: activeProposal.proposal.id,
                        })
                      }
                    >
                      취소
                    </button>
                    {activeProposal.actionState.selectedItemIds.length === 0 && (
                      <span id={partialEmptyHintId} className="kin-agent-partial-empty-hint">
                        <InfoIcon />
                        적용할 명령을 고르세요
                      </span>
                    )}
                  </div>
                ) : (
                  <div className="kin-agent-actions">
                    <button
                      type="button"
                      data-ctl={activeProposal.previewActive ? "미리보기 끄기" : "미리보기"}
                      aria-pressed={activeProposal.previewActive}
                      title={activeProposal.previewActive ? "미리보기 끄기 (Esc)" : "뷰포트에 고스트 미리보기"}
                      aria-keyshortcuts={activeProposal.previewActive ? "Escape" : undefined}
                      className="kin-agent-btn kin-agent-btn--secondary"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "toggle_preview",
                          proposalId: activeProposal.proposal.id,
                        })
                      }
                    >
                      {activeProposal.previewActive ? "미리보기 끄기" : "미리보기"}
                    </button>
                    <button
                      type="button"
                      data-ctl="수락"
                      className="kin-agent-btn kin-agent-btn--secondary"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "request_accept",
                          proposalId: activeProposal.proposal.id,
                          mode: "all",
                          origin,
                        })
                      }
                    >
                      수락
                    </button>
                    <button
                      type="button"
                      data-ctl="부분 수락"
                      className="kin-agent-btn kin-agent-btn--ghost"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "enter_partial_select",
                          proposalId: activeProposal.proposal.id,
                        })
                      }
                    >
                      부분 수락
                    </button>
                    <button
                      type="button"
                      data-ctl="거절"
                      className="kin-agent-btn kin-agent-btn--ghost"
                      onClick={() =>
                        ctrl.dispatch({
                          type: "reject_proposal",
                          proposalId: activeProposal.proposal.id,
                        })
                      }
                    >
                      거절
                    </button>
                  </div>
                )}
              </div>
            )}
          </section>
        </div>
      )}

      {/* ---- Bottom 56 px Agent Bar ---- */}
      <div
        role="group"
        aria-label={state.voice.status === "confirm" ? "음성 인식문 확인" : "에이전트 바"}
        className="kin-agent-bar"
      >
        {/* ① Mic / Voice Dictation Trigger */}
        <button
          type="button"
          data-ctl="마이크"
          aria-label={
            state.voice.status === "listening"
              ? "듣기 멈춤"
              : state.voice.status === "transcribing"
                ? "음성 입력. 받아쓰는 동안 쓸 수 없습니다"
                : state.voice.status === "confirm"
                  ? "다시 말하기"
                  : state.voice.status === "permission_denied"
                    ? "음성 입력. 마이크 권한이 꺼져 있습니다"
                    : state.voice.status === "unsupported"
                      ? "음성 입력. 이 브라우저는 지원하지 않습니다"
                      : "음성 입력 시작"
          }
          aria-pressed={state.voice.status === "listening" ? true : undefined}
          aria-disabled={
            state.voice.status === "transcribing" || showVoiceUnavailable ? "true" : undefined
          }
          aria-describedby={showVoiceUnavailable ? voiceWhyId : undefined}
          title={
            state.voice.status === "listening"
              ? "듣기 멈춤"
              : state.voice.status === "confirm"
                ? "다시 말하기"
                : state.voice.status === "permission_denied"
                  ? "마이크 권한이 꺼져 있습니다"
                  : state.voice.status === "unsupported"
                    ? "이 브라우저는 음성 입력을 지원하지 않습니다"
                    : "음성 입력 시작"
          }
          className={[
            "kin-agent-mic-btn",
            state.voice.status === "listening" ? "kin-agent-mic-btn--listening" : "",
            state.voice.status === "transcribing" || state.voice.status === "permission_denied"
              ? "kin-agent-mic-btn--disabled"
              : "",
            state.voice.status === "unsupported" ? "kin-agent-mic-btn--unsupported" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          onClick={handleMicClick}
        >
          {state.voice.status === "listening" ? <StopSquareIcon /> : <MicIcon />}
        </button>

        {/* Optional Selection Context Chip (only when parts are selected, S2b) */}
        {selectionChipText &&
          state.voice.status !== "listening" &&
          state.voice.status !== "transcribing" && (
            <button
              type="button"
              data-ctl="문맥 칩"
              aria-label={`${selectionChipText}. 누르면 선택을 풉니다`}
              title="선택 풀기"
              className="kin-agent-context-chip"
              onClick={handleClearSelection}
            >
              {selectionChipText}
              <CloseIcon />
            </button>
          )}

        {/* ② Input Field OR Voice Listening / Transcribing / Confirm Flow (S1/S2/S3) */}
        {state.voice.status === "listening" ? (
          <>
            <div role="status" aria-live="polite" className="kin-agent-field kin-agent-field--listening">
              <WaveformBarsIcon />
              <span>듣는 중입니다. 말을 마치면 멈춤을 누르세요.</span>
            </div>
            <button
              type="button"
              data-ctl="취소"
              title="취소 (Esc)"
              aria-keyshortcuts="Escape"
              className="kin-agent-btn kin-agent-btn--ghost kin-agent-bar-action"
              onClick={() => {
                onVoiceTrigger?.("cancel");
                ctrl.dispatch({ type: "voice_cancel" });
              }}
            >
              취소
            </button>
          </>
        ) : state.voice.status === "transcribing" ? (
          <>
            <div role="status" aria-live="polite" aria-busy="true" className="kin-agent-field">
              <SpinnerIcon />
              <span className="kin-agent-muted">
                {state.voice.transcript || "음성을 글로 옮기는 중…"}
              </span>
              <span className="kin-agent-hint">받아쓰는 중</span>
            </div>
            <button
              type="button"
              data-ctl="취소"
              title="취소 (Esc)"
              aria-keyshortcuts="Escape"
              className="kin-agent-btn kin-agent-btn--ghost kin-agent-bar-action"
              onClick={() => {
                onVoiceTrigger?.("cancel");
                ctrl.dispatch({ type: "voice_cancel" });
              }}
            >
              취소
            </button>
          </>
        ) : state.voice.status === "confirm" ? (
          <>
            <div className="kin-agent-field">
              <label htmlFor={`${uid}-voice-text`} className="kin-agent-hint">
                인식문
              </label>
              <input
                id={`${uid}-voice-text`}
                data-ctl="인식문 입력"
                readOnly
                value={state.voice.transcript}
                className="kin-agent-input"
              />
            </div>
            <button
              type="button"
              data-ctl="보내기"
              title="보내기 (Enter)"
              aria-keyshortcuts="Enter"
              className="kin-agent-btn kin-agent-btn--secondary kin-agent-bar-action"
              onClick={() => ctrl.dispatch({ type: "submit_prompt", inputMode: "voice" })}
            >
              보내기
            </button>
            <button
              type="button"
              data-ctl="고치기"
              title="고치기: 인식문을 입력창으로 옮겨 글로 고칩니다"
              className="kin-agent-btn kin-agent-btn--ghost kin-agent-bar-action"
              onClick={() => {
                ctrl.dispatch({ type: "voice_edit_in_input" });
                queueMicrotask(() => inputRef.current?.focus());
              }}
            >
              고치기
            </button>
            <button
              type="button"
              data-ctl="취소"
              title="취소 (Esc)"
              aria-keyshortcuts="Escape"
              className="kin-agent-btn kin-agent-btn--ghost kin-agent-bar-action"
              onClick={() => {
                onVoiceTrigger?.("cancel");
                ctrl.dispatch({ type: "voice_cancel" });
              }}
            >
              취소
            </button>
          </>
        ) : (
          <>
            <div className="kin-agent-field">
              <input
                ref={inputRef}
                data-ctl="입력창"
                aria-label={inputAriaLabel}
                aria-describedby={showVoiceUnavailable ? voiceWhyId : !hasDraftText ? hintId : undefined}
                placeholder="에이전트에게 요청하기"
                value={state.inputText}
                className="kin-agent-input"
                onChange={(e) => ctrl.dispatch({ type: "set_input", value: e.target.value })}
                onKeyDown={handleInputKeyDown}
              />
              {!hasDraftText && (
                <span id={hintId} className="kin-agent-hint">
                  <kbd className="kin-agent-kbd">Enter</kbd>보내기
                </span>
              )}
            </div>

            {showVoiceUnavailable && (
              <span id={voiceWhyId} className="kin-agent-voice-notice">
                <InfoIcon />
                {state.voice.status === "permission_denied"
                  ? "마이크 권한이 꺼져 있습니다. 브라우저 설정에서 허용하거나 글로 입력하세요"
                  : "이 브라우저는 음성 입력을 지원하지 않습니다. 글로 입력하세요"}
              </span>
            )}

            {hasDraftText && (
              <button
                type="button"
                data-ctl="보내기"
                title="보내기 (Enter)"
                aria-keyshortcuts="Enter"
                aria-disabled={!state.engineOnline ? "true" : undefined}
                className="kin-agent-btn kin-agent-btn--secondary kin-agent-bar-action"
                onClick={() => ctrl.dispatch({ type: "submit_prompt", inputMode: "text" })}
              >
                보내기
              </button>
            )}
          </>
        )}

        {/* Right-edge Status Line + optional Budget 80% Button / Busy Cancel */}
        <div className="kin-agent-status-wrap">
          {budgetNearLimit && state.budget && (
            <button
              type="button"
              data-ctl="예산"
              aria-haspopup="dialog"
              aria-expanded={state.budgetPopoverOpen}
              aria-controls={budgetPopId}
              title="누르면 예산 내역을 엽니다"
              className="kin-agent-btn kin-agent-btn--ghost"
              onClick={() => ctrl.dispatch({ type: "toggle_budget_popover" })}
            >
              <InfoIcon />
              예산 <span className="kin-agent-mono">{budgetPct} %</span> 사용
            </button>
          )}

          {state.phase === "thinking" ? (
            <>
              <div role="status" aria-live="polite" aria-busy="true" className="kin-agent-status-line">
                <span className="kin-agent-sr">에이전트 상태:</span>
                <SpinnerIcon />
                생각 중
              </div>
              <button
                type="button"
                data-ctl="취소"
                aria-label="생각 중인 요청 취소"
                title="생각 중인 요청 취소. 설계는 바뀌지 않습니다"
                className="kin-agent-btn kin-agent-btn--link"
                onClick={() => ctrl.dispatch({ type: "cancel_active_request" })}
              >
                취소
              </button>
            </>
          ) : state.phase === "retrying" && state.currentRetry ? (
            <>
              <div role="status" aria-live="polite" aria-busy="true" className="kin-agent-status-line">
                <span className="kin-agent-sr">에이전트 상태:</span>
                <span className="kin-agent-status-line--warn">
                  <WarningIcon />
                </span>
                검증기 재시도{" "}
                <span className="kin-agent-mono">
                  {state.currentRetry.attempt} / {state.currentRetry.maxAttempts}
                </span>
                <span className="kin-agent-muted">회</span>
              </div>
              <button
                type="button"
                data-ctl="취소"
                aria-label="에이전트 요청 취소"
                title="에이전트 요청 취소. 설계는 바뀌지 않습니다"
                className="kin-agent-btn kin-agent-btn--link"
                onClick={() => ctrl.dispatch({ type: "cancel_active_request" })}
              >
                취소
              </button>
            </>
          ) : state.phase === "failed" ? (
            <div role="status" aria-live="polite" className="kin-agent-status-line">
              <span className="kin-agent-sr">에이전트 상태:</span>
              <span className="kin-agent-status-line--danger">
                <ErrorOctagonIcon />
              </span>
              실패
            </div>
          ) : !state.engineOnline ? (
            <div role="status" aria-live="polite" className="kin-agent-status-line">
              <span className="kin-agent-sr">에이전트 상태:</span>
              <span className="kin-agent-status-line--warn">
                <WarningIcon />
              </span>
              오프라인
            </div>
          ) : state.phase === "proposals" && pendingCount > 0 ? (
            <div role="status" aria-live="polite" className="kin-agent-status-line">
              <span className="kin-agent-sr">에이전트 상태:</span>
              <CardStackIcon />
              변경안 <span className="kin-agent-mono">{pendingCount}</span>
              <span className="kin-agent-muted">건</span>
            </div>
          ) : (
            <div role="status" aria-live="polite" className="kin-agent-status-line">
              <span className="kin-agent-sr">에이전트 상태:</span>
              <IdleDotIcon />
              {budgetExceeded ? "한도 도달" : isBusy ? "생각 중" : "대기"}
            </div>
          )}
        </div>
      </div>

      {/* ---- Budget Detail Popover (S11c — Esc to close) ---- */}
      {state.budgetPopoverOpen && state.budget && (
        <div
          id={budgetPopId}
          role="dialog"
          aria-label="LLM 예산 내역"
          data-transient="1"
          className="kin-agent-budget-popover"
        >
          <div className="kin-agent-budget-popover__head">
            <span className="kin-agent-budget-popover__title">LLM 예산 내역</span>
            <span className="kin-agent-hint">
              <kbd className="kin-agent-kbd">Esc</kbd>닫기
            </span>
          </div>
          <div className="kin-agent-budget-popover__grid">
            <span className="kin-agent-muted">이번 세션 사용</span>
            <span className="kin-agent-mono">
              {state.budget.used.toLocaleString("en-US")}{" "}
              <span className="kin-agent-muted">{state.budget.unit}</span>
            </span>

            <span className="kin-agent-muted">한도</span>
            <span className="kin-agent-status-line">
              <span className="kin-agent-mono">
                {state.budget.limit.toLocaleString("en-US")}{" "}
                <span className="kin-agent-muted">{state.budget.unit}</span>
              </span>
              <ValueBadge
                kind={state.budget.limitBadge}
                aria-haspopup="dialog"
                aria-label="값 배지 예산 한도. 누르면 출처를 엽니다"
                onClick={() =>
                  onInspectBadge?.({ label: "예산 한도", kind: state.budget!.limitBadge })
                }
              />
            </span>

            <span className="kin-agent-muted">요청 수</span>
            <span className="kin-agent-mono">
              {state.budget.requestCount} <span className="kin-agent-muted">회</span>
            </span>
          </div>
          <div className="kin-agent-budget-popover__divider" />
          <div className="kin-agent-muted">
            한도에 닿으면 새 요청을 보내지 않습니다. 이미 받은 변경안과 설계는 그대로 남습니다.
          </div>
        </div>
      )}

      {/* ---- Destructive Delete Confirmation Dialog (S12 — zero primary, initial focus on 취소) ---- */}
      {state.deleteModal && (
        <div className="kin-agent-scrim">
          <div
            role="alertdialog"
            aria-modal="true"
            aria-labelledby={deleteTitleId}
            aria-describedby={deleteDescId}
            className="kin-agent-delete-dialog"
          >
            <div className="kin-agent-delete-dialog__head">
              <span className="kin-agent-delete-dialog__icon">
                <TrashIcon />
              </span>
              <h2 id={deleteTitleId} className="kin-agent-delete-dialog__title">
                부품을 삭제할까요?
              </h2>
            </div>
            <div id={deleteDescId} className="kin-agent-delete-dialog__body">
              <p style={{ margin: 0 }}>
                수락하려는 변경안에 삭제 명령이 있습니다. 아래 부품을 설계에서 지웁니다.
              </p>
              <ul className="kin-agent-delete-dialog__targets">
                {state.deleteModal.targetNames.map((name, i) => (
                  <li key={`${state.deleteModal!.targetInstanceIds[i] ?? i}`}>{name}</li>
                ))}
              </ul>
              <p style={{ margin: 0 }}>삭제한 뒤에도 되돌리기로 되살릴 수 있습니다.</p>
            </div>
            <div className="kin-agent-delete-dialog__foot">
              <button
                type="button"
                data-ctl="삭제"
                className="kin-agent-btn kin-agent-btn--danger"
                onClick={() => ctrl.dispatch({ type: "confirm_delete_and_accept", origin })}
              >
                삭제
              </button>
              <button
                ref={cancelDeleteBtnRef}
                type="button"
                data-ctl="취소"
                title="취소 (Esc)"
                aria-keyshortcuts="Escape"
                className="kin-agent-btn kin-agent-btn--secondary"
                onClick={() => ctrl.dispatch({ type: "cancel_delete_modal" })}
              >
                취소
              </button>
              <span className="kin-agent-delete-dialog__hint">
                처음 포커스는 취소 · <kbd className="kin-agent-kbd">Esc</kbd> 취소
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
