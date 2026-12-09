import type { KeyboardEvent, ReactElement } from "react";
import { EvidenceLevel, ValueBadge } from "@kinetra/ui";
import {
  ChevronDownIcon,
  ChevronUpIcon,
  PauseIcon,
  PlayIcon,
  RewindIcon,
  StrengthBarsSvg,
} from "../icons.tsx";
import {
  DEFAULT_FAST_STEP_MULTIPLIER,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  TIMELINE_COPY,
  type TimelineRunStatus,
  type TimelineState,
} from "./contract.ts";
import {
  deriveTimelineCapabilities,
  formatSimTimeAria,
  formatSimTimeS,
} from "./engine.ts";

/**
 * X-02b Timeline Playback Controls Component (`TimelineControls`, Issue #129).
 *
 * Follows D1-02 SC-06 (`design/briefs/sc-06.md`, `design/exports/sc-06/`) and
 * `docs/decisions/engine.md` 4.2절 D6 (A0-05):
 * - Play / Pause (`Space`)
 * - Step Back / Step Forward (`ArrowLeft` / `ArrowRight`, `Shift` for fast step)
 * - Scrub to tick via accessible `role="slider"` + range input (`aria-valuemin`, `aria-valuemax`,
 *   `aria-valuenow`, `aria-valuetext`)
 * - Reset to design pose (`Home` / `설계 자세로 리셋`) returning viewport to untouched Project pose
 * - Always-visible, non-dismissible L1 honesty badge ("1회 실행. 판정이 아닙니다") & L3 honesty line
 * - A0-05 / D6 Core real-time speed ratio badge (`시뮬 시간 ÷ 벽시계 시간`, e.g. `0.50×`),
 *   explicitly labeled as distinct from X-12 user viewing speed
 * - Zero `primary` buttons inside the timeline (SC-06 hard constraint #3)
 * - Zero raw color literals; styling uses `@kinetra/ui/tokens.css` exclusively
 */

export interface TimelineControlsProps {
  readonly state: TimelineState;
  readonly narrow?: boolean;
  readonly onPlay: () => void;
  readonly onPause: () => void;
  readonly onStepBack: (count?: number) => void;
  readonly onStepForward: (count?: number) => void;
  readonly onScrubToTick: (tick: number) => void;
  readonly onResetToDesignPose: () => void;
  readonly onRewindToStart?: () => void;
  readonly onToggleExpanded?: () => void;
  readonly onOpenVerdictCard?: () => void;
  readonly onInspectTimeProvenance?: () => void;
}

function StepBackIcon(): ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <path d="M2 2h1.5v8H2zM10 2L4.5 6 10 10z" />
    </svg>
  );
}

function StepForwardIcon(): ReactElement {
  return (
    <svg width="12" height="12" viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">
      <path d="M8.5 2H10v8H8.5zM2 2l5.5 4L2 10z" />
    </svg>
  );
}

function ResetPoseIcon(): ReactElement {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M2.5 5.5A4 4 0 1 1 3.4 8.6" />
      <path d="M1.5 2.5v3h3" />
    </svg>
  );
}

function runStatusLabel(status: TimelineRunStatus, playbackStatus: TimelineState["playbackStatus"]): string {
  if (playbackStatus === "design_pose") return "설계 자세";
  if (playbackStatus === "paused" && status === "running") return "일시정지";
  switch (status) {
    case "before_run":
      return "실행 전";
    case "running":
      return "실행 중";
    case "completed":
      return playbackStatus === "playing" ? "재생 중" : "끝남";
    case "stopped":
      return playbackStatus === "playing" ? "재생 중" : "취소됨";
    case "failed":
      return "오류";
  }
}

export function TimelineControls({
  state,
  narrow = false,
  onPlay,
  onPause,
  onStepBack,
  onStepForward,
  onScrubToTick,
  onResetToDesignPose,
  onRewindToStart,
  onToggleExpanded,
  onOpenVerdictCard,
  onInspectTimeProvenance,
}: TimelineControlsProps): ReactElement {
  const caps = deriveTimelineCapabilities(state);
  const isPlaying = state.playbackStatus === "playing";
  const minTick = state.minTick ?? 0;
  const maxTick = state.maxTick ?? 0;
  const activeTick = state.currentTick ?? minTick;
  const totalDurationS = Math.max(state.computedDurationS, state.run.plannedDurationS ?? 0);
  const progressPct =
    caps.hasFrames && maxTick > minTick
      ? Math.max(0, Math.min(100, ((activeTick - minTick) / (maxTick - minTick)) * 100))
      : caps.hasFrames && state.currentIndex >= 0
        ? 100
        : 0;
  const computedPct =
    totalDurationS > 0
      ? Math.max(0, Math.min(100, (state.computedDurationS / totalDurationS) * 100))
      : caps.hasFrames
        ? 100
        : 0;

  const l1Text = narrow ? L1_HONESTY_LABEL_NARROW : L1_HONESTY_LABEL;
  const statusText = runStatusLabel(state.runStatus, state.playbackStatus);

  const handleTogglePlayPause = (): void => {
    if (!caps.hasFrames) return;
    if (isPlaying) onPause();
    else onPlay();
  };

  const handleScrubberKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (!caps.canScrub) return;
    const step = e.shiftKey ? DEFAULT_FAST_STEP_MULTIPLIER : 1;
    if (e.key === "ArrowRight" || e.key === "ArrowUp") {
      e.preventDefault();
      onStepForward(step);
    } else if (e.key === "ArrowLeft" || e.key === "ArrowDown") {
      e.preventDefault();
      onStepBack(step);
    } else if (e.key === "Home") {
      e.preventDefault();
      if (onRewindToStart) onRewindToStart();
      else onScrubToTick(minTick);
    } else if (e.key === "End") {
      e.preventDefault();
      onScrubToTick(maxTick);
    } else if (e.key === " ") {
      e.preventDefault();
      handleTogglePlayPause();
    }
  };

  const handleToolbarKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    const target = e.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === "INPUT" ||
        target.tagName === "TEXTAREA" ||
        target.tagName === "SELECT" ||
        target.isContentEditable)
    ) {
      return;
    }
    if (e.key === " " && target?.tagName !== "BUTTON") {
      e.preventDefault();
      handleTogglePlayPause();
    } else if (e.key === "Home" && target?.getAttribute("role") !== "slider") {
      e.preventDefault();
      onResetToDesignPose();
    }
  };

  const scrubValueText = !caps.hasFrames
    ? "실행 기록 없음"
    : state.playbackStatus === "design_pose"
      ? TIMELINE_COPY.resetDesignPoseNote
      : `${formatSimTimeAria(state.currentSimTimeS)}, 틱 ${activeTick}`;

  const coreRatioText = state.coreRealtime.formattedRatio;

  return (
    <section
      role="group"
      aria-label={TIMELINE_COPY.heading}
      className={[
        "kin-timeline",
        state.expanded ? "kin-timeline--expanded" : "kin-timeline--collapsed",
        state.invalidated ? "kin-timeline--invalidated" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      data-timeline="x02b"
      data-run-status={state.runStatus}
      data-playback-status={state.playbackStatus}
      data-core-slow={state.coreRealtime.isSlowerThanRealtime ? "true" : "false"}
      data-core-ratio={
        state.coreRealtime.ratio !== null ? state.coreRealtime.ratio.toFixed(4) : "none"
      }
      data-current-tick={state.currentTick !== null ? String(state.currentTick) : "none"}
      onKeyDown={handleToolbarKeyDown}
    >
      <div className="kin-timeline__header">
        <button
          type="button"
          data-ctl={state.expanded ? TIMELINE_COPY.collapseLabel : TIMELINE_COPY.expandLabel}
          aria-label={state.expanded ? TIMELINE_COPY.collapseLabel : TIMELINE_COPY.expandLabel}
          aria-expanded={state.expanded}
          className="kin-timeline__fold"
          onClick={onToggleExpanded}
        >
          {state.expanded ? <ChevronDownIcon /> : <ChevronUpIcon />}
          <span>{TIMELINE_COPY.heading}</span>
        </button>

        <span
          className={[
            "kin-timeline__l1",
            state.invalidated ? "kin-timeline__l1--invalidated" : "",
          ]
            .filter(Boolean)
            .join(" ")}
          data-timeline-l1="true"
          data-dismissible="false"
        >
          <EvidenceLevel level="L1" narrow={narrow} />
          <span className="kin-timeline__sr-only">{l1Text}</span>
        </span>

        <span className="kin-timeline__status-chip" data-timeline-status-chip="true">
          {statusText}
        </span>

        {caps.showCoreRealtimeRatio && coreRatioText !== null && (
          <span
            className={[
              "kin-timeline__core-ratio",
              state.coreRealtime.isSlowerThanRealtime ? "kin-timeline__core-ratio--slow" : "",
            ]
              .filter(Boolean)
              .join(" ")}
            data-timeline-core-ratio="true"
            data-core-ratio-value={state.coreRealtime.ratio?.toFixed(4)}
            title={`${TIMELINE_COPY.coreSpeedLabel} (${TIMELINE_COPY.coreSpeedFormulaNote})`}
            aria-label={`${TIMELINE_COPY.coreSpeedLabel} ${coreRatioText}. ${TIMELINE_COPY.coreSpeedFormulaNote}`}
          >
            <span className="kin-timeline__core-ratio-label">{TIMELINE_COPY.coreSpeedLabel}</span>
            <span className="kin-timeline__mono" data-timeline-core-ratio-text="true">
              {coreRatioText}
            </span>
            {state.coreRealtime.isSlowerThanRealtime && (
              <span className="kin-timeline__core-slow-tag">느린 배속</span>
            )}
          </span>
        )}

        {state.invalidated && (
          <span className="kin-timeline__invalid-band" data-timeline-invalid="true">
            {TIMELINE_COPY.invalidatedBanner}
          </span>
        )}

        <span className="kin-timeline__spacer" />

        {onOpenVerdictCard && (
          <button
            type="button"
            data-ctl="판정 카드 열기"
            className="kin-timeline__action-btn"
            onClick={onOpenVerdictCard}
          >
            판정 카드 열기
          </button>
        )}

        <span className="kin-timeline__l3" data-timeline-l3="true">
          <StrengthBarsSvg filledCount={0} />
          <span className="kin-timeline__mono">L3</span>
          <span>{L3_HONESTY_LABEL}</span>
        </span>
      </div>

      {state.expanded && (
        <div className="kin-timeline__body">
          <div className="kin-timeline__transport" role="toolbar" aria-label="타임라인 재생 조작">
            <button
              type="button"
              data-ctl="재생/일시정지"
              data-timeline-btn="play-pause"
              aria-label={
                !caps.hasFrames
                  ? `${TIMELINE_COPY.playLabel}. ${TIMELINE_COPY.noRunRecord}`
                  : isPlaying
                    ? TIMELINE_COPY.pauseLabel
                    : TIMELINE_COPY.playLabel
              }
              aria-pressed={isPlaying}
              aria-disabled={!caps.hasFrames ? "true" : undefined}
              aria-keyshortcuts="Space"
              className="kin-timeline__icon-btn"
              onClick={handleTogglePlayPause}
            >
              {isPlaying ? <PauseIcon /> : <PlayIcon />}
            </button>

            <button
              type="button"
              data-ctl={TIMELINE_COPY.stepBackLabel}
              data-timeline-btn="step-back"
              aria-label={
                caps.canStepBack
                  ? TIMELINE_COPY.stepBackLabel
                  : `${TIMELINE_COPY.stepBackLabel}. 이동할 이전 틱이 없습니다`
              }
              aria-disabled={!caps.canStepBack ? "true" : undefined}
              aria-keyshortcuts="ArrowLeft"
              className="kin-timeline__icon-btn"
              onClick={() => {
                if (caps.canStepBack) onStepBack(1);
              }}
            >
              <StepBackIcon />
            </button>

            <button
              type="button"
              data-ctl={TIMELINE_COPY.stepForwardLabel}
              data-timeline-btn="step-forward"
              aria-label={
                caps.canStepForward
                  ? TIMELINE_COPY.stepForwardLabel
                  : `${TIMELINE_COPY.stepForwardLabel}. 이동할 다음 틱이 없습니다`
              }
              aria-disabled={!caps.canStepForward ? "true" : undefined}
              aria-keyshortcuts="ArrowRight"
              className="kin-timeline__icon-btn"
              onClick={() => {
                if (caps.canStepForward) onStepForward(1);
              }}
            >
              <StepForwardIcon />
            </button>

            {onRewindToStart && (
              <button
                type="button"
                data-ctl={TIMELINE_COPY.resetToStartLabel}
                data-timeline-btn="rewind-start"
                aria-label={
                  caps.hasFrames
                    ? TIMELINE_COPY.resetToStartLabel
                    : `${TIMELINE_COPY.resetToStartLabel}. ${TIMELINE_COPY.noRunRecord}`
                }
                aria-disabled={!caps.hasFrames ? "true" : undefined}
                className="kin-timeline__icon-btn"
                onClick={() => {
                  if (caps.hasFrames) onRewindToStart();
                }}
              >
                <RewindIcon />
              </button>
            )}

            <button
              type="button"
              data-ctl={TIMELINE_COPY.resetToDesignPoseLabel}
              data-timeline-btn="reset-design-pose"
              aria-label={TIMELINE_COPY.resetToDesignPoseLabel}
              aria-disabled={!caps.canResetToDesignPose ? "true" : undefined}
              aria-keyshortcuts="Home"
              className="kin-timeline__reset-btn"
              onClick={() => {
                if (caps.canResetToDesignPose) onResetToDesignPose();
              }}
            >
              <ResetPoseIcon />
              <span>{TIMELINE_COPY.resetToDesignPoseLabel}</span>
            </button>

            <div className="kin-timeline__readout" data-timeline-readout="true">
              <span className="kin-timeline__mono" data-timeline-time="true">
                {formatSimTimeS(state.currentSimTimeS)}
              </span>
              <span className="kin-timeline__sep">/</span>
              <span className="kin-timeline__mono" data-timeline-duration="true">
                {formatSimTimeS(totalDurationS)}
              </span>
              <span className="kin-timeline__tick-badge" data-timeline-tick="true">
                {state.currentTick !== null ? `틱 ${state.currentTick}` : "설계 자세"}
              </span>
            </div>
          </div>

          <div className="kin-timeline__track-area">
            <div
              role="slider"
              tabIndex={0}
              data-ctl="시간 탐색 스크러버"
              data-timeline-scrubber="true"
              aria-label={TIMELINE_COPY.scrubberLabel}
              aria-disabled={!caps.canScrub ? "true" : undefined}
              aria-valuemin={minTick}
              aria-valuemax={maxTick}
              aria-valuenow={activeTick}
              aria-valuetext={scrubValueText}
              className="kin-timeline__scrubber"
              onKeyDown={handleScrubberKeyDown}
            >
              <div className="kin-timeline__rail" />
              <div
                className="kin-timeline__computed"
                style={{ width: `${computedPct}%` }}
              />
              {state.runStatus === "running" && computedPct < 100 && (
                <div
                  className="kin-timeline__pending"
                  style={{ left: `${computedPct}%`, right: 0 }}
                />
              )}
              <div
                className="kin-timeline__thumb"
                style={{ left: `${progressPct}%` }}
              />
              <input
                type="range"
                aria-label="틱 스크러버 입력"
                data-timeline-range="true"
                className="kin-timeline__range-input"
                min={minTick}
                max={maxTick}
                step={Math.max(1, state.run.frameEveryTicks ?? 1)}
                value={activeTick}
                disabled={!caps.canScrub}
                onChange={(e) => {
                  const nextTick = Number(e.target.value);
                  if (Number.isFinite(nextTick)) {
                    onScrubToTick(nextTick);
                  }
                }}
              />
            </div>

            <div className="kin-timeline__track-meta">
              {!caps.hasFrames ? (
                <span className="kin-timeline__note">{TIMELINE_COPY.noRunRecord}</span>
              ) : state.coreRealtime.isSlowerThanRealtime && coreRatioText !== null ? (
                <span className="kin-timeline__note" data-timeline-slow-note="true">
                  {TIMELINE_COPY.coreSlowNote} ({TIMELINE_COPY.coreSpeedLabel} {coreRatioText})
                </span>
              ) : state.runStatus === "running" ? (
                <span className="kin-timeline__note">{TIMELINE_COPY.computingNotice}</span>
              ) : (
                <span className="kin-timeline__note">
                  {TIMELINE_COPY.coreSpeedFormulaNote}
                </span>
              )}
            </div>
          </div>

          <div className="kin-timeline__provenance">
            <ValueBadge
              kind="sim"
              data-ctl="눈금 시뮬 배지"
              aria-label="값 배지 시뮬. 시간의 근거(시드, 시간 간격)를 엽니다"
              onClick={onInspectTimeProvenance}
            />
          </div>
        </div>
      )}

      <span
        className="kin-timeline__sr-only"
        role="status"
        aria-live="polite"
        data-timeline-live-region="true"
      >
        {state.announcement}
      </span>
    </section>
  );
}
