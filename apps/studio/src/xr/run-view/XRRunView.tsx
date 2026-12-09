import type { MassProperties, Project, RunRequest, Source } from "@kinetra/schemas";
import { EvidenceLevel, VALUE_BADGE_LABELS, ValueBadge, type ValueBadgeKind } from "@kinetra/ui";
import type { ReactElement } from "react";
import { useEffect, useMemo, useState } from "react";
import { MicIcon, PauseIcon, PlayIcon, RewindIcon } from "../../icons.tsx";
import type { TimelineRunStatus } from "../../timeline/contract.ts";
import { formatSimTimeAria, formatSimTimeS } from "../../timeline/engine.ts";
import {
  SC11_XR_RUN_VIEW_METRICS,
  XR_RUN_VIEW_COPY,
  XR_RUN_VIEW_UI_PROVENANCE,
  type XRBodyTrajectoryTrail,
  type XRPerformanceBudgetStatus,
  type XRRunSpatialNodePose,
  type XRRunViewBadgeInspection,
  type XRRunViewState,
} from "./contract.ts";
import { XRRunViewController } from "./controller.ts";
import "./run-view.css";

/**
 * Self-contained React WebXR Spatial Run View (`XRRunView`, `XR-05`, Issue #220).
 *
 * Implements `design/briefs/sc-11.md` (S10 실행 보기 L1, S9 증거 띠, §0, §2.1, §4, §6):
 * - World-anchored Spatial L1 Honesty Banner (`"1회 실행. 판정이 아닙니다"` / narrow
 *   `"1회 실행 · 판정 아님"`, `headLocked: false`, `dismissible: false`) + always-visible L3
 *   `"실물 검증 없음"` line. Never displays `p_success` or L2 verdict codes (V1).
 * - Spatial replay stage visualization showing live projected body poses (`+Y-up` stage space)
 *   and toggleable trajectory trails (`XRBodyTrajectoryTrail`).
 * - World-anchored spatial V5 provenance badge overlays (`ValueBadge` with SI units and clickable
 *   source popover).
 * - SC-11 S10 palette controls: `조립으로`, `▶ 1회 실행` (the ONLY `primary` button),
 *   `재생`/`일시정지`, `이전 틱`/`다음 틱`, `리셋`, `마이크`, `접기`/`펼치기`, plus accessible
 *   timeline scrubber and D6 core real-time ratio indicator.
 * - Performance budget indicators (target Hz, frame budget ms, measured avg/p95 ms, dropped frames,
 *   body & trail vertex counts, explicit `[확인 필요]` hardware verification notice).
 */

const BADGE_HONESTY_NOTES: Readonly<Record<ValueBadgeKind, string>> = Object.freeze({
  sim: "코어 시뮬레이션 프레임에서 계산된 값입니다. 1회 미리보기이며 판정이 아닙니다.",
  cite: "세션·문서 출처가 기록된 인용 값입니다.",
  default: "사용자가 정하지 않아 시스템이 넣은 기본값입니다.",
  declared: "사용자가 직접 선언한 값입니다.",
  estimate: "근사 추정 값입니다.",
});

const SIM_TIME_SOURCE: Source = Object.freeze({
  ref: "kinetra:core:run-stream:sim_time_s",
  locator: "코어 허브 실행 프레임의 시뮬레이션 시각(sim_time_s)",
});

const PERF_MEASURE_SOURCE: Source = Object.freeze({
  ref: "webxr:session:requestAnimationFrame-delta",
  locator: "WebXR 세션 프레임 간격 측정값 (에뮬레이터 시 실기 검증 필요)",
});

const PERF_STATUS_LABELS: Readonly<Record<XRPerformanceBudgetStatus, string>> = Object.freeze({
  unmeasured: "측정 대기",
  within_budget: "예산 내",
  warning: "예산 근접",
  over_budget: "예산 초과",
});

function formatRunStatusLabel(
  status: TimelineRunStatus,
  playbackStatus: XRRunViewState["playbackStatus"],
): string {
  if (playbackStatus === "design_pose") return "설계 자세";
  if (playbackStatus === "paused" && status === "running") return "일시정지";
  switch (status) {
    case "before_run":
      return "실행 전";
    case "running":
      return "실행 중";
    case "completed":
      return playbackStatus === "playing" ? "재생 중" : "완료";
    case "stopped":
      return playbackStatus === "playing" ? "재생 중" : "중지됨";
    case "failed":
      return "오류";
  }
}

interface StageViewportProjection {
  readonly projectPoint: (x: number, y: number) => { readonly sx: number; readonly sy: number };
}

function createStageViewportProjection(
  nodes: readonly XRRunSpatialNodePose[],
  trails: readonly XRBodyTrajectoryTrail[],
): StageViewportProjection {
  let minX = -1;
  let maxX = 1;
  let minY = 0;
  let maxY = 1.5;

  const include = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const node of nodes) {
    include(node.stagePositionYUp.x, node.stagePositionYUp.y);
  }
  for (const trail of trails) {
    for (const pt of trail.points) {
      include(pt.stagePositionYUp.x, pt.stagePositionYUp.y);
    }
  }

  const spanX = Math.max(0.5, maxX - minX);
  const spanY = Math.max(0.5, maxY - minY);
  const padX = spanX * 0.12;
  const padY = spanY * 0.15;
  const x0 = minX - padX;
  const x1 = maxX + padX;
  const y0 = minY - padY;
  const y1 = maxY + padY;

  const width = 440;
  const height = 160;
  const margin = 12;

  return {
    projectPoint(x: number, y: number) {
      const nx = (x - x0) / Math.max(1e-6, x1 - x0);
      const ny = (y - y0) / Math.max(1e-6, y1 - y0);
      return {
        sx: margin + nx * (width - margin * 2),
        sy: height - margin - ny * (height - margin * 2),
      };
    },
  };
}

export interface XRRunViewProps {
  /** External stateful controller (recommended for WebXR session & emulator integration). */
  readonly controller?: XRRunViewController;
  /** Convenience standalone read-only Project snapshot when not passing `controller`. */
  readonly project?: Project | null;
  /** Optional server `MassProperties` keyed by `instanceId` in standalone mode. */
  readonly massPropertiesByInstance?: Readonly<Record<string, MassProperties>> | null;
  /** Use narrow L1 honesty phrase (`"1회 실행 · 판정 아님"`) for compact layouts (never hidden). */
  readonly narrowEvidence?: boolean;
  /** Optional callback when `▶ 1회 실행` is triggered in standalone mode. */
  readonly onRunRequest?: (request: RunRequest) => void;
  /** Optional callback when `조립으로` is triggered in standalone mode. */
  readonly onReturnToAssemble?: () => void;
  /** Optional callback when `마이크` is triggered in standalone mode. */
  readonly onMicTrigger?: () => void;
  readonly className?: string;
}

export function XRRunView({
  controller: externalController,
  project,
  massPropertiesByInstance,
  narrowEvidence = false,
  onRunRequest,
  onReturnToAssemble,
  onMicTrigger,
  className,
}: XRRunViewProps): ReactElement {
  const internalController = useMemo(() => {
    if (externalController) return null;
    return new XRRunViewController({
      project: project ?? null,
      massPropertiesByInstance: massPropertiesByInstance ?? null,
      onRunRequest,
      onReturnToAssemble,
      onMicTrigger,
    });
    // Only instantiate once for standalone usage when no external controller is supplied.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [externalController]);

  const activeController = externalController ?? internalController!;

  useEffect(() => {
    if (!internalController) return;
    internalController.setProject(project ?? null);
    internalController.setMassProperties(massPropertiesByInstance ?? null);
  }, [internalController, project, massPropertiesByInstance]);

  useEffect(() => {
    return () => {
      internalController?.dispose();
    };
  }, [internalController]);

  const [state, setState] = useState<XRRunViewState>(() => activeController.state);

  useEffect(() => {
    setState(activeController.state);
    return activeController.subscribe(setState);
  }, [activeController]);

  const {
    capabilities,
    performanceBudget,
    spatialHonestyBanner,
    spatialNodes,
    trails,
    v5Overlays,
  } = state;

  const isPlaying = state.playbackStatus === "playing";
  const minTick = state.minTick ?? 0;
  const maxTick = state.maxTick ?? 0;
  const activeTick = state.currentTick ?? minTick;
  const totalDurationS = Math.max(state.computedDurationS, state.plannedDurationS ?? 0);
  const stageProjection = createStageViewportProjection(spatialNodes, trails);
  const utilizationPct =
    performanceBudget.budgetUtilization !== null
      ? Math.min(100, Math.round(performanceBudget.budgetUtilization * 100))
      : 0;

  const inspectItem = (item: XRRunViewBadgeInspection): void => {
    activeController.inspectBadge(item);
  };

  return (
    <section
      className={className ? `kin-xr-run ${className}` : "kin-xr-run"}
      role="region"
      aria-label={XR_RUN_VIEW_COPY.panelAriaLabel}
      data-testid="xr-run-view"
      data-mode={state.mode}
      data-collapsed={state.collapsed ? "true" : "false"}
      data-run-status={state.runStatus}
      data-playback-status={state.playbackStatus}
      data-editing-locked={state.editingLocked ? "true" : "false"}
      data-manual-control-supported="false"
      data-physics-duplicated="false"
      data-head-locked="false"
      data-primary-button-count="1"
      data-min-hit-px={SC11_XR_RUN_VIEW_METRICS.minHitTargetPx}
      data-panel-width-px={SC11_XR_RUN_VIEW_METRICS.panelWidthPx}
      data-ui-library={XR_RUN_VIEW_UI_PROVENANCE.libraryName}
      data-ui-license={XR_RUN_VIEW_UI_PROVENANCE.license}
    >
      {/* 1. World-Anchored Spatial L1 Honesty Banner (ALWAYS visible, non-dismissible, headLocked: false) */}
      <div
        className="kin-xr-run__spatial-banner"
        role="region"
        aria-label={XR_RUN_VIEW_COPY.spatialBannerAriaLabel}
        data-testid="xr-run-spatial-banner"
        data-head-locked={spatialHonestyBanner.headLocked ? "true" : "false"}
        data-dismissible="false"
        data-stage-x={spatialHonestyBanner.poseStageYUp.position.x.toFixed(3)}
        data-stage-y={spatialHonestyBanner.poseStageYUp.position.y.toFixed(3)}
        data-stage-z={spatialHonestyBanner.poseStageYUp.position.z.toFixed(3)}
      >
        <div className="kin-xr-run__spatial-banner-top">
          <EvidenceLevel level="L1" narrow={narrowEvidence} announce />
          <span className="kin-xr-run__run-status-pill" data-testid="xr-run-status-pill">
            {formatRunStatusLabel(state.runStatus, state.playbackStatus)}
          </span>
        </div>
        <div className="kin-xr-run__l3-row" data-testid="xr-run-l3-line">
          <span>{XR_RUN_VIEW_COPY.l3HonestyDetail}</span>
          <span>판정 없음</span>
        </div>
      </div>

      {/* Offline / Invalidated / Error honest banners */}
      {!state.engineOnline ? (
        <div
          className="kin-xr-run__banner kin-xr-run__banner--warning"
          role="alert"
          data-testid="xr-run-offline-banner"
        >
          {XR_RUN_VIEW_COPY.offlineBanner}
        </div>
      ) : null}

      {state.invalidated ? (
        <div
          className="kin-xr-run__banner kin-xr-run__banner--warning"
          role="status"
          data-testid="xr-run-invalidated-banner"
        >
          {XR_RUN_VIEW_COPY.invalidatedBanner}
        </div>
      ) : null}

      {state.lastError ? (
        <div
          className="kin-xr-run__banner kin-xr-run__banner--danger"
          role="alert"
          data-testid="xr-run-error-banner"
        >
          {state.lastError}
        </div>
      ) : null}

      {/* 2. Collapsed wrist strip (SC-11 S2/S10) OR full spatial run-view surface */}
      {state.collapsed ? (
        <div
          className="kin-xr-run__btn-row"
          role="toolbar"
          aria-label="XR 실행 보기 축소 손목 띠"
          data-testid="xr-run-collapsed-strip"
        >
          <button
            type="button"
            className="kin-xr-run__btn"
            data-testid="xr-run-expand-btn"
            data-button-variant="secondary"
            onClick={() => activeController.triggerAction("toggle_collapsed")}
          >
            {XR_RUN_VIEW_COPY.expandLabel}
          </button>
          <button
            type="button"
            className="kin-xr-run__btn kin-xr-run__btn--primary"
            data-testid="xr-run-start-btn"
            data-button-variant="primary"
            disabled={!state.engineOnline}
            title={
              state.engineOnline
                ? "현재 설계의 1회 미리보기 실행을 시작합니다"
                : XR_RUN_VIEW_COPY.offlineBanner
            }
            onClick={() => activeController.triggerAction("start_run")}
          >
            {XR_RUN_VIEW_COPY.runOnceLabel}
          </button>
          <button
            type="button"
            className="kin-xr-run__btn kin-xr-run__btn--ghost"
            data-testid="xr-run-mic-btn"
            data-button-variant="ghost"
            onClick={() => activeController.triggerAction("trigger_mic")}
          >
            <MicIcon />
            <span>{XR_RUN_VIEW_COPY.micLabel}</span>
          </button>
        </div>
      ) : (
        <>
          {/* 2a. Spatial Replay Stage + Trajectory Trails */}
          <div
            className="kin-xr-run__stage-card"
            data-testid="xr-run-spatial-stage"
            data-node-count={spatialNodes.length}
            data-trail-count={trails.length}
            data-trails-enabled={state.trailsEnabled ? "true" : "false"}
          >
            <div className="kin-xr-run__stage-header">
              <h2 className="kin-xr-run__section-title">공간 리플레이 미리보기</h2>
              <span className="kin-xr-run__caption">
                배율 {state.workbenchTransform.scale.toFixed(2)}× · 강체 {spatialNodes.length}개
              </span>
            </div>

            <svg
              className="kin-xr-run__stage-svg"
              viewBox="0 0 440 160"
              role="img"
              aria-label={`XR 공간 리플레이 장면 (강체 ${spatialNodes.length}개, 궤적 ${trails.length}개)`}
              data-testid="xr-run-stage-svg"
            >
              <line className="kin-xr-run__stage-grid" x1="12" y1="148" x2="428" y2="148" />
              <line className="kin-xr-run__stage-grid" x1="220" y1="12" x2="220" y2="148" />

              {state.trailsEnabled
                ? trails.map((trail) => {
                    const polyPoints = trail.points
                      .map((pt) => {
                        const projected = stageProjection.projectPoint(
                          pt.stagePositionYUp.x,
                          pt.stagePositionYUp.y,
                        );
                        return `${projected.sx.toFixed(1)},${projected.sy.toFixed(1)}`;
                      })
                      .join(" ");
                    return (
                      <polyline
                        key={trail.bodyId}
                        className="kin-xr-run__trail-path"
                        points={polyPoints}
                        data-testid={`xr-run-trail-${trail.bodyId}`}
                        data-point-count={trail.points.length}
                      />
                    );
                  })
                : null}

              {spatialNodes.map((node) => {
                const pt = stageProjection.projectPoint(
                  node.stagePositionYUp.x,
                  node.stagePositionYUp.y,
                );
                return (
                  <g
                    key={node.instanceId}
                    data-testid={`xr-run-node-${node.instanceId}`}
                    data-pose-source={node.poseSource}
                    data-stage-x={node.stagePositionYUp.x.toFixed(3)}
                    data-stage-y={node.stagePositionYUp.y.toFixed(3)}
                    data-stage-z={node.stagePositionYUp.z.toFixed(3)}
                  >
                    <circle
                      className={
                        node.poseSource === "live_frame"
                          ? "kin-xr-run__node-dot"
                          : "kin-xr-run__node-dot kin-xr-run__node-dot--design"
                      }
                      cx={pt.sx}
                      cy={pt.sy}
                      r={6}
                    />
                    <text
                      className="kin-xr-run__node-label"
                      x={pt.sx + 9}
                      y={pt.sy + 4}
                    >
                      {node.partName}
                    </text>
                  </g>
                );
              })}
            </svg>

            {state.trailsEnabled && trails.length > 0 ? (
              <ul className="kin-xr-run__trail-list" data-testid="xr-run-trail-summary">
                {trails.map((trail) => (
                  <li
                    key={trail.bodyId}
                    className="kin-xr-run__trail-row"
                    data-testid={`xr-run-trail-row-${trail.bodyId}`}
                  >
                    <span>
                      {trail.label} 궤적 ({trail.points.length}점)
                    </span>
                    <span className="kin-xr-run__v5-value-wrap">
                      <span className="kin-xr-run__mono">
                        {trail.totalArcLengthM.toFixed(2)} m · 최고 {trail.peakSpeedMps.toFixed(2)} m/s
                      </span>
                      <ValueBadge
                        kind="sim"
                        stale={!state.engineOnline}
                        data-testid={`xr-run-trail-badge-${trail.bodyId}`}
                        aria-label={`${VALUE_BADGE_LABELS.sim}. ${trail.label} 궤적 근거 열기`}
                        onClick={() =>
                          inspectItem({
                            id: `trail-${trail.bodyId}`,
                            label: `${trail.label} 이동 거리`,
                            valueText: trail.totalArcLengthM.toFixed(2),
                            unit: "m",
                            badge: "sim",
                            stale: !state.engineOnline,
                            source: trail.source,
                          })
                        }
                      />
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>

          {/* 2b. World-Anchored Spatial V5 Badge Overlays */}
          {state.v5OverlaysEnabled && v5Overlays.length > 0 ? (
            <div
              className="kin-xr-run__v5-list"
              role="region"
              aria-label="공간 V5 값 배지 오버레이"
              data-testid="xr-run-v5-overlays"
            >
              {v5Overlays.map((overlay) => (
                <div
                  key={overlay.id}
                  className="kin-xr-run__v5-row"
                  data-testid={`xr-run-v5-overlay-${overlay.id}`}
                  data-head-locked="false"
                  data-stage-x={overlay.stagePositionYUp.x.toFixed(3)}
                  data-stage-y={overlay.stagePositionYUp.y.toFixed(3)}
                  data-stage-z={overlay.stagePositionYUp.z.toFixed(3)}
                >
                  <span>{overlay.label}</span>
                  <span className="kin-xr-run__v5-value-wrap">
                    <span className="kin-xr-run__mono">
                      {overlay.valueText} {overlay.unit}
                    </span>
                    {overlay.badge === "sim" ? (
                      <ValueBadge
                        kind="sim"
                        stale={overlay.stale}
                        modifier={overlay.badgeModifier}
                        data-testid={`xr-run-v5-badge-${overlay.id}`}
                        aria-label={`${VALUE_BADGE_LABELS.sim}. ${overlay.label} 근거 열기`}
                        onClick={() =>
                          inspectItem({
                            id: overlay.id,
                            label: overlay.label,
                            valueText: overlay.valueText,
                            unit: overlay.unit,
                            badge: overlay.badge,
                            badgeModifier: overlay.badgeModifier,
                            stale: overlay.stale,
                            source: overlay.source,
                          })
                        }
                      />
                    ) : (
                      <ValueBadge
                        kind={overlay.badge}
                        modifier={overlay.badgeModifier}
                        data-testid={`xr-run-v5-badge-${overlay.id}`}
                        aria-label={`${VALUE_BADGE_LABELS[overlay.badge]}. ${overlay.label} 근거 열기`}
                        onClick={() =>
                          inspectItem({
                            id: overlay.id,
                            label: overlay.label,
                            valueText: overlay.valueText,
                            unit: overlay.unit,
                            badge: overlay.badge,
                            badgeModifier: overlay.badgeModifier,
                            stale: false,
                            source: overlay.source,
                          })
                        }
                      />
                    )}
                  </span>
                </div>
              ))}
            </div>
          ) : null}

          {/* 2c. SC-11 S10 Run View Palette Controls (ONE primary button: ▶ 1회 실행) */}
          <div className="kin-xr-run__controls" data-testid="xr-run-controls">
            <div
              className="kin-xr-run__btn-row"
              role="toolbar"
              aria-label="XR 실행 제어"
            >
              <button
                type="button"
                className="kin-xr-run__btn"
                data-testid="xr-run-return-assemble-btn"
                data-button-variant="secondary"
                onClick={() => activeController.triggerAction("return_to_assemble")}
              >
                {XR_RUN_VIEW_COPY.returnToAssembleLabel}
              </button>

              <button
                type="button"
                className="kin-xr-run__btn kin-xr-run__btn--primary"
                data-testid="xr-run-start-btn"
                data-button-variant="primary"
                disabled={!state.engineOnline}
                title={
                  state.engineOnline
                    ? "현재 조립체로 1회 미리보기 실행을 시작합니다"
                    : XR_RUN_VIEW_COPY.offlineBanner
                }
                onClick={() => activeController.triggerAction("start_run")}
              >
                {XR_RUN_VIEW_COPY.runOnceLabel}
              </button>

              <button
                type="button"
                className="kin-xr-run__btn"
                data-testid="xr-run-play-pause-btn"
                data-button-variant="secondary"
                disabled={!capabilities.hasFrames}
                aria-pressed={isPlaying}
                onClick={() => activeController.triggerAction("toggle_play_pause")}
              >
                {isPlaying ? <PauseIcon /> : <PlayIcon />}
                <span>{isPlaying ? XR_RUN_VIEW_COPY.pauseLabel : XR_RUN_VIEW_COPY.playLabel}</span>
              </button>

              <button
                type="button"
                className="kin-xr-run__btn"
                data-testid="xr-run-step-back-btn"
                data-button-variant="secondary"
                disabled={!capabilities.canStepBack}
                onClick={() => activeController.triggerAction("step_back")}
              >
                {XR_RUN_VIEW_COPY.stepBackLabel}
              </button>

              <button
                type="button"
                className="kin-xr-run__btn"
                data-testid="xr-run-step-forward-btn"
                data-button-variant="secondary"
                disabled={!capabilities.canStepForward}
                onClick={() => activeController.triggerAction("step_forward")}
              >
                {XR_RUN_VIEW_COPY.stepForwardLabel}
              </button>

              <button
                type="button"
                className="kin-xr-run__btn"
                data-testid="xr-run-reset-btn"
                data-button-variant="secondary"
                disabled={!capabilities.canResetToDesignPose}
                onClick={() => activeController.triggerAction("reset_to_design_pose")}
              >
                <RewindIcon />
                <span>{XR_RUN_VIEW_COPY.resetLabel}</span>
              </button>

              <button
                type="button"
                className="kin-xr-run__btn kin-xr-run__btn--ghost"
                data-testid="xr-run-mic-btn"
                data-button-variant="ghost"
                onClick={() => activeController.triggerAction("trigger_mic")}
              >
                <MicIcon />
                <span>{XR_RUN_VIEW_COPY.micLabel}</span>
              </button>

              <button
                type="button"
                className="kin-xr-run__btn kin-xr-run__btn--ghost"
                data-testid="xr-run-collapse-btn"
                data-button-variant="ghost"
                onClick={() => activeController.triggerAction("toggle_collapsed")}
              >
                {XR_RUN_VIEW_COPY.collapseLabel}
              </button>
            </div>

            {/* Accessible Timeline Scrubber & D6 Core Real-Time Ratio */}
            <div className="kin-xr-run__scrubber-box" data-testid="xr-run-timeline-box">
              <div className="kin-xr-run__scrubber-head">
                <span className="kin-xr-run__mono" data-testid="xr-run-time-readout">
                  {formatSimTimeS(state.currentSimTimeS)} / {formatSimTimeS(totalDurationS)}
                  {state.currentTick !== null ? ` · 틱 ${state.currentTick}` : ""}
                </span>
                <ValueBadge
                  kind="sim"
                  stale={!state.engineOnline}
                  data-testid="xr-run-time-badge"
                  aria-label="시뮬. 시뮬레이션 시각 근거 열기"
                  onClick={() =>
                    inspectItem({
                      id: "sim-time",
                      label: "시뮬레이션 시각",
                      valueText: formatSimTimeS(state.currentSimTimeS),
                      unit: "s",
                      badge: "sim",
                      stale: !state.engineOnline,
                      source: SIM_TIME_SOURCE,
                    })
                  }
                />
              </div>

              {capabilities.hasFrames ? (
                <input
                  type="range"
                  className="kin-xr-run__scrubber"
                  aria-label={XR_RUN_VIEW_COPY.scrubberLabel}
                  aria-valuemin={minTick}
                  aria-valuemax={maxTick}
                  aria-valuenow={activeTick}
                  aria-valuetext={formatSimTimeAria(state.currentSimTimeS)}
                  data-testid="xr-run-scrubber"
                  min={minTick}
                  max={maxTick}
                  step={1}
                  value={activeTick}
                  onChange={(e) => activeController.scrubToTick(Number(e.target.value))}
                />
              ) : (
                <p className="kin-xr-run__caption" data-testid="xr-run-empty-notice">
                  {XR_RUN_VIEW_COPY.noRunRecord}
                </p>
              )}

              {capabilities.showCoreRealtimeRatio && state.coreRealtime.formattedRatio ? (
                <div className="kin-xr-run__caption" data-testid="xr-run-core-realtime">
                  {XR_RUN_VIEW_COPY.coreSpeedLabel}: {state.coreRealtime.formattedRatio}
                  {state.coreRealtime.isSlowerThanRealtime
                    ? ` · ${XR_RUN_VIEW_COPY.coreSlowNotice}`
                    : ""}
                </div>
              ) : null}
            </div>

            {/* Overlay & Performance Budget Toggles (all secondary/ghost, zero primary) */}
            <div className="kin-xr-run__btn-row" role="group" aria-label="XR 보기 옵션">
              <button
                type="button"
                className={
                  state.trailsEnabled
                    ? "kin-xr-run__btn kin-xr-run__btn--active"
                    : "kin-xr-run__btn kin-xr-run__btn--ghost"
                }
                data-testid="xr-run-trails-toggle"
                data-button-variant="secondary"
                aria-pressed={state.trailsEnabled}
                onClick={() => activeController.triggerAction("toggle_trails")}
              >
                {state.trailsEnabled
                  ? XR_RUN_VIEW_COPY.trailsVisibleLabel
                  : XR_RUN_VIEW_COPY.trailsHiddenLabel}
              </button>

              <button
                type="button"
                className={
                  state.v5OverlaysEnabled
                    ? "kin-xr-run__btn kin-xr-run__btn--active"
                    : "kin-xr-run__btn kin-xr-run__btn--ghost"
                }
                data-testid="xr-run-v5-toggle"
                data-button-variant="secondary"
                aria-pressed={state.v5OverlaysEnabled}
                onClick={() => activeController.triggerAction("toggle_v5_overlays")}
              >
                {state.v5OverlaysEnabled
                  ? XR_RUN_VIEW_COPY.v5OverlayVisibleLabel
                  : XR_RUN_VIEW_COPY.v5OverlayHiddenLabel}
              </button>

              <button
                type="button"
                className={
                  state.perfBudgetExpanded
                    ? "kin-xr-run__btn kin-xr-run__btn--active"
                    : "kin-xr-run__btn kin-xr-run__btn--ghost"
                }
                data-testid="xr-run-perf-toggle"
                data-button-variant="secondary"
                aria-expanded={state.perfBudgetExpanded}
                onClick={() => activeController.triggerAction("toggle_perf_budget")}
              >
                {XR_RUN_VIEW_COPY.perfBudgetToggleLabel} ·{" "}
                {PERF_STATUS_LABELS[performanceBudget.status]}
              </button>
            </div>
          </div>

          {/* 2d. Performance Budget Indicator Card */}
          {state.perfBudgetExpanded ? (
            <div
              className={[
                "kin-xr-run__perf-card",
                performanceBudget.status === "warning" ? "kin-xr-run__perf-card--warning" : "",
                performanceBudget.status === "over_budget"
                  ? "kin-xr-run__perf-card--over_budget"
                  : "",
              ]
                .filter(Boolean)
                .join(" ")}
              role="region"
              aria-label="XR 성능 예산 지표"
              data-testid="xr-run-perf-budget"
              data-perf-status={performanceBudget.status}
              data-measurement-origin={performanceBudget.measurementOrigin}
              data-needs-hw-verification={
                performanceBudget.needsHardwareVerification ? "true" : "false"
              }
            >
              <div className="kin-xr-run__stage-header">
                <h2 className="kin-xr-run__section-title">XR 성능 예산</h2>
                <span className="kin-xr-run__run-status-pill" data-testid="xr-run-perf-status">
                  {PERF_STATUS_LABELS[performanceBudget.status]}
                </span>
              </div>

              <div className="kin-xr-run__perf-grid">
                <div className="kin-xr-run__perf-metric">
                  <span className="kin-xr-run__caption">목표 주사율 · 예산</span>
                  <span className="kin-xr-run__mono" data-testid="xr-run-perf-target">
                    {Math.round(performanceBudget.targetFps)} Hz ·{" "}
                    {performanceBudget.frameBudgetMs.toFixed(1)} ms
                  </span>
                  {performanceBudget.targetFpsBadge === "cite" ? (
                    <ValueBadge
                      kind="cite"
                      data-testid="xr-run-perf-target-badge"
                      aria-label="인용. 목표 주사율 출처 열기"
                      onClick={() =>
                        inspectItem({
                          id: "perf-target-fps",
                          label: "XR 목표 주사율",
                          valueText: `${Math.round(performanceBudget.targetFps)}`,
                          unit: "Hz",
                          badge: "cite",
                          stale: false,
                          source: performanceBudget.targetFpsSource,
                        })
                      }
                    />
                  ) : (
                    <ValueBadge
                      kind="default"
                      data-testid="xr-run-perf-target-badge"
                      aria-label="기본값. 목표 주사율 근거 열기"
                      onClick={() =>
                        inspectItem({
                          id: "perf-target-fps",
                          label: "XR 목표 주사율",
                          valueText: `${Math.round(performanceBudget.targetFps)}`,
                          unit: "Hz",
                          badge: "default",
                          stale: false,
                          source: performanceBudget.targetFpsSource,
                        })
                      }
                    />
                  )}
                </div>

                <div className="kin-xr-run__perf-metric">
                  <span className="kin-xr-run__caption">실측 프레임 간격</span>
                  <span className="kin-xr-run__mono" data-testid="xr-run-perf-measured">
                    {performanceBudget.averageFrameTimeMs !== null &&
                    performanceBudget.measuredFps !== null
                      ? `${performanceBudget.averageFrameTimeMs.toFixed(1)} ms (${performanceBudget.measuredFps.toFixed(0)} Hz)`
                      : "측정 대기"}
                  </span>
                  <ValueBadge
                    kind="sim"
                    stale={performanceBudget.needsHardwareVerification}
                    data-testid="xr-run-perf-measured-badge"
                    aria-label="시뮬. 프레임 측정 근거 열기"
                    onClick={() =>
                      inspectItem({
                        id: "perf-measured",
                        label: "XR 프레임 간격",
                        valueText:
                          performanceBudget.averageFrameTimeMs !== null
                            ? performanceBudget.averageFrameTimeMs.toFixed(1)
                            : "-",
                        unit: "ms",
                        badge: "sim",
                        stale: performanceBudget.needsHardwareVerification,
                        source: PERF_MEASURE_SOURCE,
                      })
                    }
                  />
                </div>
              </div>

              <div
                className="kin-xr-run__perf-bar-track"
                role="progressbar"
                aria-label="XR 프레임 예산 사용률"
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={utilizationPct}
                data-testid="xr-run-perf-bar"
              >
                <div
                  className={[
                    "kin-xr-run__perf-bar-fill",
                    performanceBudget.status === "warning"
                      ? "kin-xr-run__perf-bar-fill--warning"
                      : "",
                    performanceBudget.status === "over_budget"
                      ? "kin-xr-run__perf-bar-fill--over_budget"
                      : "",
                  ]
                    .filter(Boolean)
                    .join(" ")}
                  style={{ width: `${utilizationPct}%` }}
                />
              </div>

              <div className="kin-xr-run__caption" data-testid="xr-run-perf-details">
                p95{" "}
                {performanceBudget.p95FrameTimeMs !== null
                  ? `${performanceBudget.p95FrameTimeMs.toFixed(1)} ms`
                  : "-"}{" "}
                · 초과 프레임 {performanceBudget.droppedFrameCount}/{performanceBudget.sampleCount}{" "}
                · 강체 {performanceBudget.bodyCount} · 궤적 정점 {performanceBudget.trailVertexCount}
              </div>

              <div className="kin-xr-run__caption" data-testid="xr-run-perf-honesty">
                {performanceBudget.honestyNote}
              </div>
            </div>
          ) : null}

          {/* Scope & Edit-Lock Honesty Footer */}
          <div className="kin-xr-run__caption" data-testid="xr-run-scope-notes">
            <div>{XR_RUN_VIEW_COPY.editLockedNotice}</div>
            <div>{XR_RUN_VIEW_COPY.noManualControlNotice}</div>
          </div>
        </>
      )}

      {/* V5 Provenance Inspection Popover */}
      {state.inspectedBadge ? (
        <div
          className="kin-xr-run__popover"
          role="dialog"
          aria-label="수치 출처 및 근거"
          data-testid="xr-run-badge-popover"
        >
          <div className="kin-xr-run__popover-head">
            <strong>
              {state.inspectedBadge.label} · {state.inspectedBadge.valueText}{" "}
              {state.inspectedBadge.unit} ({VALUE_BADGE_LABELS[state.inspectedBadge.badge]})
            </strong>
            <button
              type="button"
              className="kin-xr-run__btn kin-xr-run__btn--ghost"
              data-testid="xr-run-close-popover-btn"
              data-button-variant="ghost"
              onClick={() => activeController.inspectBadge(null)}
            >
              닫기
            </button>
          </div>
          <span>{BADGE_HONESTY_NOTES[state.inspectedBadge.badge]}</span>
          <span>출처: {state.inspectedBadge.source.ref}</span>
          {state.inspectedBadge.source.locator ? (
            <span>위치: {state.inspectedBadge.source.locator}</span>
          ) : null}
        </div>
      ) : null}

      {/* Screen-reader live status announcements */}
      <div className="kin-xr-run__sr-only" aria-live="polite" data-testid="xr-run-announcer">
        {state.announcement}
      </div>
    </section>
  );
}
