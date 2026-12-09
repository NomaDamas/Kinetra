import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyPose, Frame, PlatformTag, Quaternion } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import {
  buildDeterministicMp4Bytes,
  buildHaloFfmpegArgs,
  computeHaloCompositeSchedule,
  DEFAULT_HALO_EXPORT_OPTIONS,
  encodeHaloFramesToY4m,
  HALO_EXPORT_BACKENDS,
  HALO_EXPORT_MIME_TYPE,
  HALO_EXPORT_NOTICES,
  HALO_EXPORT_SCHEMA_VERSION,
  HALO_EXPORT_STAGE_LABELS,
  HALO_EXPORT_STAGES,
  HALO_HONESTY_COPY,
  HaloEditor,
  HaloExporter,
  HaloExportError,
  inspectMp4Container,
  renderHaloCompositeFrameRgba,
  resolveHaloExportConfig,
  type HaloCompositedFrame,
  type HaloExportProgress,
  type HaloFfmpegWasmRunner,
  type HaloMediaRecorderAdapter,
  type HaloMediaRecorderLike,
  type HaloRecordedAttempt,
  type HaloVerdictContext,
} from "../src/halo/export.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "../..");

function quatFromZ(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeTrajectory(runId: string, frameCount = 11, dtS = 0.2): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const pose: BodyPose = {
      body: "chassis",
      position: { x: t * 1.3, y: Math.sin(t) * 0.1, z: 0.35 + Math.max(0, Math.sin(t)) * 0.12 },
      orientation: quatFromZ(t * 0.25),
    };
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i * 10,
      sim_time_s: t,
      poses: [pose],
      events: [],
    });
  }
  return frames;
}

function makeAttempts(): HaloRecordedAttempt[] {
  return [
    {
      runId: "run-fail-1",
      label: "시도 1",
      outcome: "failure",
      failureCause: "propellant_depleted",
      failureTimeS: 2.2,
      frames: makeTrajectory("run-fail-1"),
    },
    {
      runId: "run-ok-2",
      label: "시도 2",
      outcome: "success",
      frames: makeTrajectory("run-ok-2"),
    },
  ];
}

const FEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.184,
  ciLow: 0.151,
  ciHigh: 0.221,
  sampleCount: 400,
  keyAssumptions: [
    {
      id: "nozzle_thrust",
      label: "노즐당 추력",
      valueText: "8",
      unit: "kN",
      badge: "declared",
      modifier: "카탈로그 밖",
    },
    {
      id: "thrust_noise",
      label: "추력 잡음",
      valueText: "없음",
      badge: "default",
    },
  ],
  sensitivityTop: "노즐별 추력 잡음 ±10%",
};

const SAMPLE_PLATFORM_TAG: PlatformTag = {
  os: { kind: "linux", kernel_release: "6.8.0" },
  cpu: { architecture: "x86_64", model: "test-cpu" },
  image_digest: null,
  engine: {
    name: "mujoco",
    version: "3.3.0",
    distribution: "wheel",
    artifact_hash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  },
  runtime: { python: "3.12.7", numpy: "2.1.3" },
  core_build: { commit: "ffb1d91" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.002,
    substeps_per_tick: 10,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

function makeCompactEditor(overrides?: ConstructorParameters<typeof HaloEditor>[0]): HaloEditor {
  return new HaloEditor({
    projectName: "점프대 시험 1",
    planet: "mars",
    attempts: makeAttempts(),
    verdict: FEASIBLE_VERDICT,
    // Short segment durations so unit tests execute fast at e.g. 5 fps
    segments: {
      question: { durationS: 1.0 },
      attempt: { durationS: 2.0 },
      verdict_reveal: { durationS: 2.0 },
      end_card: { durationS: 2.0 },
    },
    currentPlatform: SAMPLE_PLATFORM_TAG,
    ...overrides,
  });
}

describe("H-02d HaloExporter — one-shot MP4 bundling (replay + captions + end card)", () => {
  it("exports a complete deterministic MP4 in a single call with valid ISO BMFF boxes and embedded V1/V4 metadata", async () => {
    const editor = makeCompactEditor();
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });

    const preflight = exporter.preflight(editor, { fps: 5 });
    expect(preflight.ready).toBe(true);
    expect(preflight.locks).toHaveLength(0);
    expect(preflight.totalDurationS).toBe(7);
    expect(preflight.estimatedFrames).toBe(35);

    const progressEvents: HaloExportProgress[] = [];
    const result = await exporter.exportMp4(editor, {
      width: 64,
      height: 36,
      fps: 5,
      onProgress: (p) => progressEvents.push(p),
    });

    expect(result.mimeType).toBe(HALO_EXPORT_MIME_TYPE);
    expect(result.outputFilename).toBe("점프대-시험-1-halo.mp4");
    expect(result.backendUsed).toBe("builtin_mp4");
    expect(result.width).toBe(64);
    expect(result.height).toBe(36);
    expect(result.fps).toBe(5);
    expect(result.frameCount).toBe(35);
    expect(result.totalDurationS).toBe(7);
    expect(result.byteLength).toBeGreaterThan(256);
    expect(result.mp4Bytes.byteLength).toBe(result.byteLength);
    expect(result.mp4Hash).toMatch(/^sha256:[0-9a-f]{64}$/);

    // ISO BMFF structural inspection (`ftyp`, `moov` [with `udta/kntr`], `mdat`)
    expect(result.containerInspection.valid).toBe(true);
    expect(result.containerInspection.hasFtyp).toBe(true);
    expect(result.containerInspection.hasMoov).toBe(true);
    expect(result.containerInspection.hasMdat).toBe(true);
    expect(result.containerInspection.hasUdta).toBe(true);
    expect(result.containerInspection.majorBrand).toBe("isom");
    expect(result.containerInspection.topLevelBoxes).toEqual(["ftyp", "moov", "mdat"]);
    expect(result.containerInspection.embeddedMetadataJson).not.toBeNull();

    const embedded = JSON.parse(result.containerInspection.embeddedMetadataJson!);
    expect(embedded.schemaVersion).toBe(HALO_EXPORT_SCHEMA_VERSION);
    expect(embedded.projectName).toBe("점프대 시험 1");
    expect(embedded.evidenceLevel).toBe("L2");
    expect(embedded.v4Notice).toBe(HALO_EXPORT_NOTICES.v4Match);
    expect(embedded.srtContent).toContain("18.4%");
    expect(embedded.srtContent).toContain("실물 검증 없음");
    expect(embedded.srtContent).toContain("표본 중 하나");

    // End card bundle matches SC-08 7절
    expect(result.endCard.evidenceLevel).toBe("L2");
    expect(result.endCard.l3Notice).toContain(HALO_HONESTY_COPY.l3Empty);
    expect(result.endCard.attemptSummary).not.toBeNull();
    expect(result.endCard.attemptSummary!.variant).toBe("E1");
    expect(result.endCard.projectLabel).toBe("점프대 시험 1 · 화성");

    // Captions (SRT + WebVTT) carry mandatory V1 honesty lines
    expect(result.captionTrack.audit.valid).toBe(true);
    expect(result.srtContent).toContain("-->");
    expect(result.vttContent.startsWith("WEBVTT")).toBe(true);

    // Manifest & FFmpeg args verification
    expect(result.manifest.schemaVersion).toBe(HALO_EXPORT_SCHEMA_VERSION);
    expect(result.manifest.mp4Hash).toBe(result.mp4Hash);
    expect(result.manifest.provenance.badge).toBe("declared");
    expect(result.ffmpegArgs).toContain("+bitexact");
    expect(result.ffmpegArgs).toContain("+faststart");
    expect(result.ffmpegArgs).toContain("mov_text");

    // Progress events traverse all stages monotonically from >0 to 1
    const seenStages = new Set(progressEvents.map((e) => e.stage));
    for (const stage of HALO_EXPORT_STAGES) {
      expect(seenStages.has(stage)).toBe(true);
      expect(HALO_EXPORT_STAGE_LABELS[stage].length).toBeGreaterThan(0);
    }
    expect(progressEvents[0]!.stage).toBe("preflight");
    expect(progressEvents[progressEvents.length - 1]!.stage).toBe("finalized");
    expect(progressEvents[progressEvents.length - 1]!.fraction).toBe(1);
    expect(progressEvents[progressEvents.length - 1]!.notice).toBe(
      HALO_EXPORT_NOTICES.exportCompleted,
    );
    for (let i = 1; i < progressEvents.length; i += 1) {
      expect(progressEvents[i]!.fraction).toBeGreaterThanOrEqual(progressEvents[i - 1]!.fraction);
    }
  });

  it("produces bit-identical MP4 bytes and hashes across repeated runs on the same composition", async () => {
    const editorA = makeCompactEditor();
    const editorB = makeCompactEditor();
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });

    const resA = await exporter.exportMp4(editorA, { width: 48, height: 32, fps: 4 });
    const resB = await exporter.exportMp4(editorB, { width: 48, height: 32, fps: 4 });

    expect(resA.mp4Hash).toBe(resB.mp4Hash);
    expect(resA.manifestHash).toBe(resB.manifestHash);
    expect(resA.byteLength).toBe(resB.byteLength);
    expect(resA.mp4Bytes).toEqual(resB.mp4Bytes);
  });

  it("handles no-verdict (L1) compositions honestly with '판정 없음: 1회 실행' and E3 end card", async () => {
    const editor = makeCompactEditor({
      verdict: { kind: "none" },
      attempts: [makeAttempts()[1]!],
    });
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });

    const result = await exporter.exportMp4(editor, { width: 48, height: 32, fps: 4 });
    expect(result.captionTrack.evidenceLevel).toBe("L1");
    expect(result.endCard.evidenceLevel).toBe("L1");
    expect(result.endCard.verdictSummary).toBe(HALO_HONESTY_COPY.noVerdict);
    expect(result.endCard.attemptSummary?.variant).toBe("E3");
    expect(result.srtContent).toContain(HALO_HONESTY_COPY.noVerdict);
    expect(result.srtContent).toContain(HALO_HONESTY_COPY.sampleOfMany);
  });
});

describe("H-02d HaloExporter — FFmpeg.wasm & MediaRecorder backend adapters", () => {
  it("streams deterministic Y4M + SRT into an injected FFmpeg.wasm runner and returns verified MP4", async () => {
    const editor = makeCompactEditor();
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });

    const vfs = new Map<string, Uint8Array | string>();
    const deleted: string[] = [];
    let execArgs: readonly string[] = [];
    let loaded = false;

    const fakeFrame: HaloCompositedFrame = {
      frameIndex: 0,
      compositeTimeS: 0,
      segmentId: "question",
      attemptRunId: "run-ok-2",
      sourceSimTimeS: 0,
      cueId: "cue-question",
      width: 48,
      height: 32,
      rgba: new Uint8Array(48 * 32 * 4),
      pixelHash: `sha256:${"a".repeat(64)}`,
    };
    const validMp4Fixture = buildDeterministicMp4Bytes({
      width: 48,
      height: 32,
      fps: 4,
      frames: [fakeFrame],
      metadataPayload: { encodedBy: "ffmpeg.wasm" },
    });

    const runner: HaloFfmpegWasmRunner = {
      name: "test-ffmpeg-wasm",
      isLoaded: () => loaded,
      load: async () => {
        loaded = true;
      },
      writeFile: (path, data) => {
        vfs.set(path, data);
      },
      exec: (args) => {
        execArgs = args;
        const outPath = args[args.length - 1]!;
        vfs.set(outPath, validMp4Fixture);
        return 0;
      },
      readFile: (path) => {
        const val = vfs.get(path);
        if (!(val instanceof Uint8Array)) throw new Error(`Missing output file ${path}`);
        return val;
      },
      deleteFile: (path) => {
        deleted.push(path);
        vfs.delete(path);
      },
    };

    const result = await exporter.exportMp4(editor, {
      width: 48,
      height: 32,
      fps: 4,
      outputFilename: "my-halo",
      backend: "ffmpeg_wasm",
      ffmpegWasm: runner,
    });

    expect(loaded).toBe(true);
    expect(result.backendUsed).toBe("ffmpeg_wasm");
    expect(result.outputFilename).toBe("my-halo.mp4");
    expect(result.containerInspection.valid).toBe(true);
    expect(result.mp4Bytes).toEqual(validMp4Fixture);
    expect(execArgs).toContain("halo_input.y4m");
    expect(execArgs).toContain("halo_captions.srt");
    expect(execArgs[execArgs.length - 1]).toBe("my-halo.mp4");
    expect(deleted).toEqual(["halo_input.y4m", "halo_captions.srt", "my-halo.mp4"]);
  });

  it("streams composited frames into a MediaRecorder adapter producing video/mp4 chunks", async () => {
    const editor = makeCompactEditor();
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const pushedFrames: HaloCompositedFrame[] = [];
    let disposed = false;

    const adapter: HaloMediaRecorderAdapter = {
      isTypeSupported: (mime) => mime === HALO_EXPORT_MIME_TYPE,
      createRecorder: ({ width, height, fps, mimeType }) => {
        let state: HaloMediaRecorderLike["state"] = "inactive";
        const recorder: HaloMediaRecorderLike = {
          mimeType,
          get state() {
            return state;
          },
          ondataavailable: null,
          onerror: null,
          onstop: null,
          start: () => {
            state = "recording";
          },
          stop: () => {
            state = "inactive";
            const bytes = buildDeterministicMp4Bytes({
              width,
              height,
              fps,
              frames: pushedFrames,
              metadataPayload: { encodedBy: "media_recorder" },
            });
            // Split into two chunks (one Uint8Array, one Blob-like) to test both paths
            const split = Math.floor(bytes.byteLength / 2);
            const first = bytes.subarray(0, split);
            const second = bytes.subarray(split);
            recorder.ondataavailable?.({ data: first });
            recorder.ondataavailable?.({
              data: {
                arrayBuffer: async () =>
                  second.buffer.slice(second.byteOffset, second.byteOffset + second.byteLength),
              } as Blob,
            });
            recorder.onstop?.();
          },
        };
        return {
          recorder,
          pushFrame: (frame) => {
            pushedFrames.push(frame);
          },
          dispose: () => {
            disposed = true;
          },
        };
      },
    };

    const result = await exporter.exportMp4(editor, {
      width: 48,
      height: 32,
      fps: 4,
      backend: "media_recorder",
      mediaRecorder: adapter,
    });

    expect(disposed).toBe(true);
    expect(pushedFrames).toHaveLength(result.frameCount);
    expect(result.backendUsed).toBe("media_recorder");
    expect(result.containerInspection.valid).toBe(true);
    expect(result.containerInspection.hasUdta).toBe(true);
    expect(JSON.parse(result.containerInspection.embeddedMetadataJson!).encodedBy).toBe(
      "media_recorder",
    );
  });

  it("throws BACKEND_UNAVAILABLE when explicit ffmpeg_wasm or unsupported media_recorder is requested", async () => {
    const editor = makeCompactEditor();
    const exporter = new HaloExporter();

    await expect(
      exporter.exportMp4(editor, { width: 48, height: 32, fps: 4, backend: "ffmpeg_wasm" }),
    ).rejects.toMatchObject({
      name: "HaloExportError",
      code: "BACKEND_UNAVAILABLE",
    });

    const unsupportedRecorder: HaloMediaRecorderAdapter = {
      isTypeSupported: () => false,
      createRecorder: () => {
        throw new Error("should not be called");
      },
    };

    await expect(
      exporter.exportMp4(editor, {
        width: 48,
        height: 32,
        fps: 4,
        backend: "media_recorder",
        mediaRecorder: unsupportedRecorder,
      }),
    ).rejects.toMatchObject({
      name: "HaloExportError",
      code: "BACKEND_UNAVAILABLE",
    });
  });

  it("throws ENCODING_FAILED if FFmpeg.wasm returns non-zero exit code or corrupt non-MP4 bytes", async () => {
    const editor = makeCompactEditor();
    const exporter = new HaloExporter();

    const failingRunner: HaloFfmpegWasmRunner = {
      writeFile: () => {},
      exec: () => 1,
      readFile: () => new Uint8Array(),
    };
    await expect(
      exporter.exportMp4(editor, {
        width: 48,
        height: 32,
        fps: 4,
        backend: "ffmpeg_wasm",
        ffmpegWasm: failingRunner,
      }),
    ).rejects.toMatchObject({ code: "ENCODING_FAILED" });

    const corruptRunner: HaloFfmpegWasmRunner = {
      writeFile: () => {},
      exec: () => 0,
      readFile: () => new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]),
    };
    await expect(
      exporter.exportMp4(editor, {
        width: 48,
        height: 32,
        fps: 4,
        backend: "ffmpeg_wasm",
        ffmpegWasm: corruptRunner,
      }),
    ).rejects.toMatchObject({ code: "ENCODING_FAILED" });
  });
});

describe("H-02d V4 trajectory integrity checks, SC-08 export locks, and cancellation", () => {
  it("keeps recorded trajectories byte-for-byte unchanged and hard-blocks export on pre- or mid-export tampering", async () => {
    const attempts = makeAttempts();
    const hashesBefore = attempts.map((a) => computeTrajectoryHash(a.frames));
    const editor = makeCompactEditor({ attempts });
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });

    // Clean run preserves hashes identically
    const clean = await exporter.exportMp4(editor, { width: 32, height: 32, fps: 4 });
    const hashesAfter = attempts.map((a) => computeTrajectoryHash(a.frames));
    expect(hashesAfter).toEqual(hashesBefore);
    expect(clean.trajectoryAuditBefore.valid).toBe(true);
    expect(clean.trajectoryAuditAfter.valid).toBe(true);
    expect(clean.trajectoryAuditAfter.checkedAtHash).toBe(
      clean.trajectoryAuditBefore.checkedAtHash,
    );

    // Mid-export trajectory mutation detected BEFORE muxing (SC-08 S14)
    const mutableAttempts = makeAttempts();
    const tamperedEditor = makeCompactEditor({ attempts: mutableAttempts });

    await expect(
      exporter.exportMp4(tamperedEditor, {
        width: 32,
        height: 32,
        fps: 4,
        beforeFinalizeHook: () => {
          // Mutate recorded trajectory pose in-place mid-export
          const mutablePos = mutableAttempts[0]!.frames[0]!.poses[0]!.position;
          Object.assign(mutablePos, { x: mutablePos.x + 99.5 });
        },
      }),
    ).rejects.toSatisfy((err: unknown) => {
      return (
        err instanceof HaloExportError &&
        err.code === "TRAJECTORY_HASH_MISMATCH" &&
        err.message.includes(HALO_EXPORT_NOTICES.v4MismatchTitle) &&
        err.message.includes(HALO_EXPORT_NOTICES.v4MismatchDetail)
      );
    });
  });

  it("blocks export on SC-08 lock conditions (empty attempts, invalid verdict, missing definitions, unverified assets, offline)", async () => {
    const exporter = new HaloExporter();

    // 1. Empty trajectory
    const emptyEditor = makeCompactEditor({ attempts: [] });
    await expect(exporter.exportMp4(emptyEditor, { width: 32, height: 32, fps: 4 })).rejects.toMatchObject({
      code: "EMPTY_TRAJECTORY",
    });

    // 2. Invalid verdict blocks until explicit allowExportWithoutVerdict opt-in
    const invalidEditor = makeCompactEditor({
      verdict: { kind: "invalid", previousCode: "FEASIBLE_FOUND", reason: "설계 변경" },
    });
    await expect(exporter.exportMp4(invalidEditor, { width: 32, height: 32, fps: 4 })).rejects.toMatchObject({
      code: "EXPORT_LOCKED",
    });
    invalidEditor.setAllowExportWithoutVerdict(true);
    const fallbackResult = await exporter.exportMp4(invalidEditor, {
      width: 32,
      height: 32,
      fps: 4,
    });
    expect(fallbackResult.captionTrack.evidenceLevel).toBe("L1");
    expect(fallbackResult.srtContent).toContain(HALO_HONESTY_COPY.noVerdict);

    // 3. Unverified imported assets (V5 / H-03a)
    const unverifiedEditor = makeCompactEditor({ unverifiedAssetIds: ["asset-glb-01"] });
    await expect(
      exporter.exportMp4(unverifiedEditor, { width: 32, height: 32, fps: 4 }),
    ).rejects.toMatchObject({ code: "EXPORT_LOCKED" });

    // 4. Engine offline
    const offlineEditor = makeCompactEditor({ engineOnline: false });
    await expect(
      exporter.exportMp4(offlineEditor, { width: 32, height: 32, fps: 4 }),
    ).rejects.toMatchObject({ code: "EXPORT_LOCKED" });
  });

  it("aborts cleanly with EXPORT_CANCELLED when AbortSignal triggers mid-render", async () => {
    const editor = makeCompactEditor();
    const exporter = new HaloExporter();
    const controller = { aborted: false };
    let seenProgressCount = 0;

    await expect(
      exporter.exportMp4(editor, {
        width: 32,
        height: 32,
        fps: 5,
        signal: controller,
        onProgress: (p) => {
          seenProgressCount += 1;
          if (p.stage === "rendering" && p.renderedFrames >= 3) {
            controller.aborted = true;
          }
        },
      }),
    ).rejects.toMatchObject({
      name: "HaloExportError",
      code: "EXPORT_CANCELLED",
    });

    expect(seenProgressCount).toBeGreaterThanOrEqual(3);
  });
});

describe("H-02d utilities, config validation, Y4M/FFmpeg helpers, and literal hygiene", () => {
  it("validates export config options, resolution presets, and V5 provenance", () => {
    const def = resolveHaloExportConfig("로켓 차");
    expect(def.width).toBe(DEFAULT_HALO_EXPORT_OPTIONS.width);
    expect(def.height).toBe(DEFAULT_HALO_EXPORT_OPTIONS.height);
    expect(def.fps).toBe(DEFAULT_HALO_EXPORT_OPTIONS.fps);
    expect(def.provenance.badge).toBe("default");
    expect(def.outputFilename).toBe("로켓-차-halo.mp4");

    const custom = resolveHaloExportConfig("테스트", {
      resolutionPreset: "preview320",
      fps: 24,
      crf: 20,
      outputFilename: "custom-clip",
    });
    expect(custom.width).toBe(320);
    expect(custom.height).toBe(180);
    expect(custom.resolutionPresetId).toBe("preview320");
    expect(custom.outputFilename).toBe("custom-clip.mp4");
    expect(custom.provenance.badge).toBe("declared");

    expect(() => resolveHaloExportConfig("x", { width: 33 })).toThrow(HaloExportError);
    expect(() => resolveHaloExportConfig("x", { height: 10 })).toThrow(HaloExportError);
    expect(() => resolveHaloExportConfig("x", { fps: 0 })).toThrow(HaloExportError);
    expect(() => resolveHaloExportConfig("x", { crf: 60 })).toThrow(HaloExportError);
    expect(HALO_EXPORT_BACKENDS).toContain("ffmpeg_wasm");
    expect(HALO_EXPORT_BACKENDS).toContain("media_recorder");
  });

  it("builds deterministic composite schedules, Y4M headers, FFmpeg subtitle args, and inspects invalid MP4 buffers", () => {
    const sched = computeHaloCompositeSchedule(2.0, 10);
    expect(sched).toHaveLength(20);
    expect(sched[0]).toBe(0);
    expect(sched[10]).toBe(1);

    const frameRgba = renderHaloCompositeFrameRgba({
      frameIndex: 0,
      totalFrames: 1,
      compositeTimeS: 0,
      segmentId: "end_card",
      segmentLocalTimeS: 0,
      segmentDurationS: 2,
      activeAttempt: null,
      sampledFrame: null,
      camera: null,
      cue: null,
      endCardSummary: null,
      verdict: FEASIBLE_VERDICT,
      width: 32,
      height: 24,
      burnInCaptions: true,
    });
    expect(frameRgba.byteLength).toBe(32 * 24 * 4);

    const y4m = encodeHaloFramesToY4m(
      [
        {
          frameIndex: 0,
          compositeTimeS: 0,
          segmentId: "end_card",
          attemptRunId: null,
          sourceSimTimeS: null,
          cueId: null,
          width: 32,
          height: 24,
          rgba: frameRgba,
          pixelHash: `sha256:${"c".repeat(64)}`,
        },
      ],
      32,
      24,
      29.97,
    );
    const header = new TextDecoder().decode(y4m.subarray(0, 48));
    expect(header).toContain("YUV4MPEG2 W32 H24 F30000:1001");

    const argsWithSubs = buildHaloFfmpegArgs({
      inputY4mPath: "in.y4m",
      inputSrtPath: "caps.srt",
      outputMp4Path: "out.mp4",
      width: 320,
      height: 180,
      fps: 30,
    });
    expect(argsWithSubs).toContain("caps.srt");
    expect(argsWithSubs).toContain("mov_text");
    expect(argsWithSubs[argsWithSubs.length - 1]).toBe("out.mp4");

    const badInspection = inspectMp4Container(new Uint8Array([0, 0, 0, 4]));
    expect(badInspection.valid).toBe(false);
    expect(badInspection.errors.length).toBeGreaterThan(0);
  });

  it("contains zero hardcoded planet gravity or liquid density literals in src/halo/export.ts", () => {
    const source = readFileSync(join(STUDIO_DIR, "src/halo/export.ts"), "utf-8");
    const bodies = ["earth", "mars", "moon"].map((name) =>
      JSON.parse(readFileSync(join(REPO_ROOT, `data/bodies/${name}.json`), "utf-8")),
    );
    const liquids = ["freshwater", "seawater"].map((name) =>
      JSON.parse(readFileSync(join(REPO_ROOT, `data/liquids/${name}.json`), "utf-8")),
    );
    const gravities: number[] = bodies.map((b) => b.gravity.value);
    const densities: number[] = liquids.map((l) => l.density.value);

    const codeOnly = source
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/[^\n]*/g, "")
      .replace(/(["'`])(?:\\.|(?!\1)[^\\\n])*\1/g, "");

    const numRe = /\b(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)\b/g;
    for (const match of codeOnly.matchAll(numRe)) {
      const value = Number(match[1]);
      if (!Number.isFinite(value)) continue;
      for (const g of gravities) {
        expect(
          Math.abs(value - g) / g < 0.015,
          `Found gravity-like literal ${match[1]} near ${g}`,
        ).toBe(false);
      }
      for (const rho of densities) {
        expect(
          Math.abs(value - rho) / rho < 0.003,
          `Found liquid-density-like literal ${match[1]} near ${rho}`,
        ).toBe(false);
      }
    }
  });
});
