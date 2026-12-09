/**
 * Public entry point for X-02b Timeline Playback Controls (Issue #129).
 *
 * Exports:
 * - Contract types & constants (`TIMELINE_COPY`, `CORE_SLOW_RATIO_THRESHOLD`,
 *   `L1_HONESTY_LABEL`, `L1_HONESTY_LABEL_NARROW`, `L3_HONESTY_LABEL`,
 *   `FORBIDDEN_SINGLE_RUN_VERDICT_TERMS`)
 * - Pure playback engine & controller (`timelineReducer`, `TimelineController`,
 *   `createInitialTimelineState`, `deriveTimelineCapabilities`, `computeCoreRealtimeRatio`,
 *   `findNearestFrameIndexByTick`, `findNearestFrameIndexByTime`, `findFloorFrameIndexByTime`,
 *   `resolveTimelineScenePoses`, `formatSimTimeS`, `formatSimTimeAria`, `formatCoreRealtimeRatio`)
 * - Self-contained React UI component (`TimelineControls`)
 */

export {
  CORE_SLOW_RATIO_THRESHOLD,
  DEFAULT_FAST_STEP_MULTIPLIER,
  DEFAULT_REALTIME_RATIO_WINDOW,
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  TIMELINE_COPY,
  TIMELINE_MS_PER_SECOND,
  type CoreRealtimeRatioState,
  type CoreTimingSample,
  type TimelineCapabilities,
  type TimelineFrameEntry,
  type TimelinePlaybackStatus,
  type TimelineResolvedPoses,
  type TimelineRunMetadata,
  type TimelineRunStatus,
  type TimelineState,
} from "./contract.ts";

export {
  computeCoreRealtimeRatio,
  createEmptyCoreRealtimeRatio,
  createEmptyRunMetadata,
  createInitialTimelineState,
  deriveTimelineCapabilities,
  findFloorFrameIndexByTime,
  findNearestFrameIndexByTick,
  findNearestFrameIndexByTime,
  formatCoreRealtimeRatio,
  formatSimTimeAria,
  formatSimTimeS,
  resolveTimelineScenePoses,
  TimelineController,
  timelineReducer,
  type CreateTimelineStateOptions,
  type TimelineAction,
  type TimelineControllerOptions,
} from "./engine.ts";

export { TimelineControls, type TimelineControlsProps } from "./TimelineControls.tsx";
