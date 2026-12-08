import type { Dispatch, KeyboardEvent, ReactElement } from "react";
import { useEffect, useRef, useState } from "react";
import {
  deriveEvidenceState,
  MODE_LABELS,
  PLANET_LABELS,
  PLANETS,
  primaryActionForMode,
  STUDIO_MODES,
  type PlanetId,
  type ShellAction,
  type ShellEvidenceState,
  type ShellState,
  type StudioMode,
} from "./state.ts";
import {
  CloseIcon,
  InfoIcon,
  MoreDotsIcon,
  PlayIcon,
  SpinnerIcon,
  StrengthBarsSvg,
  WarningIcon,
} from "./icons.tsx";

interface TopBarProps {
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
  readonly onPrimaryAction?: () => void;
  readonly onSelectPlanet?: (planet: PlanetId) => void;
}

function evidenceTone(ev: ShellEvidenceState): "l0" | "l1" | "l2" | "none" {
  switch (ev.kind) {
    case "L0":
      return "l0";
    case "L1":
      return "l1";
    case "L2":
      return "l2";
    case "none":
      return "none";
  }
}

function evidenceStrength(ev: ShellEvidenceState): 0 | 1 | 2 | 3 {
  switch (ev.kind) {
    case "L0":
      return 1;
    case "L1":
      return 2;
    case "L2":
      return 3;
    case "none":
      return 0;
  }
}

function evidenceAriaLabel(ev: ShellEvidenceState, expanded: boolean): string {
  const tail = expanded ? "근거가 열려 있습니다" : "누르면 근거를 엽니다";
  switch (ev.kind) {
    case "L0":
      return `증거 단계 L0 조립. ${tail}`;
    case "L1":
      return `증거 단계 L1 미리보기. 1회 실행. 판정이 아닙니다. ${tail}`;
    case "L2":
      return `증거 단계 L2 판정. ${ev.verdict}.${ev.stale ? " 오래됨." : ""} ${tail}`;
    case "none":
      if (ev.reason === "invalid") return `증거: 무효. 다시 판정해야 합니다. ${tail}`;
      if (ev.reason === "no-verdict-single-run") return `증거: 판정 없음. 1회 실행. ${tail}`;
      return `증거: 판정 없음. ${tail}`;
  }
}

function evidenceAnnouncement(ev: ShellEvidenceState, state: ShellState): string {
  switch (ev.kind) {
    case "L0":
      return "L0 조립. 질량, 무게중심, 정역학 경고";
    case "L1":
      return "L1 미리보기. 1회 실행. 판정이 아닙니다";
    case "L2":
      return `L2 판정. ${ev.verdict}${ev.stale ? ". 오래됨" : ""}`;
    case "none":
      if (ev.reason === "invalid") {
        return state.verdictInvalidationReason === "planet_changed"
          ? "무효: 행성 변경. 다시 판정해야 합니다"
          : "무효: 다시 판정해야 합니다";
      }
      if (ev.reason === "no-verdict-single-run") return "판정 없음: 1회 실행";
      return "판정 없음";
  }
}

export function TopBar({
  state,
  dispatch,
  onPrimaryAction,
  onSelectPlanet,
}: TopBarProps): ReactElement {
  const [draftName, setDraftName] = useState(state.projectName);
  const nameInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (state.editingProjectName) {
      setDraftName(state.projectName);
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }
  }, [state.editingProjectName, state.projectName]);

  const evidence = deriveEvidenceState(state);
  const tone = evidenceTone(evidence);
  const strength = evidenceStrength(evidence);
  const primary = primaryActionForMode(state.mode);
  const primaryDisabled = !state.engineOnline;

  const selectPlanet = (planet: PlanetId): void => {
    if (planet === state.planet) return;
    if (onSelectPlanet) {
      onSelectPlanet(planet);
    } else {
      dispatch({ type: "set_planet", planet });
    }
  };

  const handlePlanetKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const idx = PLANETS.indexOf(state.planet);
    let next: PlanetId | undefined;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") {
      next = PLANETS[(idx + 1) % PLANETS.length];
    } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
      next = PLANETS[(idx - 1 + PLANETS.length) % PLANETS.length];
    }
    if (next) {
      e.preventDefault();
      selectPlanet(next);
    }
  };

  const handleModeKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const idx = STUDIO_MODES.indexOf(state.mode);
    let next: StudioMode | undefined;
    if (e.key === "ArrowRight") {
      next = STUDIO_MODES[(idx + 1) % STUDIO_MODES.length];
    } else if (e.key === "ArrowLeft") {
      next = STUDIO_MODES[(idx - 1 + STUDIO_MODES.length) % STUDIO_MODES.length];
    } else if (e.key === "Home") {
      next = STUDIO_MODES[0];
    } else if (e.key === "End") {
      next = STUDIO_MODES[STUDIO_MODES.length - 1];
    }
    if (next) {
      e.preventDefault();
      dispatch({ type: "set_mode", mode: next });
    }
  };

  const handlePrimaryClick = (): void => {
    if (primaryDisabled) return;
    if (state.mode === "build") {
      dispatch({ type: "set_mode", mode: "run" });
    }
    onPrimaryAction?.();
  };

  return (
    <>
      <header className="studio-topbar">
        {state.editingProjectName ? (
          <input
            ref={nameInputRef}
            className="studio-project-input"
            data-ctl="프로젝트 이름"
            aria-label="프로젝트 이름 편집"
            value={draftName}
            onChange={(e) => setDraftName(e.target.value)}
            onBlur={() => dispatch({ type: "commit_rename", name: draftName })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                dispatch({ type: "commit_rename", name: draftName });
              } else if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                dispatch({ type: "cancel_rename" });
              }
            }}
          />
        ) : (
          <button
            type="button"
            className="studio-project-btn"
            data-ctl="프로젝트 이름"
            aria-label={`프로젝트 이름: ${state.projectName}. 누르면 제자리에서 바꿉니다`}
            onClick={() => dispatch({ type: "start_rename" })}
          >
            {state.projectName}
          </button>
        )}

        <div
          role="radiogroup"
          aria-label="행성"
          aria-busy={state.planetCompiling ? "true" : undefined}
          data-ctl="행성 전환기"
          className="studio-planet-group"
          onKeyDown={handlePlanetKeyDown}
        >
          {PLANETS.map((p) => {
            const checked = state.planet === p;
            const label = PLANET_LABELS[p];
            const compiling = checked && state.planetCompiling;
            return (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={checked}
                aria-label={compiling ? `${label}. ${label}의 물리로 다시 컴파일하는 중입니다` : undefined}
                tabIndex={checked ? 0 : -1}
                className="studio-planet-btn"
                onClick={() => selectPlanet(p)}
              >
                {compiling && <SpinnerIcon />}
                {label}
              </button>
            );
          })}
        </div>

        <div
          role="tablist"
          aria-label="모드"
          data-ctl="모드 전환기"
          className="studio-tabs"
          onKeyDown={handleModeKeyDown}
        >
          {STUDIO_MODES.map((m) => {
            const selected = state.mode === m;
            return (
              <button
                key={m}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className="studio-tab"
                onClick={() => dispatch({ type: "set_mode", mode: m })}
              >
                {MODE_LABELS[m]}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          data-ctl="증거 배지"
          aria-haspopup="dialog"
          aria-expanded={state.activePopover === "evidence"}
          aria-label={evidenceAriaLabel(evidence, state.activePopover === "evidence")}
          className={`studio-evidence-btn studio-evidence-btn--${tone}`}
          onClick={() => dispatch({ type: "toggle_popover", surface: "evidence" })}
        >
          <StrengthBarsSvg filledCount={strength} ariaHidden />
          {evidence.kind === "L0" && (
            <>
              <span className="studio-mono">L0</span>
              <span>조립</span>
            </>
          )}
          {evidence.kind === "L1" && (
            <>
              <span className="studio-mono">L1</span>
              <span>미리보기 · 1회 실행. 판정이 아닙니다</span>
            </>
          )}
          {evidence.kind === "L2" && (
            <>
              <span className="studio-mono">L2</span>
              <span>판정</span>
              <span className="studio-mono">{evidence.verdict}</span>
              {evidence.stale && <span>· 오래됨</span>}
            </>
          )}
          {evidence.kind === "none" && (
            <span>
              {evidence.reason === "invalid"
                ? "무효: 다시 판정해야 합니다"
                : evidence.reason === "no-verdict-single-run"
                  ? "판정 없음: 1회 실행"
                  : "판정 없음"}
            </span>
          )}
        </button>

        <span className="studio-sr-only" role="status" aria-live="polite">
          {evidenceAnnouncement(evidence, state)}
        </span>

        {!state.engineOnline && (
          <>
            <span role="status" className="studio-offline-chip">
              <WarningIcon />
              엔진 연결 끊김
            </span>
            <button
              type="button"
              data-ctl="다시 연결"
              className="studio-secondary-btn"
              onClick={() => dispatch({ type: "set_engine_online", online: true })}
            >
              다시 연결
            </button>
          </>
        )}

        <span className="studio-spacer" />

        <div className="studio-primary-wrap">
          <button
            type="button"
            data-ctl={primary.ctlName}
            data-primary="1"
            aria-disabled={primaryDisabled ? "true" : undefined}
            aria-describedby={primaryDisabled ? "studio-primary-why" : undefined}
            className="studio-primary-btn"
            onClick={handlePrimaryClick}
          >
            {primary.hasPlayIcon && <PlayIcon />}
            {primary.hasPlayIcon ? <span>{primary.label}</span> : primary.label}
          </button>
          {primaryDisabled && (
            <span id="studio-primary-why" role="tooltip" className="studio-primary-why">
              엔진에 연결되어야 실행할 수 있습니다
            </span>
          )}
        </div>

        <button
          type="button"
          data-ctl="공유"
          aria-haspopup="dialog"
          aria-expanded={state.activePopover === "share"}
          className="studio-secondary-btn"
          onClick={() => dispatch({ type: "toggle_popover", surface: "share" })}
        >
          공유
        </button>

        <button
          type="button"
          data-ctl="더보기"
          aria-label="더보기"
          aria-haspopup="menu"
          aria-expanded={state.activePopover === "more"}
          className="studio-icon-btn"
          onClick={() => dispatch({ type: "toggle_popover", surface: "more" })}
        >
          <MoreDotsIcon />
        </button>
      </header>

      {(state.planetChangedBanner || state.planetCompileError) && (
        <div role="status" className="studio-banner">
          {state.planetCompileError ? <WarningIcon /> : <InfoIcon />}
          <span className="studio-banner__text">
            {state.planetCompileError
              ? `행성 전환 재컴파일에 실패했습니다: ${state.planetCompileError}`
              : state.planetChangedBanner
                ? `${PLANET_LABELS[state.planetChangedBanner]}로 바꿨습니다. 이전 판정은 무효입니다. 다시 판정해야 합니다`
                : null}
          </span>
          <button
            type="button"
            data-ctl="안내 닫기"
            aria-label="안내 닫기"
            className="studio-icon-btn studio-icon-btn--sm"
            onClick={() => dispatch({ type: "dismiss_planet_banner" })}
          >
            <CloseIcon />
          </button>
        </div>
      )}
    </>
  );
}
