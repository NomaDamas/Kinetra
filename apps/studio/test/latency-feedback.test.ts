import type { Frame } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  DEFAULT_FRAME_BUDGET_MS,
  DEFAULT_MIN_PLAYBACK_SPEED,
  formatPlaybackSpeedBadge,
  INPUT_LATENCY_BUDGET_MS,
  LatencyFeedbackController,
  SINGLE_RUN_HONESTY_LABEL,
} from "../src/control/latencyFeedback.ts";

function makeFrame(tick: number, simTimeS: number, events: Frame["events"] = []): Frame {
  return {
    type: "frame",
    run_id: "run-x02b-1",
    tick,
    sim_time_s: simTimeS,
    poses: [
      {
        body: "chassis",
        position: { x: tick * 0.01, y: 0, z: 0.25 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ],
    events,
  };
}

describe("X-02b 100 ms input latency & playback-speed feedback controller", () => {
  it("starts idle with 100 ms budget, 1.0x real-time playback, no client prediction, and honest L1 label", () => {
    const ctrl = new LatencyFeedbackController();
    const snap = ctrl.snapshot();

    expect(INPUT_LATENCY_BUDGET_MS).toBe(100);
    expect(DEFAULT_FRAME_BUDGET_MS).toBeCloseTo(16.6667, 3);
    expect(snap.latency.count).toBe(0);
    expect(snap.latency.medianMs).toBeNull();
    expect(snap.latency.p95Ms).toBeNull();
    expect(snap.latency.maxMs).toBeNull();
    expect(snap.latency.thresholdMs).toBe(100);
    expect(snap.latency.withinThreshold).toBeNull();
    expect(snap.latencyStatus).toBe("idle");

    expect(snap.frameBudget.totalFrames).toBe(0);
    expect(snap.frameBudget.slowFrameCount).toBe(0);
    expect(snap.frameBudget.budgetExceeded).toBe(false);

    expect(snap.playback.measuredRatio).toBeNull();
    expect(snap.playback.adjustedSpeed).toBe(1);
    expect(snap.playback.showSlowIndicator).toBe(false);
    expect(snap.playback.autoAdjusted).toBe(false);
    expect(snap.playback.mode).toBe("real_time");
    expect(snap.playback.badgeText).toBe("1.00x 실시간");
    expect(snap.playback.noClientPrediction).toBe(true);
    expect(snap.playback.honestyLabel).toBe("1회 실행. 판정이 아닙니다");
    expect(snap.honestyLabel).toBe(SINGLE_RUN_HONESTY_LABEL);
    expect(snap.warningBanner).toBeNull();
  });

  it("computes rolling median, p95, and max latency and classifies within_budget / degraded / over_budget", () => {
    const ctrl = new LatencyFeedbackController({
      latencyBudgetMs: 100,
      latencyWarningMs: 75,
      latencyWindowSize: 20,
    });

    // 20 fast samples under 40 ms -> within_budget
    const fastSamples = [
      18, 20, 22, 21, 24, 25, 26, 23, 27, 29,
      30, 28, 31, 32, 34, 33, 35, 36, 38, 40,
    ];
    let wallMs = 1000;
    for (let i = 0; i < fastSamples.length; i++) {
      const seq = i + 1;
      const lat = fastSamples[i]!;
      const sentAt = wallMs;
      const renderedAt = sentAt + lat;
      ctrl.recordInputSent(seq, sentAt);
      const res = ctrl.observeFrame(
        makeFrame((i + 1) * 8, (i + 1) * 0.016, [
          { kind: "control", tick: (i + 1) * 8 - 1, channel: "drive", value: 1, seq },
        ]),
        renderedAt,
      );
      expect(res.resolvedSamples).toHaveLength(1);
      expect(res.resolvedSamples[0]?.latencyMs).toBe(lat);
      expect(res.resolvedSamples[0]?.withinBudget).toBe(true);
      wallMs += 16;
    }

    const fastSnap = ctrl.snapshot();
    expect(fastSnap.latency.count).toBe(20);
    expect(fastSnap.latency.medianMs).toBe(28.5);
    expect(fastSnap.latency.p95Ms).toBe(38);
    expect(fastSnap.latency.maxMs).toBe(40);
    expect(fastSnap.latency.withinThreshold).toBe(true);
    expect(fastSnap.latencyStatus).toBe("within_budget");

    // Push degraded sample (88 ms) -> p95 crosses warning threshold (75 ms) while still <= 100 ms
    ctrl.recordLatencySample(88);
    ctrl.recordLatencySample(92);
    const degradedSnap = ctrl.snapshot();
    expect(degradedSnap.latency.withinThreshold).toBe(true);
    expect(degradedSnap.latencyStatus).toBe("degraded");

    // Push over-budget samples (> 100 ms) -> p95 exceeds 100 ms -> over_budget with explicit warning
    ctrl.recordLatencySample(125);
    ctrl.recordLatencySample(140);
    const overSnap = ctrl.snapshot();
    expect(overSnap.latency.p95Ms).toBeGreaterThan(100);
    expect(overSnap.latency.withinThreshold).toBe(false);
    expect(overSnap.latencyStatus).toBe("over_budget");
    expect(overSnap.warningBanner).toContain("100 ms 초과");
    expect(overSnap.warningBanner).toContain(SINGLE_RUN_HONESTY_LABEL);
  });

  it("reports 0.5x playback ratio and explicit slow indicator for a half-speed core stream (A0-05 D6)", () => {
    const ctrl = new LatencyFeedbackController({
      frameWindowSize: 12,
      minFramesForSpeedAdjustment: 3,
      speedSmoothingAlpha: 0.5,
    });

    // Core advances 0.018 s of sim time per 36 ms of wall time -> exact 0.50x real time
    // Tolerance: ±0.02 around 0.50x (explicitly documented per X-02b A0-05 DoD).
    const tolerance = 0.02;
    let wallMs = 1000;
    for (let i = 0; i <= 15; i++) {
      const frame = makeFrame(i * 9, i * 0.018);
      ctrl.observeFrame(frame, wallMs);
      wallMs += 36;
    }

    const snap = ctrl.snapshot();
    expect(snap.playback.measuredRatio).not.toBeNull();
    expect(Math.abs((snap.playback.measuredRatio ?? 0) - 0.5)).toBeLessThanOrEqual(tolerance);
    expect(Math.abs(snap.playback.adjustedSpeed - 0.5)).toBeLessThanOrEqual(tolerance);
    expect(snap.playback.showSlowIndicator).toBe(true);
    expect(snap.playback.autoAdjusted).toBe(true);
    expect(snap.playback.mode).toBe("slow_core");
    expect(snap.playback.badgeText).toBe("0.50x 느림 (실시간 대비)");
    expect(snap.playback.noClientPrediction).toBe(true);
    expect(snap.playback.honestyLabel).toBe("1회 실행. 판정이 아닙니다");
    expect(snap.warningBanner).toContain("0.50x 느림");
    expect(snap.warningBanner).toContain("예측 없음");
    expect(snap.warningBanner).toContain("1회 실행. 판정이 아닙니다");
  });

  it("monitors slow-frame budget and distinguishes slow_render vs slow_both vs real_time", () => {
    const ctrl = new LatencyFeedbackController({
      frameBudgetMs: 16.67,
      slowFrameStreakThreshold: 3,
      frameWindowSize: 10,
    });

    // Real-time stream (sim matches wall at 16 ms intervals) but client render takes 24 ms per frame
    for (let i = 0; i < 6; i++) {
      const res = ctrl.observeFrame(makeFrame(i * 8, i * 0.016), 2000 + i * 16, 24);
      expect(res.isSlowFrame).toBe(true);
    }

    const renderSlowSnap = ctrl.snapshot();
    expect(renderSlowSnap.frameBudget.totalFrames).toBe(6);
    expect(renderSlowSnap.frameBudget.slowFrameCount).toBe(6);
    expect(renderSlowSnap.frameBudget.consecutiveSlowFrames).toBe(6);
    expect(renderSlowSnap.frameBudget.slowFrameRatio).toBe(1);
    expect(renderSlowSnap.frameBudget.budgetExceeded).toBe(true);
    expect(renderSlowSnap.playback.mode).toBe("slow_render");
    expect(renderSlowSnap.playback.showSlowIndicator).toBe(true);

    // Now simulate both core slowdown (0.4x) and heavy render (25 ms)
    const bothCtrl = new LatencyFeedbackController({
      frameBudgetMs: 16.67,
      frameWindowSize: 8,
    });
    for (let i = 0; i < 8; i++) {
      bothCtrl.observeFrame(makeFrame(i * 8, i * 0.016), 3000 + i * 40, 25);
    }
    const bothSnap = bothCtrl.snapshot();
    expect(bothSnap.playback.mode).toBe("slow_both");
    expect(bothSnap.playback.measuredRatio).toBeCloseTo(0.4, 3);
    expect(bothSnap.playback.showSlowIndicator).toBe(true);
    expect(bothSnap.frameBudget.budgetExceeded).toBe(true);
  });

  it("recovers smoothly back to 1.0x real-time with hysteresis when core catches back up", () => {
    const ctrl = new LatencyFeedbackController({
      frameWindowSize: 6,
      minFramesForSpeedAdjustment: 3,
      speedSmoothingAlpha: 0.5,
      slowRatioThreshold: 0.95,
      recoveryRatioThreshold: 0.98,
    });

    // Phase 1: slow at 0.5x
    let wallMs = 0;
    let simS = 0;
    let tick = 0;
    for (let i = 0; i < 8; i++) {
      ctrl.observeFrame(makeFrame(tick, simS), wallMs);
      tick += 8;
      simS += 0.016;
      wallMs += 32;
    }
    expect(ctrl.snapshot().playback.showSlowIndicator).toBe(true);
    expect(ctrl.snapshot().playback.adjustedSpeed).toBeLessThan(0.6);

    // Phase 2: recover at 1.0x (0.016 s sim per 16 ms wall)
    for (let i = 0; i < 20; i++) {
      ctrl.observeFrame(makeFrame(tick, simS), wallMs);
      tick += 8;
      simS += 0.016;
      wallMs += 16;
    }

    const recovered = ctrl.snapshot();
    expect(recovered.playback.measuredRatio).toBeCloseTo(1.0, 3);
    expect(recovered.playback.adjustedSpeed).toBe(1.0);
    expect(recovered.playback.showSlowIndicator).toBe(false);
    expect(recovered.playback.autoAdjusted).toBe(false);
    expect(recovered.playback.mode).toBe("real_time");
    expect(recovered.playback.badgeText).toBe("1.00x 실시간");
    expect(recovered.frameBudget.consecutiveSlowFrames).toBe(0);
    expect(recovered.frameBudget.budgetExceeded).toBe(false);
  });

  it("clamps extremely slow streams to minPlaybackSpeed and prunes expired pending inputs", () => {
    const ctrl = new LatencyFeedbackController({
      frameWindowSize: 5,
      minFramesForSpeedAdjustment: 2,
      minPlaybackSpeed: DEFAULT_MIN_PLAYBACK_SPEED,
      speedSmoothingAlpha: 1.0,
      pendingInputTimeoutMs: 500,
    });

    // Unacknowledged input seq=1 sent at t=0
    ctrl.recordInputSent(1, 0);
    // Input seq=2 sent at t=600 and acknowledged at t=645
    ctrl.recordInputSent(2, 600);

    // Extreme slowdown: 0.002 s sim over 1000 ms wall -> raw ratio 0.002 -> clamped to 0.05x
    ctrl.observeFrame(makeFrame(0, 0.0), 100);
    ctrl.observeFrame(
      makeFrame(1, 0.002, [{ kind: "control", tick: 1, channel: "thrust", value: 1, seq: 2 }]),
      645,
    );
    ctrl.observeFrame(makeFrame(2, 0.004), 1645);

    const snap = ctrl.snapshot();
    expect(snap.droppedPendingInputs).toBe(1);
    expect(snap.pendingInputs).toBe(0);
    expect(snap.latency.count).toBe(1);
    expect(snap.latency.medianMs).toBe(45);
    expect(snap.playback.adjustedSpeed).toBe(DEFAULT_MIN_PLAYBACK_SPEED);
    expect(snap.playback.showSlowIndicator).toBe(true);
    expect(snap.playback.honestyLabel).toBe(SINGLE_RUN_HONESTY_LABEL);

    // Verify reset clears all state cleanly
    ctrl.reset();
    const afterReset = ctrl.snapshot();
    expect(afterReset.latency.count).toBe(0);
    expect(afterReset.frameBudget.totalFrames).toBe(0);
    expect(afterReset.droppedPendingInputs).toBe(0);
    expect(afterReset.playback.adjustedSpeed).toBe(1);
    expect(afterReset.playback.showSlowIndicator).toBe(false);
    expect(afterReset.honestyLabel).toBe(SINGLE_RUN_HONESTY_LABEL);
  });

  it("preserves core frame ticks and poses untouched across fast and slow delivery speeds", () => {
    const fastCtrl = new LatencyFeedbackController();
    const slowCtrl = new LatencyFeedbackController();

    const sharedFrames = Array.from({ length: 6 }, (_, i) => makeFrame(i * 9, i * 0.018));
    const snapshotBefore = JSON.stringify(sharedFrames);

    sharedFrames.forEach((f, i) => {
      fastCtrl.observeFrame(f, 1000 + i * 18);
      slowCtrl.observeFrame(f, 1000 + i * 36);
    });

    // Core frames are never mutated; latest simTimeS and tick match identically regardless of wall speed.
    expect(JSON.stringify(sharedFrames)).toBe(snapshotBefore);
    expect(fastCtrl.snapshot().playback.tick).toBe(slowCtrl.snapshot().playback.tick);
    expect(fastCtrl.snapshot().playback.simTimeS).toBe(slowCtrl.snapshot().playback.simTimeS);
    expect(fastCtrl.snapshot().playback.showSlowIndicator).toBe(false);
    expect(slowCtrl.snapshot().playback.showSlowIndicator).toBe(true);
    expect(formatPlaybackSpeedBadge(0.5, true)).toBe("0.50x 느림 (실시간 대비)");
    expect(formatPlaybackSpeedBadge(1.0, false)).toBe("1.00x 실시간");
  });
});
