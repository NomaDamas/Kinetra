import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  Frame,
  PartDef,
  PlatformTag,
  Project,
  RunEnded,
  RunStarted,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  computeCoreRealtimeRatio,
  CORE_SLOW_RATIO_THRESHOLD,
  createInitialTimelineState,
  deriveTimelineCapabilities,
  FORBIDDEN_SINGLE_RUN_VERDICT_TERMS,
  formatCoreRealtimeRatio,
  L1_HONESTY_LABEL,
  L1_HONESTY_LABEL_NARROW,
  L3_HONESTY_LABEL,
  resolveTimelineScenePoses,
  TIMELINE_COPY,
  TimelineController,
  TimelineControls,
  timelineReducer,
  type TimelineState,
} from "../src/timeline/index.ts";
import { IDENTITY_QUAT } from "../src/viewport/index.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const STUDIO_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function makeBoxPart(id: string, name: string, sx: number, sy: number, sz: number): PartDef {
  return {
    id,
    name,
    parameters: [],
    snap_points: [],
    specs: [],
    shape: {
      badge: "declared",
      source: { ref: "timeline-controls test box" },
      components: [
        {
          id: "body",
          primitive: {
            kind: "box",
            size_x: { offset: sx, terms: [] },
            size_y: { offset: sy, terms: [] },
            size_z: { offset: sz, terms: [] },
          },
          operation: "add",
          position: {
            x: { offset: 0, terms: [] },
            y: { offset: 0, terms: [] },
            z: { offset: 0, terms: [] },
          },
          orientation: IDENTITY_QUAT,
        },
      ],
    },
  };
}

function makeTestProject(): Project {
  const source = { ref: "timeline-controls test project" };
  return {
    world: { planet: "earth", terrain_props: [] },
    design: {
      materials: [],
      parts: [
        makeBoxPart("chassis", "차체", 0.8, 0.4, 0.2),
        makeBoxPart("sensor", "센서", 0.1, 0.1, 0.1),
      ],
      instances: [
        {
          id: "chassis-1",
          part: "chassis",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0.25, y: -0.5, z: 0.35 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
        {
          id: "sensor-1",
          part: "sensor",
          parameters: [],
          material: null,
          pose: {
            badge: "declared",
            source,
            position: { x: 0.55, y: -0.5, z: 0.5 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
      ],
      joints: [],
      actuators: [],
    },
  };
}

function makePlatformTag(): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "test-cpu" },
    image_digest: null,
    engine: {
      name: "mujoco",
      distribution: "wheel",
      version: "4.0.0",
      artifact_hash: `sha256:${"a".repeat(64)}`,
    },
    runtime: { python: "3.12.11", numpy: "2.5.4" },
    core_build: { commit: "deadbee" },
    compute: {
      integrator: "Euler",
      timestep_s: 0.002,
      substeps_per_tick: 1,
      solver: { iterations: 100, tolerance: 1e-8 },
    },
    threads: { physics: 1, solver: 1 },
  };
}

function makeRunStarted(runId = "run-tl-1"): RunStarted {
  return {
    type: "run_started",
    run_id: runId,
    kind: "preview",
    badge: "sim",
    project_id: "proj-tl-1",
    revision: 3,
    definition_hash: `sha256:${"b".repeat(64)}`,
    planet: "earth",
    seed: 0,
    timestep_s: 0.002,
    frame_every_ticks: 10,
    bodies: [{ id: "body-chassis", instances: ["chassis-1", "sensor-1"] }],
    model_labels: [],
    platform: makePlatformTag(),
  };
}

function makeFrame(runId: string, tick: number, simTimeS: number, xPos: number): Frame {
  return {
    type: "frame",
    run_id: runId,
    tick,
    sim_time_s: simTimeS,
    poses: [
      {
        body: "body-chassis",
        position: { x: xPos, y: -0.5, z: 0.35 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ],
    events: [],
  };
}

function makeRunEnded(runId: string, lastTick: number): RunEnded {
  return {
    type: "run_ended",
    run_id: runId,
    last_tick: lastTick,
    end: {
      reason: "completed",
      trajectory: {
        hash: `sha256:${"c".repeat(64)}`,
        platform: makePlatformTag(),
      },
    },
    labels: [],
  };
}

function encodeTestBinaryFrame(tick: number, simTimeS: number, xPos: number): ArrayBuffer {
  const eventBytes = new TextEncoder().encode("[]");
  const buf = new ArrayBuffer(24 + 28 + eventBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint32(4, tick, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, eventBytes.byteLength, true);
  view.setFloat64(16, simTimeS, true);
  const poses = new Float32Array(buf, 24, 7);
  poses.set([xPos, -0.5, 0.35, 0, 0, 0, 1]);
  new Uint8Array(buf, 24 + 28).set(eventBytes);
  return buf;
}

describe("X-02b timeline playback engine (play, pause, step, scrub, reset)", () => {
  it("supports play, pause, step forward/back, scrub to tick, and rewind over recorded frames", () => {
    const project = makeTestProject();
    const ctrl = new TimelineController({ project, revision: 3 });

    // Before run: disabled playback capabilities
    expect(ctrl.state.runStatus).toBe("before_run");
    expect(deriveTimelineCapabilities(ctrl.state).hasFrames).toBe(false);
    expect(deriveTimelineCapabilities(ctrl.state).canPlay).toBe(false);

    ctrl.handleServerMessage(makeRunStarted("run-1"), { plannedDurationS: 0.1 });
    expect(ctrl.state.runStatus).toBe("running");
    expect(ctrl.state.playbackStatus).toBe("playing");

    // Ingest 6 frames: ticks 0, 10, 20, 30, 40, 50 (simTime 0.00..0.10 s, real time 1:1)
    for (let i = 0; i <= 5; i += 1) {
      const tick = i * 10;
      const simS = i * 0.02;
      ctrl.handleServerMessage(makeFrame("run-1", tick, simS, 0.25 + i * 0.5), {
        receivedWallMs: 1000 + i * 20,
      });
    }
    expect(ctrl.state.frames.length).toBe(6);
    expect(ctrl.state.currentTick).toBe(50);
    expect(ctrl.state.minTick).toBe(0);
    expect(ctrl.state.maxTick).toBe(50);

    ctrl.handleServerMessage(makeRunEnded("run-1", 50));
    expect(ctrl.state.runStatus).toBe("completed");
    expect(ctrl.state.playbackStatus).toBe("paused");
    expect(ctrl.state.currentTick).toBe(50);

    // Step back twice: 50 -> 40 -> 30
    ctrl.stepBack();
    expect(ctrl.state.currentTick).toBe(40);
    expect(ctrl.state.playbackStatus).toBe("paused");
    ctrl.stepBack();
    expect(ctrl.state.currentTick).toBe(30);

    // Step forward once: 30 -> 40
    ctrl.stepForward();
    expect(ctrl.state.currentTick).toBe(40);

    // Scrub directly to tick 10 (exact) and tick 24 (snaps to nearest tick 20)
    ctrl.scrubToTick(10);
    expect(ctrl.state.currentTick).toBe(10);
    expect(ctrl.state.currentSimTimeS).toBeCloseTo(0.02, 6);

    ctrl.scrubToTick(24);
    expect(ctrl.state.currentTick).toBe(20);
    expect(ctrl.state.currentSimTimeS).toBeCloseTo(0.04, 6);

    // Play from tick 20 and advance playback by 40ms -> tick 40 (simTime 0.08 s)
    ctrl.play();
    expect(ctrl.state.playbackStatus).toBe("playing");
    ctrl.advancePlayback(40);
    expect(ctrl.state.currentTick).toBe(40);
    expect(ctrl.state.currentSimTimeS).toBeCloseTo(0.08, 6);

    // Pause holds cursor
    ctrl.pause();
    expect(ctrl.state.playbackStatus).toBe("paused");
    ctrl.advancePlayback(100);
    expect(ctrl.state.currentTick).toBe(40);

    // Play past the end pauses cleanly at the final tick without extrapolating
    ctrl.play();
    ctrl.advancePlayback(500);
    expect(ctrl.state.playbackStatus).toBe("paused");
    expect(ctrl.state.currentTick).toBe(50);

    // Calling play from the final tick restarts cleanly from tick 0
    ctrl.play();
    expect(ctrl.state.playbackStatus).toBe("playing");
    expect(ctrl.state.currentTick).toBe(0);

    // Rewind to start moves to tick 0 and pauses
    ctrl.advancePlayback(40);
    expect(ctrl.state.currentTick).toBe(20);
    ctrl.rewindToStart();
    expect(ctrl.state.currentTick).toBe(0);
    expect(ctrl.state.playbackStatus).toBe("paused");
  });

  it("resets cleanly to untouched Project design poses with zero drift (D1 / V4)", () => {
    const project = makeTestProject();
    const originalProjectSnapshot = JSON.stringify(project);
    const ctrl = new TimelineController({ project, revision: 3 });

    ctrl.handleServerMessage(makeRunStarted("run-reset"));
    ctrl.handleServerMessage(makeFrame("run-reset", 0, 0.0, 0.25), { receivedWallMs: 100 });
    ctrl.handleServerMessage(makeFrame("run-reset", 10, 0.02, 4.75), { receivedWallMs: 120 });
    ctrl.handleServerMessage(makeRunEnded("run-reset", 10));

    // At tick 10: chassis moved to x = 4.75, welded sensor moved accordingly (4.75 + 0.30 = 5.05)
    const livePoses = ctrl.resolvePoses();
    expect(livePoses.source).toBe("timeline_frame");
    expect(livePoses.tick).toBe(10);
    expect(livePoses.byInstanceId["chassis-1"]?.position.x).toBeCloseTo(4.75, 6);
    expect(livePoses.byInstanceId["sensor-1"]?.position.x).toBeCloseTo(5.05, 6);

    // Reset to design pose: exact Project coordinates restored, zero drift
    ctrl.resetToDesignPose();
    expect(ctrl.state.playbackStatus).toBe("design_pose");
    expect(ctrl.state.currentTick).toBeNull();
    expect(ctrl.state.currentSimTimeS).toBe(0);

    const resetPoses = ctrl.resolvePoses();
    expect(resetPoses.source).toBe("design");
    expect(resetPoses.tick).toBeNull();
    expect(resetPoses.byInstanceId["chassis-1"]?.position).toEqual({ x: 0.25, y: -0.5, z: 0.35 });
    expect(resetPoses.byInstanceId["sensor-1"]?.position).toEqual({ x: 0.55, y: -0.5, z: 0.5 });
    expect(resetPoses.designDrift?.drifted).toBe(false);
    expect(resetPoses.designDrift?.maxPositionDriftM).toBe(0);
    expect(resetPoses.designDrift?.maxOrientationDriftRad).toBe(0);

    // Read-only Project was never mutated
    expect(JSON.stringify(project)).toBe(originalProjectSnapshot);
  });

  it("supports binary frame ingestion and rejects out-of-order or mismatched run_id frames", () => {
    const project = makeTestProject();
    const ctrl = new TimelineController({ project, revision: 3 });

    ctrl.handleServerMessage(makeRunStarted("run-bin"));
    ctrl.handleBinaryFrame(encodeTestBinaryFrame(0, 0.0, 0.25), 100);
    ctrl.handleBinaryFrame(encodeTestBinaryFrame(10, 0.02, 1.25), 120);
    // Out-of-order / duplicate tick ignored
    ctrl.handleBinaryFrame(encodeTestBinaryFrame(10, 0.02, 9.99), 140);
    ctrl.handleBinaryFrame(encodeTestBinaryFrame(5, 0.01, 9.99), 160);
    // Mismatched run_id ignored
    ctrl.handleServerMessage(makeFrame("other-run", 20, 0.04, 8.88), { receivedWallMs: 180 });

    expect(ctrl.state.frames.length).toBe(2);
    expect(ctrl.state.currentTick).toBe(10);
    const resolved = ctrl.resolvePoses();
    expect(resolved.byInstanceId["chassis-1"]?.position.x).toBeCloseTo(1.25, 5);
  });

  it("ignores user pause while buffering new streaming frames without jumping cursor", () => {
    const project = makeTestProject();
    const ctrl = new TimelineController({ project, revision: 3 });

    ctrl.handleServerMessage(makeRunStarted("run-stream"));
    ctrl.handleServerMessage(makeFrame("run-stream", 0, 0.0, 0.25), { receivedWallMs: 0 });
    ctrl.handleServerMessage(makeFrame("run-stream", 10, 0.02, 0.5), { receivedWallMs: 20 });
    ctrl.pause();
    expect(ctrl.state.currentTick).toBe(10);

    // Additional frames arrive while paused: buffer grows, cursor stays at tick 10
    ctrl.handleServerMessage(makeFrame("run-stream", 20, 0.04, 0.75), { receivedWallMs: 40 });
    ctrl.handleServerMessage(makeFrame("run-stream", 30, 0.06, 1.0), { receivedWallMs: 60 });

    expect(ctrl.state.frames.length).toBe(4);
    expect(ctrl.state.maxTick).toBe(30);
    expect(ctrl.state.currentTick).toBe(10);
    expect(ctrl.state.playbackStatus).toBe("paused");
  });
});

describe("A0-05 / D6 core real-time speed ratio (sim_time_s / wall_time_s)", () => {
  it("reports 0.50x within tolerance (±0.01) for a stream arriving at half real-time speed", () => {
    /**
     * Issue #129 DoD (A0-05):
     * "테스트: 실시간의 절반 속도로 오는 스트림에서 표시된 배속이 0.5다(허용 오차를 테스트에 적는다)"
     *
     * Tolerance: |measuredRatio - 0.5| <= 0.01 (1 percentage point, well above IEEE-754 rounding).
     */
    const RATIO_TOLERANCE = 0.01;
    const project = makeTestProject();
    const ctrl = new TimelineController({ project, revision: 3, timingWindowSize: 20 });

    ctrl.handleServerMessage(makeRunStarted("run-half-rt"), { plannedDurationS: 1.0 });

    // Stream delivers 0.02 s of sim time every 40 ms of wall time => 0.02 / 0.04 = 0.5x real time.
    const frameCount = 20;
    for (let i = 0; i < frameCount; i += 1) {
      const tick = i * 10;
      const simTimeS = i * 0.02;
      const wallMs = 500 + i * 40;
      ctrl.handleServerMessage(makeFrame("run-half-rt", tick, simTimeS, 0.25 + i * 0.1), {
        receivedWallMs: wallMs,
      });
    }

    const { coreRealtime } = ctrl.state;
    expect(coreRealtime.ratio).not.toBeNull();
    expect(Math.abs((coreRealtime.ratio ?? 0) - 0.5)).toBeLessThanOrEqual(RATIO_TOLERANCE);
    expect(coreRealtime.isSlowerThanRealtime).toBe(true);
    expect(coreRealtime.formattedRatio).toBe("0.50×");
    expect(deriveTimelineCapabilities(ctrl.state).showCoreRealtimeRatio).toBe(true);

    // D6: Playback of the recorded slow run replays at the slow core rate (0.5x) without extrapolation.
    ctrl.handleServerMessage(makeRunEnded("run-half-rt", (frameCount - 1) * 10));
    ctrl.rewindToStart();
    ctrl.play();
    // Advancing 100 ms of wall time at 0.5x advances 0.05 s of sim time (floor frame: tick 20, 0.04 s).
    ctrl.advancePlayback(100);
    expect(ctrl.state.currentSimTimeS).toBeCloseTo(0.05, 6);
    expect(ctrl.state.currentTick).toBe(20);
  });

  it("does not flag slower-than-realtime when core runs at 1.0x or faster", () => {
    const realtime = computeCoreRealtimeRatio([
      { tick: 0, simTimeS: 0.0, wallMs: 0 },
      { tick: 10, simTimeS: 0.02, wallMs: 20 },
      { tick: 20, simTimeS: 0.04, wallMs: 40 },
    ]);
    expect(realtime.ratio).toBeCloseTo(1.0, 6);
    expect(realtime.isSlowerThanRealtime).toBe(false);
    expect(realtime.formattedRatio).toBe("1.00×");

    const fast = computeCoreRealtimeRatio([
      { tick: 0, simTimeS: 0.0, wallMs: 0 },
      { tick: 10, simTimeS: 0.04, wallMs: 20 },
    ]);
    expect(fast.ratio).toBeCloseTo(2.0, 6);
    expect(fast.isSlowerThanRealtime).toBe(false);
    expect(formatCoreRealtimeRatio(fast.ratio)).toBe("2.00×");

    const slow = computeCoreRealtimeRatio(
      [
        { tick: 0, simTimeS: 0.0, wallMs: 0 },
        { tick: 10, simTimeS: 0.02, wallMs: 80 },
      ],
      CORE_SLOW_RATIO_THRESHOLD,
    );
    expect(slow.ratio).toBeCloseTo(0.25, 6);
    expect(slow.isSlowerThanRealtime).toBe(true);
    expect(slow.formattedRatio).toBe("0.25×");
  });
});

describe("TimelineControls React UI (SC-06, L1 honesty, D6 slow indicator, keyboard)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  function renderTimeline(
    state: TimelineState,
    handlers: Partial<{
      onPlay: () => void;
      onPause: () => void;
      onStepBack: (count?: number) => void;
      onStepForward: (count?: number) => void;
      onScrubToTick: (tick: number) => void;
      onResetToDesignPose: () => void;
      onRewindToStart: () => void;
      onToggleExpanded: () => void;
      onOpenVerdictCard: () => void;
    }> = {},
    narrow = false,
  ): HTMLDivElement {
    act(() => {
      root.render(
        createElement(TimelineControls, {
          state,
          narrow,
          onPlay: handlers.onPlay ?? (() => {}),
          onPause: handlers.onPause ?? (() => {}),
          onStepBack: handlers.onStepBack ?? (() => {}),
          onStepForward: handlers.onStepForward ?? (() => {}),
          onScrubToTick: handlers.onScrubToTick ?? (() => {}),
          onResetToDesignPose: handlers.onResetToDesignPose ?? (() => {}),
          onRewindToStart: handlers.onRewindToStart,
          onToggleExpanded: handlers.onToggleExpanded,
          onOpenVerdictCard: handlers.onOpenVerdictCard,
        }),
      );
    });
    return container;
  }

  function click(el: Element | null): void {
    if (!el) throw new Error("expected clickable element");
    act(() => {
      el.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  }

  it("displays non-dismissible L1 honesty label and L3 line with zero verdict terms or primary buttons", () => {
    const state = createInitialTimelineState({ expanded: true });
    const dom = renderTimeline(state);

    expect(dom.textContent).toContain(L1_HONESTY_LABEL);
    expect(dom.textContent).toContain(L3_HONESTY_LABEL);

    // SC-06 hard constraint #3: zero primary buttons inside timeline
    expect(dom.querySelectorAll('[data-primary="1"]').length).toBe(0);

    // V1 honesty: zero forbidden verdict terms
    for (const term of FORBIDDEN_SINGLE_RUN_VERDICT_TERMS) {
      expect(dom.textContent).not.toContain(term);
    }

    // L1 honesty phrase persists in narrow and collapsed states too
    const collapsedDom = renderTimeline(
      timelineReducer(state, { type: "toggle_expanded", expanded: false }),
      {},
      true,
    );
    expect(collapsedDom.textContent).toContain(L1_HONESTY_LABEL_NARROW);
    expect(collapsedDom.textContent).toContain(L3_HONESTY_LABEL);
  });

  it("renders the 0.50x core real-time ratio indicator on a half-speed stream and distinguishes it from X-12 viewing speed", () => {
    const project = makeTestProject();
    const ctrl = new TimelineController({ project, revision: 3 });
    ctrl.handleServerMessage(makeRunStarted("run-ui-half"), { plannedDurationS: 0.4 });
    for (let i = 0; i < 10; i += 1) {
      ctrl.handleServerMessage(makeFrame("run-ui-half", i * 10, i * 0.02, 0.25 + i * 0.1), {
        receivedWallMs: 100 + i * 40,
      });
    }

    const dom = renderTimeline(ctrl.state);
    const ratioChip = dom.querySelector('[data-timeline-core-ratio="true"]');
    expect(ratioChip).not.toBeNull();
    expect(ratioChip?.textContent).toContain(TIMELINE_COPY.coreSpeedLabel);
    expect(ratioChip?.textContent).toContain("0.50×");
    expect(ratioChip?.textContent).toContain("느린 배속");

    const ratioAttr = Number(ratioChip?.getAttribute("data-core-ratio-value"));
    expect(Math.abs(ratioAttr - 0.5)).toBeLessThanOrEqual(0.01);

    const slowNote = dom.querySelector('[data-timeline-slow-note="true"]');
    expect(slowNote?.textContent).toContain("0.50×");
    expect(dom.textContent).toContain(L1_HONESTY_LABEL);
  });

  it("invokes play, pause, step back/forward, scrub, reset to design pose, and keyboard shortcuts", () => {
    const project = makeTestProject();
    const ctrl = new TimelineController({ project, revision: 3 });
    ctrl.handleServerMessage(makeRunStarted("run-ui-ctl"));
    for (let i = 0; i <= 4; i += 1) {
      ctrl.handleServerMessage(makeFrame("run-ui-ctl", i * 10, i * 0.02, 0.25 + i * 0.2), {
        receivedWallMs: i * 20,
      });
    }
    ctrl.handleServerMessage(makeRunEnded("run-ui-ctl", 40));
    ctrl.scrubToTick(20);

    const onPlay = vi.fn();
    const onPause = vi.fn();
    const onStepBack = vi.fn();
    const onStepForward = vi.fn();
    const onScrubToTick = vi.fn();
    const onResetToDesignPose = vi.fn();
    const onRewindToStart = vi.fn();

    const dom = renderTimeline(ctrl.state, {
      onPlay,
      onPause,
      onStepBack,
      onStepForward,
      onScrubToTick,
      onResetToDesignPose,
      onRewindToStart,
    });

    click(dom.querySelector('[data-timeline-btn="play-pause"]'));
    expect(onPlay).toHaveBeenCalledTimes(1);

    click(dom.querySelector('[data-timeline-btn="step-back"]'));
    expect(onStepBack).toHaveBeenCalledWith(1);

    click(dom.querySelector('[data-timeline-btn="step-forward"]'));
    expect(onStepForward).toHaveBeenCalledWith(1);

    click(dom.querySelector('[data-timeline-btn="rewind-start"]'));
    expect(onRewindToStart).toHaveBeenCalledTimes(1);

    click(dom.querySelector('[data-timeline-btn="reset-design-pose"]'));
    expect(onResetToDesignPose).toHaveBeenCalledTimes(1);

    // Keyboard navigation on scrubber: ArrowLeft, Shift+ArrowRight, Home, End
    const scrubber = dom.querySelector('[data-timeline-scrubber="true"]') as HTMLElement;
    expect(scrubber.getAttribute("aria-valuemin")).toBe("0");
    expect(scrubber.getAttribute("aria-valuemax")).toBe("40");
    expect(scrubber.getAttribute("aria-valuenow")).toBe("20");

    act(() => {
      scrubber.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      scrubber.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }),
      );
      scrubber.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(onStepBack).toHaveBeenCalledWith(1);
    expect(onStepForward).toHaveBeenCalledWith(10);
    expect(onScrubToTick).toHaveBeenCalledWith(40);

    // When playing, play-pause button triggers pause
    ctrl.play();
    const playingDom = renderTimeline(ctrl.state, { onPlay, onPause });
    click(playingDom.querySelector('[data-timeline-btn="play-pause"]'));
    expect(onPause).toHaveBeenCalledTimes(1);
  });

  it("uses exclusively @kinetra/ui CSS custom properties in timeline.css (zero raw hex literals)", () => {
    const css = readFileSync(resolve(STUDIO_DIR, "src/timeline/timeline.css"), "utf8");
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).toContain("var(--kin-color-evidence-l1)");
    expect(css).toContain("var(--kin-color-bg-panel)");
  });
});
