import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Assumption, BodyPose, Frame, PlatformTag, Quaternion } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import {
  assumptionsFromSchema,
  assumptionsFromVerdictCardRows,
  auditHaloCaptionTrack,
  clampCaptionLineText,
  DEFAULT_HALO_CAPTION_TEXT_BOUNDS,
  formatCaptionBadgeLabel,
  formatSrtTimestamp,
  formatVttTimestamp,
  HALO_CAPTION_BOUNDS_LIMITS,
  HALO_CAPTION_FORBIDDEN_PHRASES,
  HALO_CAPTION_HONESTY_LABELS,
  HALO_CAPTION_SCHEMA_VERSION,
  HALO_FAILURE_CAUSE_LABELS,
  HALO_SEGMENT_IDS,
  HaloCaptionGenerator,
  MandatoryCaptionError,
  resolveCaptionTextBounds,
  selectKeyAssumptions,
  serializeCaptionsToSrt,
  serializeCaptionsToVtt,
  validateVerdictForCaptions,
  verdictContextFromCardViewModel,
  type HaloAssumptionCandidate,
  type HaloKeyAssumption,
  type HaloRecordedAttempt,
  type HaloVerdictContext,
} from "../src/halo/captions.ts";
import { HaloEditor } from "../src/halo/editor/index.ts";
import type { Sha256Digest } from "../src/skins/hash.ts";
import { buildVerdictCardViewModel, type VerdictCardInput } from "../src/verdict/card.ts";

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
      position: { x: t * 1.4, y: 0, z: 0.4 + Math.max(0, Math.sin(t)) * 0.15 },
      orientation: quatFromZ(t * 0.2),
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
      failureTimeS: 2.4,
      frames: makeTrajectory("run-fail-1"),
    },
    {
      runId: "run-fail-2",
      label: "시도 2",
      outcome: "failure",
      failureCause: "overturn",
      failureTimeS: 3.1,
      frames: makeTrajectory("run-fail-2"),
    },
    {
      runId: "run-ok-3",
      label: "시도 3",
      outcome: "success",
      frames: makeTrajectory("run-ok-3"),
    },
  ];
}

// Canonical gallery example data from design-system.md §10 (no invented physics constants).
const GALLERY_ASSUMPTIONS: readonly HaloKeyAssumption[] = [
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
];

const FEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.152,
  ciLow: 0.123,
  ciHigh: 0.186,
  sampleCount: 500,
  keyAssumptions: GALLERY_ASSUMPTIONS,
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
    artifact_hash: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  },
  runtime: { python: "3.12.7", numpy: "2.1.3" },
  core_build: { commit: "71118be" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.002,
    substeps_per_tick: 10,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

describe("H-02b HaloCaptionGenerator — verdict presence/absence & V1 honesty labels", () => {
  it("automatically embeds p_success, 95% CI, sample count, key assumptions, L3 notice, and locks them (FEASIBLE_FOUND)", () => {
    const gen = new HaloCaptionGenerator();
    const attempts = makeAttempts();
    const track = gen.generate({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts,
      verdict: FEASIBLE_VERDICT,
    });

    expect(track.schemaVersion).toBe(HALO_CAPTION_SCHEMA_VERSION);
    expect(track.evidenceLevel).toBe("L2");
    expect(track.audit.valid).toBe(true);
    expect(track.audit.hasVerdict).toBe(true);
    expect(track.audit.mandatoryLinesLocked).toBe(true);
    expect(track.audit.hasProbabilityAndCiWhenFeasible).toBe(true);
    expect(track.audit.hasKeyAssumptionsWhenVerdictPresent).toBe(true);
    expect(track.audit.hasSampleOfManyOnSuccess).toBe(true);
    expect(track.audit.hasL3Notice).toBe(true);
    expect(track.audit.v4TrajectoryValid).toBe(true);
    expect(track.audit.forbiddenPhraseMatches).toHaveLength(0);

    // Fixed 4-segment order preserved
    expect(track.segments.map((s) => s.segmentId)).toEqual([...HALO_SEGMENT_IDS]);

    // Verdict reveal includes p_success + CI + n + badge, sensitivity, key assumptions with V5 badges, and L3 notice
    const reveal = track.segments.find((s) => s.segmentId === "verdict_reveal")!;
    const revealTexts = reveal.lines.map((l) => l.text);
    expect(revealTexts.some((t) => t.includes("FEASIBLE_FOUND"))).toBe(true);
    expect(
      revealTexts.some(
        (t) =>
          t.includes("p_success 15.2% [12.3, 18.6] n = 500") && t.includes("[시뮬]"),
      ),
    ).toBe(true);
    expect(
      revealTexts.some(
        (t) =>
          t.includes("노즐당 추력: 8 kN") && t.includes("[카탈로그 밖 · 사용자 선언]"),
      ),
    ).toBe(true);
    expect(
      revealTexts.some((t) => t.includes("추력 잡음: 없음") && t.includes("[기본값]")),
    ).toBe(true);
    expect(revealTexts.some((t) => t.includes(HALO_CAPTION_HONESTY_LABELS.l3Empty))).toBe(true);

    // Every verdict_reveal line is locked & non-disableable
    for (const line of reveal.lines) {
      expect(line.locked).toBe(true);
      expect(line.disableable).toBe(false);
      expect(line.editable).toBe(false);
      expect(line.lockReason).toBe(HALO_CAPTION_HONESTY_LABELS.captionLockedReason);
      expect(() => gen.assertCanDisableCaption(track, line.id)).toThrow(MandatoryCaptionError);
    }

    // Attempt segment emits one cue per selected attempt: failure causes + "표본 중 하나" on success
    const attemptGroup = track.segments.find((s) => s.segmentId === "attempt")!;
    expect(attemptGroup.cues).toHaveLength(3);
    expect(attemptGroup.cues[0]!.text).toContain(HALO_FAILURE_CAUSE_LABELS.propellant_depleted);
    expect(attemptGroup.cues[0]!.text).toContain("2.4 s");
    expect(attemptGroup.cues[1]!.text).toContain(HALO_FAILURE_CAUSE_LABELS.overturn);
    expect(attemptGroup.cues[1]!.text).toContain("3.1 s");
    expect(attemptGroup.cues[2]!.text).toContain(HALO_CAPTION_HONESTY_LABELS.sampleOfMany);

    // End card carries attempt count E1 and L3 notice, never repeats p_success percentage
    const endCard = track.segments.find((s) => s.segmentId === "end_card")!;
    expect(track.endCardSummary?.variant).toBe("E1");
    expect(endCard.lines.some((l) => l.text.includes("기록된 시도 성공 1 / 전체 3"))).toBe(true);
    expect(endCard.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.l3Empty))).toBe(true);
    expect(endCard.lines.every((l) => !l.text.includes("15.2%"))).toBe(true);
  });

  it('embeds "판정 없음: 1회 실행" and "표본 중 하나" with zero fabricated probabilities when verdict is absent', () => {
    const gen = new HaloCaptionGenerator();
    const attempts = makeAttempts();
    const track = gen.generate({
      projectName: "점프대 시험 1",
      planet: "earth",
      attempts,
      selectedAttemptRunIds: ["run-ok-3"],
      verdict: { kind: "none" },
    });

    expect(track.evidenceLevel).toBe("L1");
    expect(track.audit.valid).toBe(true);
    expect(track.audit.hasVerdict).toBe(false);
    expect(track.audit.hasNoVerdictNoticeWhenAbsent).toBe(true);
    expect(track.audit.hasSampleOfManyOnSuccess).toBe(true);
    expect(track.audit.hasL3Notice).toBe(true);

    // "판정 없음: 1회 실행" appears in question, attempt, verdict_reveal, and end_card
    for (const seg of track.segments) {
      expect(
        seg.lines.some((l) => l.text.includes(HALO_CAPTION_HONESTY_LABELS.noVerdict)),
      ).toBe(true);
    }

    // Success attempt scene explicitly shows "표본 중 하나" AND "판정 없음: 1회 실행"
    const attemptCue = track.segments.find((s) => s.segmentId === "attempt")!.cues[0]!;
    expect(attemptCue.text).toContain(HALO_CAPTION_HONESTY_LABELS.sampleOfMany);
    expect(attemptCue.text).toContain(HALO_CAPTION_HONESTY_LABELS.noVerdict);

    // Zero probability numbers, 0%, or verdict codes anywhere in captions
    const allCaptionText = track.cues.map((c) => c.text).join("\n");
    expect(allCaptionText).not.toContain("%");
    expect(allCaptionText).not.toContain("p_success");
    expect(allCaptionText).not.toContain("FEASIBLE_FOUND");

    // End card carries E3 attempt summary showing omitted failures
    expect(track.endCardSummary?.variant).toBe("E3");
    expect(track.endCardSummary?.hasOmittedFailures).toBe(true);

    // Cannot disable no-verdict caption
    const revealNoVerdict = track.segments
      .find((s) => s.segmentId === "verdict_reveal")!
      .lines.find((l) => l.role === "no_verdict")!;
    expect(() => gen.assertCanDisableCaption(track, revealNoVerdict.id)).toThrow(
      MandatoryCaptionError,
    );
  });

  it("handles all four asymmetric verdicts and invalidated verdicts per design-system §5.1", () => {
    const gen = new HaloCaptionGenerator();
    const attempts = [makeAttempts()[2]!];

    const cases: readonly { readonly verdict: HaloVerdictContext; readonly expectedFragment: string }[] = [
      {
        verdict: {
          kind: "valid",
          code: "INFEASIBLE_NECESSARY_CONDITION",
          violatedCondition: "추력 대 중량비 < 1",
          marginText: "-0.42",
          probabilityReason: "필요조건에서 막혀 몬테카를로를 돌리지 않았습니다",
          sensitivityReason: "필요조건에서 막혀 몬테카를로를 돌리지 않았습니다",
          keyAssumptions: GALLERY_ASSUMPTIONS,
        },
        expectedFragment: "어긴 필요조건: 추력 대 중량비 < 1",
      },
      {
        verdict: {
          kind: "valid",
          code: "NOT_FOUND_IN_BUDGET",
          budgetSummary: "후보 400 / 400 건",
          probabilityReason: "예산 안에서 성공 사례를 찾지 못했습니다",
          sensitivityReason: "예산 안에서 성공 사례를 찾지 못했습니다",
          keyAssumptions: GALLERY_ASSUMPTIONS,
        },
        expectedFragment: "약한 증거",
      },
      {
        verdict: {
          kind: "valid",
          code: "OUT_OF_MODEL",
          phenomenon: "공기역학 와류 박리",
          probabilityReason: "이 모델이 다루지 않는 현상입니다",
          sensitivityReason: "이 모델이 다루지 않는 현상입니다",
          keyAssumptions: GALLERY_ASSUMPTIONS,
        },
        expectedFragment: HALO_CAPTION_HONESTY_LABELS.outOfModel,
      },
    ];

    for (const tc of cases) {
      const track = gen.generate({ attempts, verdict: tc.verdict });
      expect(track.audit.valid).toBe(true);
      const reveal = track.segments.find((s) => s.segmentId === "verdict_reveal")!;
      const revealText = reveal.lines.map((l) => l.text).join("\n");
      expect(revealText).toContain(tc.expectedFragment);
      expect(revealText).toContain(HALO_CAPTION_HONESTY_LABELS.probabilityNotComputed);
      expect(revealText).toContain(HALO_CAPTION_HONESTY_LABELS.sensitivityNotComputed);
      expect(revealText).toContain("노즐당 추력: 8 kN");
      expect(revealText).toContain(HALO_CAPTION_HONESTY_LABELS.l3Empty);
      if (tc.verdict.kind === "valid" && tc.verdict.code === "OUT_OF_MODEL") {
        expect(track.evidenceLevel).toBe("none");
      } else {
        expect(track.evidenceLevel).toBe("L2");
      }
    }

    // Invalidated verdict shows "무효: 다시 판정해야 합니다" and never displays stale percentages
    const invalidTrack = gen.generate({
      attempts,
      verdict: { kind: "invalid", previousCode: "FEASIBLE_FOUND", reason: "행성 변경" },
    });
    expect(invalidTrack.evidenceLevel).toBe("none");
    expect(invalidTrack.audit.valid).toBe(true);
    const invalidRevealText = invalidTrack.segments
      .find((s) => s.segmentId === "verdict_reveal")!
      .lines.map((l) => l.text)
      .join("\n");
    expect(invalidRevealText).toContain(HALO_CAPTION_HONESTY_LABELS.invalidVerdict);
    expect(invalidRevealText).not.toContain("%");
  });

  it("rejects FEASIBLE_FOUND with sampleCount < 2 (V1: 1회 실행은 판정이 아닙니다)", () => {
    const gen = new HaloCaptionGenerator();
    expect(() =>
      gen.generate({
        verdict: {
          ...FEASIBLE_VERDICT,
          sampleCount: 1,
        } as HaloVerdictContext,
      }),
    ).toThrow(/sampleCount >= 2/);

    expect(() =>
      validateVerdictForCaptions({
        kind: "valid",
        code: "FEASIBLE_FOUND",
        pSuccess: 0.5,
        ciLow: 0.6,
        ciHigh: 0.4,
        sampleCount: 100,
        keyAssumptions: [],
      }),
    ).toThrow(/Invalid FEASIBLE_FOUND/);
  });

  it("propagates stale offline notice on verdict captions without altering recorded trajectories", () => {
    const gen = new HaloCaptionGenerator();
    const track = gen.generate({
      attempts: makeAttempts(),
      verdict: {
        ...FEASIBLE_VERDICT,
        stale: true,
        computedAt: "2026-12-09T11:00:00Z",
      },
    });
    const reveal = track.segments.find((s) => s.segmentId === "verdict_reveal")!;
    const probLine = reveal.lines.find((l) => l.role === "verdict_probability")!;
    expect(probLine.stale).toBe(true);
    expect(probLine.text).toContain("오래됨 · 마지막 계산 시각");
  });
});

describe("H-02b key assumption selection & J-04a / schema adapters", () => {
  it("prioritizes sensitivity-ranked, out-of-catalog, declared, and low-confidence assumptions within bounds", () => {
    const candidates: readonly HaloAssumptionCandidate[] = [
      { id: "cited_mass", label: "부품 질량", valueText: "12", unit: "kg", badge: "cite", confidence: "high" },
      { id: "default_friction", label: "지면 마찰", valueText: "0.6", badge: "default", confidence: "med" },
      {
        id: "nozzle_thrust",
        label: "노즐당 추력",
        valueText: "8",
        unit: "kN",
        badge: "declared",
        modifier: "카탈로그 밖",
        outOfCatalog: true,
        confidence: "low",
      },
      {
        id: "thrust_noise",
        label: "추력 잡음",
        valueText: "±10%",
        badge: "estimate",
        confidence: "low",
      },
      { id: "sim_cg", label: "무게중심 높이", valueText: "0.45", unit: "m", badge: "sim", confidence: "high" },
    ];

    const selected = selectKeyAssumptions(candidates, {
      maxCount: 3,
      sensitivityRankedKeys: ["thrust_noise", "nozzle_thrust"],
    });

    expect(selected).toHaveLength(3);
    expect(selected[0]!.id).toBe("thrust_noise");
    expect(selected[1]!.id).toBe("nozzle_thrust");
    expect(selected[2]!.id).toBe("default_friction");
  });

  it("converts schema Assumption[] and J-04a VerdictCardViewModel cleanly into HaloVerdictContext", () => {
    const schemaAssumptions: Assumption[] = [
      {
        key: "nozzle_thrust",
        label: "노즐당 추력",
        value: {
          value: 8000,
          unit: "N",
          badge: "declared",
          source: { ref: "사용자 선언", locator: null, url: null, license: null, declared_by: "u1", declared_at: null },
        },
        confidence: "low",
        editable: true,
      },
      {
        key: "ground_friction",
        label: "지면 마찰계수",
        value: {
          value: 0.65,
          unit: "1",
          badge: "default",
          source: { ref: "기본값", locator: null, url: null, license: null, declared_by: null, declared_at: null },
        },
        confidence: "med",
        editable: true,
      },
    ];
    const fromSchema = assumptionsFromSchema(schemaAssumptions);
    expect(fromSchema).toHaveLength(2);
    expect(fromSchema[0]!.unit).toBe("N");
    expect(fromSchema[1]!.unit).toBeUndefined();

    const cardInput: VerdictCardInput = {
      phase: "verdict",
      status: "FEASIBLE_FOUND",
      planet: "mars",
      nSamples: 500,
      nMet: 76,
      nFailed: 424,
      pSuccess: 0.152,
      ciLow: 0.123,
      ciHigh: 0.186,
      platform: SAMPLE_PLATFORM_TAG,
      sensitivity: [
        {
          key: "thrust_noise",
          label: "노즐별 추력 잡음",
          perturbationText: "±10%",
          pSuccess: 0.008,
          ciLow: 0.003,
          ciHigh: 0.02,
          nSamples: 500,
          flipsVerdict: true,
          badge: "sim",
        },
      ],
      assumptions: [
        {
          key: "nozzle_thrust",
          label: "노즐당 추력",
          valueText: "8",
          unit: "kN",
          badge: "declared",
          badgeModifier: "카탈로그 밖",
          distributionText: "고정",
          confidence: "low",
        },
        {
          key: "thrust_noise",
          label: "추력 잡음",
          valueText: "없음",
          unit: "",
          badge: "default",
          distributionText: "고정",
          confidence: "med",
        },
      ],
    };

    const vm = buildVerdictCardViewModel(cardInput);
    const fromRows = assumptionsFromVerdictCardRows(vm.assumptions);
    expect(fromRows[0]!.outOfCatalog).toBe(true);

    const ctx = verdictContextFromCardViewModel(vm);
    expect(ctx.kind).toBe("valid");
    if (ctx.kind === "valid" && ctx.code === "FEASIBLE_FOUND") {
      expect(ctx.sampleCount).toBe(500);
      expect(ctx.pSuccess).toBeCloseTo(0.152, 6);
      expect(ctx.keyAssumptions.map((a) => a.id)).toEqual(["thrust_noise", "nozzle_thrust"]);
      expect(ctx.sensitivityTop).toContain("노즐별 추력 잡음");
    }

    // L1 preview card NEVER produces a valid verdict context
    const l1Vm = buildVerdictCardViewModel({
      phase: "l1_preview",
      planet: "earth",
      l1Preview: {
        runId: "run-preview-1",
        simTimeS: 3.2,
        planet: "earth",
      },
    });
    expect(verdictContextFromCardViewModel(l1Vm)).toEqual({ kind: "none" });
  });

  it("includes FL-04b water exclusions when hasWaterBodies is true", () => {
    const gen = new HaloCaptionGenerator();
    const dryTrack = gen.generate({ verdict: FEASIBLE_VERDICT, hasWaterBodies: false });
    const wetTrack = gen.generate({ verdict: FEASIBLE_VERDICT, hasWaterBodies: true });
    expect(wetTrack.unseenExclusions.length).toBeGreaterThan(dryTrack.unseenExclusions.length);
    expect(wetTrack.unseenExclusions.some((e) => e.category === "fluid")).toBe(true);
    expect(dryTrack.unseenExclusions.some((e) => e.category === "gravity")).toBe(true);
  });
});

describe("H-02b text bounds, SRT/WebVTT serialization, and HaloEditor integration", () => {
  it("clamps caption line/cue text deterministically while preserving mandatory V1 lines", () => {
    const longText = "매우 긴 사용자 질문 문구입니다 ".repeat(15);
    const clamped = clampCaptionLineText(longText, 36);
    expect(clamped.truncated).toBe(true);
    expect(Array.from(clamped.text).length).toBeLessThanOrEqual(36);
    expect(clamped.text.endsWith("…")).toBe(true);

    const bounds = resolveCaptionTextBounds({
      maxLineChars: 10, // clamped to floor 24
      maxCueChars: 20, // clamped to floor 64
      maxLinesPerCue: 1, // clamped to floor 2
      maxKeyAssumptions: 99, // clamped to ceiling 6
    });
    expect(bounds.maxLineChars).toBe(HALO_CAPTION_BOUNDS_LIMITS.minLineCharsFloor);
    expect(bounds.maxCueChars).toBe(HALO_CAPTION_BOUNDS_LIMITS.minCueCharsFloor);
    expect(bounds.maxLinesPerCue).toBe(HALO_CAPTION_BOUNDS_LIMITS.minLinesPerCueFloor);
    expect(bounds.maxKeyAssumptions).toBe(HALO_CAPTION_BOUNDS_LIMITS.maxKeyAssumptionsCeiling);

    const gen = new HaloCaptionGenerator({
      textBounds: { maxLineChars: 42, maxCueChars: 260, maxLinesPerCue: 8 },
    });
    const track = gen.generate({
      questionText: longText,
      attempts: makeAttempts(),
      verdict: FEASIBLE_VERDICT,
    });
    expect(track.textBounds.maxLineChars).toBe(42);
    expect(track.audit.boundsSatisfied).toBe(true);
    for (const cue of track.cues) {
      expect(Array.from(cue.text).length).toBeLessThanOrEqual(260);
      for (const line of cue.lines) {
        expect(Array.from(line.text).length).toBeLessThanOrEqual(42);
      }
    }
    expect(formatCaptionBadgeLabel("declared", "카탈로그 밖")).toBe("카탈로그 밖 · 사용자 선언");
    expect(formatCaptionBadgeLabel("sim")).toBe("시뮬");
  });

  it("produces deterministic SRT and WebVTT tracks and matches playhead cue lookup", () => {
    const gen = new HaloCaptionGenerator();
    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts: makeAttempts(),
      verdict: FEASIBLE_VERDICT,
    });

    const trackA = gen.generateFromEditor(editor);
    const trackB = gen.generateFromEditor(editor);
    expect(trackA.contentHash).toBe(trackB.contentHash);
    expect(trackA.totalDurationS).toBe(editor.getTotalDurationS());

    const srt = serializeCaptionsToSrt(trackA);
    const vtt = serializeCaptionsToVtt(trackA);
    expect(gen.toSrt(trackA)).toBe(srt);
    expect(gen.toVtt(trackA)).toBe(vtt);

    expect(formatSrtTimestamp(65.25)).toBe("00:01:05,250");
    expect(formatVttTimestamp(65.25)).toBe("00:01:05.250");
    expect(srt).toContain("00:00:00,000 --> 00:00:05,000");
    expect(vtt.startsWith("WEBVTT\n\n")).toBe(true);
    expect(vtt).toContain("p_success 15.2% [12.3, 18.6] n = 500");

    expect(gen.getCueAtTime(trackA, 1.0)?.segmentId).toBe("question");
    expect(gen.getCueAtTime(trackA, 6.0)?.segmentId).toBe("attempt");
    expect(gen.getCueAtTime(trackA, 18.0)?.segmentId).toBe("verdict_reveal");
    expect(gen.getCueAtTime(trackA, 25.0)?.segmentId).toBe("end_card");
  });

  it("detects forbidden V1 marketing phrases in editable question copy via auditHaloCaptionTrack", () => {
    const gen = new HaloCaptionGenerator();
    const track = gen.generate({
      questionText: "이 설계는 현실과 동일하게 보장됩니다",
      attempts: makeAttempts(),
      verdict: FEASIBLE_VERDICT,
    });
    expect(track.audit.valid).toBe(false);
    expect(track.audit.forbiddenPhraseMatches).toContain("현실과 동일");
    expect(track.audit.forbiddenPhraseMatches).toContain("보장");
    expect(HALO_CAPTION_FORBIDDEN_PHRASES).toContain("현실과 동일");

    // Re-running audit explicitly gives identical result
    const reAudit = auditHaloCaptionTrack(track);
    expect(reAudit).toEqual(track.audit);
  });
});

describe("H-02b V4 read-only trajectory integrity & source hygiene", () => {
  it("keeps recorded trajectories byte-for-byte unchanged and flags baseline hash tampering", () => {
    const attempts = makeAttempts();
    const beforeHashes = attempts.map((a) => computeTrajectoryHash(a.frames));
    const gen = new HaloCaptionGenerator();

    const track = gen.generate({
      attempts,
      verdict: FEASIBLE_VERDICT,
      currentPlatform: SAMPLE_PLATFORM_TAG,
    });
    const afterHashes = attempts.map((a) => computeTrajectoryHash(a.frames));

    expect(afterHashes).toEqual(beforeHashes);
    expect(track.trajectoryAudit.valid).toBe(true);
    expect(track.trajectoryAudit.mismatchedRunIds).toHaveLength(0);
    expect(track.trajectoryAudit.notice).toBe(HALO_CAPTION_HONESTY_LABELS.trajectoryHashMatch);

    // Supply a mismatched baseline hash (simulating external trajectory tampering) -> V4 failure
    const tamperedHash: Sha256Digest = `sha256:${"0".repeat(64)}`;
    const tampered = gen.generate({
      attempts,
      verdict: FEASIBLE_VERDICT,
      baselineTrajectoryHashes: {
        "run-ok-3": tamperedHash,
      },
    });
    expect(tampered.trajectoryAudit.valid).toBe(false);
    expect(tampered.trajectoryAudit.mismatchedRunIds).toEqual(["run-ok-3"]);
    expect(tampered.audit.v4TrajectoryValid).toBe(false);
    expect(tampered.audit.valid).toBe(false);
  });

  it("contains zero hardcoded planet gravity or liquid density literals in src/halo/captions.ts", () => {
    const source = readFileSync(join(STUDIO_DIR, "src/halo/captions.ts"), "utf-8");
    const bodies = ["earth", "mars", "moon"].map((name) =>
      JSON.parse(readFileSync(join(REPO_ROOT, `data/bodies/${name}.json`), "utf-8")),
    );
    const liquids = ["freshwater", "seawater"].map((name) =>
      JSON.parse(readFileSync(join(REPO_ROOT, `data/liquids/${name}.json`), "utf-8")),
    );

    const gravities: number[] = bodies.map((b) => b.gravity.value);
    const densities: number[] = liquids.map((l) => l.density.value);

    // Strip comments and string literals before scanning bare numeric tokens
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

    // Default text bounds sanity check
    expect(DEFAULT_HALO_CAPTION_TEXT_BOUNDS.maxLineChars).toBeGreaterThanOrEqual(
      HALO_CAPTION_BOUNDS_LIMITS.minLineCharsFloor,
    );
  });
});
