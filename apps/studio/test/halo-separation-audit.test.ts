import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BodyPose,
  Frame,
  PlatformTag,
  Quaternion,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { BUILTIN_PRESET_IDS, computeTrajectoryHash } from "../src/camera/presets.ts";
import { HaloEditor, type HaloRecordedAttempt, type HaloVerdictContext } from "../src/halo/editor/index.ts";
import { HaloExporter, buildDeterministicMp4Bytes } from "../src/halo/export.ts";
import {
  ALLOWED_PRESENTATION_EDIT_KINDS,
  areTrajectoryAuditsInvariant,
  computePresentationOnlyHash,
  DEFAULT_MAX_TAMPERED_FRAMES_PER_RUN,
  detectPresentationEdits,
  diffTrajectoryFrames,
  HALO_SEPARATION_AUDIT_SCHEMA_VERSION,
  HALO_SEPARATION_NOTICES,
  HaloSeparationAuditError,
  HaloSeparationAuditor,
  PRESENTATION_EDIT_KIND_LABELS,
  snapshotEditorPresentation,
  TRAJECTORY_TAMPERING_KINDS,
  type HaloPresentationLightingState,
} from "../src/halo/separation-audit.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "../..");

function quatFromZ(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeTrajectory(runId: string, frameCount = 10, dtS = 0.2): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const chassis: BodyPose = {
      body: "chassis",
      position: {
        x: t * 1.4,
        y: Math.sin(t) * 0.15,
        z: 0.4 + Math.max(0, Math.sin(t)) * 0.1,
      },
      orientation: quatFromZ(t * 0.2),
    };
    const wheel: BodyPose = {
      body: "wheel_fl",
      position: {
        x: t * 1.4 + 0.5,
        y: Math.sin(t) * 0.15 + 0.3,
        z: 0.2,
      },
      orientation: quatFromZ(t * 1.2),
    };
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i * 10,
      sim_time_s: t,
      poses: [chassis, wheel],
      events: [],
    });
  }
  return frames;
}

function cloneFrames(frames: readonly Frame[]): Frame[] {
  return JSON.parse(JSON.stringify(frames)) as Frame[];
}

function makeAttempts(platform?: PlatformTag): HaloRecordedAttempt[] {
  const failFrames = makeTrajectory("run-fail-1", 8, 0.2);
  const okFrames = makeTrajectory("run-ok-2", 10, 0.2);
  const failEvidence: TrajectoryEvidence | undefined = platform
    ? { hash: computeTrajectoryHash(failFrames), platform }
    : undefined;
  const okEvidence: TrajectoryEvidence | undefined = platform
    ? { hash: computeTrajectoryHash(okFrames), platform }
    : undefined;

  return [
    {
      runId: "run-fail-1",
      label: "시도 1",
      outcome: "failure",
      failureCause: "propellant_depleted",
      failureTimeS: 1.4,
      frames: failFrames,
      expectedEvidence: failEvidence,
    },
    {
      runId: "run-ok-2",
      label: "시도 2",
      outcome: "success",
      frames: okFrames,
      expectedEvidence: okEvidence,
    },
  ];
}

const FEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.24,
  ciLow: 0.19,
  ciHigh: 0.29,
  sampleCount: 300,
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
  cpu: { architecture: "x86_64", model: "audit-test-cpu" },
  image_digest: null,
  engine: {
    name: "mujoco",
    version: "3.3.0",
    distribution: "wheel",
    artifact_hash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  },
  runtime: { python: "3.12.7", numpy: "2.1.3" },
  core_build: { commit: "88f4a3c" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.002,
    substeps_per_tick: 10,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

const OTHER_PLATFORM_TAG: PlatformTag = {
  ...SAMPLE_PLATFORM_TAG,
  os: { kind: "darwin", kernel_release: "24.6.0" },
  cpu: { architecture: "arm64", model: "other-cpu" },
};

function makeEditor(platform: PlatformTag = SAMPLE_PLATFORM_TAG): HaloEditor {
  return new HaloEditor({
    projectName: "화성 로버 점프",
    planet: "mars",
    questionText: "협곡을 넘을 수 있는가?",
    attempts: makeAttempts(platform),
    verdict: FEASIBLE_VERDICT,
    currentPlatform: platform,
    segments: {
      question: { durationS: 1.0 },
      attempt: { durationS: 1.5 },
      verdict_reveal: { durationS: 2.0 },
      end_card: { durationS: 2.0 },
    },
  });
}

describe("H-04 HaloSeparationAuditor — replay frames vs physics output", () => {
  it("passes cleanly when replay frames are bit-identical to physics output", () => {
    const auditor = new HaloSeparationAuditor({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const physicsFrames = makeTrajectory("run-phys-1");
    const replayFrames = cloneFrames(physicsFrames);
    const expectedEvidence: TrajectoryEvidence = {
      hash: computeTrajectoryHash(physicsFrames),
      platform: SAMPLE_PLATFORM_TAG,
    };

    const report = auditor.auditReplayFrames({
      runId: "run-phys-1",
      physicsFrames,
      replayFrames,
      expectedEvidence,
    });

    expect(report.schemaVersion).toBe(HALO_SEPARATION_AUDIT_SCHEMA_VERSION);
    expect(report.passed).toBe(true);
    expect(report.classification).toBe("UNCHANGED");
    expect(report.physicsInvariant).toBe(true);
    expect(report.presentationChanged).toBe(false);
    expect(report.trajectoryTampered).toBe(false);
    expect(report.baselineAggregateHash).toBe(report.actualAggregateHash);
    expect(report.tamperedRunIds).toEqual([]);
    expect(report.violations).toEqual([]);
    expect(report.runAudits).toHaveLength(1);
    expect(report.runAudits[0]!.evidenceComparison).toBe("match");
    expect(report.runAudits[0]!.maxPositionDeltaM).toBe(0);
    expect(report.runAudits[0]!.maxOrientationDeltaRad).toBe(0);
    expect(report.runAudits[0]!.maxSimTimeDeltaS).toBe(0);
    expect(report.notice).toBe(HALO_SEPARATION_NOTICES.passedNoEdits);
    expect(report.detail).toBeNull();
    expect(report.provenance.badge).toBe("default");
    expect(report.reportHash).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it("detects body position tampering, orientation tampering, tick/time drift, body add/remove, event mutation, and frame drops", () => {
    const auditor = new HaloSeparationAuditor();
    const physicsFrames = makeTrajectory("run-tamper-1", 6, 0.2);

    // 1. Position tampering
    const posTampered = cloneFrames(physicsFrames);
    posTampered[2]!.poses[0]!.position.z += 0.05;
    const posReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: posTampered,
    });
    expect(posReport.passed).toBe(false);
    expect(posReport.classification).toBe("TRAJECTORY_TAMPERING_DETECTED");
    expect(posReport.trajectoryTampered).toBe(true);
    expect(posReport.tamperedRunIds).toEqual(["run-tamper-1"]);
    expect(posReport.violations.some((v) => v.kind === "BODY_POSITION_MODIFIED")).toBe(true);
    expect(posReport.violations.some((v) => v.kind === "TRAJECTORY_HASH_MISMATCH")).toBe(true);
    expect(posReport.runAudits[0]!.maxPositionDeltaM).toBeCloseTo(0.05, 9);
    expect(posReport.runAudits[0]!.tamperedFrames[0]!.frameIndex).toBe(2);
    expect(posReport.notice).toBe(HALO_SEPARATION_NOTICES.failedTamperingTitle);
    expect(posReport.detail).toBe(HALO_SEPARATION_NOTICES.failedTamperingDetail);

    // 2. Orientation tampering
    const oriTampered = cloneFrames(physicsFrames);
    oriTampered[3]!.poses[0]!.orientation = quatFromZ(1.1);
    const oriReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: oriTampered,
    });
    expect(oriReport.passed).toBe(false);
    expect(oriReport.violations.some((v) => v.kind === "BODY_ORIENTATION_MODIFIED")).toBe(true);
    expect(oriReport.runAudits[0]!.maxOrientationDeltaRad).toBeGreaterThan(0.1);

    // 3. Tick & sim_time_s tampering
    const timeTampered = cloneFrames(physicsFrames);
    timeTampered[1]!.tick += 1;
    timeTampered[1]!.sim_time_s += 0.01;
    const timeReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: timeTampered,
    });
    expect(timeReport.passed).toBe(false);
    expect(timeReport.violations.some((v) => v.kind === "TICK_MODIFIED")).toBe(true);
    expect(timeReport.violations.some((v) => v.kind === "SIM_TIME_MODIFIED")).toBe(true);
    expect(timeReport.runAudits[0]!.maxSimTimeDeltaS).toBeCloseTo(0.01, 9);

    // 4. Body removed and injected
    const bodyTampered = cloneFrames(physicsFrames);
    bodyTampered[4]!.poses.pop();
    bodyTampered[4]!.poses.push({
      body: "ghost_booster",
      position: { x: 0, y: 0, z: 1 },
      orientation: { x: 0, y: 0, z: 0, w: 1 },
    });
    const bodyReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: bodyTampered,
    });
    expect(bodyReport.passed).toBe(false);
    expect(
      bodyReport.violations.filter((v) => v.kind === "BODY_ADDED_OR_REMOVED").length,
    ).toBeGreaterThanOrEqual(2);

    // 5. Physics event tampering
    const eventTampered = cloneFrames(physicsFrames);
    eventTampered[5]!.events = [
      {
        kind: "overturn",
        tick: 50,
        grounded: true,
        margin: { value: -0.04, unit: "m" },
        reference_length: { value: 0.4, unit: "m" },
      },
    ];
    const eventReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: eventTampered,
    });
    expect(eventReport.passed).toBe(false);
    expect(eventReport.violations.some((v) => v.kind === "EVENTS_MODIFIED")).toBe(true);

    // 6. Frame count changed (dropping a failed frame)
    const droppedFrames = cloneFrames(physicsFrames).slice(0, 4);
    const dropReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: droppedFrames,
    });
    expect(dropReport.passed).toBe(false);
    expect(dropReport.violations.some((v) => v.kind === "FRAME_COUNT_CHANGED")).toBe(true);
    expect(dropReport.runAudits[0]!.expectedFrameCount).toBe(6);
    expect(dropReport.runAudits[0]!.actualFrameCount).toBe(4);

    // 7. run_id modified inside frame
    const runIdTampered = cloneFrames(physicsFrames);
    runIdTampered[0]!.run_id = "forged-run";
    const runIdReport = auditor.auditReplayFrames({
      physicsFrames,
      replayFrames: runIdTampered,
    });
    expect(runIdReport.passed).toBe(false);
    expect(runIdReport.violations.some((v) => v.kind === "RUN_ID_CHANGED")).toBe(true);
  });

  it("handles H2 TrajectoryEvidence match, mismatch, and cross-platform not_comparable accurately", () => {
    const auditor = new HaloSeparationAuditor({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const frames = makeTrajectory("run-ev-1");
    const matchingHash = computeTrajectoryHash(frames);

    const mismatchedEvidence: TrajectoryEvidence = {
      hash: `sha256:${"0".repeat(64)}`,
      platform: SAMPLE_PLATFORM_TAG,
    };
    const badReport = auditor.auditReplayFrames({
      runId: "run-ev-1",
      physicsFrames: frames,
      replayFrames: cloneFrames(frames),
      expectedEvidence: mismatchedEvidence,
    });
    expect(badReport.passed).toBe(false);
    expect(badReport.runAudits[0]!.evidenceComparison).toBe("mismatch");
    expect(badReport.violations.some((v) => v.kind === "EVIDENCE_HASH_MISMATCH")).toBe(true);

    const otherPlatformEvidence: TrajectoryEvidence = {
      hash: matchingHash,
      platform: OTHER_PLATFORM_TAG,
    };
    const notComparableReport = auditor.auditReplayFrames({
      runId: "run-ev-1",
      physicsFrames: frames,
      replayFrames: cloneFrames(frames),
      expectedEvidence: otherPlatformEvidence,
    });
    expect(notComparableReport.passed).toBe(true);
    expect(notComparableReport.runAudits[0]!.evidenceComparison).toBe("not_comparable");
    expect(notComparableReport.notice).toBe(HALO_SEPARATION_NOTICES.evidenceNotComparable);
  });
});

describe("H-04 HaloSeparationAuditor — presentation-only edits vs trajectory tampering", () => {
  it("classifies camera preset/keyframe, lighting, duration, copy, and attempt selection edits as PRESENTATION_ONLY_EDIT and passes", () => {
    const auditor = new HaloSeparationAuditor({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const editor = makeEditor();
    const lightingBefore: HaloPresentationLightingState = {
      presetId: "studio-neutral",
      exposureEv: 0,
      sunAzimuthRad: 0.7,
      sunElevationRad: 0.85,
      shadowSoftness: 0.25,
    };
    const lightingAfter: HaloPresentationLightingState = {
      presetId: "mars-dusk",
      exposureEv: 0.35,
      sunAzimuthRad: 1.25,
      sunElevationRad: 0.4,
      shadowSoftness: 0.5,
    };

    const { report } = auditor.runEnforcedEdit(
      editor,
      (ed) => {
        ed.setSegmentCameraPreset("question", BUILTIN_PRESET_IDS.partCloseup);
        ed.setSegmentDuration("attempt", 4.5);
        ed.setQuestionText("화성 협곡을 넘을 수 있을까?");
        ed.toggleAttemptSelection("run-fail-1");
        ed.addCameraKeyframe({
          simTimeS: 0.8,
          presetId: BUILTIN_PRESET_IDS.orbit,
          transitionDurationS: 0.4,
        });
      },
      {
        lightingBefore,
        lightingAfter,
        captionStyleIdBefore: "default-caption",
        captionStyleIdAfter: "high-contrast-caption",
      },
    );

    expect(report.passed).toBe(true);
    expect(report.classification).toBe("PRESENTATION_ONLY_EDIT");
    expect(report.physicsInvariant).toBe(true);
    expect(report.presentationChanged).toBe(true);
    expect(report.trajectoryTampered).toBe(false);
    expect(report.baselineAggregateHash).toBe(report.actualAggregateHash);
    expect(report.presentationBeforeHash).not.toBe(report.presentationAfterHash);
    expect(report.notice).toBe(HALO_SEPARATION_NOTICES.passedPresentationOnly);

    const kinds = new Set(report.presentationEdits.map((e) => e.kind));
    expect(kinds.has("camera_preset")).toBe(true);
    expect(kinds.has("segment_duration")).toBe(true);
    expect(kinds.has("question_text")).toBe(true);
    expect(kinds.has("attempt_selection")).toBe(true);
    expect(kinds.has("camera_keyframe")).toBe(true);
    expect(kinds.has("lighting")).toBe(true);
    expect(kinds.has("caption_style")).toBe(true);
    for (const edit of report.presentationEdits) {
      expect(edit.affectsPhysics).toBe(false);
      expect(ALLOWED_PRESENTATION_EDIT_KINDS).toContain(edit.kind);
      expect(PRESENTATION_EDIT_KIND_LABELS[edit.kind]).toBe(edit.label);
    }
  });

  it("fails immediately (throws HaloSeparationAuditError) when an edit tampers with a recorded trajectory", () => {
    const auditor = new HaloSeparationAuditor({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const editor = makeEditor();

    let caught: unknown = null;
    try {
      auditor.runEnforcedEdit(editor, (ed) => {
        // Legitimate presentation edit combined with illegal physics pose tampering
        ed.setSegmentCameraPreset("attempt", BUILTIN_PRESET_IDS.orbit);
        const attempt = ed.getState().attempts[1]!;
        attempt.frames[3]!.poses[0]!.position.x += 0.25;
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(HaloSeparationAuditError);
    const auditErr = caught as HaloSeparationAuditError;
    expect(auditErr.code).toBe("TRAJECTORY_TAMPERING_DETECTED");
    expect(auditErr.report).toBeDefined();
    expect(auditErr.report!.passed).toBe(false);
    expect(auditErr.report!.classification).toBe("TRAJECTORY_TAMPERING_DETECTED");
    expect(auditErr.report!.presentationChanged).toBe(true);
    expect(auditErr.report!.trajectoryTampered).toBe(true);
    expect(auditErr.report!.tamperedRunIds).toContain("run-ok-2");
    expect(
      auditErr.report!.violations.some(
        (v) => v.kind === "BODY_POSITION_MODIFIED" && v.runId === "run-ok-2" && v.frameIndex === 3,
      ),
    ).toBe(true);
  });

  it("detects removed or injected runs across baseline comparison", () => {
    const auditor = new HaloSeparationAuditor();
    const runA = makeTrajectory("run-a", 5);
    const runB = makeTrajectory("run-b", 5);

    const baseline = auditor.sealBaseline({
      runs: { "run-a": runA, "run-b": runB },
    });

    const missingRunReport = auditor.auditAgainstBaseline({
      baseline,
      runs: { "run-a": cloneFrames(runA) },
    });
    expect(missingRunReport.passed).toBe(false);
    expect(missingRunReport.tamperedRunIds).toContain("run-b");
    expect(missingRunReport.violations.some((v) => v.kind === "ATTEMPT_ADDED_OR_REMOVED")).toBe(
      true,
    );

    const injectedRunReport = auditor.auditAgainstBaseline({
      baseline,
      runs: {
        "run-a": cloneFrames(runA),
        "run-b": cloneFrames(runB),
        "run-forged": makeTrajectory("run-forged", 5),
      },
    });
    expect(injectedRunReport.passed).toBe(false);
    expect(injectedRunReport.tamperedRunIds).toContain("run-forged");
    expect(injectedRunReport.violations.some((v) => v.kind === "ATTEMPT_ADDED_OR_REMOVED")).toBe(
      true,
    );
  });
});

describe("H-04 HaloSeparationAuditor — end-to-end Halo MP4 export trajectory invariance", () => {
  it("verifies pre/post export trajectory hashes, manifest hashes, and embedded MP4 udta hashes match after presentation edits", async () => {
    const auditor = new HaloSeparationAuditor({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const editor = makeEditor();

    const { exportResult, baseline, report } = await auditor.runEnforcedExport(
      editor,
      async (ed) => {
        ed.setSegmentCameraPreset("question", BUILTIN_PRESET_IDS.orbit);
        ed.setSegmentCameraPreset("attempt", BUILTIN_PRESET_IDS.follow);
        ed.setQuestionText("편집 후에도 궤적은 그대로인가?");
        return exporter.exportMp4(ed, {
          resolutionPreset: "preview320",
          fps: 4,
          backend: "builtin_mp4",
        });
      },
      {
        lightingBefore: { presetId: "day" },
        lightingAfter: { presetId: "golden-hour", exposureEv: 0.2 },
      },
    );

    expect(report.passed).toBe(true);
    expect(report.classification).toBe("PRESENTATION_ONLY_EDIT");
    expect(report.exportVerified).toBe(true);
    expect(report.exportContainerHashChecked).toBe(true);
    expect(report.baselineAggregateHash).toBe(report.actualAggregateHash);
    expect(
      areTrajectoryAuditsInvariant(
        exportResult.trajectoryAuditBefore,
        exportResult.trajectoryAuditAfter,
      ),
    ).toBe(true);

    // Direct exportResult audit without editor also passes
    const directReport = auditor.auditExportResult(baseline, exportResult);
    expect(directReport.passed).toBe(true);
    expect(directReport.exportVerified).toBe(true);
    expect(directReport.exportContainerHashChecked).toBe(true);
  });

  it("flags tampered export manifest trajectory hashes and tampered MP4 udta container metadata", async () => {
    const auditor = new HaloSeparationAuditor({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const exporter = new HaloExporter({ currentPlatform: SAMPLE_PLATFORM_TAG });
    const editor = makeEditor();
    const baseline = auditor.sealEditorBaseline(editor);

    const exportResult = await exporter.exportMp4(editor, {
      resolutionPreset: "preview320",
      fps: 4,
      backend: "builtin_mp4",
    });

    // Tamper manifest trajectory hash
    const tamperedManifest = {
      ...exportResult.manifest,
      trajectoryHashes: {
        ...exportResult.manifest.trajectoryHashes,
        "run-ok-2": `sha256:${"f".repeat(64)}` as `sha256:${string}`,
      },
    };
    const manifestReport = auditor.auditAgainstBaseline({
      baseline,
      runs: editor.getState().attempts,
      exportManifest: tamperedManifest,
    });
    expect(manifestReport.passed).toBe(false);
    expect(manifestReport.exportVerified).toBe(false);
    expect(
      manifestReport.violations.some((v) => v.kind === "EXPORT_MANIFEST_TRAJECTORY_MISMATCH"),
    ).toBe(true);

    // Tamper MP4 udta embedded metadata trajectory hash
    const forgedMp4 = buildDeterministicMp4Bytes({
      width: 32,
      height: 24,
      fps: 4,
      frames: [
        {
          frameIndex: 0,
          compositeTimeS: 0,
          segmentId: "question",
          attemptRunId: "run-ok-2",
          sourceSimTimeS: 0,
          cueId: null,
          width: 32,
          height: 24,
          rgba: new Uint8Array(32 * 24 * 4),
          pixelHash: `sha256:${"a".repeat(64)}`,
        },
      ],
      metadataPayload: {
        trajectoryHashes: {
          "run-fail-1": baseline.runs["run-fail-1"]!.hash,
          "run-ok-2": `sha256:${"e".repeat(64)}`,
        },
      },
    });
    const containerReport = auditor.auditAgainstBaseline({
      baseline,
      runs: editor.getState().attempts,
      mp4Bytes: forgedMp4,
    });
    expect(containerReport.passed).toBe(false);
    expect(containerReport.exportContainerHashChecked).toBe(true);
    expect(
      containerReport.violations.some((v) => v.kind === "EXPORT_CONTAINER_TRAJECTORY_MISMATCH"),
    ).toBe(true);

    // Corrupt MP4 bytes
    const corruptReport = auditor.auditAgainstBaseline({
      baseline,
      runs: editor.getState().attempts,
      mp4Bytes: new Uint8Array([0, 0, 0, 4]),
    });
    expect(corruptReport.passed).toBe(false);
    expect(corruptReport.violations.some((v) => v.kind === "INVALID_EXPORT_CONTAINER")).toBe(true);
  });

  it("produces deterministic reportHash for identical inputs and validates config / helper utilities", () => {
    const auditorA = new HaloSeparationAuditor({
      maxTamperedFramesPerRun: 16,
      declaredBy: "tester",
      declaredAt: "2026-12-09T00:00:00Z",
    });
    const auditorB = new HaloSeparationAuditor({
      maxTamperedFramesPerRun: 16,
      declaredBy: "tester",
      declaredAt: "2026-12-09T00:00:00Z",
    });
    expect(auditorA.provenance.badge).toBe("declared");
    expect(DEFAULT_MAX_TAMPERED_FRAMES_PER_RUN).toBe(64);
    expect(TRAJECTORY_TAMPERING_KINDS).toContain("TRAJECTORY_HASH_MISMATCH");

    expect(() => new HaloSeparationAuditor({ maxTamperedFramesPerRun: 0 })).toThrow(
      HaloSeparationAuditError,
    );
    expect(() => auditorA.sealBaseline({ runs: {} })).toThrow(HaloSeparationAuditError);

    const frames = makeTrajectory("run-det-1");
    const r1 = auditorA.auditReplayFrames({ physicsFrames: frames, replayFrames: cloneFrames(frames) });
    const r2 = auditorB.auditReplayFrames({ physicsFrames: frames, replayFrames: cloneFrames(frames) });
    expect(r1.reportHash).toBe(r2.reportHash);

    const editor = makeEditor();
    const snap1 = snapshotEditorPresentation(editor);
    const hash1 = computePresentationOnlyHash(snap1);
    editor.setSegmentDuration("question", 3.0);
    const snap2 = snapshotEditorPresentation(editor);
    const hash2 = computePresentationOnlyHash(snap2);
    expect(hash1).not.toBe(hash2);
    expect(detectPresentationEdits(snap1, snap2)).toHaveLength(1);

    const diff = diffTrajectoryFrames(frames, cloneFrames(frames));
    expect(diff.tamperedFrames).toEqual([]);
    expect(diff.hasCountMismatch).toBe(false);
  });

  it("contains zero hardcoded planet gravity or liquid density literals in src/halo/separation-audit.ts", () => {
    const source = readFileSync(join(STUDIO_DIR, "src/halo/separation-audit.ts"), "utf-8");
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
