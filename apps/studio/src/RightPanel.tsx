import type { Dispatch, ReactElement } from "react";
import { ValueBadge } from "@kinetra/ui";
import { PLANET_SWITCH_INVALIDATION_LABEL } from "./planetSwitch.ts";
import {
  PLANET_LABELS,
  SHELL_CATALOG_PARTS,
  type ShellAction,
  type ShellState,
} from "./state.ts";
import { ChevronRightIcon, InspectorRailIcon, StrengthBarsSvg } from "./icons.tsx";

interface RightPanelProps {
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
}

export function RightPanel({ state, dispatch }: RightPanelProps): ReactElement {
  const isVerdictView = state.rightPanelView === "verdict";
  const panelLabel = isVerdictView ? "판정" : "인스펙터";

  if (!state.rightPanelOpen) {
    const expandLabel = isVerdictView ? "판정 패널 펼치기" : "인스펙터 펼치기";
    return (
      <aside aria-label={panelLabel} className="studio-rail studio-rail--right">
        <button
          type="button"
          data-ctl={expandLabel}
          aria-label={expandLabel}
          aria-expanded="false"
          className="studio-icon-btn studio-rail-btn"
          onClick={() => dispatch({ type: "toggle_right_panel" })}
        >
          <InspectorRailIcon />
        </button>
        <span role="tooltip" className="studio-rail-tooltip">
          {expandLabel}
        </span>
      </aside>
    );
  }

  if (isVerdictView) {
    const invalidatedByPlanet =
      state.verdictInvalidated && state.verdictInvalidationReason === "planet_changed";

    return (
      <aside aria-label="판정" className="studio-right-panel">
        <div className="studio-panel-header">
          <span className="studio-panel-title">판정</span>
          <button
            type="button"
            data-ctl="판정 패널 접기"
            aria-label="판정 패널 접기"
            aria-expanded="true"
            className="studio-icon-btn"
            onClick={() => dispatch({ type: "toggle_right_panel" })}
          >
            <ChevronRightIcon />
          </button>
        </div>

        {invalidatedByPlanet ? (
          <div className="studio-verdict-invalid-wrap">
            <article className="studio-verdict-invalid-card" aria-label={PLANET_SWITCH_INVALIDATION_LABEL}>
              <div className="studio-verdict-invalid-pill">
                <StrengthBarsSvg filledCount={0} />
                <span>{PLANET_SWITCH_INVALIDATION_LABEL}</span>
              </div>
              <div className="studio-verdict-invalid-title">현재 설계에는 판정이 없습니다</div>
              <div className="studio-verdict-empty__desc">
                {state.previousPlanet
                  ? `행성을 ${PLANET_LABELS[state.previousPlanet]}에서 ${PLANET_LABELS[state.planet]}(으)로 바꿨습니다. 설계는 그대로 두고 다시 컴파일합니다.`
                  : `행성이 ${PLANET_LABELS[state.planet]}(으)로 바뀌었습니다. 설계는 그대로 두고 다시 컴파일합니다.`}
              </div>
              {state.previousVerdict && (
                <div className="studio-verdict-prev">
                  <div className="studio-verdict-prev__meta">
                    이전 판정 · {PLANET_LABELS[state.previousVerdict.planet]} · 무효: 행성 변경
                  </div>
                  <div className="studio-verdict-prev__code studio-mono">
                    {state.previousVerdict.code}
                  </div>
                </div>
              )}
              <div className="studio-verdict-empty__desc">
                상단바의 <span className="studio-verdict-empty__em">판정 실행</span>을 눌러 다시 계산하세요.
              </div>
            </article>
          </div>
        ) : (
          <div className="studio-verdict-empty">
            <div className="studio-verdict-empty__title">판정 없음</div>
            <div className="studio-verdict-empty__desc">
              상단바의 <span className="studio-verdict-empty__em">판정 실행</span>을 누르면 이 자리에
              판정 카드가 나타납니다.
            </div>
            {!state.engineOnline && (
              <div className="studio-verdict-empty__desc">
                엔진에 다시 연결할 때까지 새로 판정할 수 없습니다.
              </div>
            )}
          </div>
        )}
      </aside>
    );
  }

  const selectedPart = SHELL_CATALOG_PARTS.find((p) => p.id === state.selectedPartId) ?? null;
  const readOnly = state.mode === "run";

  return (
    <aside aria-label="인스펙터" className="studio-right-panel">
      <div className="studio-panel-header">
        <span className="studio-panel-title">인스펙터</span>
        <button
          type="button"
          data-ctl="인스펙터 접기"
          aria-label="인스펙터 접기"
          aria-expanded="true"
          className="studio-icon-btn"
          onClick={() => dispatch({ type: "toggle_right_panel" })}
        >
          <ChevronRightIcon />
        </button>
      </div>

      <div className="studio-inspector-body">
        <div className="studio-inspector-label">선택</div>
        <div className="studio-inspector-selection">
          {selectedPart ? selectedPart.name : "선택 없음"}
        </div>
        <div className="studio-divider" />
        <div className="studio-inspector-label">{readOnly ? "요약 · 읽기 전용" : "요약"}</div>
        {selectedPart && (
          <div className="studio-inspector-row">
            <span className="studio-inspector-row__key">질량</span>
            <span className="studio-inspector-row__val">
              1.3 <span className="studio-inspector-row__unit">t</span>
            </span>
            <ValueBadge
              kind="declared"
              data-ctl="값 배지: 사용자 선언"
              aria-label="값 배지 사용자 선언. 누르면 근거를 엽니다"
              onClick={() => dispatch({ type: "toggle_popover", surface: "evidence" })}
            />
          </div>
        )}
        <div className="studio-slot-note">
          {readOnly
            ? "인스펙터 내부 자리. 실행 모드에서는 값을 읽기만 합니다. 필드 상세는 SC-02가 정합니다."
            : "인스펙터 내부 자리. 필드 상세는 SC-02가 정합니다."}
        </div>
      </div>
    </aside>
  );
}
