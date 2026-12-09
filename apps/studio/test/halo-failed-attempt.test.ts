import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyPose, Frame, PlatformTag, Quaternion, TrajectoryEvidence } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import { HaloEditor } from "../src/halo/editor/index.ts";
import {
  auditFailedAttemptPlan,
  buildAttemptSceneCaptions,
  buildRecordedAttemptFromJ06Report,
  extractAttemptFailureSummary,
  formatFailedAttemptCaptionText,
  HALO_ATTEMPT_ORDERING_MODES,
  HALO_ATTEMPT_SELECTION_MODES,
  HALO_FAILED_ATTEMPT_COPY,
  HALO_FAILED_ATTEMPT_SCHEMA_VERSION,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_HONESTY_COPY,
  HaloFailedAttemptError,
  HaloFailedAttemptSelector,
  type HaloFailedAttemptInput,
  type HaloVerdictContext,
} from "../src/halo/failed-attempt.ts";
import type { FailureCauseReportPayload } from "../src/verdict/failure-report.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "../..");

function quatFromZ(angleRad: number): Quaternion {
  const half = angleRad * 0.5;
  return { x: 0, y: 0, z: Math.sin(half), w: Math.cos(half) };
}

function makeTrajectory(runId: string, frameCount = 12, dtS = 0.25, xScale = 1.2): Frame[] {
  const frames: Frame[] = [];
  for (let i = 0; i < frameCount; i += 1) {
    const t = Math.round(i * dtS * 1e9) / 1e9;
    const pose: BodyPose = {
      body: "chassis",
      position: { x: t * xScale, y: 0, z: 0.5 + Math.max(0, Math.sin(t)) * 0.2 },
      orientation: quatFromZ(t * 0.15),
    };
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i * 25,
      sim_time_s: t,
      poses: [pose],
      events: [],
    });
  }
  return frames;
}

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
  core_build: { commit: "cae87ea" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.002,
    substeps_per_tick: 10,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

const FEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.152,
  ciLow: 0.123,
  ciHigh: 0.186,
  sampleCount: 500,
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

function makePropellantReport(runId: string): FailureCauseReportPayload {
  return {
    run_id: runId,
    badge: "sim",
    is_verdict: false,
    goal_status: "failed",
    failure_tick: 240,
    failure_time_s: 2.4,
    unclassified: false,
    causes: [
      {
        kind: "propellant_depleted",
        tick: 240,
        time_s: 2.4,
        subject: "main_thruster",
        related: "tank_01",
        measured: { value: 4200, unit: "N", badge: "sim" },
        threshold: { value: 8000, unit: "N", badge: "sim" },
        margin_ratio: -0.475,
        criterion: "추력 요구 중 탱크 잔량 0 kg이고 요구 추진제 공급 충족률 < 1",
      },
    ],
  };
}

function makeOverturnReport(runId: string): FailureCauseReportPayload {
  return {
    run_id: runId,
    badge: "sim",
    is_verdict: false,
    goal_status: "failed",
    failure_tick: 310,
    failure_time_s: 3.1,
    unclassified: false,
    causes: [
      {
        kind: "overturn",
        tick: 310,
        time_s: 3.1,
        subject: "chassis",
        measured: { value: -0.12, unit: "m", badge: "sim" },
        threshold: { value: 0, unit: "m", badge: "sim" },
        margin_ratio: -0.24,
        criterion: "지면에 닿아 있는 동안 무게중심 투영의 지지 다각형 부호 거리 < 0 m",
      },
    ],
  };
}

function makeBreakReport(runId: string): FailureCauseReportPayload {
  return {
    run_id: runId,
    badge: "sim",
    is_verdict: false,
    goal_status: "failed",
    failure_tick: 180,
    failure_time_s: 1.8,
    unclassified: false,
    causes: [
      {
        kind: "break",
        tick: 180,
        time_s: 1.8,
        subject: "rear_strut_joint",
        measured: { value: 6400, unit: "N", badge: "sim" },
        threshold: { value: 5000, unit: "N", badge: "sim" },
        margin_ratio: -0.28,
        criterion: "reason=over_threshold인 결합 해제 이벤트(결합 하중 > 결합 임계)",
      },
    ],
  };
}

function makeUnclassifiedReport(runId: string): FailureCauseReportPayload {
  return {
    run_id: runId,
    badge: "sim",
    is_verdict: false,
    goal_status: "failed",
    failure_tick: 400,
    failure_time_s: 4.0,
    unclassified: true,
    causes: [],
  };
}

function makeMetReport(runId: string): FailureCauseReportPayload {
  return {
    run_id: runId,
    badge: "sim",
    is_verdict: false,
    goal_status: "met",
    failure_tick: null,
    failure_time_s: null,
    unclassified: false,
    causes: [],
  };
}

function makeThreeAttemptInputs(): HaloFailedAttemptInput[] {
  return [
    {
      runId: "run-fail-prop",
      label: "시도 1",
      failureReport: makePropellantReport("run-fail-prop"),
      frames: makeTrajectory("run-fail-prop", 12, 0.25, 1.1),
      seed: 101,
    },
    {
      runId: "run-fail-overturn",
      label: "시도 2",
      failureReport: makeOverturnReport("run-fail-overturn"),
      frames: makeTrajectory("run-fail-overturn", 12, 0.25, 1.3),
      seed: 102,
    },
    {
      runId: "run-ok-3",
      label: "시도 3",
      failureReport: makeMetReport("run-ok-3"),
      frames: makeTrajectory("run-ok-3", 12, 0.25, 1.5),
      seed: 103,
    },
  ];
}

describe("H-06 HaloFailedAttemptSelector: failed-attempt selection modes (alongside / instead of / excluded)", () => {
  it("selects failed attempts alongside success runs and attaches locked J-06 cause/time + V1 sample captions (E1)", () => {
    const selector = new HaloFailedAttemptSelector({
      attempts: makeThreeAttemptInputs(),
      verdict: FEASIBLE_VERDICT,
      attemptSegmentDurationS: 12.0,
    });

    const plan = selector.selectFailuresAlongsideSuccess();

    expect(plan.schemaVersion).toBe(HALO_FAILED_ATTEMPT_SCHEMA_VERSION);
    expect(plan.selectedRunIds).toEqual([
      "run-fail-prop",
      "run-fail-overturn",
      "run-ok-3",
    ]);
    expect(plan.stats.totalRecorded).toBe(3);
    expect(plan.stats.recordedSuccessCount).toBe(1);
    expect(plan.stats.recordedFailureCount).toBe(2);
    expect(plan.stats.selectedFailureCount).toBe(2);
    expect(plan.stats.selectedSuccessCount).toBe(1);
    expect(plan.stats.omittedFailureCount).toBe(0);
    expect(plan.stats.hasOmittedFailures).toBe(false);
    expect(plan.stats.segmentCardCountBadge).toBe("기록된 시도 3 · 영상 3");
    expect(plan.stats.unit).toBe("건");
    expect(plan.stats.badge).toBe("sim");

    // Failed scenes carry locked J-06 cause + timestamp (`s`, `sim`) + quantitative detail
    const fail1 = plan.sceneCaptions[0]!;
    expect(fail1.outcome).toBe("failure");
    expect(fail1.primaryText).toBe("▲ 추진제 고갈 · 2.4 s");
    expect(fail1.lines[0]!.locked).toBe(true);
    expect(fail1.lines[0]!.editable).toBe(false);
    expect(fail1.lines[0]!.badge).toBe("sim");
    expect(fail1.lines[0]!.unit).toBe("s");
    expect(fail1.lines.some((l) => l.text.includes("main_thruster") && l.text.includes("-47.5%"))).toBe(
      true,
    );

    const fail2 = plan.sceneCaptions[1]!;
    expect(fail2.outcome).toBe("failure");
    expect(fail2.primaryText).toBe("▲ 전복 · 3.1 s");

    // Success scene carries locked "표본 중 하나"
    const successScene = plan.sceneCaptions[2]!;
    expect(successScene.outcome).toBe("success");
    expect(successScene.primaryText).toBe(HALO_HONESTY_COPY.sampleOfMany);
    expect(successScene.lines.every((l) => l.locked && !l.editable)).toBe(true);

    // End card summary is E1 (all recorded attempts included) and locked
    expect(plan.endCardSummary).not.toBeNull();
    expect(plan.endCardSummary!.variant).toBe("E1");
    expect(plan.endCardSummary!.hasOmittedFailures).toBe(false);
    expect(plan.endCardSummary!.lineText).toBe(
      "기록된 시도 성공 1 / 전체 3 · 영상에 3건 모두 있음",
    );
    expect(plan.endCardSummary!.locked).toBe(true);
    expect(plan.endCardSummary!.unit).toBe("건");
    expect(plan.endCardSummary!.badge).toBe("sim");

    expect(plan.audit.valid).toBe(true);
    expect(plan.trajectoryAudit.valid).toBe(true);
  });

  it("allows selecting ONLY failed attempts (instead of success runs) and preserves partial/full omission honesty", () => {
    const selector = new HaloFailedAttemptSelector({
      attempts: makeThreeAttemptInputs(),
      verdict: FEASIBLE_VERDICT,
    });

    // Failures only (all 2 failures, 0 successes)
    const allFailPlan = selector.selectFailuresOnly();
    expect(allFailPlan.mode).toBe("failures_only");
    expect(allFailPlan.selectedRunIds).toEqual(["run-fail-prop", "run-fail-overturn"]);
    expect(allFailPlan.sceneCaptions).toHaveLength(2);
    expect(allFailPlan.sceneCaptions.every((s) => s.outcome === "failure")).toBe(true);
    expect(allFailPlan.stats.hasOmittedFailures).toBe(false);
    expect(allFailPlan.stats.honestyNote).toBe(HALO_FAILED_ATTEMPT_COPY.failuresOnlyNotice);
    expect(allFailPlan.audit.valid).toBe(true);

    // Single subset failure (1 of 2 failures included -> 1 failure omitted -> E2)
    const subsetFailPlan = selector.selectFailuresOnly({
      failureRunIds: ["run-fail-overturn"],
    });
    expect(subsetFailPlan.selectedRunIds).toEqual(["run-fail-overturn"]);
    expect(subsetFailPlan.stats.omittedFailureCount).toBe(1);
    expect(subsetFailPlan.stats.hasOmittedFailures).toBe(true);
    expect(subsetFailPlan.endCardSummary!.variant).toBe("E2");
    expect(subsetFailPlan.endCardSummary!.lineText).toBe(
      "기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음",
    );
    expect(subsetFailPlan.audit.valid).toBe(true);
  });

  it("enforces mandatory locked E2 end-card attempt count when failed attempts exist but are excluded (success_only)", () => {
    const selector = new HaloFailedAttemptSelector({
      attempts: makeThreeAttemptInputs(),
      verdict: FEASIBLE_VERDICT,
    });

    const plan = selector.selectSuccessOnly();
    expect(plan.mode).toBe("success_only");
    expect(plan.selectedRunIds).toEqual(["run-ok-3"]);
    expect(plan.sceneCaptions).toHaveLength(1);
    expect(plan.sceneCaptions[0]!.primaryText).toBe(HALO_HONESTY_COPY.sampleOfMany);

    expect(plan.stats.hasRecordedFailures).toBe(true);
    expect(plan.stats.hasOmittedFailures).toBe(true);
    expect(plan.stats.omittedFailureCount).toBe(2);
    expect(plan.stats.segmentCardCountBadge).toBe("기록된 시도 3 · 영상 1");

    expect(plan.endCardSummary).not.toBeNull();
    expect(plan.endCardSummary!.variant).toBe("E2");
    expect(plan.endCardSummary!.hasOmittedFailures).toBe(true);
    expect(plan.endCardSummary!.lineText).toBe(
      "기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음",
    );
    expect(plan.endCardSummary!.locked).toBe(true);
    expect(plan.endCardSummary!.lockReason).toBe(HALO_HONESTY_COPY.attemptCountLockedReason);

    // Full caption track generated from selector reflects omitted-failure E2 end card
    const track = selector.generateCaptionTrack({
      projectName: "점프대 시험 1",
      planet: "earth",
    });
    expect(track.audit.valid).toBe(true);
    expect(track.endCardSummary!.variant).toBe("E2");
    const endCardGroup = track.segments.find((s) => s.segmentId === "end_card")!;
    expect(
      endCardGroup.lines.some((l) =>
        l.text.includes("기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음"),
      ),
    ).toBe(true);
    expect(endCardGroup.lines.every((l) => l.locked && !l.disableable)).toBe(true);

    // Attempt segment cue carries "표본 중 하나"
    const attemptCues = selector.getAttemptCuesFromTrack(track);
    expect(attemptCues).toHaveLength(1);
    expect(attemptCues[0]!.text).toContain(HALO_HONESTY_COPY.sampleOfMany);
  });

  it("supports include/exclude/toggle/ordering and guards against empty selection or unknown IDs", () => {
    const inputs: HaloFailedAttemptInput[] = [
      {
        runId: "run-ok-1",
        label: "성공 1",
        outcome: "success",
        frames: makeTrajectory("run-ok-1"),
      },
      {
        runId: "run-fail-late",
        label: "실패 늦음",
        failureReport: makeOverturnReport("run-fail-late"), // 3.1 s
        frames: makeTrajectory("run-fail-late"),
      },
      {
        runId: "run-fail-early",
        label: "실패 이름",
        failureReport: makeBreakReport("run-fail-early"), // 1.8 s
        frames: makeTrajectory("run-fail-early"),
      },
    ];

    const selector = new HaloFailedAttemptSelector({
      attempts: inputs,
      verdict: FEASIBLE_VERDICT,
    });

    // Ordering: failures_first puts failed attempts before success
    const p1 = selector.setOrdering("failures_first");
    expect(p1.selectedRunIds).toEqual(["run-fail-late", "run-fail-early", "run-ok-1"]);

    // Ordering: chronological_failure_time sorts failures by ascending failure timestamp (1.8 s before 3.1 s)
    const p2 = selector.setOrdering("chronological_failure_time");
    expect(p2.selectedRunIds).toEqual(["run-fail-early", "run-fail-late", "run-ok-1"]);

    // Toggle off & back on
    const p3 = selector.toggleAttempt("run-fail-late");
    expect(p3.selectedRunIds).toEqual(["run-fail-early", "run-ok-1"]);
    expect(p3.stats.omittedFailureCount).toBe(1);

    const p4 = selector.toggleAttempt("run-fail-late");
    expect(p4.selectedRunIds).toEqual(["run-fail-early", "run-fail-late", "run-ok-1"]);

    // Excluding all attempts throws EMPTY_SELECTION by default
    selector.setSelectedRunIds(["run-ok-1"]);
    expect(() => selector.excludeAttempt("run-ok-1")).toThrow(HaloFailedAttemptError);
    expect(() => selector.excludeAttempt("run-ok-1")).toThrowError(/하나 이상/);

    // Unknown runId throws UNKNOWN_ATTEMPT_RUN_ID
    expect(() => selector.includeAttempt("run-nonexistent")).toThrow(HaloFailedAttemptError);

    expect(HALO_ATTEMPT_SELECTION_MODES).toContain("failures_only");
    expect(HALO_ATTEMPT_ORDERING_MODES).toContain("chronological_failure_time");
  });
});

describe("H-06 J-06 failure cause integration & V1 no-verdict preservation", () => {
  it("passes through all J-06 failure kinds including break (단순화 모델 + timestep sensitivity) and unclassified", () => {
    const breakInput: HaloFailedAttemptInput = {
      runId: "run-break",
      label: "파단 시도",
      failureReport: makeBreakReport("run-break"),
      supplementalMeta: {
        "break:180:rear_strut_joint": {
          subjectDisplayName: "후방 스트럿 결합부",
          timestepSensitiveBreak: true,
        },
      },
      frames: makeTrajectory("run-break"),
    };
    const unclassifiedInput: HaloFailedAttemptInput = {
      runId: "run-unclassified",
      label: "미분류 시도",
      failureReport: makeUnclassifiedReport("run-unclassified"),
      frames: makeTrajectory("run-unclassified"),
    };

    const breakSummary = extractAttemptFailureSummary(breakInput)!;
    expect(breakSummary.kind).toBe("break");
    expect(breakSummary.glyphText).toBe("✕");
    expect(breakSummary.isSimplifiedModel).toBe(true);
    expect(breakSummary.timestepSensitiveBreak).toBe(true);
    expect(breakSummary.subject).toBe("후방 스트럿 결합부");
    expect(formatFailedAttemptCaptionText(breakSummary)).toBe("✕ 파단 (단순화 모델) · 1.8 s");

    const unclassifiedSummary = extractAttemptFailureSummary(unclassifiedInput)!;
    expect(unclassifiedSummary.kind).toBe("unclassified");
    expect(unclassifiedSummary.isUnclassified).toBe(true);
    expect(unclassifiedSummary.glyphText).toBe("▲");
    expect(formatFailedAttemptCaptionText(unclassifiedSummary)).toBe("▲ 분류되지 않음 · 4.0 s");

    const selector = new HaloFailedAttemptSelector({
      attempts: [breakInput, unclassifiedInput],
      verdict: FEASIBLE_VERDICT,
    });
    const plan = selector.buildPlan();
    expect(plan.sceneCaptions[0]!.primaryText).toBe("✕ 파단 (단순화 모델) · 1.8 s");
    expect(
      plan.sceneCaptions[0]!.lines.some((l) =>
        l.text.includes(HALO_FAILED_ATTEMPT_COPY.timestepSensitiveBreakNotice),
      ),
    ).toBe(true);
    expect(plan.sceneCaptions[1]!.primaryText).toBe("▲ 분류되지 않음 · 4.0 s");
    expect(plan.audit.valid).toBe(true);

    // Non-failed J-06 report always maps to 0 failure causes & "success" outcome
    const metRecorded = buildRecordedAttemptFromJ06Report({
      runId: "run-met",
      label: "성공",
      failureReport: makeMetReport("run-met"),
      frames: makeTrajectory("run-met"),
    });
    expect(metRecorded.outcome).toBe("success");
    expect(metRecorded.failureCause).toBeUndefined();
  });

  it("rejects malformed J-06 reports (e.g. non-failed report with causes or is_verdict=true) in strict mode", () => {
    const badReport = {
      run_id: "run-bad",
      badge: "sim" as const,
      is_verdict: false as const,
      goal_status: "met" as const,
      unclassified: false,
      causes: [
        {
          kind: "slip" as const,
          tick: 10,
          time_s: 0.2,
          subject: "wheel_fl",
          measured: { value: 120, unit: "N" as const, badge: "sim" as const },
          threshold: { value: 100, unit: "N" as const, badge: "sim" as const },
          margin_ratio: -0.2,
          criterion: "slip criterion",
        },
      ],
    };

    expect(() =>
      extractAttemptFailureSummary({
        runId: "run-bad",
        label: "잘못된 리포트",
        failureReport: badReport,
        frames: makeTrajectory("run-bad"),
      }),
    ).toThrow(HaloFailedAttemptError);
  });

  it('preserves "판정 없음: 1회 실행" in projects without a verdict (both with failures included and omitted, E3)', () => {
    const selector = new HaloFailedAttemptSelector({
      attempts: makeThreeAttemptInputs(),
      verdict: { kind: "none" },
    });

    // Case A: Failed attempts included alongside success without verdict
    const includedPlan = selector.selectFailuresAlongsideSuccess();
    expect(includedPlan.endCardSummary!.variant).toBe("E3");
    expect(includedPlan.audit.valid).toBe(true);
    expect(includedPlan.audit.noVerdictLabelPreserved).toBe(true);
    for (const scene of includedPlan.sceneCaptions) {
      expect(scene.lines.some((l) => l.text === HALO_HONESTY_COPY.noVerdict && l.locked)).toBe(
        true,
      );
    }

    const includedTrack = selector.generateCaptionTrack({ projectName: "무판정 시험" });
    expect(includedTrack.evidenceLevel).toBe("L1");
    expect(includedTrack.audit.valid).toBe(true);
    expect(includedTrack.audit.hasNoVerdictNoticeWhenAbsent).toBe(true);
    const attemptGroup = includedTrack.segments.find((s) => s.segmentId === "attempt")!;
    expect(attemptGroup.cues).toHaveLength(3);
    expect(attemptGroup.cues[0]!.text).toContain(HALO_FAILURE_CAUSE_LABELS.propellant_depleted);
    expect(attemptGroup.cues[0]!.text).toContain(HALO_HONESTY_COPY.noVerdict);
    expect(attemptGroup.cues[2]!.text).toContain(HALO_HONESTY_COPY.sampleOfMany);
    expect(attemptGroup.cues[2]!.text).toContain(HALO_HONESTY_COPY.noVerdict);

    // Case B: Failed attempts excluded without verdict -> E3 + "판정 없음: 1회 실행" + attempt count
    const excludedPlan = selector.selectSuccessOnly();
    expect(excludedPlan.endCardSummary!.variant).toBe("E3");
    expect(excludedPlan.endCardSummary!.hasOmittedFailures).toBe(true);
    expect(excludedPlan.endCardSummary!.lineText).toBe(
      "기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음",
    );
    expect(excludedPlan.audit.valid).toBe(true);

    const excludedTrack = selector.generateCaptionTrack({ projectName: "무판정 시험" });
    expect(excludedTrack.audit.valid).toBe(true);
    const revealGroup = excludedTrack.segments.find((s) => s.segmentId === "verdict_reveal")!;
    const endCardGroup = excludedTrack.segments.find((s) => s.segmentId === "end_card")!;
    expect(revealGroup.lines.some((l) => l.text.includes(HALO_HONESTY_COPY.noVerdict))).toBe(true);
    expect(revealGroup.lines.some((l) => l.text.includes("%"))).toBe(false);
    expect(endCardGroup.lines.some((l) => l.text.includes(HALO_HONESTY_COPY.noVerdict))).toBe(true);
    expect(
      endCardGroup.lines.some((l) =>
        l.text.includes("기록된 시도 성공 1 / 전체 3 · 영상에는 1건만 있음"),
      ),
    ).toBe(true);
  });
});

describe("H-06 V4 trajectory hash integrity & HaloEditor synchronization", () => {
  it("keeps recorded trajectory hashes bit-identical before and after selection, ordering, captions, and editor sync", () => {
    const inputs = makeThreeAttemptInputs();
    const beforeHashes = Object.fromEntries(
      inputs.map((a) => [a.runId, computeTrajectoryHash(a.frames)]),
    );

    const editor = new HaloEditor({
      projectName: "H-06 동기화 시험",
      planet: "mars",
      verdict: FEASIBLE_VERDICT,
      attempts: inputs.map((i) => buildRecordedAttemptFromJ06Report(i)),
      selectedAttemptRunIds: ["run-ok-3"],
      currentPlatform: SAMPLE_PLATFORM_TAG,
    });

    const selector = HaloFailedAttemptSelector.fromEditor(editor, {
      failureReportsByRunId: {
        "run-fail-prop": makePropellantReport("run-fail-prop"),
        "run-fail-overturn": makeOverturnReport("run-fail-overturn"),
        "run-ok-3": makeMetReport("run-ok-3"),
      },
      currentPlatform: SAMPLE_PLATFORM_TAG,
    });

    expect(selector.getSelectedRunIds()).toEqual(["run-ok-3"]);

    // Include failed attempts alongside success, reorder, sync back to HaloEditor, and generate captions
    selector.selectFailuresAlongsideSuccess({ ordering: "chronological_failure_time" });
    const synced = selector.applyToEditor(editor);
    expect(synced.trajectoryAudit.valid).toBe(true);
    expect(editor.getState().selectedAttemptRunIds).toEqual([
      "run-fail-prop",
      "run-fail-overturn",
      "run-ok-3",
    ]);

    const track = selector.generateCaptionTrack({ projectName: "H-06 동기화 시험", planet: "mars" });
    expect(track.trajectoryAudit.valid).toBe(true);

    // Every single recorded attempt's trajectory hash is unchanged after all edits
    for (const input of inputs) {
      const afterHash = computeTrajectoryHash(input.frames);
      expect(afterHash).toBe(beforeHashes[input.runId]);
      expect(selector.getBaselineTrajectoryHash(input.runId)).toBe(beforeHashes[input.runId]);
    }
  });

  it("detects mutated trajectory frames and blocks plan/caption/editor sync with TRAJECTORY_HASH_MISMATCH", () => {
    const framesFail = makeTrajectory("run-fail-tamper");
    const expectedEvidence: TrajectoryEvidence = {
      hash: computeTrajectoryHash(framesFail),
      platform: SAMPLE_PLATFORM_TAG,
    };

    const selector = new HaloFailedAttemptSelector({
      attempts: [
        {
          runId: "run-fail-tamper",
          label: "변조 시험 실패",
          failureReport: makeOverturnReport("run-fail-tamper"),
          frames: framesFail,
          expectedEvidence,
        },
      ],
      verdict: FEASIBLE_VERDICT,
      currentPlatform: SAMPLE_PLATFORM_TAG,
    });

    expect(selector.verifyTrajectories().valid).toBe(true);

    // Mutate one recorded frame pose in-place (simulating an illegal V4 trajectory edit)
    framesFail[2]!.poses[0]!.position.x += 0.5;

    const auditAfter = selector.verifyTrajectories();
    expect(auditAfter.valid).toBe(false);
    expect(auditAfter.mismatchedRunIds).toEqual(["run-fail-tamper"]);
    expect(auditAfter.notice).toBe(HALO_FAILED_ATTEMPT_COPY.hashMismatchTitle);

    const plan = selector.buildPlan();
    expect(plan.audit.valid).toBe(false);
    expect(plan.audit.v4TrajectoryValid).toBe(false);

    expect(() => selector.buildPlan({ throwOnHashMismatch: true })).toThrow(HaloFailedAttemptError);
    expect(() => selector.generateCaptionTrack()).toThrow(HaloFailedAttemptError);
  });

  it("audits manually tampered plans that drop mandatory honesty labels or inject forbidden phrases", () => {
    const selector = new HaloFailedAttemptSelector({
      attempts: makeThreeAttemptInputs(),
      verdict: { kind: "none" },
    });
    const basePlan = selector.selectSuccessOnly();

    // Tamper: strip "표본 중 하나" and inject forbidden phrase "현실과 동일"
    const tamperedScene = {
      ...basePlan.sceneCaptions[0]!,
      lines: [
        {
          id: "tampered",
          segmentId: "attempt" as const,
          role: "sample_label" as const,
          text: "현실과 동일",
          editable: false,
          locked: true,
        },
      ],
    };
    const tamperedAudit = auditFailedAttemptPlan({
      ...basePlan,
      sceneCaptions: [tamperedScene],
      endCardSummary: null,
    });

    expect(tamperedAudit.valid).toBe(false);
    expect(tamperedAudit.forbiddenPhraseMatches).toContain("현실과 동일");
    expect(tamperedAudit.allSuccessScenesHaveSampleOfMany).toBe(false);
    expect(tamperedAudit.endCardPresentWhenFailuresOmitted).toBe(false);
    expect(tamperedAudit.noVerdictLabelPreserved).toBe(false);

    // Direct helper check for buildAttemptSceneCaptions on invalidated verdict
    const invalidScene = buildAttemptSceneCaptions({
      attempt: selector.listRecordedAttempts()[0]!,
      verdict: { kind: "invalid" },
    });
    expect(
      invalidScene.lines.some((l) => l.text === HALO_HONESTY_COPY.invalidVerdict && l.locked),
    ).toBe(true);
  });
});

describe("H-06 V5 literal hygiene", () => {
  it("contains zero hardcoded planet gravity or liquid density literals in src/halo/failed-attempt.ts", () => {
    const source = readFileSync(join(STUDIO_DIR, "src/halo/failed-attempt.ts"), "utf-8");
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
        expect(Math.abs(value - g)).toBeGreaterThan(0.05);
      }
      for (const d of densities) {
        expect(Math.abs(value - d)).toBeGreaterThan(5);
      }
    }
  });
});
