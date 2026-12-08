import type { DesignSpec } from "@kinetra/schemas";
import type { ReactElement } from "react";
import { useCallback, useEffect, useReducer, useRef } from "react";
import { BottomBar } from "./BottomBar.tsx";
import { StrengthBarsSvg } from "./icons.tsx";
import { LeftPanel } from "./LeftPanel.tsx";
import { buildPlanetSwitchRequest, type PlanetSwitchHandler } from "./planetSwitch.ts";
import { Popovers } from "./Popovers.tsx";
import { RightPanel } from "./RightPanel.tsx";
import {
  createInitialShellState,
  shellReducer,
  type PlanetId,
  type ShellState,
} from "./state.ts";
import { TopBar } from "./TopBar.tsx";

export interface StudioShellProps {
  readonly initialState?: ShellState;
  readonly design?: DesignSpec | null;
  readonly onPlanetSwitch?: PlanetSwitchHandler;
}

export function StudioShell({
  initialState,
  design = null,
  onPlanetSwitch,
}: StudioShellProps): ReactElement {
  const [state, dispatch] = useReducer(
    shellReducer,
    initialState ?? createInitialShellState(),
  );
  const shellRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleSelectPlanet = useCallback(
    (nextPlanet: PlanetId): void => {
      if (nextPlanet === state.planet) return;
      const fromPlanet = state.planet;
      const requestId = state.planetSwitchRequestId + 1;
      const commandId = `planet-switch-${requestId}-${nextPlanet}`;

      dispatch({ type: "set_planet", planet: nextPlanet, compiling: Boolean(onPlanetSwitch) });

      if (!onPlanetSwitch) return;

      const request = buildPlanetSwitchRequest({
        commandId,
        fromPlanet,
        toPlanet: nextPlanet,
        baseRevision: state.revision,
        design,
      });

      Promise.resolve(onPlanetSwitch(request))
        .then((outcome) => {
          if (!mountedRef.current) return;
          if (outcome.ok) {
            dispatch({
              type: "planet_recompile_succeeded",
              requestId,
              planet: outcome.result.planet,
              revision: outcome.result.revision,
              verdictState: outcome.result.verdict,
            });
          } else {
            const firstReason = outcome.reasons[0]?.message ?? "재컴파일 요청이 거부되었습니다";
            dispatch({
              type: "planet_recompile_failed",
              requestId,
              restorePlanet: fromPlanet,
              message: firstReason,
            });
          }
        })
        .catch((err: unknown) => {
          if (!mountedRef.current) return;
          const message = err instanceof Error ? err.message : "엔진 응답이 없습니다";
          dispatch({
            type: "planet_recompile_failed",
            requestId,
            restorePlanet: fromPlanet,
            message,
          });
        });
    },
    [design, onPlanetSwitch, state.planet, state.planetSwitchRequestId, state.revision],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (e.key === "Escape") {
        if (
          state.activePopover !== "none" ||
          state.librarySearchOpen ||
          state.proposalPlaceholderOpen ||
          state.editingProjectName
        ) {
          e.preventDefault();
          dispatch({ type: "close_transient" });
        }
        return;
      }

      if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
        const target = e.target as HTMLElement | null;
        const tag = target?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || target?.isContentEditable) return;
        e.preventDefault();
        if (!state.leftPanelOpen) {
          dispatch({ type: "toggle_left_panel" });
        }
        dispatch({ type: "set_library_search_open", open: true });
      }
    };

    const onPointerDown = (e: MouseEvent): void => {
      if (state.activePopover === "none") return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.closest("[data-transient]") || target.closest("header")) return;
      dispatch({ type: "close_transient" });
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("mousedown", onPointerDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("mousedown", onPointerDown);
    };
  }, [
    state.activePopover,
    state.librarySearchOpen,
    state.proposalPlaceholderOpen,
    state.editingProjectName,
    state.leftPanelOpen,
  ]);

  const isHalo = state.mode === "halo";

  return (
    <div ref={shellRef} data-screen="1" className="studio-shell">
      <TopBar state={state} dispatch={dispatch} onSelectPlanet={handleSelectPlanet} />

      <div className="studio-body">
        <LeftPanel state={state} dispatch={dispatch} />

        <main
          role="group"
          aria-label="3D 뷰포트"
          tabIndex={0}
          className={isHalo ? "studio-viewport studio-viewport--halo" : "studio-viewport"}
        >
          {isHalo ? (
            <>
              <div className="studio-halo-frame">
                <div aria-hidden="true" className="studio-viewport__horizon" />
                <span className="studio-halo-frame__tag">Halo 미리보기 자리</span>
                <span className="studio-viewport__label">3D 뷰포트 · 코드 프로토타입으로 검증</span>
              </div>
              <div className="studio-halo-caption">
                <StrengthBarsSvg filledCount={0} />
                판정 없음: 1회 실행
              </div>
            </>
          ) : (
            <>
              <div aria-hidden="true" className="studio-viewport__horizon" />
              <span className="studio-viewport__label">3D 뷰포트 · 코드 프로토타입으로 검증</span>
            </>
          )}

          {state.proposalPlaceholderOpen && (
            <div data-transient="1" className="studio-proposal-slot">
              <span className="studio-proposal-slot__title">변경안 카드 자리</span>
              <span>
                에이전트가 변경안을 내면 카드가 에이전트 바 위로 올라옵니다. 카드 영역의 최대 높이는
                뷰포트 높이의 40%입니다. 수락, 거절, Esc로 닫습니다. 카드 내부는 SC-03이 정합니다.
              </span>
            </div>
          )}
        </main>

        <RightPanel state={state} dispatch={dispatch} />
      </div>

      <BottomBar state={state} dispatch={dispatch} />
      <Popovers state={state} dispatch={dispatch} />
    </div>
  );
}
