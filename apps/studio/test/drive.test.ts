import type { ControlMessage, Frame } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  applyDeadzone,
  buildReplayRunRequest,
  clampActuatorValue,
  ControlTelemetryTracker,
  createDefaultBindings,
  decodeBinaryFrame,
  extractRecordedControls,
  LiveDriveSession,
  LOCAL_LATENCY_THRESHOLD_MS,
  ManualControlMapper,
  ManualControlStream,
  type ControlChannelSpec,
} from "../src/control/index.ts";

const CAR_CHANNELS: readonly ControlChannelSpec[] = [
  { id: "drive-motor-rl", kind: "motor" },
  { id: "drive-motor-rr", kind: "motor" },
  { id: "thrust", kind: "thruster" },
];

function makeFrame(tick: number, simTimeS: number, events: Frame["events"] = []): Frame {
  return {
    type: "frame",
    run_id: "run-drive-1",
    tick,
    sim_time_s: simTimeS,
    poses: [
      {
        body: "chassis",
        position: { x: 0, y: 0, z: 0.25 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    ],
    events,
  };
}

function encodeTestBinaryFrame(tick: number, simTimeS: number, events: unknown[]): ArrayBuffer {
  const eventBytes = new TextEncoder().encode(JSON.stringify(events));
  const buf = new ArrayBuffer(24 + 28 + eventBytes.byteLength);
  const view = new DataView(buf);
  view.setUint8(0, 1);
  view.setUint32(4, tick, true);
  view.setUint32(8, 1, true);
  view.setUint32(12, eventBytes.byteLength, true);
  view.setFloat64(16, simTimeS, true);
  // pose: (0.5, 0, 0.25), quat (0, 0, 0, 1)
  const poses = new Float32Array(buf, 24, 7);
  poses.set([0.5, 0, 0.25, 0, 0, 0, 1]);
  new Uint8Array(buf, 24 + 28).set(eventBytes);
  return buf;
}

describe("X-02c manual control mapper, clamping, and rate-limiting (drive)", () => {
  it("clamps motor values to [-1, 1], thruster values to [0, 1], and rejects non-finite inputs", () => {
    expect(clampActuatorValue("motor", 2.5)).toBe(1);
    expect(clampActuatorValue("motor", -3.2)).toBe(-1);
    expect(clampActuatorValue("motor", -0)).toBe(0);
    expect(clampActuatorValue("motor", Number.NaN)).toBe(0);
    expect(clampActuatorValue("motor", Number.POSITIVE_INFINITY)).toBe(0);

    expect(clampActuatorValue("thruster", 1.7)).toBe(1);
    expect(clampActuatorValue("thruster", -0.5)).toBe(0);
    expect(clampActuatorValue("thruster", Number.NEGATIVE_INFINITY)).toBe(0);

    expect(applyDeadzone(0.05, 0.1)).toBe(0);
    expect(applyDeadzone(-0.05, 0.1)).toBe(0);
    expect(applyDeadzone(0.55, 0.1)).toBeCloseTo(0.5, 6);
    expect(applyDeadzone(-1.0, 0.1)).toBe(-1);
  });

  it("maps keyboard WASD / Space inputs to motor differential drive and thruster channels", () => {
    const mapper = new ManualControlMapper(CAR_CHANNELS, createDefaultBindings(CAR_CHANNELS));
    expect(mapper.evaluate()).toEqual({
      "drive-motor-rl": 0,
      "drive-motor-rr": 0,
      thrust: 0,
    });

    // Forward (KeyW) drives both rear motors to +1
    mapper.setKey("KeyW", true);
    expect(mapper.evaluate()).toEqual({
      "drive-motor-rl": 1,
      "drive-motor-rr": 1,
      thrust: 0,
    });

    // Steering right while holding forward: left stays +1 (clamped from +2), right cancels to 0
    mapper.setKey("KeyD", true);
    expect(mapper.evaluate()).toEqual({
      "drive-motor-rl": 1,
      "drive-motor-rr": 0,
      thrust: 0,
    });

    // Thruster fires with Space
    mapper.setKey("Space", true);
    expect(mapper.evaluate().thrust).toBe(1);

    // Release all returns every channel to 0
    mapper.reset();
    expect(mapper.evaluate()).toEqual({
      "drive-motor-rl": 0,
      "drive-motor-rr": 0,
      thrust: 0,
    });
  });

  it("maps mouse axes and gamepad axes/buttons with deadzone and clamping", () => {
    const mapper = new ManualControlMapper(CAR_CHANNELS, {
      keys: [],
      mouseAxes: [{ channel: "drive-motor-rl", axis: "y", scale: 1.5, deadzone: 0.1 }],
      gamepadAxes: [{ channel: "drive-motor-rr", axisIndex: 1, invert: true, deadzone: 0.15 }],
      gamepadButtons: [{ channel: "thrust", buttonIndex: 7, value: 1.2 }],
    });

    // Within deadzone -> 0
    mapper.setPointer({ y: 0.08 });
    mapper.setGamepad({ axes: [0, 0.1], buttons: Array.from({ length: 8 }, () => ({ pressed: false, value: 0 })) });
    expect(mapper.evaluate()).toEqual({
      "drive-motor-rl": 0,
      "drive-motor-rr": 0,
      thrust: 0,
    });

    // Above deadzone and over bounds -> clamped to protocol range
    mapper.setPointer({ y: 0.9 });
    const buttons = Array.from({ length: 8 }, () => ({ pressed: false, value: 0 }));
    buttons[7] = { pressed: true, value: 0.9 };
    mapper.setGamepad({ axes: [0, -1.0], buttons });
    expect(mapper.evaluate()).toEqual({
      "drive-motor-rl": 1,
      "drive-motor-rr": 1,
      thrust: 1,
    });
  });

  it("rate-limits continuous changes per channel but flushes release-to-zero immediately", () => {
    const mapper = new ManualControlMapper([{ id: "drive", kind: "motor" }], {
      keys: [],
      mouseAxes: [{ channel: "drive", axis: "y", scale: 1 }],
    });
    const stream = new ManualControlStream("run-1", mapper, { minIntervalMs: 20, epsilon: 1e-3 });

    // Initial input at t=100 emits immediately
    mapper.setPointer({ y: 0.4 });
    const first = stream.poll(100);
    expect(first).toHaveLength(1);
    expect(first[0]?.message).toEqual({
      type: "control",
      run_id: "run-1",
      channel: "drive",
      value: 0.4,
      seq: 1,
    });

    // Change within 20ms cooldown is buffered (rate-limited)
    mapper.setPointer({ y: 0.8 });
    expect(stream.poll(105)).toHaveLength(0);

    // Flushing before cooldown still waits; flushing at t=120 emits the latest value
    expect(stream.flush(115)).toHaveLength(0);
    const flushed = stream.flush(120);
    expect(flushed).toHaveLength(1);
    expect(flushed[0]?.message).toEqual({
      type: "control",
      run_id: "run-1",
      channel: "drive",
      value: 0.8,
      seq: 2,
    });

    // Releasing back to 0 bypasses cooldown so actuator is never stuck on
    mapper.setPointer({ y: 0 });
    const released = stream.poll(122);
    expect(released).toHaveLength(1);
    expect(released[0]?.message).toEqual({
      type: "control",
      run_id: "run-1",
      channel: "drive",
      value: 0,
      seq: 3,
    });
  });

  it("records applied control events from frames and builds a deterministic replay RunRequest", () => {
    const frames: Frame[] = [
      makeFrame(0, 0),
      makeFrame(9, 0.018, [{ kind: "control", tick: 3, channel: "drive-motor-rl", value: 1, seq: 1 }]),
      makeFrame(18, 0.036, [{ kind: "control", tick: 15, channel: "drive-motor-rl", value: 0, seq: 2 }]),
    ];

    const recorded = extractRecordedControls(frames);
    expect(recorded).toEqual([
      { tick: 3, channel: "drive-motor-rl", value: 1, seq: 1 },
      { tick: 15, channel: "drive-motor-rl", value: 0, seq: 2 },
    ]);

    const replayReq = buildReplayRunRequest({
      id: "replay-1",
      duration_s: 0.5,
      seed: 7,
      speed: 1,
      frames,
    });
    expect(replayReq).toEqual({
      type: "run",
      id: "replay-1",
      duration_s: 0.5,
      seed: 7,
      speed: 1,
      controls: recorded,
    });
  });

  it("tracks latency statistics, slow playback speed indicator, and L1 honesty notice", () => {
    const tracker = new ControlTelemetryTracker(5);
    tracker.recordInputSent(1, 100);
    tracker.recordInputSent(2, 200);

    // Simulated 0.05s over 0.1s wall -> 0.5x playback ratio (< 0.95 -> slow indicator on)
    tracker.onFrameRendered(makeFrame(0, 0.0), 100);
    tracker.onFrameRendered(
      makeFrame(25, 0.05, [{ kind: "control", tick: 5, channel: "drive", value: 1, seq: 1 }]),
      200,
    );
    tracker.onFrameRendered(
      makeFrame(50, 0.1, [{ kind: "control", tick: 30, channel: "drive", value: 0, seq: 2 }]),
      230,
    );

    const snap = tracker.snapshot();
    expect(snap.recordedCount).toBe(2);
    expect(snap.latency.count).toBe(2);
    expect(snap.latency.medianMs).toBe(65); // samples: 100 ms and 30 ms -> median 65 ms
    expect(snap.latency.p95Ms).toBe(100);
    expect(snap.latency.thresholdMs).toBe(LOCAL_LATENCY_THRESHOLD_MS);
    expect(snap.latency.withinThreshold).toBe(true);
    expect(snap.speed.playbackRatio).toBeCloseTo(0.1 / 0.13, 4);
    expect(snap.speed.showSlowIndicator).toBe(true);
    expect(snap.speed.honestyNotice).toBe("1회 실행. 판정이 아닙니다");
  });

  it("drives a LiveDriveSession end-to-end from keyboard events to binary frames and ignores text inputs", () => {
    const wireOut: ControlMessage[] = [];
    let nowMs = 1000;
    const socket = {
      readyState: 1,
      send(data: string) {
        wireOut.push(JSON.parse(data) as ControlMessage);
      },
    };
    const seenFrames: Frame[] = [];
    const session = new LiveDriveSession({
      runId: "run-drive-1",
      channels: [{ id: "drive", kind: "motor" }],
      socket,
      now: () => nowMs,
      onFrame: (f) => seenFrames.push(f),
    });

    // Typing in an input field must not drive actuators
    expect(
      session.handleKeyboardEvent({
        type: "keydown",
        code: "KeyW",
        repeat: false,
        timeStamp: nowMs,
        target: { tagName: "INPUT" },
      }),
    ).toEqual([]);
    expect(wireOut).toHaveLength(0);

    // Key repeat is ignored
    expect(
      session.handleKeyboardEvent({
        type: "keydown",
        code: "KeyW",
        repeat: true,
        timeStamp: nowMs,
      }),
    ).toEqual([]);

    // Pressing W sends control message
    session.handleKeyboardEvent({ type: "keydown", code: "KeyW", repeat: false, timeStamp: 1000 });
    expect(wireOut).toEqual([
      { type: "control", run_id: "run-drive-1", channel: "drive", value: 1, seq: 1 },
    ]);

    // Server sends run_started followed by a binary frame carrying the ControlAppliedEvent
    session.handleServerPayload(
      JSON.stringify({
        type: "run_started",
        run_id: "run-drive-1",
        kind: "preview",
        badge: "sim",
        project_id: "car",
        revision: 0,
        definition_hash: "sha256:" + "0".repeat(64),
        planet: "earth",
        seed: 0,
        timestep_s: 0.002,
        frame_every_ticks: 9,
        bodies: [{ id: "chassis", instances: ["chassis"] }],
        platform: {
          os: { kind: "linux", kernel_release: "7.0" },
          cpu: { architecture: "x86_64", model: "test" },
          image_digest: null,
          engine: { name: "mujoco", version: "4.0.0", distribution: "wheel", artifact_hash: "sha256:" + "a".repeat(64) },
          runtime: { python: "3.12", numpy: "2.5" },
          core_build: { commit: "0".repeat(40) },
          compute: { integrator: "Euler", timestep_s: 0.002, substeps_per_tick: 1, solver: {} },
          threads: { physics: 1, solver: 1 },
        },
      }),
    );

    nowMs = 1024;
    const bin = encodeTestBinaryFrame(9, 0.018, [
      { kind: "control", tick: 3, channel: "drive", value: 1, seq: 1 },
    ]);
    const decoded = decodeBinaryFrame(bin, "run-drive-1", ["chassis"]);
    expect(decoded.tick).toBe(9);
    expect(decoded.poses[0]?.position.x).toBeCloseTo(0.5, 5);

    session.handleServerPayload(bin, nowMs);
    expect(seenFrames).toHaveLength(1);
    expect(session.recordedControls).toEqual([{ tick: 3, channel: "drive", value: 1, seq: 1 }]);
    expect(session.telemetry.snapshot().latency.medianMs).toBe(24);
  });
});
