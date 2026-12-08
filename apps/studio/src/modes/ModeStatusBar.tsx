import type { KeyboardEvent, ReactElement } from "react";
import { EvidenceLevel } from "@kinetra/ui";
import {
  L1_HONESTY_LABEL,
  MODE_HONESTY_COPY,
  type ModeTransitionState,
  type WorkbenchMode,
} from "./contract.ts";

/**
 * Self-contained top-bar Assemble ↔ Run mode switcher and L0/L1 evidence badge (`B-05d`).
 *
 * Designed for direct drop-in integration into `TopBar` / `StudioShell` without conflicting with
 * sibling PRs. Renders:
 * - Mode switcher tabs (`조립` / `실행`) with ARIA tablist keyboard navigation.
 * - Non-dismissible evidence badge (`L0 조립` in assemble mode, `L1 미리보기 · 1회 실행. 판정이 아닙니다`
 *   in run mode) powered by `@kinetra/ui`'s `EvidenceLevel`.
 * - Clear mode guard indicators:
 *   - Assemble mode: "조립 중에는 물리가 꺼져 있습니다" (physics OFF).
 *   - Run mode: edit-lock indicator ("편집 잠김") + live feedback when an edit was attempted while locked.
 */

export interface ModeStatusBarProps {
  readonly state: ModeTransitionState;
  readonly narrow?: boolean;
  readonly onSelectMode: (mode: WorkbenchMode) => void;
  readonly onDismissBlockedNotice?: () => void;
}

const WORKBENCH_MODES: readonly WorkbenchMode[] = ["build", "run"];

export function ModeStatusBar({
  state,
  narrow = false,
  onSelectMode,
  onDismissBlockedNotice,
}: ModeStatusBarProps): ReactElement {
  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const idx = WORKBENCH_MODES.indexOf(state.mode);
    let next: WorkbenchMode | undefined;
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
      next = WORKBENCH_MODES[(idx + 1) % WORKBENCH_MODES.length];
    } else if (e.key === "Home") {
      next = WORKBENCH_MODES[0];
    } else if (e.key === "End") {
      next = WORKBENCH_MODES[WORKBENCH_MODES.length - 1];
    }
    if (next && next !== state.mode) {
      e.preventDefault();
      onSelectMode(next);
    }
  };

  return (
    <div
      className="kin-mode-bar"
      data-mode-bar="b05d"
      data-mode={state.mode}
      data-phase={state.phase}
      data-physics-active={state.capabilities.physicsActive ? "true" : "false"}
      data-editing-locked={state.capabilities.editingLocked ? "true" : "false"}
      data-evidence-level={state.evidence.level}
    >
      <div
        role="tablist"
        aria-label="조립 및 실행 모드"
        className="kin-mode-tabs"
        onKeyDown={handleKeyDown}
      >
        {WORKBENCH_MODES.map((m) => {
          const selected = state.mode === m;
          const label =
            m === "build" ? MODE_HONESTY_COPY.assemble.modeLabel : MODE_HONESTY_COPY.run.modeLabel;
          return (
            <button
              key={m}
              type="button"
              role="tab"
              aria-selected={selected}
              tabIndex={selected ? 0 : -1}
              data-mode-tab={m}
              className="kin-mode-tab"
              onClick={() => {
                if (m !== state.mode) onSelectMode(m);
              }}
            >
              {label}
            </button>
          );
        })}
      </div>

      <span
        data-mode-evidence-badge={state.evidence.level}
        data-dismissible="false"
        aria-label={state.evidence.ariaLabel}
        className={
          state.evidence.level === "L0"
            ? "kin-mode-evidence kin-mode-evidence--l0"
            : "kin-mode-evidence kin-mode-evidence--l1"
        }
      >
        {state.evidence.level === "L0" ? (
          <EvidenceLevel level="L0" announce />
        ) : (
          <EvidenceLevel level="L1" narrow={narrow} announce />
        )}
      </span>

      {state.mode === "build" ? (
        <span
          className="kin-mode-status-pill kin-mode-status-pill--physics-off"
          data-mode-indicator="physics-off"
        >
          {MODE_HONESTY_COPY.assemble.physicsBanner}
        </span>
      ) : (
        <span
          className="kin-mode-status-pill kin-mode-status-pill--locked"
          data-mode-indicator="edit-locked"
        >
          편집 잠김 · {L1_HONESTY_LABEL}
        </span>
      )}

      {state.lastBlockedEdit && state.capabilities.editingLocked && (
        <span
          role="alert"
          className="kin-mode-lock-notice"
          data-mode-blocked-op={state.lastBlockedEdit.operation}
          data-mode-blocked-code={state.lastBlockedEdit.code}
        >
          <span>{state.lastBlockedEdit.message}</span>
          {onDismissBlockedNotice && (
            <button
              type="button"
              aria-label="잠금 안내 닫기"
              onClick={onDismissBlockedNotice}
            >
              확인
            </button>
          )}
        </span>
      )}

      <span className="kin-mode-sr-only" role="status" aria-live="polite">
        {state.evidence.announcement}
      </span>
    </div>
  );
}
