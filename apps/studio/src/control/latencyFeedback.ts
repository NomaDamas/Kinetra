import type { Frame } from "@kinetra/schemas";
import {
  isControlAppliedEvent,
  LOCAL_LATENCY_THRESHOLD_MS,
  median,
  percentile,
  type LatencySummary,
} from "./manualControl.ts";

/**
 * Canonical L1 single-run honesty label required for preview runs (V1, `client-adapter.md` F6 & 5절).
 * Non-dismissible; single-run preview playback is never a Monte Carlo verdict.
 */
export const SINGLE_RUN_HONESTY_LABEL = "1회 실행. 판정이 아닙니다" as const;

/**
 * Budget threshold [ms] for local interactive control-input -> rendered-pixel latency
 * (`docs/decisions/engine.md` 3.5절, `docs/plan/studio-plan.md` 5.2절).
 */
export const INPUT_LATENCY_BUDGET_MS = LOCAL_LATENCY_THRESHOLD_MS;

/**
 * Default target frame interval [ms] for a 60 Hz interactive display budget (`default` / `기본값`).
 */
export const DEFAULT_FRAME_BUDGET_MS = 1000 / 60;

/**
 * Minimum/maximum automatic playback speed ratios applied when the core runs slower than real time
 * (`docs/decisions/engine.md` 4.2절 D6, `docs/architecture/client-adapter.md` 4.1절).
 * Note: this is the core-driven real-time ratio (`sim_time_s / wall_s`), distinct from user-chosen
 * replay speed (X-12). S1 never runs client prediction or alters simulated trajectories.
 */
export const DEFAULT_MIN_PLAYBACK_SPEED = 0.05;
export const DEFAULT_MAX_PLAYBACK_SPEED = 1.0;

/** Ratio below which playback is explicitly surfaced as slower than real time (`< 0.95x`). */
export const DEFAULT_SLOW_RATIO_THRESHOLD = 0.95;

/** Allowed discrete step hysteresis so speed indicator text does not jitter on tiny noise. */
export const DEFAULT_SPEED_QUANTIZATION = 0.05;

export type LatencyBudgetStatus = "idle" | "within_budget" | "degraded" | "over_budget";

export type PlaybackSpeedMode = "real_time" | "slow_core" | "slow_render" | "slow_both";

export interface LatencyFeedbackOptions {
  /** End-to-end input->frame latency budget in ms (default: 100 ms, `engine.md` 3.5절). */
  readonly latencyBudgetMs?: number;
  /** Soft warning threshold in ms below `latencyBudgetMs` (default: 0.75 * latencyBudgetMs). */
  readonly latencyWarningMs?: number;
  /** Per-frame wall-clock render/step budget in ms (default: 16.67 ms for 60 Hz). */
  readonly frameBudgetMs?: number;
  /** Rolling sample count for latency statistics (default: 60). */
  readonly latencyWindowSize?: number;
  /** Rolling frame count for slow-frame and playback-speed estimation (default: 20). */
  readonly frameWindowSize?: number;
  /** Minimum frames before automatic playback speed adjusts away from 1.0x (default: 3). */
  readonly minFramesForSpeedAdjustment?: number;
  /** Playback ratio strictly below this triggers the explicit slow indicator (default: 0.95). */
  readonly slowRatioThreshold?: number;
  /** Playback ratio at or above this clears a previously latched slow state (hysteresis, default: 0.98). */
  readonly recoveryRatioThreshold?: number;
  /** Exponential smoothing factor alpha in (0, 1] for automatic speed adjustment (default: 0.35). */
  readonly speedSmoothingAlpha?: number;
  /** Clamp bounds for the automatic playback speed multiplier (default: [0.05, 1.0]). */
  readonly minPlaybackSpeed?: number;
  readonly maxPlaybackSpeed?: number;
  /** Consecutive slow frames before marking frame budget degraded (default: 3). */
  readonly slowFrameStreakThreshold?: number;
  /** Max age [ms] before an unacknowledged pending input sequence is pruned (default: 5000 ms). */
  readonly pendingInputTimeoutMs?: number;
}

export interface FrameBudgetSnapshot {
  /** Configured single-frame wall-clock budget [ms]. */
  readonly frameBudgetMs: number;
  /** Total frames observed since construction or reset. */
  readonly totalFrames: number;
  /** Total frames whose inter-frame wall delta exceeded `frameBudgetMs`. */
  readonly slowFrameCount: number;
  /** Fraction of frames in the rolling window that exceeded `frameBudgetMs` (0..1). */
  readonly slowFrameRatio: number;
  /** Current consecutive slow-frame streak. */
  readonly consecutiveSlowFrames: number;
  /** Median inter-frame wall interval [ms] over the rolling window, or null if < 2 frames. */
  readonly medianFrameMs: number | null;
  /** p95 inter-frame wall interval [ms] over the rolling window, or null if < 2 frames. */
  readonly p95FrameMs: number | null;
  /** Last observed inter-frame wall delta [ms], or null if < 2 frames. */
  readonly lastFrameDeltaMs: number | null;
  /** True when slow frames are actively exceeding budget. */
  readonly budgetExceeded: boolean;
}

export interface PlaybackSpeedSnapshot {
  /** Measured raw simulated-time / wall-time ratio over the rolling window, or null if < 2 frames. */
  readonly measuredRatio: number | null;
  /** Smoothed automatic playback speed ratio in `[minPlaybackSpeed, maxPlaybackSpeed]` (never > 1.0). */
  readonly adjustedSpeed: number;
  /** Human-readable badge string (e.g. `"1.00x 실시간"` or `"0.50x 느림"`). */
  readonly badgeText: string;
  /** Explicit slow indicator flag: true whenever playback is slower than real time. */
  readonly showSlowIndicator: boolean;
  /** Diagnostic cause of slowdown, if any. */
  readonly mode: PlaybackSpeedMode;
  /** True when the controller has automatically reduced playback speed below 1.0x. */
  readonly autoAdjusted: boolean;
  /** Latest rendered frame simulated time [s]. */
  readonly simTimeS: number;
  /** Latest rendered frame public tick. */
  readonly tick: number;
  /**
   * Non-dismissible honest notice: single-run preview playback is NOT a verdict (V1).
   * Always `"1회 실행. 판정이 아닙니다"`.
   */
  readonly honestyLabel: typeof SINGLE_RUN_HONESTY_LABEL;
  /** True: client renders only core frames without prediction (`client-adapter.md` 4.1절). */
  readonly noClientPrediction: true;
}

export interface LatencyFeedbackSnapshot {
  readonly latency: LatencySummary;
  readonly latencyStatus: LatencyBudgetStatus;
  readonly pendingInputs: number;
  readonly droppedPendingInputs: number;
  readonly frameBudget: FrameBudgetSnapshot;
  readonly playback: PlaybackSpeedSnapshot;
  /** Explicit human-readable warning banner when slow or over 100 ms budget, else null. */
  readonly warningBanner: string | null;
  /** Top-level non-dismissible L1 honesty label for direct HUD binding. */
  readonly honestyLabel: typeof SINGLE_RUN_HONESTY_LABEL;
}

export interface LatencySampleRecord {
  readonly seq: number;
  readonly sentAtMs: number;
  readonly renderedAtMs: number;
  readonly latencyMs: number;
  readonly tick: number;
  readonly withinBudget: boolean;
}

export interface FrameObservationResult {
  readonly frameDeltaMs: number | null;
  readonly isSlowFrame: boolean;
  readonly resolvedSamples: readonly LatencySampleRecord[];
  readonly snapshot: LatencyFeedbackSnapshot;
}

interface FramePoint {
  readonly tick: number;
  readonly simTimeS: number;
  readonly wallMs: number;
  readonly wallDeltaMs: number | null;
  readonly simDeltaS: number | null;
  readonly renderDurationMs: number | null;
  readonly isSlow: boolean;
}

function clamp(value: number, lo: number, hi: number): number {
  if (!Number.isFinite(value)) return lo;
  return Math.max(lo, Math.min(hi, value));
}

/**
 * Format a playback speed multiplier into a clear Korean status badge:
 * - Real time (`>= slowThreshold`): `"1.00x 실시간"`
 * - Slower than real time (`< slowThreshold`): `"0.50x 느림 (실시간 대비)"`
 */
export function formatPlaybackSpeedBadge(ratio: number, isSlow: boolean): string {
  const safe = Number.isFinite(ratio) && ratio >= 0 ? ratio : 0;
  const formatted = safe.toFixed(2);
  return isSlow ? `${formatted}x 느림 (실시간 대비)` : `${formatted}x 실시간`;
}

/**
 * 100 ms input latency & playback-speed feedback controller (X-02b / A0-05 D6).
 *
 * Responsibilities:
 * 1. **Latency sampling**: Tracks control input timestamps keyed by `seq` and resolves end-to-end
 *    input-to-rendered-frame latency when matching `ControlAppliedEvent`s arrive, computing
 *    rolling median, p95, and max against the 100 ms local budget (`engine.md` 3.5절).
 * 2. **Slow-frame budget monitor**: Monitors per-frame wall intervals (and optional render durations)
 *    against the frame budget (default 16.67 ms / 60 Hz), tracking slow frame counts, ratio, and
 *    consecutive slow-frame streaks.
 * 3. **Automatic playback speed adjustment**: Estimates core real-time ratio
 *    (`Δsim_time_s / Δwall_s`), smooths it with hysteresis, and exposes an explicit slow indicator
 *    without ever predicting ahead of core frames or altering physics trajectories
 *    (`client-adapter.md` 4.1절 D6).
 * 4. **Honest L1 labeling**: Always carries the non-dismissible `"1회 실행. 판정이 아닙니다"` label (V1).
 */
export class LatencyFeedbackController {
  private readonly latencyBudgetMs: number;
  private readonly latencyWarningMs: number;
  private readonly frameBudgetMs: number;
  private readonly latencyWindowSize: number;
  private readonly frameWindowSize: number;
  private readonly minFramesForSpeedAdjustment: number;
  private readonly slowRatioThreshold: number;
  private readonly recoveryRatioThreshold: number;
  private readonly speedSmoothingAlpha: number;
  private readonly minPlaybackSpeed: number;
  private readonly maxPlaybackSpeed: number;
  private readonly slowFrameStreakThreshold: number;
  private readonly pendingInputTimeoutMs: number;

  private readonly pendingSeqAtMs = new Map<number, number>();
  private readonly latencyWindow: number[] = [];
  private readonly frameWindow: FramePoint[] = [];

  private totalFrames = 0;
  private slowFrameCount = 0;
  private consecutiveSlowFrames = 0;
  private droppedPendingInputs = 0;
  private lastTick = 0;
  private lastSimTimeS = 0;
  private smoothedSpeed = 1.0;
  private slowLatched = false;
  private lastFramePoint: FramePoint | null = null;

  constructor(options: LatencyFeedbackOptions = {}) {
    this.latencyBudgetMs = Math.max(1, options.latencyBudgetMs ?? INPUT_LATENCY_BUDGET_MS);
    this.latencyWarningMs = clamp(
      options.latencyWarningMs ?? this.latencyBudgetMs * 0.75,
      1,
      this.latencyBudgetMs,
    );
    this.frameBudgetMs = Math.max(1, options.frameBudgetMs ?? DEFAULT_FRAME_BUDGET_MS);
    this.latencyWindowSize = Math.max(1, Math.floor(options.latencyWindowSize ?? 60));
    this.frameWindowSize = Math.max(2, Math.floor(options.frameWindowSize ?? 20));
    this.minFramesForSpeedAdjustment = Math.max(2, Math.floor(options.minFramesForSpeedAdjustment ?? 3));
    this.slowRatioThreshold = clamp(options.slowRatioThreshold ?? DEFAULT_SLOW_RATIO_THRESHOLD, 0.1, 0.999);
    this.recoveryRatioThreshold = clamp(
      options.recoveryRatioThreshold ?? Math.max(this.slowRatioThreshold, 0.98),
      this.slowRatioThreshold,
      1.0,
    );
    this.speedSmoothingAlpha = clamp(options.speedSmoothingAlpha ?? 0.35, 0.05, 1.0);
    this.minPlaybackSpeed = clamp(options.minPlaybackSpeed ?? DEFAULT_MIN_PLAYBACK_SPEED, 0.01, 1.0);
    this.maxPlaybackSpeed = clamp(
      options.maxPlaybackSpeed ?? DEFAULT_MAX_PLAYBACK_SPEED,
      this.minPlaybackSpeed,
      1.0,
    );
    this.slowFrameStreakThreshold = Math.max(1, Math.floor(options.slowFrameStreakThreshold ?? 3));
    this.pendingInputTimeoutMs = Math.max(100, options.pendingInputTimeoutMs ?? 5000);
    this.smoothedSpeed = this.maxPlaybackSpeed;
  }

  /**
   * Record the wall-clock timestamp [ms] when a manual control input with `seq` was initiated
   * (e.g., `KeyboardEvent.timeStamp` or `performance.now()`).
   */
  recordInputSent(seq: number, inputTimestampMs: number): void {
    if (!Number.isFinite(seq) || !Number.isFinite(inputTimestampMs)) return;
    this.pendingSeqAtMs.set(seq, inputTimestampMs);
  }

  /**
   * Directly record an already-measured end-to-end input->pixel latency sample [ms]
   * (useful when pixel readback or instrumentation resolves outside `Frame.events`).
   */
  recordLatencySample(latencyMs: number): void {
    if (!Number.isFinite(latencyMs) || latencyMs < 0) return;
    this.pushLatencySample(latencyMs);
  }

  /**
   * Observe a rendered core `Frame` at wall-clock timestamp `renderedAtMs`.
   * Optionally accepts `renderDurationMs` (the local client draw cost for this frame) to distinguish
   * core pacing slowness from client render budget overruns.
   *
   * Never mutates `frame` or predicts beyond received frames.
   */
  observeFrame(frame: Frame, renderedAtMs: number, renderDurationMs?: number): FrameObservationResult {
    if (!Number.isFinite(renderedAtMs)) {
      return {
        frameDeltaMs: null,
        isSlowFrame: false,
        resolvedSamples: [],
        snapshot: this.snapshot(),
      };
    }

    const prev = this.lastFramePoint;
    let wallDeltaMs: number | null = null;
    let simDeltaS: number | null = null;
    if (prev !== null) {
      const dw = renderedAtMs - prev.wallMs;
      const ds = frame.sim_time_s - prev.simTimeS;
      wallDeltaMs = dw >= 0 ? dw : null;
      simDeltaS = ds >= 0 ? ds : null;
    }

    const cleanRenderMs =
      renderDurationMs !== undefined && Number.isFinite(renderDurationMs) && renderDurationMs >= 0
        ? renderDurationMs
        : null;

    // A frame is slow if its inter-frame wall interval exceeds frameBudgetMs OR local render time exceeds frameBudgetMs.
    // Small epsilon (1e-6) prevents floating-point false positives on exact 16.666... ms intervals.
    const isSlowFrame =
      (wallDeltaMs !== null && wallDeltaMs > this.frameBudgetMs + 1e-6) ||
      (cleanRenderMs !== null && cleanRenderMs > this.frameBudgetMs + 1e-6);

    const point: FramePoint = {
      tick: frame.tick,
      simTimeS: frame.sim_time_s,
      wallMs: renderedAtMs,
      wallDeltaMs,
      simDeltaS,
      renderDurationMs: cleanRenderMs,
      isSlow: isSlowFrame,
    };

    this.totalFrames += 1;
    this.lastTick = frame.tick;
    this.lastSimTimeS = frame.sim_time_s;
    this.lastFramePoint = point;

    if (isSlowFrame) {
      this.slowFrameCount += 1;
      this.consecutiveSlowFrames += 1;
    } else if (wallDeltaMs !== null || cleanRenderMs !== null) {
      this.consecutiveSlowFrames = 0;
    }

    this.frameWindow.push(point);
    if (this.frameWindow.length > this.frameWindowSize) {
      this.frameWindow.shift();
    }

    // Resolve any pending control inputs acknowledged by this frame's ControlAppliedEvents.
    const resolvedSamples: LatencySampleRecord[] = [];
    for (const ev of frame.events ?? []) {
      if (!isControlAppliedEvent(ev)) continue;
      if (ev.seq === undefined || ev.seq === null) continue;
      const sentAtMs = this.pendingSeqAtMs.get(ev.seq);
      if (sentAtMs === undefined) continue;
      this.pendingSeqAtMs.delete(ev.seq);
      const latencyMs = renderedAtMs - sentAtMs;
      if (Number.isFinite(latencyMs) && latencyMs >= 0) {
        this.pushLatencySample(latencyMs);
        resolvedSamples.push({
          seq: ev.seq,
          sentAtMs,
          renderedAtMs,
          latencyMs,
          tick: ev.tick,
          withinBudget: latencyMs <= this.latencyBudgetMs,
        });
      }
    }

    this.pruneExpiredPendingInputs(renderedAtMs);
    this.updateAutomaticPlaybackSpeed();

    return {
      frameDeltaMs: wallDeltaMs,
      isSlowFrame,
      resolvedSamples,
      snapshot: this.snapshot(),
    };
  }

  /** Reset all rolling metrics and playback speed state (e.g., on run reset / new run). */
  reset(): void {
    this.pendingSeqAtMs.clear();
    this.latencyWindow.length = 0;
    this.frameWindow.length = 0;
    this.totalFrames = 0;
    this.slowFrameCount = 0;
    this.consecutiveSlowFrames = 0;
    this.droppedPendingInputs = 0;
    this.lastTick = 0;
    this.lastSimTimeS = 0;
    this.smoothedSpeed = this.maxPlaybackSpeed;
    this.slowLatched = false;
    this.lastFramePoint = null;
  }

  /** Rolling latency samples currently retained [ms]. */
  get latencySamplesMs(): readonly number[] {
    return this.latencyWindow;
  }

  /** Compute an immutable feedback snapshot for HUD rendering and diagnostics. */
  snapshot(): LatencyFeedbackSnapshot {
    const sortedLatency = [...this.latencyWindow].sort((a, b) => a - b);
    const medMs = median(sortedLatency);
    const p95Ms = percentile(sortedLatency, 95);
    const maxMs = sortedLatency.length > 0 ? (sortedLatency[sortedLatency.length - 1] ?? null) : null;
    const withinThreshold = p95Ms === null ? null : p95Ms <= this.latencyBudgetMs;

    const latency: LatencySummary = {
      count: sortedLatency.length,
      medianMs: medMs,
      p95Ms,
      maxMs,
      thresholdMs: this.latencyBudgetMs,
      withinThreshold,
    };

    const latencyStatus = this.classifyLatencyStatus(p95Ms);
    const frameBudget = this.computeFrameBudgetSnapshot();
    const measuredRatio = this.computeMeasuredPlaybackRatio();
    const playback = this.computePlaybackSpeedSnapshot(measuredRatio, frameBudget);
    const warningBanner = this.buildWarningBanner(latencyStatus, latency, playback, frameBudget);

    return {
      latency,
      latencyStatus,
      pendingInputs: this.pendingSeqAtMs.size,
      droppedPendingInputs: this.droppedPendingInputs,
      frameBudget,
      playback,
      warningBanner,
      honestyLabel: SINGLE_RUN_HONESTY_LABEL,
    };
  }

  private pushLatencySample(latencyMs: number): void {
    this.latencyWindow.push(latencyMs);
    if (this.latencyWindow.length > this.latencyWindowSize) {
      this.latencyWindow.shift();
    }
  }

  private pruneExpiredPendingInputs(nowMs: number): void {
    for (const [seq, sentAtMs] of this.pendingSeqAtMs.entries()) {
      if (nowMs - sentAtMs > this.pendingInputTimeoutMs) {
        this.pendingSeqAtMs.delete(seq);
        this.droppedPendingInputs += 1;
      }
    }
  }

  private computeMeasuredPlaybackRatio(): number | null {
    if (this.frameWindow.length < 2) return null;
    const first = this.frameWindow[0]!;
    const last = this.frameWindow[this.frameWindow.length - 1]!;
    const dWallS = (last.wallMs - first.wallMs) / 1000;
    const dSimS = last.simTimeS - first.simTimeS;
    if (dWallS <= 0 || dSimS < 0) return null;
    return dSimS / dWallS;
  }

  private updateAutomaticPlaybackSpeed(): void {
    if (this.frameWindow.length < this.minFramesForSpeedAdjustment) {
      return;
    }
    const rawRatio = this.computeMeasuredPlaybackRatio();
    if (rawRatio === null) return;

    const clampedRatio = clamp(rawRatio, this.minPlaybackSpeed, this.maxPlaybackSpeed);

    // Smoothly track core playback speed so playback matches core delivery rate without oscillation.
    // On first adjustment away from real-time, snap partway using EMA; if consistently slow, converge rapidly.
    this.smoothedSpeed = clamp(
      this.smoothedSpeed + this.speedSmoothingAlpha * (clampedRatio - this.smoothedSpeed),
      this.minPlaybackSpeed,
      this.maxPlaybackSpeed,
    );

    if (!this.slowLatched) {
      if (rawRatio < this.slowRatioThreshold || this.smoothedSpeed < this.slowRatioThreshold) {
        this.slowLatched = true;
      }
    } else if (rawRatio >= this.recoveryRatioThreshold && this.smoothedSpeed >= this.recoveryRatioThreshold) {
      this.slowLatched = false;
      this.smoothedSpeed = this.maxPlaybackSpeed;
    }
  }

  private classifyLatencyStatus(p95Ms: number | null): LatencyBudgetStatus {
    if (p95Ms === null) return "idle";
    if (p95Ms > this.latencyBudgetMs) return "over_budget";
    if (p95Ms > this.latencyWarningMs) return "degraded";
    return "within_budget";
  }

  private computeFrameBudgetSnapshot(): FrameBudgetSnapshot {
    const deltas: number[] = [];
    let windowSlowCount = 0;
    let windowMeasuredCount = 0;

    for (const pt of this.frameWindow) {
      if (pt.wallDeltaMs !== null) {
        deltas.push(pt.wallDeltaMs);
        windowMeasuredCount += 1;
        if (pt.isSlow) windowSlowCount += 1;
      } else if (pt.renderDurationMs !== null) {
        windowMeasuredCount += 1;
        if (pt.isSlow) windowSlowCount += 1;
      }
    }

    const sortedDeltas = [...deltas].sort((a, b) => a - b);
    const medianFrameMs = median(sortedDeltas);
    const p95FrameMs = percentile(sortedDeltas, 95);
    const lastFrameDeltaMs = this.lastFramePoint?.wallDeltaMs ?? null;
    const slowFrameRatio = windowMeasuredCount > 0 ? windowSlowCount / windowMeasuredCount : 0;
    const budgetExceeded =
      this.consecutiveSlowFrames >= this.slowFrameStreakThreshold ||
      (p95FrameMs !== null && p95FrameMs > this.frameBudgetMs + 1e-6);

    return {
      frameBudgetMs: this.frameBudgetMs,
      totalFrames: this.totalFrames,
      slowFrameCount: this.slowFrameCount,
      slowFrameRatio,
      consecutiveSlowFrames: this.consecutiveSlowFrames,
      medianFrameMs,
      p95FrameMs,
      lastFrameDeltaMs,
      budgetExceeded,
    };
  }

  private computePlaybackSpeedSnapshot(
    measuredRatio: number | null,
    frameBudget: FrameBudgetSnapshot,
  ): PlaybackSpeedSnapshot {
    const coreSlow = this.slowLatched || (measuredRatio !== null && measuredRatio < this.slowRatioThreshold);
    const renderSlow = this.hasRenderBudgetOverrun();

    let mode: PlaybackSpeedMode = "real_time";
    if (coreSlow && renderSlow) {
      mode = "slow_both";
    } else if (coreSlow) {
      mode = "slow_core";
    } else if (renderSlow) {
      mode = "slow_render";
    }

    const showSlowIndicator = coreSlow || (renderSlow && frameBudget.budgetExceeded);
    const adjustedSpeed = showSlowIndicator
      ? clamp(
          measuredRatio !== null ? Math.min(this.smoothedSpeed, Math.max(this.minPlaybackSpeed, measuredRatio)) : this.smoothedSpeed,
          this.minPlaybackSpeed,
          this.maxPlaybackSpeed,
        )
      : this.maxPlaybackSpeed;

    const autoAdjusted = adjustedSpeed < this.maxPlaybackSpeed - 1e-6;
    const displayRatio = measuredRatio !== null && showSlowIndicator ? clamp(measuredRatio, 0, this.maxPlaybackSpeed) : adjustedSpeed;

    return {
      measuredRatio,
      adjustedSpeed,
      badgeText: formatPlaybackSpeedBadge(displayRatio, showSlowIndicator),
      showSlowIndicator,
      mode,
      autoAdjusted,
      simTimeS: this.lastSimTimeS,
      tick: this.lastTick,
      honestyLabel: SINGLE_RUN_HONESTY_LABEL,
      noClientPrediction: true,
    };
  }

  private hasRenderBudgetOverrun(): boolean {
    const renderDurations = this.frameWindow
      .map((pt) => pt.renderDurationMs)
      .filter((v): v is number => v !== null);
    if (renderDurations.length === 0) return false;
    const sorted = [...renderDurations].sort((a, b) => a - b);
    const p95Render = percentile(sorted, 95);
    return p95Render !== null && p95Render > this.frameBudgetMs + 1e-6;
  }

  private buildWarningBanner(
    latencyStatus: LatencyBudgetStatus,
    latency: LatencySummary,
    playback: PlaybackSpeedSnapshot,
    frameBudget: FrameBudgetSnapshot,
  ): string | null {
    const parts: string[] = [];

    if (latencyStatus === "over_budget" && latency.p95Ms !== null) {
      parts.push(
        `입력 지연 p95 ${latency.p95Ms.toFixed(1)} ms (목표 ${latency.thresholdMs} ms 초과)`,
      );
    }

    if (playback.showSlowIndicator) {
      parts.push(`느린 배속 재생 중 (${playback.badgeText}, 예측 없음)`);
    } else if (frameBudget.budgetExceeded && frameBudget.p95FrameMs !== null) {
      parts.push(
        `프레임 예산 초과 p95 ${frameBudget.p95FrameMs.toFixed(1)} ms (목표 ${frameBudget.frameBudgetMs.toFixed(1)} ms)`,
      );
    }

    if (parts.length === 0) return null;
    return `${parts.join(" · ")} — ${SINGLE_RUN_HONESTY_LABEL}`;
  }
}
