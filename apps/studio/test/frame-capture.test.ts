import type {
  BodyPose,
  Frame,
  PlatformTag,
  Quaternion,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  auditTrajectoryIntegrity,
  buildDeterministicFfmpegArgs,
  CAMERA_COORDINATE_FRAME,
  CAPTURE_INTERPOLATION_MODES,
  CAPTURE_RESOLUTION_PRESETS,
  compareCaptureSequences,
  compareTrajectoryEvidence,
  computeFixedTimestepSchedule,
  DEFAULT_CAPTURE_FPS,
  DEFAULT_CAPTURE_HEIGHT,
  DEFAULT_CAPTURE_WIDTH,
  encodeRawRgbaSequence,
  encodeY4mVideo,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_PROGRESS_NOTICE,
  FRAME_CAPTURE_SCHEMA_VERSION,
  FRAME_CAPTURE_V4_NOTICE,
  FrameCapture,
  FrameCaptureError,
  platformTagsEqual,
  renderDeterministicFrameRgba,
  resolveCaptureConfig,
  rgbaToYuv420p,
  sampleTrajectoryAtTime,
  sha256BinaryDigest,
  type CaptureProgress,
  type ReplayVideoEncoderBackend,
} from "../src/camera/frame-capture.ts";
import {
  BUILTIN_PRESET_IDS,
  CameraPresets,
  computeTrajectoryHash,
} from "../src/camera/presets.ts";
import type { Aabb3 } from "../src/viewport/math.ts";

function quatFromZRotation(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeSamplePlatform(overrides: Partial<PlatformTag> = {}): PlatformTag {
  return {
    os: { kind: "linux", kernel_release: "6.8.0" },
    cpu: { architecture: "x86_64", model: "x86_64-generic" },
    image_digest: null,
    engine: {
      name: "mujoco",
      version: "3.3.0",
      distribution: "wheel",
      artifact_hash: "sha256:0123456789abcdef",
    },
    runtime: { python: "3.12.7", numpy: "2.1.3" },
    core_build: { commit: "abcdef1" },
    threads: { physics: 1, solver: 1 },
    compute: { integrator: "implicit", timestep_s: 0.002, substeps_per_tick: 1, solver: {} },
    ...overrides,
  };
}

function makeRecordedTrajectory(options: {
  readonly runId?: string;
  readonly frameCount?: number;
  readonly dtS?: number;
  readonly includeEventAtTick?: number;
} = {}): Frame[] {
  const runId = options.runId ?? "run-h01b-replay-01";
  const frameCount = options.frameCount ?? 21; // 0.0 s to 2.0 s at 10 Hz
  const dtS = options.dtS ?? 0.1;
  const frames: Frame[] = [];

  for (let i = 0; i < frameCount; i += 1) {
    const tick = i * 5;
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const yaw = t * 0.4;
    const chassis: BodyPose = {
      body: "chassis",
      position: {
        x: t * 1.2,
        y: Math.sin(t * 1.5) * 0.25,
        z: 0.35 + Math.max(0, Math.sin(t)) * 0.15,
      },
      orientation: quatFromZRotation(yaw),
    };
    const wheel: BodyPose = {
      body: "wheel_fl",
      position: {
        x: chassis.position.x + 0.3,
        y: chassis.position.y + 0.22,
        z: 0.12,
      },
      orientation: quatFromZRotation(yaw + t * 2.0),
    };
    const events: Frame["events"] =
      options.includeEventAtTick === tick
        ? [
            {
              kind: "break",
              tick,
              reason: "over_threshold",
              joint: "j_axle_fl",
              load: { value: 850, unit: "N" },
              threshold: { value: 700, unit: "N" },
            },
          ]
        : [];
    frames.push({
      type: "frame",
      run_id: runId,
      tick,
      sim_time_s: t,
      poses: [chassis, wheel],
      events,
    });
  }

  return frames;
}

const SAMPLE_BODY_BOUNDS: Readonly<Record<string, Aabb3>> = {
  chassis: {
    min: { x: -0.45, y: -0.25, z: 0.15 },
    max: { x: 0.45, y: 0.25, z: 0.55 },
  },
  wheel_fl: {
    min: { x: 0.2, y: 0.16, z: 0.02 },
    max: { x: 0.4, y: 0.28, z: 0.22 },
  },
};

describe("H-01b FrameCapture: fixed-timestep schedule and configuration", () => {
  it("computes exact drift-free fixed-timestep schedules from integer indices", () => {
    const schedule = computeFixedTimestepSchedule(0, 1, 30);
    expect(schedule).toHaveLength(31);
    expect(schedule[0]).toBe(0);
    expect(schedule[15]).toBe(0.5);
    expect(schedule[30]).toBe(1);

    const subRange = computeFixedTimestepSchedule(0.25, 0.75, 20);
    expect(subRange).toEqual([
      0.25, 0.3, 0.35, 0.4, 0.45, 0.5, 0.55, 0.6, 0.65, 0.7, 0.75,
    ]);
  });

  it("resolves default and declared configs with V5 provenance and validates constraints", () => {
    const trajectory = makeRecordedTrajectory();

    const defaults = resolveCaptureConfig(trajectory);
    expect(defaults.fps).toBe(DEFAULT_CAPTURE_FPS);
    expect(defaults.width).toBe(DEFAULT_CAPTURE_WIDTH);
    expect(defaults.height).toBe(DEFAULT_CAPTURE_HEIGHT);
    expect(defaults.startTimeS).toBe(0);
    expect(defaults.endTimeS).toBe(2);
    expect(defaults.provenance.badge).toBe("default");
    expect(CAPTURE_RESOLUTION_PRESETS.hd720!.width).toBe(1280);
    expect(CAPTURE_RESOLUTION_PRESETS.hd720!.provenance.badge).toBe("default");

    const custom = resolveCaptureConfig(trajectory, {
      fps: 24,
      width: 320,
      height: 180,
      declaredBy: "founder",
      declaredAt: "2026-12-09T10:00:00Z",
    });
    expect(custom.provenance.badge).toBe("declared");
    expect(custom.provenance.source.declared_by).toBe("founder");

    expect(() => resolveCaptureConfig([])).toThrow(FrameCaptureError);
    expect(() =>
      resolveCaptureConfig(trajectory, { width: 321, height: 180 }),
    ).toThrow(/even/i);
    expect(() =>
      resolveCaptureConfig(trajectory, { fps: 0 }),
    ).toThrow(FrameCaptureError);
    expect(() =>
      resolveCaptureConfig(trajectory, { startTimeS: 1.5, endTimeS: 1.0 }),
    ).toThrow(FrameCaptureError);
  });

  it("samples recorded trajectories read-only across all interpolation modes without extrapolating", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 11, dtS: 0.1 });
    const beforeHash = computeTrajectoryHash(trajectory);

    expect(CAPTURE_INTERPOLATION_MODES).toEqual([
      "previous_hold",
      "nearest",
      "linear_slerp",
    ]);

    const held = sampleTrajectoryAtTime(trajectory, 0.27, "previous_hold");
    expect(held.sourceSimTimeS).toBe(0.2);
    expect(held.interpolated).toBe(false);

    const nearest = sampleTrajectoryAtTime(trajectory, 0.27, "nearest");
    expect(nearest.sourceSimTimeS).toBe(0.3);
    expect(nearest.interpolated).toBe(false);

    const lerped = sampleTrajectoryAtTime(trajectory, 0.25, "linear_slerp");
    expect(lerped.interpolated).toBe(true);
    expect(lerped.frame.sim_time_s).toBe(0.25);
    expect(lerped.frame.poses[0]!.position.x).toBeCloseTo(0.25 * 1.2, 6);

    // Clamping without extrapolation past ends
    const beforeStart = sampleTrajectoryAtTime(trajectory, -1, "linear_slerp");
    expect(beforeStart.sourceTick).toBe(0);
    const pastEnd = sampleTrajectoryAtTime(trajectory, 99, "linear_slerp");
    expect(pastEnd.sourceTick).toBe(trajectory[trajectory.length - 1]!.tick);

    // Mutating returned sample must never affect input trajectory
    held.frame.poses[0]!.position.x = 9999;
    expect(computeTrajectoryHash(trajectory)).toBe(beforeHash);
  });
});

describe("H-01b FrameCapture: deterministic frame extraction (same replay -> same frame hash)", () => {
  it("produces bit-identical RGBA pixels, per-frame hashes, and sequenceHash across repeated captures", () => {
    const trajectory = makeRecordedTrajectory({
      frameCount: 11,
      dtS: 0.1,
      includeEventAtTick: 25,
    });

    const presetsA = new CameraPresets();
    presetsA.addKeyframe({
      simTimeS: 0,
      presetId: BUILTIN_PRESET_IDS.follow,
      transitionDurationS: 0,
    });
    presetsA.addKeyframe({
      simTimeS: 0.6,
      presetId: BUILTIN_PRESET_IDS.orbit,
      transitionDurationS: 0.3,
      easing: "ease_in_out_cubic",
    });

    // Independent CameraPresets instance reconstructed from snapshot
    const presetsB = CameraPresets.fromSnapshot(presetsA.toSnapshot());

    const captureA = new FrameCapture({ cameraPresets: presetsA });
    const captureB = new FrameCapture({ cameraPresets: presetsB });

    const captureOptions = {
      config: {
        fps: 10,
        width: 96,
        height: 64,
        interpolation: "linear_slerp" as const,
      },
      bodyBounds: SAMPLE_BODY_BOUNDS,
    };

    const resultA = captureA.captureSequence(trajectory, captureOptions);
    const resultB = captureB.captureSequence(trajectory, captureOptions);

    expect(resultA.schemaVersion).toBe(FRAME_CAPTURE_SCHEMA_VERSION);
    expect(resultA.coordinateFrame).toBe(CAMERA_COORDINATE_FRAME);
    expect(resultA.frameCount).toBe(11);
    expect(resultA.durationS).toBe(1);
    expect(resultA.trajectoryIntegrity.valid).toBe(true);
    expect(resultA.trajectoryIntegrity.notice).toBe(FRAME_CAPTURE_V4_NOTICE);

    const comparison = compareCaptureSequences(resultA, resultB);
    expect(comparison.identical).toBe(true);
    expect(comparison.sequenceHashMatch).toBe(true);
    expect(comparison.trajectoryHashMatch).toBe(true);
    expect(comparison.mismatchedFrameIndices).toEqual([]);
    expect(comparison.firstMismatchReason).toBeNull();

    // Every single frame's raw pixel buffer and hashes must match bit-for-bit
    for (let i = 0; i < resultA.frames.length; i += 1) {
      const fa = resultA.frames[i]!;
      const fb = resultB.frames[i]!;
      expect(fa.frameHash).toBe(fb.frameHash);
      expect(fa.pixelHash).toBe(fb.pixelHash);
      expect(fa.metadataHash).toBe(fb.metadataHash);
      expect(fa.rgba).toEqual(fb.rgba);
    }

    // Sanity check: moving bodies + orbiting camera actually change rendered pixels over time
    expect(resultA.frames[0]!.pixelHash).not.toBe(resultA.frames[10]!.pixelHash);
  });

  it("matches single-frame capture hashes identically to the corresponding sequence frame", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 11, dtS: 0.1 });
    const presets = new CameraPresets();
    presets.selectPreset(BUILTIN_PRESET_IDS.orbit);

    const capture = new FrameCapture({ cameraPresets: presets });
    const config = { fps: 10, width: 64, height: 48, interpolation: "nearest" as const };
    const seq = capture.captureSequence(trajectory, { config });
    const single = capture.captureSingleFrame(trajectory, 0.5, {
      frameIndex: 5,
      config,
    });

    const fromSeq = seq.frames[5]!;
    expect(single.simTimeS).toBe(fromSeq.simTimeS);
    expect(single.pixelHash).toBe(fromSeq.pixelHash);
    expect(single.metadataHash).toBe(fromSeq.metadataHash);
    expect(single.frameHash).toBe(fromSeq.frameHash);
  });

  it("changes frame hashes when camera preset changes while keeping trajectory hash strictly invariant (V4)", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 11, dtS: 0.1 });
    const beforeHash = computeTrajectoryHash(trajectory);

    const followPresets = new CameraPresets({ initialActivePresetId: BUILTIN_PRESET_IDS.follow });
    const fixedPresets = new CameraPresets({ initialActivePresetId: BUILTIN_PRESET_IDS.fixed });

    const followSeq = new FrameCapture({ cameraPresets: followPresets }).captureSequence(
      trajectory,
      { config: { fps: 5, width: 64, height: 48 } },
    );
    const fixedSeq = new FrameCapture({ cameraPresets: fixedPresets }).captureSequence(
      trajectory,
      { config: { fps: 5, width: 64, height: 48 } },
    );

    // Trajectory hash must be identical before, during, and after both camera renders
    expect(followSeq.trajectoryIntegrity.beforeHash).toBe(beforeHash);
    expect(followSeq.trajectoryIntegrity.afterHash).toBe(beforeHash);
    expect(fixedSeq.trajectoryIntegrity.afterHash).toBe(beforeHash);
    expect(computeTrajectoryHash(trajectory)).toBe(beforeHash);

    // Different camera viewpoints produce different rendered frames
    const cmp = compareCaptureSequences(followSeq, fixedSeq);
    expect(cmp.trajectoryHashMatch).toBe(true);
    expect(cmp.identical).toBe(false);
    expect(cmp.mismatchedFrameIndices.length).toBeGreaterThan(0);
  });

  it("reports SC-08 S13 progress callbacks and supports cooperative cancellation", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 11, dtS: 0.1 });
    const capture = new FrameCapture();
    const progressLog: CaptureProgress[] = [];

    const signal = { aborted: false };
    const result = capture.captureSequence(trajectory, {
      config: { fps: 10, width: 48, height: 32 },
      signal,
      onProgress: (p) => {
        progressLog.push(p);
        if (p.capturedFrames === 4) {
          signal.aborted = true;
        }
      },
    });

    expect(result.cancelled).toBe(true);
    expect(result.frameCount).toBe(4);
    expect(progressLog).toHaveLength(4);
    expect(progressLog[0]!.label).toBe("1 / 11 프레임");
    expect(progressLog[0]!.notice).toBe(FRAME_CAPTURE_PROGRESS_NOTICE);

    // Exporting a cancelled sequence must be refused
    expect(() => capture.exportReplayVideo(result)).toThrow(FrameCaptureError);
  });
});

describe("H-01b FrameCapture: V4 trajectory integrity & H2 platform-tagged evidence", () => {
  it("blocks capture immediately if a misbehaving renderer mutates the trajectory (SC-08 S14)", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 6, dtS: 0.1 });
    const capture = new FrameCapture();

    let thrown: unknown = null;
    try {
      capture.captureSequence(trajectory, {
        config: { fps: 5, width: 32, height: 32 },
        renderer: (input) => {
          // Malicious / buggy side-effect mutating the original trajectory array
          trajectory[0]!.poses[0]!.position.x += 0.5;
          return renderDeterministicFrameRgba(input);
        },
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(FrameCaptureError);
    const fcErr = thrown as FrameCaptureError;
    expect(fcErr.code).toBe("TRAJECTORY_HASH_MISMATCH");
    expect(fcErr.message).toContain(FRAME_CAPTURE_HASH_MISMATCH_MESSAGE);
  });

  it("blocks replay video export if trajectory is modified between capture and export", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 6, dtS: 0.1 });
    const capture = new FrameCapture();
    const seq = capture.captureSequence(trajectory, {
      config: { fps: 5, width: 32, height: 32 },
    });

    // Mutate trajectory after capture
    trajectory[2]!.poses[0]!.position.z += 1.0;

    let thrown: unknown = null;
    try {
      capture.exportReplayVideo(seq, { verifyTrajectory: trajectory });
    } catch (err) {
      thrown = err;
    }

    expect(thrown).toBeInstanceOf(FrameCaptureError);
    expect((thrown as FrameCaptureError).code).toBe("TRAJECTORY_HASH_MISMATCH");
    expect((thrown as FrameCaptureError).message).toContain(FRAME_CAPTURE_HASH_MISMATCH_MESSAGE);
  });

  it("enforces H2 PlatformTag comparison rules for authoritative TrajectoryEvidence", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 6, dtS: 0.1 });
    const actualHash = computeTrajectoryHash(trajectory);
    const linuxTag = makeSamplePlatform();
    const macTag = makeSamplePlatform({
      os: { kind: "macos", kernel_release: "24.6.0" },
    });

    expect(platformTagsEqual(linuxTag, makeSamplePlatform())).toBe(true);
    expect(platformTagsEqual(linuxTag, macTag)).toBe(false);

    const matchingEvidence: TrajectoryEvidence = { hash: actualHash, platform: linuxTag };
    expect(compareTrajectoryEvidence(matchingEvidence, actualHash, linuxTag)).toBe("match");
    expect(compareTrajectoryEvidence(matchingEvidence, actualHash, macTag)).toBe("not_comparable");
    expect(compareTrajectoryEvidence(matchingEvidence, actualHash, null)).toBe("not_comparable");

    const mismatchedEvidence: TrajectoryEvidence = {
      hash: "sha256:0000000000000000000000000000000000000000000000000000000000000000",
      platform: linuxTag,
    };
    expect(compareTrajectoryEvidence(mismatchedEvidence, actualHash, linuxTag)).toBe("mismatch");

    // Audit passes when evidence matches on same platform
    const auditOk = auditTrajectoryIntegrity(actualHash, trajectory, {
      expectedEvidence: matchingEvidence,
      currentPlatform: linuxTag,
    });
    expect(auditOk.valid).toBe(true);
    expect(auditOk.evidenceComparison).toBe("match");

    // Audit fails on mismatch on same platform
    const auditBad = auditTrajectoryIntegrity(actualHash, trajectory, {
      expectedEvidence: mismatchedEvidence,
      currentPlatform: linuxTag,
    });
    expect(auditBad.valid).toBe(false);
    expect(auditBad.detail).toBe(FRAME_CAPTURE_HASH_MISMATCH_DETAIL);
    expect(auditBad.errorCode).toBe("TRAJECTORY_HASH_MISMATCH");

    // Audit does not falsely fail when platform tags differ (H2: not_comparable)
    const auditCrossPlatform = auditTrajectoryIntegrity(actualHash, trajectory, {
      expectedEvidence: mismatchedEvidence,
      currentPlatform: macTag,
    });
    expect(auditCrossPlatform.valid).toBe(true);
    expect(auditCrossPlatform.evidenceComparison).toBe("not_comparable");
  });
});

describe("H-01b FrameCapture: deterministic replay video export (Y4M, Raw RGBA, MP4/WebM plan & custom backend)", () => {
  it("exports bit-identical YUV4MPEG2 (.y4m) replay videos and signed manifests across repeated runs", () => {
    const trajectory = makeRecordedTrajectory({
      runId: "rocket-car-mars-01",
      frameCount: 11,
      dtS: 0.1,
    });

    const captureA = new FrameCapture();
    const captureB = new FrameCapture();
    const opts = {
      config: { fps: 10, width: 64, height: 48 },
      container: "y4m" as const,
    };

    const runA = captureA.captureAndExportVideo(trajectory, opts);
    const runB = captureB.captureAndExportVideo(trajectory, opts);

    expect(runA.video.container).toBe("y4m");
    expect(runA.video.codec).toBe("raw_i420");
    expect(runA.video.mimeType).toBe("video/x-yuv4mpeg");
    expect(runA.video.outputFilename).toBe("rocket-car-mars-01.y4m");
    expect(runA.video.videoBytes).toBeInstanceOf(Uint8Array);
    expect(runA.video.byteLength).toBeGreaterThan(0);

    // Verify Y4M header and exact frame byte size
    const textHead = new TextDecoder().decode(runA.video.videoBytes!.subarray(0, 64));
    expect(textHead.startsWith("YUV4MPEG2 W64 H48 F10:1 Ip A1:1 C420jpeg\nFRAME\n")).toBe(true);

    // Determinism: identical binary payload, identical videoHash, identical manifestHash
    expect(runA.video.videoHash).toBe(runB.video.videoHash);
    expect(runA.video.manifestHash).toBe(runB.video.manifestHash);
    expect(runA.video.videoBytes).toEqual(runB.video.videoBytes);
    expect(runA.video.manifest.trajectoryHash).toBe(computeTrajectoryHash(trajectory));
    expect(runA.video.manifest.frameHashes).toHaveLength(11);
    expect(runA.video.manifest.trajectoryIntegrityNotice).toBe(FRAME_CAPTURE_V4_NOTICE);

    // Direct helper parity
    const directY4m = encodeY4mVideo(runA.sequence);
    expect(sha256BinaryDigest(directY4m)).toBe(runA.video.videoHash);
  });

  it("supports raw_rgba export, deterministic FFmpeg args for MP4/WebM, and custom encoder backends", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 6, dtS: 0.1 });
    const capture = new FrameCapture();
    const seq = capture.captureSequence(trajectory, {
      config: { fps: 10, width: 32, height: 32 },
    });

    // Raw RGBA export
    const rawExport = capture.exportReplayVideo(seq, { container: "raw_rgba" });
    expect(rawExport.byteLength).toBe(seq.frameCount * 32 * 32 * 4);
    expect(rawExport.videoBytes).toEqual(encodeRawRgbaSequence(seq));

    // YUV420p plane sizing check
    const yuv = rgbaToYuv420p(seq.frames[0]!.rgba, 32, 32);
    expect(yuv.byteLength).toBe((32 * 32 * 3) / 2);

    // Deterministic FFmpeg args include +bitexact and -map_metadata -1
    const mp4Args = buildDeterministicFfmpegArgs({
      outputFilename: "demo.mp4",
      container: "mp4",
      codec: "h264",
      width: 1280,
      height: 720,
      fps: 30,
    });
    expect(mp4Args).toContain("+bitexact");
    expect(mp4Args).toContain("-map_metadata");
    expect(mp4Args).toContain("threads=1:deterministic=1");
    expect(mp4Args[mp4Args.length - 1]).toBe("demo.mp4");

    const webmArgs = buildDeterministicFfmpegArgs({
      outputFilename: "demo.webm",
      container: "webm",
      codec: "vp9",
      width: 1280,
      height: 720,
      fps: 30,
    });
    expect(webmArgs).toContain("libvpx-vp9");
    expect(webmArgs).toContain("+bitexact");

    // Pluggable custom encoder backend (e.g., WebCodecs / FFmpeg WASM)
    const customEncoder: ReplayVideoEncoderBackend = {
      container: "mp4",
      codec: "h264",
      encode: (s) => new TextEncoder().encode(`FTYP-MOCK:${s.sequenceHash}`),
    };
    const mp4Export = capture.exportReplayVideo(seq, {
      encoder: customEncoder,
      outputFilename: "custom-replay.mp4",
      verifyTrajectory: trajectory,
    });
    expect(mp4Export.container).toBe("mp4");
    expect(mp4Export.codec).toBe("h264");
    expect(mp4Export.mimeType).toBe("video/mp4");
    expect(mp4Export.videoHash).toBe(sha256BinaryDigest(mp4Export.videoBytes!));
  });

  it("rejects renderer buffers with invalid dimensions", () => {
    const trajectory = makeRecordedTrajectory({ frameCount: 3, dtS: 0.1 });
    const capture = new FrameCapture();

    expect(() =>
      capture.captureSequence(trajectory, {
        config: { fps: 5, width: 32, height: 32 },
        renderer: () => new Uint8Array(10),
      }),
    ).toThrow(FrameCaptureError);
  });
});
