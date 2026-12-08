/**
 * Goal condition satisfaction timeline display (`J-02b`, issue #168).
 *
 * Displays per-condition satisfaction (`충족` / `실패` / `판단 불가`) on the run timeline axis
 * alongside the non-dismissible L1 single-run honesty statement
 * (`"1회 실행의 조건 평가이며 판정이 아닙니다"`, V1) and `시뮬` ValueBadge (V5).
 */

import { EvidenceLevel, ValueBadge } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useMemo } from "react";
import {
  buildGoalTimelineTrack,
  formatGoalNumber,
  type GoalEvalResult,
  type GoalTimelineMarker,
} from "./contract.ts";

export interface GoalTimelineTrackProps {
  readonly evalResult: GoalEvalResult;
  /** Optional total duration of the run [s]; defaults to max decided time. */
  readonly runDurationS?: number;
  /** Optional scrub/seek callback when clicking a decided condition marker. */
  readonly onSeekTick?: (tick: number, conditionId: string) => void;
  /** Optional ValueBadge inspection callback (V5). */
  readonly onInspectBadge?: (label: string, badgeKind: "sim") => void;
}

function formatTickTime(marker: GoalTimelineMarker): string {
  if (marker.timeS === null || marker.tick === null) {
    return "시점 미정";
  }
  return `${formatGoalNumber(marker.timeS, 3)} s (틱 ${marker.tick})`;
}

export function GoalTimelineTrack({
  evalResult,
  runDurationS,
  onSeekTick,
  onInspectBadge,
}: GoalTimelineTrackProps): ReactElement {
  const track = useMemo(
    () => buildGoalTimelineTrack(evalResult, runDurationS),
    [evalResult, runDurationS],
  );

  const positionedMarkers = track.markers.filter((m) => m.normalizedPosition !== null);

  return (
    <section
      className="kin-goal-timeline"
      role="region"
      aria-label="성공 조건 타임라인 충족 표시"
      data-goal-timeline="1"
      data-goal-status={track.overallStatus}
      data-evidence-level="L1"
    >
      <header className="kin-goal-timeline__head">
        <div className="kin-goal-timeline__title-wrap">
          <span className="kin-goal-timeline__title">조건 충족 타임라인</span>
          <span
            className={`kin-goal-status-pill kin-goal-status-pill--${track.overallStatus}`}
            data-goal-overall-status={track.overallStatus}
          >
            {track.overallStatusLabel}
            {track.overallTimeS !== null && track.overallTick !== null
              ? ` · ${formatGoalNumber(track.overallTimeS, 3)} s`
              : ""}
          </span>
        </div>

        <ValueBadge
          kind="sim"
          aria-label="조건 평가 측정값 출처 배지 시뮬"
          onClick={
            onInspectBadge ? () => onInspectBadge("조건 평가 결과", "sim") : undefined
          }
        />
      </header>

      {/* Non-dismissible L1 single-run honesty banner (V1) */}
      <div
        className="kin-goal-timeline__honesty"
        role="status"
        data-goal-timeline-honesty="1"
        data-dismissible="false"
      >
        <EvidenceLevel level="L1" narrow />
        <span>{track.honestyLabel}</span>
      </div>

      {/* Horizontal timeline axis with decided condition markers */}
      <div
        className="kin-goal-timeline__axis-wrap"
        data-goal-timeline-axis="1"
        aria-label={`실행 타임라인 0 s ~ ${formatGoalNumber(track.durationS, 3)} s`}
      >
        <div className="kin-goal-timeline__axis-line" aria-hidden="true" />
        {positionedMarkers.map((marker) => {
          const leftPct = `${((marker.normalizedPosition ?? 0) * 100).toFixed(2)}%`;
          return (
            <button
              key={marker.conditionId}
              type="button"
              className={`kin-goal-timeline__marker kin-goal-timeline__marker--${marker.status}`}
              style={{ left: leftPct }}
              data-goal-timeline-marker={marker.conditionId}
              data-marker-status={marker.status}
              data-marker-tick={marker.tick ?? undefined}
              data-earliest-failure={marker.isEarliestFailure ? "true" : undefined}
              aria-label={`${marker.conditionId} (${marker.kindLabel}): ${marker.statusLabel}, ${formatTickTime(marker)}`}
              title={`${marker.conditionId} · ${marker.statusLabel} · ${formatTickTime(marker)}`}
              onClick={
                onSeekTick && marker.tick !== null
                  ? () => onSeekTick(marker.tick!, marker.conditionId)
                  : undefined
              }
            />
          );
        })}
      </div>

      {/* Per-condition breakdown */}
      <ul className="kin-goal-timeline__rows" data-goal-timeline-list="1">
        {track.markers.map((marker) => (
          <li
            key={marker.conditionId}
            className="kin-goal-timeline__row"
            data-goal-timeline-row={marker.conditionId}
            data-row-status={marker.status}
          >
            <span
              className={`kin-goal-status-pill kin-goal-status-pill--${marker.status}`}
            >
              {marker.statusLabel}
            </span>

            <div className="kin-goal-timeline__row-body">
              <div className="kin-goal-timeline__row-title">
                <span className="kin-goal-editor__mono">{marker.conditionId}</span>
                <span>· {marker.kindLabel}</span>
                {marker.measuredSummary && (
                  <span className="kin-goal-editor__mono">({marker.measuredSummary})</span>
                )}
              </div>
              <span className="kin-goal-timeline__row-reason">{marker.reason}</span>
            </div>

            {marker.tick !== null && onSeekTick ? (
              <button
                type="button"
                className="kin-goal-timeline__row-time"
                data-goal-seek={marker.conditionId}
                onClick={() => onSeekTick(marker.tick!, marker.conditionId)}
              >
                {formatTickTime(marker)}
              </button>
            ) : (
              <span className="kin-goal-timeline__row-time">{formatTickTime(marker)}</span>
            )}
          </li>
        ))}
      </ul>

      {/* Sampling & approximation labels from J-02a */}
      {track.labels.length > 0 && (
        <ul className="kin-goal-timeline__labels" data-goal-timeline-labels="1">
          {track.labels.map((label, idx) => (
            <li key={`goal-label-${idx}`}>{label}</li>
          ))}
        </ul>
      )}
    </section>
  );
}
