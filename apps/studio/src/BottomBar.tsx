import type { Dispatch, ReactElement } from "react";
import type { ShellAction, ShellState } from "./state.ts";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  MicIcon,
  PauseIcon,
  PlayIcon,
  RewindIcon,
  StrengthBarsSvg,
} from "./icons.tsx";

interface BottomBarProps {
  readonly state: ShellState;
  readonly dispatch: Dispatch<ShellAction>;
}

function L3HonestyLine(): ReactElement {
  return (
    <span className="studio-l3-line">
      <StrengthBarsSvg filledCount={0} />
      <span className="studio-mono">L3</span>실물 검증 없음
    </span>
  );
}

function L1TimelinePill(): ReactElement {
  return (
    <div className="studio-timeline-pill-l1">
      <StrengthBarsSvg filledCount={2} />
      L1 · 1회 실행. 판정이 아닙니다
    </div>
  );
}

export function BottomBar({ state, dispatch }: BottomBarProps): ReactElement {
  const showL1Pill = state.mode === "run" || state.mode === "halo";
  const showOpenVerdictBtn = state.mode === "run" || state.mode === "halo";
  const playbackDisabled = !state.hasRunSample;
  const playbackDisabledReason =
    state.mode === "judge" ? "재생할 표본이 없습니다" : "아직 실행한 기록이 없습니다";

  return (
    <>
      <div role="group" aria-label="에이전트 바" className="studio-agent-bar">
        <button
          type="button"
          data-ctl="마이크"
          aria-label="음성 입력 시작"
          className="studio-mic-btn"
        >
          <MicIcon />
        </button>
        <div className="studio-agent-field">
          <input
            data-ctl="에이전트 입력창"
            aria-label="에이전트에게 요청하기"
            placeholder="에이전트에게 요청하기"
            value={state.agentInput}
            className="studio-agent-input"
            onChange={(e) => dispatch({ type: "set_agent_input", value: e.target.value })}
          />
          <kbd className="studio-kbd">Enter</kbd>
          <span className="studio-agent-hint">보내기</span>
        </div>
      </div>

      {!state.timelineOpen ? (
        <div role="group" aria-label="타임라인" className="studio-timeline-collapsed">
          <button
            type="button"
            data-ctl="타임라인 펼치기"
            aria-label="타임라인 펼치기"
            aria-expanded="false"
            className="studio-timeline-toggle"
            onClick={() => dispatch({ type: "toggle_timeline" })}
          >
            <ChevronUpIcon />
            타임라인
          </button>

          {state.mode === "run" ? (
            <L1TimelinePill />
          ) : (
            <span className="studio-timeline-note">
              {state.mode === "build"
                ? "조립 중에는 물리가 꺼져 있습니다"
                : state.mode === "judge"
                  ? "판정 표본이 없습니다"
                  : "판정 없음: 1회 실행"}
            </span>
          )}

          <L3HonestyLine />
        </div>
      ) : (
        <div role="group" aria-label="타임라인" className="studio-timeline-expanded">
          <div className="studio-timeline-toolbar">
            <button
              type="button"
              data-ctl="타임라인 접기"
              aria-label="타임라인 접기"
              aria-expanded="true"
              className="studio-timeline-toggle"
              onClick={() => dispatch({ type: "toggle_timeline" })}
            >
              <ChevronDownIcon />
              타임라인
            </button>

            <button
              type="button"
              data-ctl="재생"
              aria-label={playbackDisabled ? `재생. ${playbackDisabledReason}` : "재생"}
              aria-disabled={playbackDisabled ? "true" : undefined}
              className="studio-icon-btn studio-icon-btn--sm"
            >
              <PlayIcon />
            </button>
            <button
              type="button"
              data-ctl="일시정지"
              aria-label={playbackDisabled ? `일시정지. ${playbackDisabledReason}` : "일시정지"}
              aria-disabled={playbackDisabled ? "true" : undefined}
              className="studio-icon-btn studio-icon-btn--sm"
            >
              <PauseIcon />
            </button>
            <button
              type="button"
              data-ctl="되감기"
              aria-label={
                playbackDisabled
                  ? `처음으로 되감기. ${playbackDisabledReason}`
                  : "처음으로 되감기"
              }
              aria-disabled={playbackDisabled ? "true" : undefined}
              className="studio-icon-btn studio-icon-btn--sm"
            >
              <RewindIcon />
            </button>

            {showL1Pill && <L1TimelinePill />}

            <span className="studio-spacer" />

            {showOpenVerdictBtn && (
              <button
                type="button"
                data-ctl="판정 카드 열기"
                className="studio-timeline-verdict-btn"
                onClick={() => dispatch({ type: "open_verdict_panel" })}
              >
                판정 카드 열기
              </button>
            )}

            <L3HonestyLine />
          </div>

          <div className="studio-timeline-track-empty">
            <div aria-hidden="true" className="studio-timeline-axis" />
            <div className="studio-timeline-empty-msg">
              {state.mode === "judge"
                ? "판정 표본이 없습니다. 판정을 실행하면 표본 중 하나를 여기서 재생합니다."
                : state.mode === "build"
                  ? "조립 중에는 물리가 꺼져 있습니다."
                  : "1회 실행 기록이 없습니다. 상단바의 주 행동으로 실행하면 타임라인이 채워집니다."}
            </div>
          </div>
        </div>
      )}
    </>
  );
}
