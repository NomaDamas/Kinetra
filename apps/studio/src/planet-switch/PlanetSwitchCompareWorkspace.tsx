/**
 * React bindings and unified workspace component for W-04 (`[W-04] 행성 전환과 비교`, Issue #86).
 *
 * Binds `PlanetSwitchCompareOrchestrator` (single source of truth) to:
 * - Top-level planet switcher (`지구 / 화성 / 달`) with keyboard arrows and recompile `aria-busy`,
 * - Verdict invalidation banner (`"무효: 행성 변경"` / `"무효: 설계 변경"`) preserving previous verdict audit trail,
 * - Bound 3-planet comparison panel (`PlanetCompareView`) with stale-design warning and baseline sync.
 */

import type { Body, RecordedControl } from "@kinetra/schemas";
import { ValueBadge } from "@kinetra/ui";
import type { KeyboardEvent, ReactElement } from "react";
import { useEffect, useState } from "react";
import {
  PlanetCompareView,
  type PlanetCompareViewProps,
} from "../planet-compare/PlanetCompareView.tsx";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import {
  ORCHESTRATOR_PLANETS,
  PLANET_ORCHESTRATOR_LABELS,
  type PlanetOrchestratorState,
} from "./contract.ts";
import type { PlanetSwitchCompareOrchestrator } from "./orchestrator.ts";

/** React hook subscribing a component to `PlanetSwitchCompareOrchestrator`. */
export function usePlanetSwitchCompare(
  orchestrator: PlanetSwitchCompareOrchestrator,
): PlanetOrchestratorState {
  const [state, setState] = useState<PlanetOrchestratorState>(() => orchestrator.getState());

  useEffect(() => {
    setState(orchestrator.getState());
    return orchestrator.subscribe((next) => setState(next));
  }, [orchestrator]);

  return state;
}

export interface PlanetSwitchCompareWorkspaceProps {
  readonly orchestrator: PlanetSwitchCompareOrchestrator;
  readonly goalHash?: string;
  readonly controls?: readonly RecordedControl[];
  readonly bodies?: Partial<Readonly<Record<PlanetId, Body>>>;
  readonly renderViewport?: PlanetCompareViewProps["renderViewport"];
  readonly onInspectBadge?: PlanetCompareViewProps["onInspectBadge"];
}

/**
 * Integrated W-04 workspace combining single-planet switching, verdict invalidation display,
 * and the bound 3-planet side-by-side comparison panel (`PlanetCompareView`).
 */
export function PlanetSwitchCompareWorkspace({
  orchestrator,
  goalHash,
  controls,
  bodies,
  renderViewport,
  onInspectBadge,
}: PlanetSwitchCompareWorkspaceProps): ReactElement {
  const state = usePlanetSwitchCompare(orchestrator);

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      e.preventDefault();
      void orchestrator.stepPlanet(1, "topbar_keyboard");
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      e.preventDefault();
      void orchestrator.stepPlanet(-1, "topbar_keyboard");
    }
  };

  const activeEnv = state.environments[state.activePlanet];
  const invalidationLabel =
    state.verdictInvalidationReason === "design_changed"
      ? PLANET_ORCHESTRATOR_LABELS.invalidationDesignChanged
      : PLANET_ORCHESTRATOR_LABELS.invalidationPlanetChanged;

  return (
    <section
      className="kin-planet-workspace"
      aria-label="행성 전환과 3행성 비교"
      data-active-planet={state.activePlanet}
      data-switch-phase={state.switchPhase}
      data-compare-open={state.comparison.open ? "true" : "false"}
      data-compare-stale={state.comparison.stale ? "true" : "false"}
    >
      <div className="kin-planet-workspace__toolbar">
        <div
          role="radiogroup"
          aria-label="활성 행성 전환"
          aria-busy={state.compiling ? "true" : undefined}
          data-ctl="통합 행성 전환기"
          className="kin-planet-compare__segmented"
          onKeyDown={handleKeyDown}
        >
          {ORCHESTRATOR_PLANETS.map((planet) => {
            const checked = state.activePlanet === planet;
            const label = PLANET_LABELS[planet];
            const compiling = checked && state.compiling;
            return (
              <button
                key={planet}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={
                  compiling ? `${label}. ${label}의 물리로 다시 컴파일하는 중입니다` : label
                }
                tabIndex={checked ? 0 : -1}
                data-ctl={`행성 선택: ${planet}`}
                className="kin-planet-compare__seg-btn"
                onClick={() => void orchestrator.switchPlanet(planet, { trigger: "topbar_radio" })}
              >
                {label}
              </button>
            );
          })}
        </div>

        {activeEnv && (
          <div className="kin-planet-workspace__env-chip" data-active-planet-env={state.activePlanet}>
            <span>
              {activeEnv.labelKo} 중력 {activeEnv.gravityMps2} m/s²
            </span>
            <ValueBadge
              kind={activeEnv.gravityBadge}
              aria-label={`${activeEnv.labelKo} 중력 배지`}
              onClick={() => onInspectBadge?.(state.activePlanet, "중력")}
            />
          </div>
        )}

        <div className="kin-planet-workspace__actions">
          <button
            type="button"
            data-ctl="3행성 비교 토글"
            aria-expanded={state.comparison.open}
            className="kin-planet-compare__btn kin-planet-compare__btn--primary"
            onClick={() => orchestrator.toggleComparisonPanel()}
          >
            {state.comparison.open ? "3행성 비교 닫기" : "3행성 비교 열기"}
          </button>
        </div>
      </div>

      {state.compiling && (
        <div role="status" className="kin-planet-compare__notice" data-switch-compiling="true">
          {PLANET_ORCHESTRATOR_LABELS.recompilingNotice}
        </div>
      )}

      {state.compileError && (
        <div role="alert" className="kin-planet-compare__error" data-switch-error="true">
          행성 전환 재컴파일에 실패했습니다: {state.compileError}
        </div>
      )}

      {state.verdictInvalidated && (
        <div
          role="status"
          className="kin-planet-compare__notice"
          data-verdict-invalidated={state.verdictInvalidationReason ?? "unknown"}
        >
          <strong>{invalidationLabel}</strong>
          {state.previousVerdict && (
            <span>
              {" "}
              (이전 판정: {PLANET_LABELS[state.previousVerdict.planet]} · {state.previousVerdict.code})
            </span>
          )}
        </div>
      )}

      {state.comparison.open && (
        <div className="kin-planet-workspace__compare-panel" data-compare-panel="open">
          {state.comparison.stale && (
            <div role="status" className="kin-planet-compare__notice" data-compare-stale-banner="true">
              {PLANET_ORCHESTRATOR_LABELS.compareStaleDesignChanged}
            </div>
          )}
          <PlanetCompareView
            runner={orchestrator.getCompareRunner()}
            project={state.project}
            projectId={state.projectId}
            revision={state.revision}
            goalHash={goalHash}
            controls={controls}
            bodies={bodies}
            renderViewport={renderViewport}
            onInspectBadge={onInspectBadge}
          />
        </div>
      )}
    </section>
  );
}
