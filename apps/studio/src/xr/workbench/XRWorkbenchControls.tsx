import type { ReactElement } from "react";
import { useCallback, useEffect, useState } from "react";
import type { XRPoseTransform } from "../contract.ts";
import type { WorkbenchScaleMode, WorkbenchState } from "./contract.ts";
import type { XRWorkbenchController } from "./controller.ts";

/**
 * Self-contained React controls for XR Workbench Scale & Relocation (`XR-01d`, Issue #207).
 *
 * Exposes:
 * - Tabletop (`탁상 크기`) ↔ Real-world 1:1 (`실물 1:1`) mode toggle
 * - Discrete scale step down / up (`축소` / `확대`) & tabletop auto-fit (`작업대에 맞추기`)
 * - Viewer-relative recenter (`앞으로 가져오기`) and initial reset (`초기화`)
 * - Permanent view-only honesty notice (`보기 배율만 변경 · 프로젝트 SI 치수는 그대로 유지됩니다`)
 */

export interface XRWorkbenchControlsProps {
  readonly controller: XRWorkbenchController;
  /** Optional provider returning the latest viewer pose in XR stage +Y-up space for recentering. */
  readonly getViewerPoseYUp?: () => XRPoseTransform | null;
  readonly className?: string;
}

export function XRWorkbenchControls({
  controller,
  getViewerPoseYUp,
  className,
}: XRWorkbenchControlsProps): ReactElement {
  const [state, setState] = useState<WorkbenchState>(() => controller.currentState);

  useEffect(() => {
    setState(controller.currentState);
    return controller.subscribe(setState);
  }, [controller]);

  const handleModeSelect = useCallback(
    (mode: WorkbenchScaleMode): void => {
      controller.setMode(mode, {
        viewerPoseYUp: getViewerPoseYUp?.() ?? null,
      });
    },
    [controller, getViewerPoseYUp],
  );

  const handleStepDown = useCallback((): void => {
    controller.stepScale(-1);
  }, [controller]);

  const handleStepUp = useCallback((): void => {
    controller.stepScale(1);
  }, [controller]);

  const handleFitTabletop = useCallback((): void => {
    controller.fitTabletopToScene(undefined, getViewerPoseYUp?.() ?? null);
  }, [controller, getViewerPoseYUp]);

  const handleRecenter = useCallback((): void => {
    controller.recenter({
      viewerPoseYUp: getViewerPoseYUp?.() ?? null,
    });
  }, [controller, getViewerPoseYUp]);

  const handleReset = useCallback((): void => {
    controller.reset();
  }, [controller]);

  const atMinScale = state.transform.scale <= controller.constraints.minScale + 1e-6;
  const atMaxScale = state.transform.scale >= controller.constraints.maxScale - 1e-6;

  return (
    <section
      className={className ? `kin-xr-workbench ${className}` : "kin-xr-workbench"}
      aria-label="XR 작업대 스케일과 재배치"
      data-testid="xr-workbench-controls"
      data-workbench-mode={state.mode}
      data-workbench-scale={state.transform.scale.toFixed(4)}
      data-workbench-interaction={state.interaction.kind}
    >
      <div className="kin-xr-workbench-row">
        <div className="kin-xr-workbench-modes" role="group" aria-label="작업대 크기 모드">
          <button
            type="button"
            className="kin-xr-workbench-btn"
            data-testid="xr-workbench-mode-tabletop"
            aria-pressed={state.mode === "tabletop"}
            onClick={() => handleModeSelect("tabletop")}
          >
            탁상 크기
          </button>
          <button
            type="button"
            className="kin-xr-workbench-btn"
            data-testid="xr-workbench-mode-real-world"
            aria-pressed={state.mode === "real-world"}
            onClick={() => handleModeSelect("real-world")}
          >
            실물 1:1
          </button>
        </div>

        <span className="kin-xr-workbench-scale-badge" data-testid="xr-workbench-scale-label">
          {state.scaleLabel}
        </span>

        <button
          type="button"
          className="kin-xr-workbench-btn"
          data-testid="xr-workbench-scale-down"
          onClick={handleStepDown}
          disabled={atMinScale}
          aria-label="작업대 축소"
        >
          −
        </button>
        <button
          type="button"
          className="kin-xr-workbench-btn"
          data-testid="xr-workbench-scale-up"
          onClick={handleStepUp}
          disabled={atMaxScale}
          aria-label="작업대 확대"
        >
          +
        </button>
      </div>

      <div className="kin-xr-workbench-row">
        <button
          type="button"
          className="kin-xr-workbench-btn"
          data-testid="xr-workbench-fit"
          onClick={handleFitTabletop}
        >
          작업대에 맞추기
        </button>
        <button
          type="button"
          className="kin-xr-workbench-btn"
          data-testid="xr-workbench-recenter"
          onClick={handleRecenter}
        >
          앞으로 가져오기
        </button>
        <button
          type="button"
          className="kin-xr-workbench-btn"
          data-testid="xr-workbench-reset"
          onClick={handleReset}
        >
          초기화
        </button>
      </div>

      <p className="kin-xr-workbench-notice" data-testid="xr-workbench-view-only-notice">
        {state.viewOnlyNotice}
      </p>
    </section>
  );
}
