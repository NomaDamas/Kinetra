import type { ReactElement } from "react";
import { useCallback, useEffect, useState } from "react";
import type { XRSessionMode, XRSessionState } from "./contract.ts";
import type { XRSessionManager } from "./sessionManager.ts";

/**
 * React controls & status banner for WebXR session entry/exit (`XR-01a`, Issue #204).
 *
 * Designed as a self-contained exportable module so `StudioShell.tsx` / `TopBar.tsx`
 * can mount it without merge conflicts across sibling PRs.
 *
 * Behaviour:
 * - Automatically probes WebXR support on mount (`autoCheckSupport`, default `true`).
 * - Offers `immersive-vr` / `immersive-ar` enter buttons when supported, and an explicit
 *   Exit XR button while active.
 * - Renders a non-blocking graceful fallback notice when WebXR is unavailable, insecure,
 *   or interrupted — keeping the shared desktop viewport active.
 */

export interface XRSessionControlsProps {
  readonly manager: XRSessionManager;
  readonly autoCheckSupport?: boolean;
  readonly preferredMode?: XRSessionMode;
  readonly showArOption?: boolean;
  readonly className?: string;
}

export function XRSessionControls({
  manager,
  autoCheckSupport = true,
  preferredMode,
  showArOption = false,
  className,
}: XRSessionControlsProps): ReactElement {
  const [state, setState] = useState<XRSessionState>(() => manager.currentState);

  useEffect(() => {
    setState(manager.currentState);
    const unsubscribe = manager.subscribe(setState);
    if (autoCheckSupport && !manager.currentState.capabilities.checked) {
      void manager.checkSupport();
    }
    return unsubscribe;
  }, [manager, autoCheckSupport]);

  const handleEnter = useCallback(
    (mode?: XRSessionMode): void => {
      void manager.enter(mode ? { mode } : preferredMode ? { mode: preferredMode } : undefined);
    },
    [manager, preferredMode],
  );

  const handleExit = useCallback((): void => {
    void manager.exit();
  }, [manager]);

  const isActive = state.phase === "active";
  const isBusy = state.phase === "checking" || state.phase === "entering" || state.phase === "exiting";
  const vrSupported = state.capabilities.supportedModes["immersive-vr"];
  const arSupported = state.capabilities.supportedModes["immersive-ar"];
  const canEnterAny = vrSupported || arSupported;

  const statusText = isActive
    ? `XR 활성 (${state.mode ?? "immersive-vr"}) · 개정 ${state.projectRevision ?? 0}`
    : state.phase === "entering"
      ? "XR 세션 진입 중…"
      : state.phase === "exiting"
        ? "XR 세션 종료 중…"
        : state.phase === "checking"
          ? "WebXR 지원 확인 중…"
          : canEnterAny
            ? state.capabilities.emulatorDeviceName
              ? `XR 준비 (${state.capabilities.emulatorDeviceName})`
              : "XR 준비"
            : "데스크톱 모드 (WebXR 미지원)";

  return (
    <div
      className={className ? `kinetra-xr-controls ${className}` : "kinetra-xr-controls"}
      data-testid="xr-session-controls"
      data-xr-phase={state.phase}
      data-xr-mode={state.mode ?? "none"}
      data-xr-fallback={String(state.fallbackActive)}
    >
      <span data-testid="xr-status-text">{statusText}</span>

      {isActive ? (
        <button
          type="button"
          data-testid="xr-exit-button"
          onClick={handleExit}
          disabled={isBusy}
        >
          XR 나가기
        </button>
      ) : (
        <>
          <button
            type="button"
            data-testid="xr-enter-vr-button"
            onClick={() => handleEnter("immersive-vr")}
            disabled={isBusy || (state.capabilities.checked && !vrSupported)}
          >
            VR 들어가기
          </button>
          {(showArOption || arSupported) && (
            <button
              type="button"
              data-testid="xr-enter-ar-button"
              onClick={() => handleEnter("immersive-ar")}
              disabled={isBusy || (state.capabilities.checked && !arSupported)}
            >
              AR 들어가기
            </button>
          )}
        </>
      )}

      {state.fallbackActive && state.fallbackMessage && (
        <p role="status" data-testid="xr-fallback-notice" data-fallback-reason={state.fallbackReason}>
          {state.fallbackMessage}
        </p>
      )}
    </div>
  );
}
