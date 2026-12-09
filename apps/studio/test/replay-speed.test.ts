import type { BodyPose, Frame, Quaternion } from "@kinetra/schemas";
import { describe, expect, it, vi } from "vitest";
import { FrameCapture } from "../src/camera/frame-capture.ts";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import {
  auditRunRequestHasNoSpeed,
  buildSpeedlessRunRequest,
  DEFAULT_FAST_FRAME_STEP,
  DEFAULT_REPLAY_SPEED,
  deriveReplaySpeedDisplay,
  extractReplayMarkers,
  findDeterministicFrameIndexByTick,
  findDeterministicFrameIndexByTime,
  FORBIDDEN_REPLAY_SPEED_TERMS,
  formatReplaySpeed,
  getNextFasterSpeed,
  getNextSlowerSpeed,
  getReplaySpeedBucket,
  getReplaySpeedPreset,
  isReplaySpeed,
  mapReplayKeyboardShortcut,
  normalizeReplaySpeed,
  orderReplayFrames,
  REPLAY_BUCKET_DEFAULT_SPEED,
  REPLAY_KEYBOARD_SHORTCUTS,
  REPLAY_SPEED_COPY,
  REPLAY_SPEED_PRESETS,
  REPLAY_SPEED_SOURCE,
  REPLAY_SPEED_STEPS,
  ReplaySpeedController,
  resolveReplayTimeAtWallElapsed,
  type ReplaySpeed,
} from "../src/replay/speed.ts";

function quatFromZ(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

/**
 * Build a deterministic recorded trajectory (`0.0 s` to `5.0 s`, 51 frames at 0.1 s step / 10 ticks per frame)
 * with SC-06 S13 canonical marker timestamps:
 * - Separation (`분리`) at `1.5 s` (frame 15, tick 150)
 * - Break (`파단`) at `3.1 s` (frame 31, tick 310)
 */
function makeRecordedTrajectory(options: {
  readonly runId?: string;
  readonly frameCount?: number;
  readonly dtS?: number;
  readonly ticksPerFrame?: number;
} = {}): Frame[] {
  const runId = options.runId ?? "run-x12-replay-01";
  const frameCount = options.frameCount ?? 51;
  const dtS = options.dtS ?? 0.1;
  const ticksPerFrame = options.ticksPerFrame ?? 10;
  const frames: Frame[] = [];

  for (let i = 0; i < frameCount; i += 1) {
    const tick = i * ticksPerFrame;
    const simTimeS = Math.round(i * dtS * 1e9) / 1e9;
    const chassis: BodyPose = {
      body: "chassis",
      position: {
        x: simTimeS * 0.8,
        y: Math.sin(simTimeS) * 0.15,
        z: 0.4 + Math.cos(simTimeS * 0.5) * 0.05,
      },
      orientation: quatFromZ(simTimeS * 0.25),
    };
    const stage: BodyPose = {
      body: "stage_upper",
      position: {
        x: chassis.position.x + (simTimeS >= 1.5 ? (simTimeS - 1.5) * 0.3 : 0),
        y: chassis.position.y,
        z: chassis.position.z + 0.5,
      },
      orientation: quatFromZ(simTimeS * 0.25),
    };

    const events: NonNullable<Frame["events"]> = [];
    if (i === 15) {
      events.push({
        kind: "separation",
        tick,
        separator: "sep_stage_1",
        joint: "j_stage_sep",
        entry: "sched_sep_1",
        reason: "intended_separation",
        impulse: { value: 12.5, unit: "N*s" },
      });
    }
    if (i === 31) {
      events.push({
        kind: "break",
        tick,
        joint: "j_strut_rear",
        reason: "over_threshold",
        load: { value: 1200, unit: "N" },
        threshold: { value: 1000, unit: "N" },
      });
    }

    frames.push({
      type: "frame",
      run_id: runId,
      tick,
      sim_time_s: simTimeS,
      poses: [chassis, stage],
      events,
    });
  }

  return frames;
}

describe("X-12 Replay Playback Speed (Issue #462)", () => {
  describe("speed presets, provenance (`기본값` badge), and SC-06 honesty copy", () => {
    it("exposes configured 0.25x / 0.5x / 1x / 2x / 4x speeds with default badge and rationale", () => {
      expect(REPLAY_SPEED_STEPS).toEqual([0.25, 0.5, 1, 2, 4]);
      expect(DEFAULT_REPLAY_SPEED).toBe(1);
      expect(REPLAY_SPEED_PRESETS).toHaveLength(5);

      for (const preset of REPLAY_SPEED_PRESETS) {
        expect(isReplaySpeed(preset.speed)).toBe(true);
        expect(preset.badge).toBe("default");
        expect(preset.badgeLabel).toBe("기본값");
        expect(preset.source.ref).toBe(REPLAY_SPEED_SOURCE.ref);
        expect(preset.rationale.length).toBeGreaterThan(10);
        expect(formatReplaySpeed(preset.speed)).toBe(preset.label);
      }

      expect(getReplaySpeedBucket(0.25)).toBe("slow");
      expect(getReplaySpeedBucket(0.5)).toBe("slow");
      expect(getReplaySpeedBucket(1)).toBe("normal");
      expect(getReplaySpeedBucket(2)).toBe("fast");
      expect(getReplaySpeedBucket(4)).toBe("fast");

      expect(REPLAY_BUCKET_DEFAULT_SPEED).toEqual({ slow: 0.25, normal: 1, fast: 2 });
    });

    it("normalizes arbitrary numbers deterministically and clamps step up/down", () => {
      expect(normalizeReplaySpeed(0.25)).toBe(0.25);
      expect(normalizeReplaySpeed(0.3)).toBe(0.25);
      expect(normalizeReplaySpeed(0.6)).toBe(0.5);
      expect(normalizeReplaySpeed(1.1)).toBe(1);
      expect(normalizeReplaySpeed(2.3)).toBe(2);
      expect(normalizeReplaySpeed(10)).toBe(4);
      expect(normalizeReplaySpeed(-1)).toBe(1);
      expect(normalizeReplaySpeed(Number.NaN)).toBe(1);

      expect(getNextFasterSpeed(0.25)).toBe(0.5);
      expect(getNextFasterSpeed(0.5)).toBe(1);
      expect(getNextFasterSpeed(1)).toBe(2);
      expect(getNextFasterSpeed(2)).toBe(4);
      expect(getNextFasterSpeed(4)).toBe(4);

      expect(getNextSlowerSpeed(4)).toBe(2);
      expect(getNextSlowerSpeed(2)).toBe(1);
      expect(getNextSlowerSpeed(1)).toBe(0.5);
      expect(getNextSlowerSpeed(0.5)).toBe(0.25);
      expect(getNextSlowerSpeed(0.25)).toBe(0.25);

      expect(() => getReplaySpeedPreset(3 as ReplaySpeed)).toThrow(RangeError);
    });

    it("enforces exact SC-06 S13 honesty copy with zero forbidden verdict or time-warp terms", () => {
      expect(REPLAY_SPEED_COPY.viewingSpeedNotice).toBe("보는 속도입니다. 물리 계산은 같습니다");
      expect(REPLAY_SPEED_COPY.l1HonestyLabel).toBe("1회 실행. 판정이 아닙니다");
      expect(REPLAY_SPEED_COPY.l3HonestyLabel).toBe("실물 검증 없음");
      expect(REPLAY_SPEED_COPY.presetBadgeLabel).toBe("기본값");

      const allUiStrings = [
        REPLAY_SPEED_COPY.viewingSpeedNotice,
        REPLAY_SPEED_COPY.l1HonestyLabel,
        REPLAY_SPEED_COPY.l1HonestyLabelNarrow,
        REPLAY_SPEED_COPY.l3HonestyLabel,
        REPLAY_SPEED_COPY.manualControlDisabledReason,
        REPLAY_SPEED_COPY.radioGroupAriaLabel,
        REPLAY_SPEED_COPY.hudChipPrefix,
        ...REPLAY_SPEED_COPY.provenancePopoverLines,
        ...REPLAY_SPEED_PRESETS.map((p) => `${p.label} ${p.bucketLabel} ${p.rationale}`),
      ];

      for (const text of allUiStrings) {
        for (const forbidden of FORBIDDEN_REPLAY_SPEED_TERMS) {
          expect(text.toLowerCase()).not.toContain(forbidden.toLowerCase());
        }
      }
    });
  });

  describe("wall-clock to simulation-time correspondence across all speeds", () => {
    it("maps wall elapsed time to exact simulated time and frame index for 0.25x, 0.5x, 1x, 2x, 4x", () => {
      const frames = makeRecordedTrajectory(); // 0.0 s .. 5.0 s, 0.1 s per frame

      const cases: ReadonlyArray<{
        readonly speed: ReplaySpeed;
        readonly wallS: number;
        readonly expectedSimS: number;
        readonly expectedFrameIndex: number;
        readonly expectedTick: number;
      }> = [
        { speed: 0.25, wallS: 4.0, expectedSimS: 1.0, expectedFrameIndex: 10, expectedTick: 100 },
        { speed: 0.5, wallS: 2.0, expectedSimS: 1.0, expectedFrameIndex: 10, expectedTick: 100 },
        { speed: 1, wallS: 2.4, expectedSimS: 2.4, expectedFrameIndex: 24, expectedTick: 240 },
        { speed: 2, wallS: 1.2, expectedSimS: 2.4, expectedFrameIndex: 24, expectedTick: 240 },
        { speed: 4, wallS: 0.6, expectedSimS: 2.4, expectedFrameIndex: 24, expectedTick: 240 },
      ];

      for (const tc of cases) {
        const result = resolveReplayTimeAtWallElapsed(frames, tc.wallS, tc.speed);
        expect(result.simTimeS).toBeCloseTo(tc.expectedSimS, 9);
        expect(result.frameIndex).toBe(tc.expectedFrameIndex);
        expect(result.tick).toBe(tc.expectedTick);
        expect(result.clampedToEnd).toBe(false);

        const controller = new ReplaySpeedController({ frames, initialSpeed: tc.speed });
        controller.play();
        controller.advanceByWallMs(tc.wallS * 1000);
        expect(controller.state.currentSimTimeS).toBeCloseTo(tc.expectedSimS, 9);
        expect(controller.state.currentIndex).toBe(tc.expectedFrameIndex);
        expect(controller.state.currentTick).toBe(tc.expectedTick);
        expect(controller.state.wallElapsedS).toBeCloseTo(tc.wallS, 9);
      }
    });

    it("produces identical final frame and sim_time_s whether advanced in 1 big step or many small steps", () => {
      const frames = makeRecordedTrajectory();

      for (const speed of REPLAY_SPEED_STEPS) {
        const single = new ReplaySpeedController({ frames, initialSpeed: speed });
        single.play();
        single.advanceByWallMs(1000);

        const chunked = new ReplaySpeedController({ frames, initialSpeed: speed });
        chunked.play();
        for (let i = 0; i < 20; i += 1) {
          chunked.advanceByWallMs(50);
        }

        expect(chunked.state.currentSimTimeS).toBe(single.state.currentSimTimeS);
        expect(chunked.state.currentIndex).toBe(single.state.currentIndex);
        expect(chunked.state.currentTick).toBe(single.state.currentTick);
        expect(chunked.state.wallElapsedS).toBe(single.state.wallElapsedS);
      }
    });

    it("clamps cleanly at final recorded frame and pauses without ever extrapolating", () => {
      const frames = makeRecordedTrajectory(); // ends at 5.0 s (frame 50)
      const controller = new ReplaySpeedController({ frames, initialSpeed: 4 });
      controller.play();

      // 2.0 s wall at 4x = 8.0 s sim > 5.0 s end -> clamp at 5.0 s and pause
      controller.advanceByWallMs(2000);
      expect(controller.state.playbackStatus).toBe("paused");
      expect(controller.state.currentIndex).toBe(50);
      expect(controller.state.currentTick).toBe(500);
      expect(controller.state.currentSimTimeS).toBe(5.0);

      // Calling play() from final frame restarts deterministically at frame 0
      controller.play();
      expect(controller.state.playbackStatus).toBe("playing");
      expect(controller.state.currentIndex).toBe(0);
      expect(controller.state.currentSimTimeS).toBe(0);
      expect(controller.state.wallElapsedS).toBe(0);
    });
  });

  describe("trajectory hash invariance across speed changes and replay (V4)", () => {
    it("keeps trajectory SHA-256 hash bit-identical after playing through every speed", () => {
      const frames = makeRecordedTrajectory();
      const hashBefore = computeTrajectoryHash(frames);

      const controller = new ReplaySpeedController({ frames });
      expect(controller.state.trajectoryHash).toBe(hashBefore);

      for (const speed of REPLAY_SPEED_STEPS) {
        controller.setSpeed(speed);
        controller.rewindToStart();
        controller.play();
        controller.advanceByWallMs(500);
        controller.advanceByWallMs(1500);
        controller.stepForward(2);
        controller.stepBack(1);

        const audit = controller.verifyTrajectoryUnchanged();
        expect(audit.unchanged).toBe(true);
        expect(audit.initialHash).toBe(hashBefore);
        expect(audit.currentHash).toBe(hashBefore);
        expect(audit.frameCount).toBe(frames.length);
      }

      const hashAfter = computeTrajectoryHash(frames);
      expect(hashAfter).toBe(hashBefore);
    });
  });

  describe("L1 honesty label and break/separation marker invariance across speeds", () => {
    it("keeps L1/L3 honesty labels and break/separation marker timestamps identical at every speed", () => {
      const frames = makeRecordedTrajectory();
      const expectedMarkers = extractReplayMarkers(frames);
      expect(expectedMarkers).toHaveLength(2);
      expect(expectedMarkers[0]!.kind).toBe("separation");
      expect(expectedMarkers[0]!.simTimeS).toBe(1.5);
      expect(expectedMarkers[0]!.tick).toBe(150);
      expect(expectedMarkers[1]!.kind).toBe("break");
      expect(expectedMarkers[1]!.simTimeS).toBe(3.1);
      expect(expectedMarkers[1]!.tick).toBe(310);

      const controller = new ReplaySpeedController({ frames });

      for (const speed of REPLAY_SPEED_STEPS) {
        controller.setSpeed(speed);
        const display = deriveReplaySpeedDisplay(controller.state);

        expect(controller.state.verdict).toBeNull();
        expect(controller.state.l1HonestyLabel).toBe("1회 실행. 판정이 아닙니다");
        expect(controller.state.l3HonestyLabel).toBe("실물 검증 없음");
        expect(display.l1HonestyLabel).toBe("1회 실행. 판정이 아닙니다");
        expect(display.viewingSpeedNotice).toBe("보는 속도입니다. 물리 계산은 같습니다");
        expect(display.badge).toBe("default");
        expect(display.badgeLabel).toBe("기본값");

        // SC-06 S13: HUD speed chip appears iff speed !== 1×
        if (speed === 1) {
          expect(display.showHudSpeedChip).toBe(false);
          expect(display.hudSpeedChip).toBeNull();
        } else {
          expect(display.showHudSpeedChip).toBe(true);
          expect(display.hudSpeedChip).toContain(`${speed}×`);
        }

        // Break and separation markers remain at exact same simTimeS / tick
        expect(controller.state.markers.map((m) => [m.kind, m.simTimeS, m.tick])).toEqual([
          ["separation", 1.5, 150],
          ["break", 3.1, 310],
        ]);
        expect(display.markerTimestampsS).toEqual([1.5, 3.1]);
      }
    });

    it("locks speed control at 1x during live manual control (SC-06 S14)", () => {
      const frames = makeRecordedTrajectory();
      const controller = new ReplaySpeedController({ frames, initialSpeed: 2 });
      expect(controller.state.speed).toBe(2);

      controller.setManualControlActive(true);
      expect(controller.state.speed).toBe(1);
      expect(controller.state.speedControlDisabled).toBe(true);
      expect(controller.state.speedControlDisabledReason).toBe(
        "조종 중에는 보는 속도를 바꿀 수 없습니다",
      );

      // Attempts to change speed while manual control is active are rejected
      controller.setSpeed(0.25);
      controller.increaseSpeed();
      expect(controller.state.speed).toBe(1);

      controller.setManualControlActive(false);
      controller.setSpeed(0.5);
      expect(controller.state.speed).toBe(0.5);
    });
  });

  describe("RunRequest contains zero viewing-speed parameter", () => {
    it("never attaches speed to emitted RunRequest regardless of active viewing speed", () => {
      const frames = makeRecordedTrajectory();
      const controller = new ReplaySpeedController({ frames, initialSpeed: 0.25 });

      for (const speed of REPLAY_SPEED_STEPS) {
        controller.setSpeed(speed);
        const req = controller.createRunRequest({
          id: `run-check-${speed}`,
          durationS: 5.0,
          seed: 42,
        });

        expect(req.type).toBe("run");
        expect(req.duration_s).toBe(5.0);
        expect(req.seed).toBe(42);
        expect("speed" in req).toBe(false);
        expect(Object.keys(req)).not.toContain("speed");

        const serialized = JSON.parse(JSON.stringify(req)) as Record<string, unknown>;
        const audit = auditRunRequestHasNoSpeed(serialized);
        expect(audit.clean).toBe(true);
        expect(audit.hasSpeedKey).toBe(false);
        expect(audit.offendingKeys).toEqual([]);
      }

      // Confirm auditor detects polluted requests
      const pollutedAudit = auditRunRequestHasNoSpeed({
        type: "run",
        id: "bad-run",
        duration_s: 5,
        speed: 2,
      });
      expect(pollutedAudit.clean).toBe(false);
      expect(pollutedAudit.hasSpeedKey).toBe(true);
      expect(pollutedAudit.offendingKeys).toEqual(["speed"]);

      // Validation errors for invalid direct builder calls
      expect(() => buildSpeedlessRunRequest({ id: "", durationS: 5 })).toThrow();
      expect(() => buildSpeedlessRunRequest({ id: "r1", durationS: 0 })).toThrow();
      expect(() => buildSpeedlessRunRequest({ id: "r1", durationS: 5, seed: -1 })).toThrow();
    });
  });

  describe("Halo H-01b frame capture hash independence across viewing speeds", () => {
    it("produces bit-identical per-frame and sequence SHA-256 hashes at 0.25x, 0.5x, 1x, 2x, 4x", () => {
      const frames = makeRecordedTrajectory({ frameCount: 21, dtS: 0.1 }); // 0.0 s .. 2.0 s
      const controller = new ReplaySpeedController({ frames });
      const captureConfig = {
        width: 32,
        height: 24,
        fps: 5,
        startTimeS: 0,
        endTimeS: 2.0,
      } as const;

      const baselineCapture = controller.captureHaloSequence(new FrameCapture(), {
        config: captureConfig,
      });
      expect(baselineCapture.frames.length).toBeGreaterThan(0);

      for (const speed of REPLAY_SPEED_STEPS) {
        controller.setSpeed(speed);
        controller.play();
        controller.advanceByWallMs(350);

        const captured = controller.captureHaloSequence(new FrameCapture(), {
          config: captureConfig,
        });

        expect(captured.sequenceHash).toBe(baselineCapture.sequenceHash);
        expect(captured.trajectoryIntegrity.afterHash).toBe(baselineCapture.trajectoryIntegrity.afterHash);
        expect(captured.trajectoryIntegrity.valid).toBe(true);
        expect(captured.frames.map((f) => f.frameHash)).toEqual(
          baselineCapture.frames.map((f) => f.frameHash),
        );
        expect(captured.frames.map((f) => f.pixelHash)).toEqual(
          baselineCapture.frames.map((f) => f.pixelHash),
        );
        expect(captured.frames.map((f) => f.simTimeS)).toEqual(
          baselineCapture.frames.map((f) => f.simTimeS),
        );
      }
    });
  });

  describe("deterministic frame indexing and frame-stepping", () => {
    it("orders unsorted frames without mutating input and indexes identically by time and tick", () => {
      const ordered = makeRecordedTrajectory({ frameCount: 11, dtS: 0.1 });
      const shuffled = [...ordered].reverse();
      const snapshotBefore = shuffled.map((f) => f.tick);

      const sorted = orderReplayFrames(shuffled);
      // Caller array untouched
      expect(shuffled.map((f) => f.tick)).toEqual(snapshotBefore);
      expect(sorted.map((f) => f.tick)).toEqual(ordered.map((f) => f.tick));

      expect(findDeterministicFrameIndexByTime(sorted, -1)).toBe(0);
      expect(findDeterministicFrameIndexByTime(sorted, 0)).toBe(0);
      expect(findDeterministicFrameIndexByTime(sorted, 0.34)).toBe(3);
      expect(findDeterministicFrameIndexByTime(sorted, 0.35)).toBe(3);
      expect(findDeterministicFrameIndexByTime(sorted, 0.4)).toBe(4);
      expect(findDeterministicFrameIndexByTime(sorted, 99)).toBe(10);
      expect(findDeterministicFrameIndexByTime([], 0.5)).toBe(-1);

      expect(findDeterministicFrameIndexByTick(sorted, 0)).toBe(0);
      expect(findDeterministicFrameIndexByTick(sorted, 30)).toBe(3);
      expect(findDeterministicFrameIndexByTick(sorted, 35)).toBe(3); // lower-tick tie-break
      expect(findDeterministicFrameIndexByTick(sorted, 36)).toBe(4);
      expect(findDeterministicFrameIndexByTick(sorted, 999)).toBe(10);
      expect(findDeterministicFrameIndexByTick([], 10)).toBe(-1);
    });

    it("steps forward and backward one or N frames deterministically and pauses playback", () => {
      const frames = makeRecordedTrajectory({ frameCount: 25, dtS: 0.1 });
      const controller = new ReplaySpeedController({ frames, initialSpeed: 4 });

      controller.play();
      expect(controller.state.playbackStatus).toBe("playing");

      // Step forward pauses and moves exactly +1 frame regardless of 4x viewing speed
      controller.stepForward();
      expect(controller.state.playbackStatus).toBe("paused");
      expect(controller.state.currentIndex).toBe(1);
      expect(controller.state.currentTick).toBe(10);
      expect(controller.state.currentSimTimeS).toBe(0.1);

      controller.stepForward(5);
      expect(controller.state.currentIndex).toBe(6);
      expect(controller.state.currentSimTimeS).toBe(0.6);

      controller.stepBack(2);
      expect(controller.state.currentIndex).toBe(4);
      expect(controller.state.currentSimTimeS).toBe(0.4);

      // Clamping at boundaries
      controller.stepBack(100);
      expect(controller.state.currentIndex).toBe(0);
      controller.stepForward(100);
      expect(controller.state.currentIndex).toBe(24);

      // Direct seek by tick / simTime / index
      controller.seekToTick(150);
      expect(controller.state.currentIndex).toBe(15);
      expect(controller.currentFrame?.tick).toBe(150);

      controller.seekToSimTime(1.25);
      expect(controller.state.currentIndex).toBe(12);
      expect(controller.state.currentSimTimeS).toBe(1.25);
    });
  });

  describe("keyboard shortcuts and subscription notifications", () => {
    it("dispatches speed, step, play/pause, and seek shortcuts cleanly", () => {
      const frames = makeRecordedTrajectory({ frameCount: 30, dtS: 0.1 });
      const listener = vi.fn();
      const controller = new ReplaySpeedController({ frames, onStateChange: listener });
      const preventDefault = vi.fn();

      // Speed increase/decrease & direct numeric presets
      expect(controller.handleKeyDown({ key: ">", preventDefault }).handled).toBe(true);
      expect(controller.state.speed).toBe(2);
      expect(preventDefault).toHaveBeenCalledTimes(1);

      controller.handleKeyDown({ key: "=", preventDefault });
      expect(controller.state.speed).toBe(4);

      controller.handleKeyDown({ key: "-", preventDefault });
      expect(controller.state.speed).toBe(2);

      controller.handleKeyDown({ key: "0", preventDefault });
      expect(controller.state.speed).toBe(1);

      controller.handleKeyDown({ key: "1", preventDefault });
      expect(controller.state.speed).toBe(0.25);
      controller.handleKeyDown({ key: "2", preventDefault });
      expect(controller.state.speed).toBe(0.5);
      controller.handleKeyDown({ key: "3", preventDefault });
      expect(controller.state.speed).toBe(1);
      controller.handleKeyDown({ key: "4", preventDefault });
      expect(controller.state.speed).toBe(2);
      controller.handleKeyDown({ key: "5", preventDefault });
      expect(controller.state.speed).toBe(4);

      // Play/pause toggle (`Space` and `k`)
      controller.handleKeyDown({ key: " ", preventDefault });
      expect(controller.state.playbackStatus).toBe("playing");
      controller.handleKeyDown({ key: "k", preventDefault });
      expect(controller.state.playbackStatus).toBe("paused");

      // Frame stepping (`.`, `,`, `ArrowRight`, `Shift+ArrowRight`, `Home`, `End`)
      controller.handleKeyDown({ key: ".", preventDefault });
      expect(controller.state.currentIndex).toBe(1);
      controller.handleKeyDown({ key: "ArrowRight", shiftKey: true, preventDefault });
      expect(controller.state.currentIndex).toBe(1 + DEFAULT_FAST_FRAME_STEP);
      controller.handleKeyDown({ key: ",", preventDefault });
      expect(controller.state.currentIndex).toBe(DEFAULT_FAST_FRAME_STEP);
      controller.handleKeyDown({ key: "End", preventDefault });
      expect(controller.state.currentIndex).toBe(29);
      controller.handleKeyDown({ key: "Home", preventDefault });
      expect(controller.state.currentIndex).toBe(0);

      // Bucket selection
      controller.selectBucket("slow");
      expect(controller.state.speed).toBe(0.25);
      controller.selectBucket("fast");
      expect(controller.state.speed).toBe(2);
      controller.selectBucket("normal");
      expect(controller.state.speed).toBe(1);

      expect(listener).toHaveBeenCalled();
      expect(REPLAY_KEYBOARD_SHORTCUTS.length).toBeGreaterThanOrEqual(10);
    });

    it("ignores modifier chords and events originating from editable inputs", () => {
      const frames = makeRecordedTrajectory({ frameCount: 10, dtS: 0.1 });
      const controller = new ReplaySpeedController({ frames });
      const preventDefault = vi.fn();

      expect(
        controller.handleKeyDown({
          key: " ",
          target: { tagName: "INPUT" },
          preventDefault,
        }).handled,
      ).toBe(false);
      expect(
        controller.handleKeyDown({
          key: ".",
          target: { tagName: "TEXTAREA" },
          preventDefault,
        }).handled,
      ).toBe(false);
      expect(
        controller.handleKeyDown({
          key: "1",
          target: { tagName: "DIV", isContentEditable: true },
          preventDefault,
        }).handled,
      ).toBe(false);
      expect(
        mapReplayKeyboardShortcut({ key: "1", ctrlKey: true }),
      ).toBeNull();
      expect(
        mapReplayKeyboardShortcut({ key: "1", metaKey: true }),
      ).toBeNull();
      expect(
        mapReplayKeyboardShortcut({ key: "1", altKey: true }),
      ).toBeNull();
      expect(preventDefault).not.toHaveBeenCalled();
    });
  });
});
