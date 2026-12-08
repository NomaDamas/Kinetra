import type { ReactElement } from "react";
import { useEffect, useState } from "react";
import type { XRActionKind, XRActionsState } from "./contract.ts";
import type { XRActionsController } from "./controller.ts";

/**
 * Self-contained React wrist action menu for WebXR Delete, Duplicate, Undo, and Redo (`XR-02d`, Issue #212).
 *
 * Exposes:
 * - Undo (`되돌리기`) and Redo (`다시 하기`) buttons emitting Core Hub `Request` (`origin: "xr"`)
 * - Duplicate (`복제`) button emitting atomic `Publish` (`origin: "xr"`)
 * - Delete (`삭제`) button with explicit confirmation banner displaying affected parts,
 *   dangling joints, actuators, and bound assumptions before emitting atomic `Publish` (`origin: "xr"`)
 * - Pin/hide toggle so the wrist menu remains reachable both via palm-up orientation and manual controls
 */

export interface XRWristActionMenuProps {
  readonly controller: XRActionsController;
  /** Optional clock provider in ms for confirmation expiry & debounce (defaults to `Date.now`). */
  readonly nowMs?: () => number;
  readonly className?: string;
}

export function XRWristActionMenu({
  controller,
  nowMs,
  className,
}: XRWristActionMenuProps): ReactElement {
  const [state, setState] = useState<XRActionsState>(() => controller.currentState);

  useEffect(() => {
    setState(controller.currentState);
    return controller.subscribe(setState);
  }, [controller]);

  const currentTimeMs = (): number => (nowMs ? nowMs() : Date.now());

  const handleAction = (action: XRActionKind): void => {
    controller.triggerWristMenuAction(action, {
      timeMs: currentTimeMs(),
      skipDebounce: true,
    });
  };

  const handleConfirmDelete = (): void => {
    controller.confirmPendingDelete({
      inputSource: "wrist-menu",
      timeMs: currentTimeMs(),
      skipDebounce: true,
    });
  };

  const handleCancelDelete = (): void => {
    controller.cancelPendingDelete("wrist-menu", currentTimeMs());
  };

  const handleTogglePin = (): void => {
    controller.setWristMenuPinned(!state.wristMenu.pinnedOpen);
  };

  const pending = state.pendingDelete;

  return (
    <section
      className={className ? `kin-xr-actions ${className}` : "kin-xr-actions"}
      aria-label="XR 손목 편집 메뉴"
      data-testid="xr-wrist-action-menu"
      data-wrist-hand={state.wristMenu.hand}
      data-wrist-visible={state.wristMenu.visible ? "true" : "false"}
      data-pending-delete={pending ? "true" : "false"}
    >
      <div className="kin-xr-actions-header">
        <span className="kin-xr-actions-title">손목 메뉴</span>
        <button
          type="button"
          className="kin-xr-actions-pin-btn"
          data-testid="xr-wrist-menu-pin"
          aria-pressed={state.wristMenu.pinnedOpen}
          onClick={handleTogglePin}
        >
          {state.wristMenu.pinnedOpen ? "고정 해제" : "메뉴 고정"}
        </button>
      </div>

      <div className="kin-xr-actions-row" role="toolbar" aria-label="XR 편집 동작">
        {state.wristMenu.items.map((item) => (
          <button
            key={item.action}
            type="button"
            className={
              item.action === "delete"
                ? "kin-xr-actions-btn kin-xr-actions-btn-danger"
                : "kin-xr-actions-btn"
            }
            data-testid={`xr-action-${item.action}`}
            aria-pressed={item.active || undefined}
            disabled={!item.enabled}
            onClick={() => handleAction(item.action)}
          >
            <span>{item.label}</span>
            {item.badgeText ? (
              <span className="kin-xr-actions-badge" data-testid={`xr-action-${item.action}-badge`}>
                {item.badgeText}
              </span>
            ) : null}
          </button>
        ))}
      </div>

      {pending ? (
        <div
          className="kin-xr-actions-confirm"
          role="alertdialog"
          aria-label="삭제 확인"
          data-testid="xr-delete-confirmation"
        >
          <p className="kin-xr-actions-confirm-text" data-testid="xr-delete-confirmation-summary">
            {pending.summaryLabel}
          </p>
          <div className="kin-xr-actions-confirm-btns">
            <button
              type="button"
              className="kin-xr-actions-btn kin-xr-actions-btn-danger"
              data-testid="xr-delete-confirm-btn"
              onClick={handleConfirmDelete}
            >
              삭제 확정
            </button>
            <button
              type="button"
              className="kin-xr-actions-btn"
              data-testid="xr-delete-cancel-btn"
              onClick={handleCancelDelete}
            >
              취소
            </button>
          </div>
        </div>
      ) : null}

      {state.lastOutcome ? (
        <p
          className="kin-xr-actions-status"
          data-testid="xr-action-status"
          data-action-status={state.lastOutcome.status}
        >
          {state.lastOutcome.message}
        </p>
      ) : null}
    </section>
  );
}
