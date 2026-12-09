import type {
  BodyPose,
  Frame,
  Project,
  Quaternion,
  RunEnded,
  RunStarted,
  ServerMessage,
  WorldPosition,
} from "@kinetra/schemas";
import { decodeBinaryFrame } from "../control/manualControl.ts";
import {
  buildRunBodyMappings,
  captureDesignPoseBaseline,
  composeBodyAndWeldedOffset,
  verifyDesignPoseDrift,
} from "../modes/poseBinding.ts";
import type { ResolvedInstancePose } from "../modes/contract.ts";
import { IDENTITY_QUAT, normalizeQuat } from "../viewport/math.ts";
import {
  CORE_SLOW_RATIO_THRESHOLD,
  DEFAULT_REALTIME_RATIO_WINDOW,
  L1_HONESTY_LABEL,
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

/**
 * X-02b Timeline Playback Engine & Controller (Issue #129).
 *
 * Pure reducer + stateful controller managing:
 * - Recording received Core Hub `run_started` / `frame` (JSON or binary) / `run_ended` messages.
 * - Transport controls: Play, Pause, Step Forward, Step Back, Scrub to tick / time,
 *   Rewind to start tick, and Reset to exact Design Pose (`Project` untouched, 0 drift).
 * - A0-05 / D6 Core Real-Time Ratio (`Δsim_time_s / Δwall_time_s`):
 *   - Measures core stream delivery speed from frame `sim_time_s` vs arrival wall-clock `wallMs`.
 *   - When core ratio < `CORE_SLOW_RATIO_THRESHOLD` (0.95), flags `isSlowerThanRealtime = true`
 *     and plays received frames at the slower received cadence without client-side prediction.
 *   - Keeps this ratio strictly separate from X-12 user viewing speed.
 * - Deterministic playback advancement (`advancePlayback(wallDeltaMs)`) for recorded replay:
 *   advances across buffered frames using the recorded `sim_time_s` intervals without ever
 *   interpolating beyond the last received frame (F4 / D6).
 */

function clonePosition(pos: WorldPosition): WorldPosition {
  return { x: pos.x, y: pos.y, z: pos.z };
}

function cloneQuaternion(q: Quaternion): Quaternion {
  return { x: q.x, y: q.y, z: q.z, w: q.w };
}

/** Format a simulated time value in seconds for display & ARIA (`"2.4 s"` / `"2.4 초"`). */
export function formatSimTimeS(simTimeS: number): string {
  if (!Number.isFinite(simTimeS) || simTimeS < 0) return "0.0 s";
  return `${simTimeS.toFixed(1)} s`;
}

/** Format a simulated time value in Korean for `aria-valuetext` (SC-06 S17: `"2.4 초"`). */
export function formatSimTimeAria(simTimeS: number): string {
  if (!Number.isFinite(simTimeS) || simTimeS < 0) return "0.0 초";
  return `${simTimeS.toFixed(1)} 초`;
}

/** Format the measured D6 core real-time ratio (`0.5` -> `"0.50×"`). */
export function formatCoreRealtimeRatio(ratio: number | null): string | null {
  if (ratio === null || !Number.isFinite(ratio) || ratio < 0) return null;
  if (ratio < 0.01 && ratio > 0) return `${ratio.toFixed(3)}×`;
  return `${ratio.toFixed(2)}×`;
}

/** Create an empty core real-time ratio measurement. */
export function createEmptyCoreRealtimeRatio(): CoreRealtimeRatioState {
  return {
    ratio: null,
    isSlowerThanRealtime: false,
    formattedRatio: null,
    sampleCount: 0,
    simDeltaS: 0,
    wallDeltaS: 0,
  };
}

/**
 * Compute D6 core real-time ratio (`Δsim_time_s / Δwall_time_s`) over a rolling window of
 * received frame arrival samples.
 *
 * Returns `ratio: null` until at least 2 samples with positive wall-clock delta exist.
 */
export function computeCoreRealtimeRatio(
  samples: readonly CoreTimingSample[],
  slowThreshold = CORE_SLOW_RATIO_THRESHOLD,
): CoreRealtimeRatioState {
  const count = samples.length;
  if (count < 2) {
    return {
      ratio: null,
      isSlowerThanRealtime: false,
      formattedRatio: null,
      sampleCount: count,
      simDeltaS: 0,
      wallDeltaS: 0,
    };
  }

  const first = samples[0]!;
  const last = samples[count - 1]!;
  const wallDeltaS = (last.wallMs - first.wallMs) / TIMELINE_MS_PER_SECOND;
  const simDeltaS = last.simTimeS - first.simTimeS;

  if (!Number.isFinite(wallDeltaS) || wallDeltaS <= 0 || !Number.isFinite(simDeltaS) || simDeltaS < 0) {
    return {
      ratio: null,
      isSlowerThanRealtime: false,
      formattedRatio: null,
      sampleCount: count,
      simDeltaS: Math.max(0, Number.isFinite(simDeltaS) ? simDeltaS : 0),
      wallDeltaS: Math.max(0, Number.isFinite(wallDeltaS) ? wallDeltaS : 0),
    };
  }

  const ratio = simDeltaS / wallDeltaS;
  const isSlowerThanRealtime = ratio < slowThreshold;
  return {
    ratio,
    isSlowerThanRealtime,
    formattedRatio: formatCoreRealtimeRatio(ratio),
    sampleCount: count,
    simDeltaS,
    wallDeltaS,
  };
}

export function createEmptyRunMetadata(): TimelineRunMetadata {
  return {
    runId: null,
    kind: null,
    revision: null,
    definitionHash: null,
    planet: null,
    seed: null,
    timestepS: null,
    frameEveryTicks: null,
    plannedDurationS: null,
    bodies: [],
    bodyOrder: [],
    instanceToBody: {},
    weldedOffsets: {},
    ended: null,
    modelLabels: [],
    endLabels: [],
  };
}

export interface CreateTimelineStateOptions {
  readonly expanded?: boolean;
  readonly project?: Project | null;
  readonly revision?: number | null;
  readonly timingWindowSize?: number;
}

export function createInitialTimelineState(
  options: CreateTimelineStateOptions = {},
): TimelineState {
  const timingWindowSize = Math.max(2, Math.floor(options.timingWindowSize ?? DEFAULT_REALTIME_RATIO_WINDOW));
  return {
    runStatus: "before_run",
    playbackStatus: "idle",
    followingLive: false,
    expanded: options.expanded ?? true,
    invalidated: false,
    run: createEmptyRunMetadata(),
    designBaseline: options.project
      ? captureDesignPoseBaseline(options.project, options.revision ?? null)
      : null,
    frames: [],
    currentIndex: -1,
    currentTick: null,
    currentSimTimeS: 0,
    minTick: null,
    maxTick: null,
    computedDurationS: 0,
    timingSamples: [],
    timingWindowSize,
    coreRealtime: createEmptyCoreRealtimeRatio(),
    verdict: null,
    honestyLabel: L1_HONESTY_LABEL,
    announcement: "",
    lastError: null,
  };
}

/** Derive enabled/disabled capability flags from the current `TimelineState`. */
export function deriveTimelineCapabilities(state: TimelineState): TimelineCapabilities {
  const hasFrames = state.frames.length > 0;
  const atStart = state.currentIndex <= 0;
  const atEnd = state.currentIndex >= state.frames.length - 1;
  const canPlay = hasFrames && state.playbackStatus !== "playing";
  const canPause = hasFrames && state.playbackStatus === "playing";
  const canStepBack = hasFrames && state.playbackStatus !== "design_pose" && !atStart;
  const canStepForward =
    hasFrames &&
    (state.playbackStatus === "design_pose" ? state.frames.length > 0 : !atEnd);
  const canScrub = hasFrames;
  const canResetToDesignPose =
    hasFrames || state.designBaseline !== null || state.runStatus !== "before_run";
  const showCoreRealtimeRatio =
    state.coreRealtime.ratio !== null &&
    (state.coreRealtime.isSlowerThanRealtime || state.runStatus === "running");

  return {
    hasFrames,
    canPlay,
    canPause,
    canStepBack,
    canStepForward,
    canScrub,
    canResetToDesignPose,
    showCoreRealtimeRatio,
  };
}

/** Build a body-ID map from a single `Frame`'s poses without mutating the frame. */
function indexFramePoses(frame: Frame): Readonly<Record<string, BodyPose>> {
  const map: Record<string, BodyPose> = {};
  for (const pose of frame.poses) {
    map[pose.body] = {
      body: pose.body,
      position: clonePosition(pose.position),
      orientation: normalizeQuat(pose.orientation),
    };
  }
  return map;
}

/**
 * Find the buffered frame index nearest to `targetTick`.
 * Uses binary search over strictly ascending `frames[i].tick`; ties prefer the lower tick.
 */
export function findNearestFrameIndexByTick(
  frames: readonly TimelineFrameEntry[],
  targetTick: number,
): number {
  const n = frames.length;
  if (n === 0) return -1;
  if (!Number.isFinite(targetTick)) return 0;

  const first = frames[0]!;
  const last = frames[n - 1]!;
  if (targetTick <= first.tick) return 0;
  if (targetTick >= last.tick) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midTick = frames[mid]!.tick;
    if (midTick === targetTick) return mid;
    if (midTick < targetTick) lo = mid + 1;
    else hi = mid - 1;
  }

  // `hi < lo`, with frames[hi].tick < targetTick < frames[lo].tick
  const left = frames[hi]!;
  const right = frames[lo]!;
  return targetTick - left.tick <= right.tick - targetTick ? hi : lo;
}

/**
 * Find the buffered frame index nearest to `targetSimTimeS`.
 * Never extrapolates beyond `[frames[0].simTimeS, frames[n-1].simTimeS]` (F4 / D6).
 */
export function findNearestFrameIndexByTime(
  frames: readonly TimelineFrameEntry[],
  targetSimTimeS: number,
): number {
  const n = frames.length;
  if (n === 0) return -1;
  if (!Number.isFinite(targetSimTimeS)) return 0;

  const first = frames[0]!;
  const last = frames[n - 1]!;
  if (targetSimTimeS <= first.simTimeS) return 0;
  if (targetSimTimeS >= last.simTimeS) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midTime = frames[mid]!.simTimeS;
    if (midTime === targetSimTimeS) return mid;
    if (midTime < targetSimTimeS) lo = mid + 1;
    else hi = mid - 1;
  }

  const left = frames[hi]!;
  const right = frames[lo]!;
  return targetSimTimeS - left.simTimeS <= right.simTimeS - targetSimTimeS ? hi : lo;
}

/**
 * Find the latest frame index whose `simTimeS <= targetSimTimeS`.
 * Used during playback advancement so the cursor never jumps ahead of received frames (F4).
 */
export function findFloorFrameIndexByTime(
  frames: readonly TimelineFrameEntry[],
  targetSimTimeS: number,
): number {
  const n = frames.length;
  if (n === 0) return -1;
  if (!Number.isFinite(targetSimTimeS) || targetSimTimeS <= frames[0]!.simTimeS) return 0;
  if (targetSimTimeS >= frames[n - 1]!.simTimeS) return n - 1;

  let lo = 0;
  let hi = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const midTime = frames[mid]!.simTimeS;
    if (midTime === targetSimTimeS) return mid;
    if (midTime < targetSimTimeS) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(0, hi);
}

export type TimelineAction =
  | {
      readonly type: "run_started";
      readonly message: RunStarted;
      readonly project?: Project | null;
      readonly plannedDurationS?: number | null;
    }
  | {
      readonly type: "frame_received";
      readonly frame: Frame;
      readonly receivedWallMs?: number | null;
    }
  | {
      readonly type: "run_ended";
      readonly message: RunEnded;
    }
  | {
      readonly type: "run_failed";
      readonly message: string;
    }
  | { readonly type: "play" }
  | { readonly type: "pause" }
  | { readonly type: "toggle_play_pause" }
  | { readonly type: "step_forward"; readonly count?: number }
  | { readonly type: "step_back"; readonly count?: number }
  | { readonly type: "scrub_to_tick"; readonly tick: number }
  | { readonly type: "scrub_to_time"; readonly simTimeS: number }
  | { readonly type: "scrub_to_index"; readonly index: number }
  | { readonly type: "rewind_to_start" }
  | {
      readonly type: "reset_to_design_pose";
      readonly project?: Project | null;
      readonly revision?: number | null;
    }
  | {
      readonly type: "advance_playback";
      /** Elapsed wall-clock milliseconds since previous playback tick. */
      readonly wallDeltaMs: number;
    }
  | { readonly type: "toggle_expanded"; readonly expanded?: boolean }
  | { readonly type: "mark_invalidated"; readonly invalidated: boolean }
  | {
      readonly type: "clear_recording";
      readonly project?: Project | null;
      readonly revision?: number | null;
    };

function selectFrame(
  state: TimelineState,
  targetIndex: number,
  playbackStatus: TimelinePlaybackStatus,
  followingLive: boolean,
  announcement: string,
): TimelineState {
  if (state.frames.length === 0) return state;
  const clamped = Math.max(0, Math.min(state.frames.length - 1, targetIndex));
  const entry = state.frames[clamped]!;
  return {
    ...state,
    playbackStatus,
    followingLive,
    currentIndex: clamped,
    currentTick: entry.tick,
    currentSimTimeS: entry.simTimeS,
    announcement,
  };
}

/**
 * Pure reducer for the X-02b timeline state machine.
 */
export function timelineReducer(state: TimelineState, action: TimelineAction): TimelineState {
  switch (action.type) {
    case "run_started": {
      const msg = action.message;
      const baseline =
        action.project !== undefined
          ? captureDesignPoseBaseline(action.project, msg.revision)
          : state.designBaseline;
      const mappings = buildRunBodyMappings(msg, action.project, baseline);
      const run: TimelineRunMetadata = {
        runId: msg.run_id,
        kind: msg.kind,
        revision: msg.revision,
        definitionHash: msg.definition_hash,
        planet: msg.planet,
        seed: msg.seed,
        timestepS: msg.timestep_s,
        frameEveryTicks: msg.frame_every_ticks,
        plannedDurationS:
          action.plannedDurationS !== undefined &&
          action.plannedDurationS !== null &&
          Number.isFinite(action.plannedDurationS) &&
          action.plannedDurationS > 0
            ? action.plannedDurationS
            : null,
        bodies: [...msg.bodies],
        bodyOrder: mappings.bodyOrder,
        instanceToBody: mappings.instanceToBody,
        weldedOffsets: mappings.weldedOffsets,
        ended: null,
        modelLabels: [...(msg.model_labels ?? [])],
        endLabels: [],
      };
      return {
        ...state,
        runStatus: "running",
        playbackStatus: "playing",
        followingLive: true,
        invalidated: false,
        run,
        designBaseline: baseline,
        frames: [],
        currentIndex: -1,
        currentTick: null,
        currentSimTimeS: 0,
        minTick: null,
        maxTick: null,
        computedDurationS: 0,
        timingSamples: [],
        coreRealtime: createEmptyCoreRealtimeRatio(),
        verdict: null,
        honestyLabel: L1_HONESTY_LABEL,
        announcement: `1회 실행을 시작했습니다. ${L1_HONESTY_LABEL}`,
        lastError: null,
      };
    }

    case "frame_received": {
      const frame = action.frame;
      if (state.run.runId !== null && frame.run_id !== state.run.runId) {
        return state;
      }
      const prevLast = state.frames.length > 0 ? state.frames[state.frames.length - 1]! : null;
      // Ignore duplicate or out-of-order frames with non-increasing ticks.
      if (prevLast !== null && frame.tick <= prevLast.tick) {
        return state;
      }

      const nextIndex = state.frames.length;
      const wallMs =
        action.receivedWallMs !== undefined &&
        action.receivedWallMs !== null &&
        Number.isFinite(action.receivedWallMs)
          ? action.receivedWallMs
          : null;

      const entry: TimelineFrameEntry = {
        index: nextIndex,
        tick: frame.tick,
        simTimeS: frame.sim_time_s,
        receivedWallMs: wallMs,
        frame,
        posesByBody: indexFramePoses(frame),
      };

      const nextFrames = [...state.frames, entry];
      const nextMinTick = state.minTick ?? entry.tick;
      const nextMaxTick = entry.tick;
      const nextComputedDurationS = Math.max(state.computedDurationS, entry.simTimeS);

      let nextTimingSamples = state.timingSamples;
      let nextCoreRealtime = state.coreRealtime;
      if (wallMs !== null) {
        const lastSample =
          state.timingSamples.length > 0
            ? state.timingSamples[state.timingSamples.length - 1]!
            : null;
        if (lastSample === null || wallMs >= lastSample.wallMs) {
          const appended = [
            ...state.timingSamples,
            { tick: entry.tick, simTimeS: entry.simTimeS, wallMs },
          ];
          nextTimingSamples =
            appended.length > state.timingWindowSize
              ? appended.slice(appended.length - state.timingWindowSize)
              : appended;
          nextCoreRealtime = computeCoreRealtimeRatio(nextTimingSamples);
        }
      }

      const nextRunStatus: TimelineRunStatus =
        state.runStatus === "before_run" ? "running" : state.runStatus;
      const nextRun =
        state.run.runId === null ? { ...state.run, runId: frame.run_id } : state.run;

      // D6: While following live & playing, immediately display each newly received frame
      // at the core's actual delivery cadence (slower than real time if core is slow, zero prediction).
      // When paused or reset to design pose, keep the user's cursor untouched while still buffering.
      const shouldFollow =
        state.followingLive &&
        (state.playbackStatus === "playing" || state.playbackStatus === "idle");

      if (shouldFollow) {
        return {
          ...state,
          runStatus: nextRunStatus,
          playbackStatus: "playing",
          run: nextRun,
          frames: nextFrames,
          currentIndex: nextIndex,
          currentTick: entry.tick,
          currentSimTimeS: entry.simTimeS,
          minTick: nextMinTick,
          maxTick: nextMaxTick,
          computedDurationS: nextComputedDurationS,
          timingSamples: nextTimingSamples,
          coreRealtime: nextCoreRealtime,
        };
      }

      // If no frame was selected yet and user is idle (not explicitly in design_pose), land on first frame.
      if (state.currentIndex === -1 && state.playbackStatus === "idle") {
        return {
          ...state,
          runStatus: nextRunStatus,
          playbackStatus: "paused",
          run: nextRun,
          frames: nextFrames,
          currentIndex: 0,
          currentTick: nextFrames[0]!.tick,
          currentSimTimeS: nextFrames[0]!.simTimeS,
          minTick: nextMinTick,
          maxTick: nextMaxTick,
          computedDurationS: nextComputedDurationS,
          timingSamples: nextTimingSamples,
          coreRealtime: nextCoreRealtime,
        };
      }

      return {
        ...state,
        runStatus: nextRunStatus,
        run: nextRun,
        frames: nextFrames,
        minTick: nextMinTick,
        maxTick: nextMaxTick,
        computedDurationS: nextComputedDurationS,
        timingSamples: nextTimingSamples,
        coreRealtime: nextCoreRealtime,
      };
    }

    case "run_ended": {
      const msg = action.message;
      if (state.run.runId !== null && msg.run_id !== state.run.runId) {
        return state;
      }
      const nextRunStatus: TimelineRunStatus =
        msg.end.reason === "completed"
          ? "completed"
          : msg.end.reason === "stopped"
            ? "stopped"
            : "failed";
      const nextPlaybackStatus: TimelinePlaybackStatus =
        state.playbackStatus === "design_pose"
          ? "design_pose"
          : state.frames.length > 0
            ? "paused"
            : "idle";
      const announcement =
        nextRunStatus === "completed"
          ? "실행이 끝났습니다."
          : nextRunStatus === "stopped"
            ? "실행이 취소되었습니다."
            : "실행 중 오류가 발생했습니다.";
      return {
        ...state,
        runStatus: nextRunStatus,
        playbackStatus: nextPlaybackStatus,
        followingLive: false,
        run: {
          ...state.run,
          ended: msg.end,
          endLabels: [...(msg.labels ?? [])],
        },
        announcement,
        lastError: nextRunStatus === "failed" ? "1회 실행을 계산하지 못했습니다" : null,
      };
    }

    case "run_failed": {
      return {
        ...state,
        runStatus: "failed",
        playbackStatus: state.frames.length > 0 ? "paused" : "idle",
        followingLive: false,
        announcement: "실행 중 오류가 발생했습니다.",
        lastError: action.message,
      };
    }

    case "play": {
      if (state.frames.length === 0) return state;
      const lastIndex = state.frames.length - 1;
      // If currently at design pose or already at the final recorded frame, restart playback from index 0.
      const restartFromStart =
        state.playbackStatus === "design_pose" ||
        state.currentIndex < 0 ||
        (state.runStatus !== "running" && state.currentIndex >= lastIndex);
      const startIndex = restartFromStart ? 0 : state.currentIndex;
      const followLive = state.runStatus === "running" && startIndex >= lastIndex;
      const entry = state.frames[startIndex]!;
      return {
        ...state,
        playbackStatus: "playing",
        followingLive: followLive,
        currentIndex: startIndex,
        currentTick: entry.tick,
        currentSimTimeS: entry.simTimeS,
        announcement: `재생. ${formatSimTimeAria(entry.simTimeS)}`,
      };
    }

    case "pause": {
      if (state.frames.length === 0) return state;
      if (state.playbackStatus === "paused") return state;
      const idx = state.currentIndex >= 0 ? state.currentIndex : 0;
      const entry = state.frames[idx]!;
      return {
        ...state,
        playbackStatus: "paused",
        followingLive: false,
        currentIndex: idx,
        currentTick: entry.tick,
        currentSimTimeS: entry.simTimeS,
        announcement: `일시정지. ${formatSimTimeAria(entry.simTimeS)}`,
      };
    }

    case "toggle_play_pause": {
      if (state.frames.length === 0) return state;
      return state.playbackStatus === "playing"
        ? timelineReducer(state, { type: "pause" })
        : timelineReducer(state, { type: "play" });
    }

    case "step_forward": {
      if (state.frames.length === 0) return state;
      const stepCount = Math.max(1, Math.floor(action.count ?? 1));
      const baseIndex = state.playbackStatus === "design_pose" ? -1 : state.currentIndex;
      const targetIndex = Math.min(state.frames.length - 1, baseIndex + stepCount);
      const entry = state.frames[targetIndex]!;
      return selectFrame(
        state,
        targetIndex,
        "paused",
        false,
        `다음 틱. ${formatSimTimeAria(entry.simTimeS)}`,
      );
    }

    case "step_back": {
      if (state.frames.length === 0) return state;
      const stepCount = Math.max(1, Math.floor(action.count ?? 1));
      const baseIndex =
        state.currentIndex < 0 ? state.frames.length - 1 : state.currentIndex;
      const targetIndex = Math.max(0, baseIndex - stepCount);
      const entry = state.frames[targetIndex]!;
      return selectFrame(
        state,
        targetIndex,
        "paused",
        false,
        `이전 틱. ${formatSimTimeAria(entry.simTimeS)}`,
      );
    }

    case "scrub_to_tick": {
      if (state.frames.length === 0) return state;
      const targetIndex = findNearestFrameIndexByTick(state.frames, action.tick);
      if (targetIndex < 0) return state;
      const entry = state.frames[targetIndex]!;
      return selectFrame(
        state,
        targetIndex,
        "paused",
        false,
        `시간 탐색. ${formatSimTimeAria(entry.simTimeS)}`,
      );
    }

    case "scrub_to_time": {
      if (state.frames.length === 0) return state;
      const targetIndex = findNearestFrameIndexByTime(state.frames, action.simTimeS);
      if (targetIndex < 0) return state;
      const entry = state.frames[targetIndex]!;
      return selectFrame(
        state,
        targetIndex,
        "paused",
        false,
        `시간 탐색. ${formatSimTimeAria(entry.simTimeS)}`,
      );
    }

    case "scrub_to_index": {
      if (state.frames.length === 0) return state;
      const clamped = Math.max(0, Math.min(state.frames.length - 1, Math.floor(action.index)));
      const entry = state.frames[clamped]!;
      return selectFrame(
        state,
        clamped,
        "paused",
        false,
        `시간 탐색. ${formatSimTimeAria(entry.simTimeS)}`,
      );
    }

    case "rewind_to_start": {
      if (state.frames.length === 0) return state;
      const entry = state.frames[0]!;
      return selectFrame(
        state,
        0,
        "paused",
        false,
        `처음으로. ${formatSimTimeAria(entry.simTimeS)}`,
      );
    }

    case "reset_to_design_pose": {
      const nextBaseline =
        action.project !== undefined
          ? captureDesignPoseBaseline(action.project, action.revision ?? state.run.revision)
          : state.designBaseline;
      return {
        ...state,
        playbackStatus: "design_pose",
        followingLive: false,
        designBaseline: nextBaseline,
        currentIndex: -1,
        currentTick: null,
        currentSimTimeS: 0,
        announcement: TIMELINE_COPY.resetDesignPoseNote,
      };
    }

    case "advance_playback": {
      if (state.playbackStatus !== "playing" || state.frames.length === 0) {
        return state;
      }
      if (!Number.isFinite(action.wallDeltaMs) || action.wallDeltaMs <= 0) {
        return state;
      }
      // If we are already following a live stream at the tip, frame arrival drives advancement (D6).
      const lastIndex = state.frames.length - 1;
      if (state.followingLive && state.runStatus === "running" && state.currentIndex >= lastIndex) {
        return state;
      }

      // D6: When the core delivered frames slower than real time, play at the measured core ratio
      // rather than skipping/extrapolating; otherwise advance at 1× real time across buffered frames.
      const effectiveRate =
        state.coreRealtime.isSlowerThanRealtime && state.coreRealtime.ratio !== null
          ? state.coreRealtime.ratio
          : 1;
      const advanceSimS = (action.wallDeltaMs / TIMELINE_MS_PER_SECOND) * effectiveRate;
      const targetSimS = state.currentSimTimeS + advanceSimS;
      const lastFrame = state.frames[lastIndex]!;

      if (targetSimS >= lastFrame.simTimeS) {
        if (state.runStatus === "running") {
          // Caught up with live stream tip: resume following incoming frames.
          return {
            ...state,
            followingLive: true,
            currentIndex: lastIndex,
            currentTick: lastFrame.tick,
            currentSimTimeS: lastFrame.simTimeS,
          };
        }
        // Reached end of recorded run: pause cleanly at the last received frame.
        return {
          ...state,
          playbackStatus: "paused",
          followingLive: false,
          currentIndex: lastIndex,
          currentTick: lastFrame.tick,
          currentSimTimeS: lastFrame.simTimeS,
          announcement: `재생 완료. ${formatSimTimeAria(lastFrame.simTimeS)}`,
        };
      }

      const nextIdx = findFloorFrameIndexByTime(state.frames, targetSimS);
      const safeIdx = Math.max(state.currentIndex, nextIdx);
      const nextFrame = state.frames[safeIdx]!;
      return {
        ...state,
        currentIndex: safeIdx,
        currentTick: nextFrame.tick,
        currentSimTimeS: targetSimS,
      };
    }

    case "toggle_expanded": {
      const nextExpanded = action.expanded ?? !state.expanded;
      if (nextExpanded === state.expanded) return state;
      return {
        ...state,
        expanded: nextExpanded,
      };
    }

    case "mark_invalidated": {
      if (state.invalidated === action.invalidated) return state;
      return {
        ...state,
        invalidated: action.invalidated,
        announcement: action.invalidated ? TIMELINE_COPY.invalidatedBanner : state.announcement,
      };
    }

    case "clear_recording": {
      const baseline =
        action.project !== undefined
          ? captureDesignPoseBaseline(action.project, action.revision ?? null)
          : state.designBaseline;
      return {
        ...createInitialTimelineState({
          expanded: state.expanded,
          timingWindowSize: state.timingWindowSize,
        }),
        designBaseline: baseline,
      };
    }
  }
}

/**
 * Resolve viewport instance poses from the timeline's active cursor or design-pose reset state.
 *
 * - When `playbackStatus === "design_pose"` or no frame is active (`currentIndex < 0`), returns
 *   the exact untouched design-time poses from `project` (`source: "design"`, zero drift).
 * - Otherwise binds the buffered `TimelineFrameEntry`'s poses onto every mapped instance (including
 *   welded multi-instance rigid bodies) without mutating `project` (D1 / V4).
 */
export function resolveTimelineScenePoses(
  state: TimelineState,
  project: Project | null | undefined,
): TimelineResolvedPoses {
  const safeProject = project ?? null;
  const instances = safeProject?.design?.instances ?? [];
  const activeEntry =
    state.playbackStatus !== "design_pose" &&
    state.currentIndex >= 0 &&
    state.currentIndex < state.frames.length
      ? state.frames[state.currentIndex]!
      : null;

  const poses: ResolvedInstancePose[] = [];
  const byInstanceId: Record<string, ResolvedInstancePose> = {};
  let anyFrameBound = false;

  for (const inst of instances) {
    const bodyId = activeEntry ? (state.run.instanceToBody[inst.id] ?? null) : null;
    const bodyPose = activeEntry && bodyId ? activeEntry.posesByBody[bodyId] : undefined;

    if (activeEntry && bodyPose) {
      anyFrameBound = true;
      const welded = state.run.weldedOffsets[inst.id];
      const resolved = welded
        ? composeBodyAndWeldedOffset(bodyPose, welded)
        : {
            position: clonePosition(bodyPose.position),
            orientation: normalizeQuat(bodyPose.orientation),
          };
      const entry: ResolvedInstancePose = {
        instanceId: inst.id,
        partId: inst.part,
        bodyId,
        position: resolved.position,
        orientation: resolved.orientation,
        source: "live_frame",
        tick: activeEntry.tick,
        simTimeS: activeEntry.simTimeS,
      };
      poses.push(entry);
      byInstanceId[inst.id] = entry;
    } else {
      const entry: ResolvedInstancePose = {
        instanceId: inst.id,
        partId: inst.part,
        bodyId,
        position: clonePosition(inst.pose.position),
        orientation: cloneQuaternion(inst.pose.orientation ?? IDENTITY_QUAT),
        source: "design",
        tick: null,
        simTimeS: null,
      };
      poses.push(entry);
      byInstanceId[inst.id] = entry;
    }
  }

  const designDrift = state.designBaseline
    ? verifyDesignPoseDrift(safeProject, state.designBaseline)
    : null;

  return {
    source: activeEntry && anyFrameBound ? "timeline_frame" : "design",
    playbackStatus: state.playbackStatus,
    tick: activeEntry ? activeEntry.tick : null,
    simTimeS: activeEntry ? activeEntry.simTimeS : 0,
    frameIndex: activeEntry ? activeEntry.index : -1,
    poses,
    byInstanceId,
    designDrift,
    project: safeProject,
  };
}

export interface TimelineControllerOptions {
  readonly project?: Project | null;
  readonly revision?: number | null;
  readonly expanded?: boolean;
  readonly timingWindowSize?: number;
  readonly now?: () => number;
  readonly onStateChange?: (state: TimelineState) => void;
}

/**
 * Stateful timeline playback controller coordinating Core Hub run messages, D6 real-time ratio
 * tracking, scrub/step/play/pause/reset actions, and zero-drift design-pose resolution.
 */
export class TimelineController {
  private currentState: TimelineState;
  private currentProject: Project | null;
  private currentRevision: number | null;
  private readonly now: () => number;
  private readonly listeners = new Set<(state: TimelineState) => void>();

  constructor(options: TimelineControllerOptions = {}) {
    this.currentProject = options.project ?? null;
    this.currentRevision = options.revision ?? null;
    this.now = options.now ?? (() => performance.now());
    this.currentState = createInitialTimelineState({
      expanded: options.expanded ?? true,
      project: this.currentProject,
      revision: this.currentRevision,
      timingWindowSize: options.timingWindowSize,
    });
    if (options.onStateChange) {
      this.listeners.add(options.onStateChange);
    }
  }

  get state(): TimelineState {
    return this.currentState;
  }

  get project(): Project | null {
    return this.currentProject;
  }

  subscribe(listener: (state: TimelineState) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setProject(project: Project | null, revision: number | null = this.currentRevision): void {
    this.currentProject = project;
    this.currentRevision = revision;
  }

  /** Consume a parsed Core Hub `ServerMessage` (`run_started`, `frame`, `run_ended`). */
  handleServerMessage(
    message: ServerMessage | { readonly type: string },
    options: { readonly receivedWallMs?: number; readonly plannedDurationS?: number } = {},
  ): TimelineState {
    if (message.type === "run_started") {
      return this.dispatch({
        type: "run_started",
        message: message as RunStarted,
        project: this.currentProject,
        plannedDurationS: options.plannedDurationS ?? null,
      });
    }
    if (message.type === "frame") {
      return this.dispatch({
        type: "frame_received",
        frame: message as Frame,
        receivedWallMs: options.receivedWallMs ?? this.now(),
      });
    }
    if (message.type === "run_ended") {
      return this.dispatch({
        type: "run_ended",
        message: message as RunEnded,
      });
    }
    return this.currentState;
  }

  /** Decode and ingest a binary pose frame (`ArrayBuffer`) from Core Hub. */
  handleBinaryFrame(buffer: ArrayBuffer, receivedWallMs?: number): TimelineState {
    const { runId, bodyOrder } = this.currentState.run;
    if (!runId || bodyOrder.length === 0) {
      return this.currentState;
    }
    try {
      const frame = decodeBinaryFrame(buffer, runId, bodyOrder);
      return this.dispatch({
        type: "frame_received",
        frame,
        receivedWallMs: receivedWallMs ?? this.now(),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "이진 프레임 디코딩 오류";
      return this.dispatch({ type: "run_failed", message: msg });
    }
  }

  play(): TimelineState {
    return this.dispatch({ type: "play" });
  }

  pause(): TimelineState {
    return this.dispatch({ type: "pause" });
  }

  togglePlayPause(): TimelineState {
    return this.dispatch({ type: "toggle_play_pause" });
  }

  stepForward(count = 1): TimelineState {
    return this.dispatch({ type: "step_forward", count });
  }

  stepBack(count = 1): TimelineState {
    return this.dispatch({ type: "step_back", count });
  }

  scrubToTick(tick: number): TimelineState {
    return this.dispatch({ type: "scrub_to_tick", tick });
  }

  scrubToTime(simTimeS: number): TimelineState {
    return this.dispatch({ type: "scrub_to_time", simTimeS });
  }

  scrubToIndex(index: number): TimelineState {
    return this.dispatch({ type: "scrub_to_index", index });
  }

  rewindToStart(): TimelineState {
    return this.dispatch({ type: "rewind_to_start" });
  }

  resetToDesignPose(): TimelineState {
    return this.dispatch({
      type: "reset_to_design_pose",
      project: this.currentProject,
      revision: this.currentRevision,
    });
  }

  advancePlayback(wallDeltaMs: number): TimelineState {
    return this.dispatch({ type: "advance_playback", wallDeltaMs });
  }

  toggleExpanded(expanded?: boolean): TimelineState {
    return this.dispatch({ type: "toggle_expanded", expanded });
  }

  markInvalidated(invalidated: boolean): TimelineState {
    return this.dispatch({ type: "mark_invalidated", invalidated });
  }

  resolvePoses(project: Project | null = this.currentProject): TimelineResolvedPoses {
    return resolveTimelineScenePoses(this.currentState, project);
  }

  dispatch(action: TimelineAction): TimelineState {
    const next = timelineReducer(this.currentState, action);
    if (next !== this.currentState) {
      this.currentState = next;
      for (const listener of this.listeners) {
        listener(next);
      }
    }
    return next;
  }
}
