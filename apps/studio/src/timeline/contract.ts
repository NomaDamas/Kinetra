import type { BodyPose, BodyRef, Frame, Project, RunEnd, RunKind } from "@kinetra/schemas";
import {
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  type DesignDriftReport,
  type DesignPoseBaseline,
  type ResolvedInstancePose,
  type WeldedBodyOffset,
} from "../modes/contract.ts";

/**
 * X-02b Timeline Playback, Pause, Scrub, Reset & Core Real-Time Ratio Contract (Issue #129).
 *
 * Authority:
 * - Issue #129 `[X-02b] 타임라인, 일시정지, 리셋`
 * - `docs/decisions/engine.md` 4.2절 D6 (A0-05): When the core runs slower than real time,
 *   play received frames at the slower rate and display the core real-time ratio
 *   (`sim_time_s / wall_time_s`). No client-side physics prediction or extrapolation.
 * - `design/briefs/sc-06.md` & `design/exports/sc-06/` (D1-02 SC-06): timeline controls,
 *   always-visible L1 honesty label ("1회 실행. 판정이 아닙니다"), L3 honesty line
 *   ("L3 실물 검증 없음"), keyboard shortcuts (`Space`, `Home`, `ArrowLeft`/`ArrowRight`),
 *   and strict separation between core real-time ratio (D6) and X-12 user viewing speed.
 * - Core values V1 (정직한 판정) & V4 (보여줄 수 있는 결과 — 궤적을 바꾸지 않는다).
 *
 * Guarantees:
 * - Single-run timeline playback is strictly L1 ("1회 실행. 판정이 아닙니다", `verdict: null`).
 * - Scrubbing, stepping, pausing, and resetting NEVER mutate the read-only `Project` document (D1).
 * - Resetting to design pose returns exact bit-for-bit `Project` design poses with 0.0 m / 0.0 rad drift.
 * - Core real-time ratio (`coreRealtimeRatio = Δsim_time_s / Δwall_time_s`) is explicitly distinct
 *   from user viewing playback rate (X-12) and never alters physics ticks or trajectory hashes.
 */

export { FORBIDDEN_SINGLE_RUN_VERDICT_TERMS, L1_HONESTY_LABEL, L1_HONESTY_LABEL_NARROW };

/** Canonical L3 honesty phrase displayed on the timeline bar (SC-01 / SC-06). */
export const L3_HONESTY_LABEL = "실물 검증 없음" as const;

/** Canonical timeline UI copy derived from SC-06 (D1-02) and engine.md D6. */
export const TIMELINE_COPY = {
  heading: "타임라인",
  expandLabel: "타임라인 펼치기",
  collapseLabel: "타임라인 접기",
  playLabel: "재생",
  pauseLabel: "일시정지",
  stepBackLabel: "이전 틱",
  stepForwardLabel: "다음 틱",
  resetToStartLabel: "처음으로",
  resetToDesignPoseLabel: "설계 자세로 리셋",
  scrubberLabel: "시간 탐색",
  noRunRecord: "실행 기록이 없습니다. 상단바의 ▶ 1회 실행을 먼저 누르세요.",
  computingNotice: "계산 중 · 이 뒤는 아직 계산하지 않은 구간입니다",
  invalidatedBanner: "무효: 이전 설계의 실행입니다. 다시 실행해야 이 설계의 결과가 됩니다",
  l1HonestyPhrase: L1_HONESTY_LABEL,
  l1HonestyPhraseNarrow: L1_HONESTY_LABEL_NARROW,
  l3HonestyPhrase: L3_HONESTY_LABEL,
  /**
   * Core real-time ratio label (A0-05 / D6). Explicitly distinguishes the core's measured
   * real-time execution ratio (`시뮬 시간 ÷ 벽시계 시간`) from X-12 user viewing speed.
   */
  coreSpeedLabel: "실시간 대비 배속",
  coreSlowNote: "코어가 실시간보다 느려 받은 프레임을 느린 배속으로 재생합니다 (예측 없음)",
  coreSpeedFormulaNote: "시뮬 시간 ÷ 벽시계 시간 · X-12 보는 속도와 별개",
  resetDesignPoseNote: "설계 자세로 돌아갔습니다",
} as const;

/**
 * Threshold below which the core stream is considered slower than real time (`engine.md` 4.2 D6).
 * Matches `ControlTelemetryTracker` (`apps/studio/src/control/manualControl.ts`).
 */
export const CORE_SLOW_RATIO_THRESHOLD = 0.95 as const;

/** Default rolling window size (in received frames) for computing core real-time ratio. */
export const DEFAULT_REALTIME_RATIO_WINDOW = 20 as const;

/** Default number of ticks advanced on Shift+Arrow step (keyboard fast-scrub). */
export const DEFAULT_FAST_STEP_MULTIPLIER = 10 as const;

/** Milliseconds per second conversion factor (unit conversion, not a physical constant). */
export const TIMELINE_MS_PER_SECOND = 1e3 as const;

/** Run lifecycle status reflected in the timeline & HUD chips (SC-06 2절). */
export type TimelineRunStatus =
  | "before_run"
  | "running"
  | "completed"
  | "stopped"
  | "failed";

/**
 * Playback transport mode for the recorded/streaming run buffer.
 * - `idle`: no run frames buffered yet.
 * - `playing`: advancing cursor through buffered frames (or following live stream frames).
 * - `paused`: cursor held at a specific tick/frame (scrubbing or stepping also enters `paused`).
 * - `design_pose`: reset to the untouched design-time `Project` pose (`source: "design"`).
 */
export type TimelinePlaybackStatus = "idle" | "playing" | "paused" | "design_pose";

/** Immutable buffered frame entry stored in tick-ascending order. */
export interface TimelineFrameEntry {
  readonly index: number;
  readonly tick: number;
  readonly simTimeS: number;
  readonly receivedWallMs: number | null;
  readonly frame: Frame;
  readonly posesByBody: Readonly<Record<string, BodyPose>>;
}

/**
 * Core real-time execution ratio measurement (`engine.md` 4.2절 D6, A0-05).
 * Distinct from X-12 viewing speed: this measures how fast the MuJoCo core is delivering
 * simulated time relative to wall-clock time (`ΔsimTimeS / ΔwallTimeS`).
 */
export interface CoreRealtimeRatioState {
  /** Measured ratio `Δsim_time_s / Δwall_time_s` (`1.0` = real time, `0.5` = half real time), or `null` before 2 samples. */
  readonly ratio: number | null;
  /** True when the core is delivering frames slower than real time (`ratio !== null && ratio < CORE_SLOW_RATIO_THRESHOLD`). */
  readonly isSlowerThanRealtime: boolean;
  /** Formatted badge text (e.g. `"0.50×"`), or `null` when unavailable. */
  readonly formattedRatio: string | null;
  /** Number of frame timing samples inside the measurement window. */
  readonly sampleCount: number;
  /** Cumulative simulated time span [s] across the measurement window. */
  readonly simDeltaS: number;
  /** Cumulative wall-clock time span [s] across the measurement window. */
  readonly wallDeltaS: number;
}

/** Frame arrival timestamp sample for rolling `Δsim / Δwall` measurement. */
export interface CoreTimingSample {
  readonly tick: number;
  readonly simTimeS: number;
  readonly wallMs: number;
}

/** Run metadata captured from `RunStarted` and `RunEnded`. */
export interface TimelineRunMetadata {
  readonly runId: string | null;
  readonly kind: RunKind | null;
  readonly revision: number | null;
  readonly definitionHash: string | null;
  readonly planet: string | null;
  readonly seed: number | null;
  readonly timestepS: number | null;
  readonly frameEveryTicks: number | null;
  readonly plannedDurationS: number | null;
  readonly bodies: readonly BodyRef[];
  readonly bodyOrder: readonly string[];
  readonly instanceToBody: Readonly<Record<string, string>>;
  readonly weldedOffsets: Readonly<Record<string, WeldedBodyOffset>>;
  readonly ended: RunEnd | null;
  readonly modelLabels: readonly string[];
  readonly endLabels: readonly string[];
}

/** Complete immutable state for the X-02b timeline playback engine. */
export interface TimelineState {
  readonly runStatus: TimelineRunStatus;
  readonly playbackStatus: TimelinePlaybackStatus;
  /** Whether live incoming frames automatically advance the playhead (`true` while streaming & playing). */
  readonly followingLive: boolean;
  /** True when the timeline bar is expanded (SC-01/SC-06). */
  readonly expanded: boolean;
  /** True when design or planet changed after this run, marking the recording stale/void (SC-06 S15). */
  readonly invalidated: boolean;
  readonly run: TimelineRunMetadata;
  /** Captured read-only design pose baseline for zero-drift verification and reset. */
  readonly designBaseline: DesignPoseBaseline | null;
  /** Buffered frames in strictly ascending tick order. */
  readonly frames: readonly TimelineFrameEntry[];
  /** Index of the currently active frame in `frames`, or `-1` when empty or reset to design pose. */
  readonly currentIndex: number;
  /** Current displayed tick (`null` when empty or reset to design pose). */
  readonly currentTick: number | null;
  /** Current displayed simulated time [s] (`0` when reset to design pose or empty). */
  readonly currentSimTimeS: number;
  /** First buffered tick, or `null` if no frames. */
  readonly minTick: number | null;
  /** Last buffered tick, or `null` if no frames. */
  readonly maxTick: number | null;
  /** Highest simulated time [s] received so far. */
  readonly computedDurationS: number;
  /** Rolling wall-clock arrival samples for D6 core real-time ratio. */
  readonly timingSamples: readonly CoreTimingSample[];
  /** Window capacity for `timingSamples`. */
  readonly timingWindowSize: number;
  /** Computed D6 core real-time ratio (`시뮬 시간 ÷ 벽시계 시간`). */
  readonly coreRealtime: CoreRealtimeRatioState;
  /** Always `null`: single-run timeline NEVER produces an L2 verdict (V1). */
  readonly verdict: null;
  /** Non-dismissible L1 honesty phrase ("1회 실행. 판정이 아닙니다"). */
  readonly honestyLabel: typeof L1_HONESTY_LABEL;
  /** Last screen-reader announcement string (SC-06 S17 `aria-live="polite"`). */
  readonly announcement: string;
  readonly lastError: string | null;
}

/** Resolved viewport poses for the timeline's current cursor or design-pose reset state. */
export interface TimelineResolvedPoses {
  readonly source: "design" | "timeline_frame";
  readonly playbackStatus: TimelinePlaybackStatus;
  readonly tick: number | null;
  readonly simTimeS: number;
  readonly frameIndex: number;
  readonly poses: readonly ResolvedInstancePose[];
  readonly byInstanceId: Readonly<Record<string, ResolvedInstancePose>>;
  readonly designDrift: DesignDriftReport | null;
  /** The read-only Project reference passed through untouched (D1). */
  readonly project: Project | null;
}

/** Capability flags derived from `TimelineState` to drive button states cleanly. */
export interface TimelineCapabilities {
  readonly hasFrames: boolean;
  readonly canPlay: boolean;
  readonly canPause: boolean;
  readonly canStepBack: boolean;
  readonly canStepForward: boolean;
  readonly canScrub: boolean;
  readonly canResetToDesignPose: boolean;
  readonly showCoreRealtimeRatio: boolean;
}
