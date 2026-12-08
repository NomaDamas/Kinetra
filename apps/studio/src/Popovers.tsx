import type { Dispatch, ReactElement } from "react";
import { PLANET_SWITCH_INVALIDATION_LABEL } from "./planetSwitch.ts";
import { deriveEvidenceState, PLANET_LABELS, type ShellAction, type ShellState } from "./state.ts";
import { StrengthBarsSvg } from "./icons.tsx";

interface PopoversProps {
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
}

export function Popovers({ state, dispatch }: PopoversProps): ReactElement | null {
  if (state.activePopover === "evidence") {
    const ev = deriveEvidenceState(state);
    const headerTone =
      ev.kind === "L0" ? "l0" : ev.kind === "L1" ? "l1" : ev.kind === "L2" ? "l2" : "none";
    const strength = ev.kind === "L0" ? 1 : ev.kind === "L1" ? 2 : ev.kind === "L2" ? 3 : 0;

    let titleCode: string | null = null;
    let titleName = "";
    let phrase = "";
    let basis = "";

    if (ev.kind === "L0") {
      titleCode = "L0";
      titleName = "조립";
      phrase = "질량, 무게중심, 정역학 경고";
      basis = "해석 계산. 물리 실행은 하지 않았습니다";
    } else if (ev.kind === "L1") {
      titleCode = "L1";
      titleName = "미리보기";
      phrase = "1회 실행. 판정이 아닙니다";
      basis = "단일 물리 실행. 탐색과 몬테카를로가 필요합니다";
    } else if (ev.kind === "L2") {
      titleCode = "L2";
      titleName = `판정 · ${ev.verdict}`;
      phrase = "탐색 + 몬테카를로 판정";
      basis = "시뮬 표본 기반. 실물 검증은 아닙니다";
    } else if (ev.reason === "invalid") {
      const byPlanet = state.verdictInvalidationReason === "planet_changed";
      titleName = byPlanet ? PLANET_SWITCH_INVALIDATION_LABEL : "무효";
      phrase = byPlanet
        ? `${PLANET_SWITCH_INVALIDATION_LABEL} · 다시 판정해야 합니다`
        : "무효: 다시 판정해야 합니다";
      basis = byPlanet
        ? state.previousPlanet
          ? `${PLANET_LABELS[state.previousPlanet]}에서 ${PLANET_LABELS[state.planet]}(으)로 바뀌어 설계는 그대로 두고 다시 컴파일했습니다. 이전 판정은 무효입니다`
          : `행성이 ${PLANET_LABELS[state.planet]}(으)로 바뀌어 이전 판정이 무효가 되었습니다`
        : "행성 또는 설계가 바뀌어 이전 판정이 무효가 되었습니다";
    } else if (ev.reason === "no-verdict-single-run") {
      titleName = "판정 없음: 1회 실행";
      phrase = "판정 없음: 1회 실행";
      basis = "아직 L2 판정이 없습니다";
    } else {
      titleName = "판정 없음";
      phrase = "판정 없음";
      basis = "아직 판정을 실행하지 않았습니다";
    }

    return (
      <div
        role="dialog"
        aria-label="증거 근거"
        data-transient="1"
        className="studio-popover studio-popover--evidence"
      >
        <div className={`studio-popover__header studio-popover__header--${headerTone}`}>
          <StrengthBarsSvg filledCount={strength} />
          {titleCode && <span className="studio-mono">{titleCode}</span>}
          {titleName}
        </div>
        <div>
          <span className="studio-popover__muted">화면 문구</span> {phrase}
        </div>
        <div>
          <span className="studio-popover__muted">근거</span> {basis}
        </div>
        <div className="studio-popover__sep" />
        <div className="studio-popover__l3-pill">
          <StrengthBarsSvg filledCount={0} />
          L3 실측 · 실물 검증 없음
        </div>
        <div className="studio-popover__muted">실측 기록이 아직 없습니다. 이 줄은 숨기지 않습니다.</div>
        <div className="studio-popover__esc">
          <kbd className="studio-kbd studio-kbd--raised">Esc</kbd>닫기
        </div>
      </div>
    );
  }

  if (state.activePopover === "share") {
    return (
      <div
        role="dialog"
        aria-label="공유"
        data-transient="1"
        className="studio-popover studio-popover--share"
      >
        <div className="studio-popover__header">공유</div>
        <div className="studio-popover__muted">아직 링크가 없습니다. 링크를 만든 뒤 복사합니다.</div>
        <div className="studio-popover__actions">
          <button type="button" data-ctl="링크 만들기" className="studio-secondary-btn">
            링크 만들기
          </button>
          <button
            type="button"
            data-ctl="복사"
            aria-disabled="true"
            aria-label="복사. 링크를 만든 뒤에 쓸 수 있습니다"
            className="studio-secondary-btn"
          >
            복사
          </button>
        </div>
        <div className="studio-popover__slot">공유 팝오버 내부 자리. 세부는 D1이 정합니다.</div>
        <div className="studio-popover__esc">
          <kbd className="studio-kbd studio-kbd--raised">Esc</kbd>닫기
        </div>
      </div>
    );
  }

  if (state.activePopover === "more") {
    return (
      <div role="menu" aria-label="더보기" data-transient="1" className="studio-menu">
        <button
          type="button"
          role="menuitem"
          data-ctl="되돌리기"
          className="studio-menu-item"
          onClick={() => dispatch({ type: "close_transient" })}
        >
          되돌리기
          <kbd className="studio-kbd studio-kbd--raised">Ctrl Z</kbd>
        </button>
        <button
          type="button"
          role="menuitem"
          data-ctl="다시 실행"
          className="studio-menu-item"
          onClick={() => dispatch({ type: "close_transient" })}
        >
          다시 실행
          <kbd className="studio-kbd studio-kbd--raised">Ctrl Shift Z</kbd>
        </button>
        <div className="studio-menu-sep" />
        <button
          type="button"
          role="menuitem"
          data-ctl="변경 이력"
          className="studio-menu-item"
          onClick={() => dispatch({ type: "close_transient" })}
        >
          변경 이력
        </button>
        <button
          type="button"
          role="menuitem"
          data-ctl="단축키 보기"
          className="studio-menu-item"
          onClick={() => dispatch({ type: "close_transient" })}
        >
          단축키 보기
        </button>
      </div>
    );
  }

  return null;
}
