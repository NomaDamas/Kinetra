import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { BodyPose, Frame, PlatformTag, Quaternion } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import { HaloCaptionGenerator, HALO_CAPTION_HONESTY_LABELS } from "../src/halo/captions.ts";
import {
  BUILTIN_PRESET_IDS,
  DEFAULT_SEGMENT_DURATIONS_S,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HaloEditor,
  type HaloRecordedAttempt,
  type HaloVerdictContext,
} from "../src/halo/editor/index.ts";
import {
  auditHaloIntentDraft,
  buildHaloIntentDraft,
  detectForbiddenIntentPhrases,
  inferConditionKindsFromText,
  inferNarrativeModeFromText,
  INTENT_INTERVIEW_FORBIDDEN_PHRASES,
  INTENT_INTERVIEW_HONESTY_COPY,
  INTENT_INTERVIEW_NARRATIVE_MODES,
  INTENT_INTERVIEW_QUESTION_IDS,
  INTENT_INTERVIEW_QUESTIONS,
  INTENT_INTERVIEW_SCHEMA_VERSION,
  INTENT_INTERVIEW_TEXT_LIMITS,
  INTENT_NARRATIVE_MODE_LABELS,
  IntentInterview,
  IntentInterviewError,
  makeIntentProvenance,
  sanitizeDeclaredIntentText,
} from "../src/halo/intent-interview.ts";
import type { Sha256Digest } from "../src/skins/hash.ts";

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

const INFEASIBLE_VERDICT: HaloVerdictContext = {
  kind: "valid",
  code: "INFEASIBLE_NECESSARY_CONDITION",
  violatedCondition: "추력 대 중량비 < 1",
  marginText: "-0.42",
  probabilityReason: "필요조건에서 막혀 몬테카를로를 돌리지 않았습니다",
  sensitivityReason: "필요조건에서 막혀 몬테카를로를 돌리지 않았습니다",
  keyAssumptions: [
    {
      id: "nozzle_thrust",
      label: "노즐당 추력",
      valueText: "4",
      unit: "kN",
      badge: "declared",
    },
  ],
};

const SAMPLE_PLATFORM_TAG: PlatformTag = {
  os: { kind: "linux", kernel_release: "6.8.0" },
  cpu: { architecture: "x86_64", model: "test-cpu" },
  image_digest: null,
  engine: {
    name: "mujoco",
    version: "3.3.0",
    distribution: "wheel",
    artifact_hash: "sha256:cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc",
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

describe("H-05 IntentInterview — optional skippable 2–3 question flow", () => {
  it("defines 2 required + 1 optional skippable questions (3 total) and starts idle by default", () => {
    expect(INTENT_INTERVIEW_QUESTIONS).toHaveLength(3);
    expect(INTENT_INTERVIEW_QUESTION_IDS).toEqual([
      "showcase_focus",
      "success_criteria",
      "narrative_emphasis",
    ]);
    expect(INTENT_INTERVIEW_QUESTIONS[0]!.required).toBe(true);
    expect(INTENT_INTERVIEW_QUESTIONS[1]!.required).toBe(true);
    expect(INTENT_INTERVIEW_QUESTIONS[2]!.required).toBe(false);
    for (const q of INTENT_INTERVIEW_QUESTIONS) {
      expect(q.skippable).toBe(true);
    }

    const interview = new IntentInterview({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts: makeAttempts(),
      verdict: FEASIBLE_VERDICT,
    });

    expect(interview.getState().schemaVersion).toBe(INTENT_INTERVIEW_SCHEMA_VERSION);
    expect(interview.getState().status).toBe("idle");
    expect(interview.getCurrentQuestion()).toBeNull();
    expect(interview.getProgress().canSkip).toBe(true);
    expect(interview.getProgress().requiredTotal).toBe(2);
  });

  it("completes full 3-question flow, tags answers declared and draft estimate, requires confirmation, and applies to HaloEditor", () => {
    const attempts = makeAttempts();
    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts,
      verdict: FEASIBLE_VERDICT,
      currentPlatform: SAMPLE_PLATFORM_TAG,
    });
    const interview = IntentInterview.fromEditor(editor, {
      currentPlatform: SAMPLE_PLATFORM_TAG,
      declaredBy: "founder",
      declaredAt: "2026-12-09T12:00:00Z",
    });

    interview.start();
    expect(interview.getState().status).toBe("in_progress");
    expect(interview.getCurrentQuestion()?.id).toBe("showcase_focus");

    interview.answerCurrent("화성 중력에서 점프대를 넘어 목표 상자에 도달할 수 있을까?");
    expect(interview.getCurrentQuestion()?.id).toBe("success_criteria");
    expect(interview.getProgress().answeredCount).toBe(1);

    interview.answerCurrent({
      text: "파단 없이 목표 상자에 도달하고 안전하게 착지",
      conditionKinds: ["reach", "no_break"],
    });
    expect(interview.getCurrentQuestion()?.id).toBe("narrative_emphasis");
    expect(interview.getProgress().canFinishNow).toBe(true);

    const afterThird = interview.answerCurrent({
      text: "실패 시도 뒤에 성공 시도를 이어서 보여 주기",
      narrativeMode: "failure_then_success",
    });

    expect(afterThird.status).toBe("draft_ready");
    expect(afterThird.draft).not.toBeNull();

    const draft = afterThird.draft!;
    expect(draft.answeredQuestionIds).toEqual([
      "showcase_focus",
      "success_criteria",
      "narrative_emphasis",
    ]);
    expect(draft.skippedQuestionIds).toEqual([]);
    expect(draft.interpretationBadge).toBe("estimate");
    expect(draft.interpretationNotice).toBe(INTENT_INTERVIEW_HONESTY_COPY.estimateDraftNotice);
    expect(draft.requiresConfirmation).toBe(true);
    expect(draft.confirmed).toBe(false);

    // Question card is V5 declared and NEVER overrides verdict
    expect(draft.questionCard.provenance.badge).toBe("declared");
    expect(draft.questionCard.provenance.source.declared_by).toBe("founder");
    expect(draft.questionCard.overridesVerdict).toBe(false);
    expect(draft.questionCard.honestyNotice).toBe(
      INTENT_INTERVIEW_HONESTY_COPY.declaredHypothesisNotice,
    );
    expect(draft.questionCard.conditionKinds).toContain("reach");
    expect(draft.questionCard.conditionKinds).toContain("no_break");
    expect(draft.questionCard.conditionKinds).toContain("landing");
    expect(draft.questionCard.questionText).toContain("화성 중력에서 점프대를 넘어");

    // Fixed 4 segments preserved with estimate provenance
    expect(Object.keys(draft.segments)).toEqual([...HALO_SEGMENT_IDS]);
    for (const segId of HALO_SEGMENT_IDS) {
      expect(draft.segments[segId].provenance.badge).toBe("estimate");
    }
    expect(draft.narrativeMode).toBe("failure_then_success");
    expect(draft.recommendedAttemptRunIds).toEqual(["run-fail-1", "run-fail-2", "run-ok-3"]);
    expect(draft.audit.valid).toBe(true);
    expect(draft.audit.v1HonestyOk).toBe(true);
    expect(draft.audit.v4TrajectoryValid).toBe(true);

    // Unconfirmed draft cannot be auto-applied (G-03c confirmation gate)
    expect(() => interview.applyToEditor(editor)).toThrow(IntentInterviewError);
    expect(() => interview.applyToEditor(editor)).toThrow(/confirmDraft/);

    // Explicit confirmation unlocks apply
    const confirmedDraft = interview.confirmDraft({
      confirmedBy: "founder",
      confirmedAt: "2026-12-09T12:01:00Z",
    });
    expect(confirmedDraft.confirmed).toBe(true);
    expect(confirmedDraft.requiresConfirmation).toBe(false);
    expect(interview.getState().status).toBe("confirmed");

    const applyResult = interview.applyToEditor(editor);
    expect(applyResult.applied).toBe(true);
    expect(applyResult.verdictUnchanged).toBe(true);
    expect(applyResult.appliedFields).toEqual([
      "questionCard",
      "segmentDurations",
      "cameraPresets",
      "attemptSelection",
    ]);
    expect(applyResult.trajectoryAuditBefore.valid).toBe(true);
    expect(applyResult.trajectoryAuditAfter.valid).toBe(true);
    expect(interview.getState().status).toBe("applied");

    // Editor received declared question card and segment suggestions
    const editorState = editor.getState();
    expect(editorState.questionText).toBe(confirmedDraft.questionCard.questionText);
    expect(editorState.questionProvenance.badge).toBe("declared");
    expect(editorState.segments.attempt.durationS).toBe(confirmedDraft.segments.attempt.durationS);

    // Single-step undo cleanly restores prior editor composition without touching trajectories
    const reverted = interview.undoFromEditor(editor, applyResult.undoToken);
    expect(reverted.questionText).toBe(applyResult.undoToken.previousQuestionText);
    expect(reverted.segments.attempt.durationS).toBe(DEFAULT_SEGMENT_DURATIONS_S.attempt);
    expect(reverted.trajectoryAudit.valid).toBe(true);
    expect(interview.getState().status).toBe("confirmed");
  });

  it("supports 2-question flow by skipping optional 3rd question or finishing early", () => {
    const attempts = makeAttempts();

    // Path A: skipQuestion on 3rd question
    const interviewA = new IntentInterview({
      projectName: "점프대 시험 1",
      planet: "moon",
      attempts,
      verdict: FEASIBLE_VERDICT,
      autoStart: true,
    });
    interviewA.answerCurrent("달에서 1회전 플립을 할 수 있을까?");
    interviewA.answerCurrent("360도 회전각 달성 후 파단 없음");
    const afterSkip3 = interviewA.skipQuestion("narrative_emphasis");

    expect(afterSkip3.status).toBe("draft_ready");
    expect(afterSkip3.draft?.answeredQuestionIds).toEqual([
      "showcase_focus",
      "success_criteria",
    ]);
    expect(afterSkip3.draft?.skippedQuestionIds).toEqual(["narrative_emphasis"]);
    expect(afterSkip3.draft?.questionCard.conditionKinds).toContain("rotation");
    expect(afterSkip3.draft?.questionCard.conditionKinds).toContain("no_break");
    expect(afterSkip3.draft?.questionCard.provenance.badge).toBe("declared");

    // Path B: finishAndBuildDraft after 2 questions
    const interviewB = new IntentInterview({
      projectName: "점프대 시험 1",
      planet: "moon",
      attempts,
      verdict: FEASIBLE_VERDICT,
      autoStart: true,
    });
    interviewB.answerCurrent("달에서 1회전 플립을 할 수 있을까?");
    interviewB.answerCurrent("360도 회전각 달성 후 파단 없음");
    const draftB = interviewB.finishAndBuildDraft();

    expect(draftB.draftHash).toBe(afterSkip3.draft!.draftHash);
    expect(interviewB.getState().status).toBe("draft_ready");
  });

  it("can be skipped before starting, mid-flow, or by skipping every question without blocking HaloEditor", () => {
    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "earth",
      attempts: makeAttempts(),
      verdict: FEASIBLE_VERDICT,
    });
    const hashBefore = editor.computeCompositionHash();

    // 1. Immediate skip from idle
    const immediate = IntentInterview.fromEditor(editor);
    const skippedState = immediate.skip("바로 편집기에서 구성할 예정");
    expect(skippedState.status).toBe("skipped");
    expect(skippedState.skipped).toBe(true);
    expect(skippedState.skipReason).toBe("바로 편집기에서 구성할 예정");
    expect(skippedState.draft).toBeNull();
    expect(editor.computeCompositionHash()).toBe(hashBefore);
    expect(editor.getExportLocks()).toHaveLength(0);

    // 2. Mid-flow skip after 1 answer
    const midFlow = IntentInterview.fromEditor(editor, { autoStart: true });
    midFlow.answerCurrent("지구에서 10 m 점프");
    const midSkipped = midFlow.skip();
    expect(midSkipped.status).toBe("skipped");
    expect(midSkipped.skipped).toBe(true);

    // 3. Skipping all 3 questions individually resolves cleanly to "skipped"
    const skipEach = IntentInterview.fromEditor(editor, { autoStart: true });
    skipEach.skipQuestion();
    skipEach.skipQuestion();
    const finalState = skipEach.skipQuestion();
    expect(finalState.status).toBe("skipped");
    expect(finalState.skipped).toBe(true);

    // 4. Can restart after skip or reject
    const restarted = immediate.start();
    expect(restarted.status).toBe("in_progress");
    expect(restarted.skipped).toBe(false);
  });

  it("supports rejecting a draft cleanly and selective field application (G-03c style)", () => {
    const attempts = makeAttempts();
    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts,
      verdict: FEASIBLE_VERDICT,
    });
    const hashBefore = editor.computeCompositionHash();

    const interview = IntentInterview.fromEditor(editor, { autoStart: true });
    interview.answerCurrent("추진제 고갈 원인을 비교해 보고 싶다");
    interview.answerCurrent("시간 한도 5초 이내 도달");
    interview.answerCurrent({
      text: "시도 비교",
      narrativeMode: "comparison",
    });

    // Reject discards draft with zero editor mutation
    const rejected = interview.rejectDraft("직접 편집 선호");
    expect(rejected.status).toBe("rejected");
    expect(rejected.draft).toBeNull();
    expect(editor.computeCompositionHash()).toBe(hashBefore);

    // Restart, confirm, and apply ONLY the question card (leaving durations/cameras/attempts intact)
    interview.start();
    interview.answerCurrent("추진제 고갈 원인을 비교해 보고 싶다");
    interview.answerCurrent("시간 한도 5초 이내 도달");
    interview.answerCurrent({ text: "시도 비교", narrativeMode: "comparison" });
    interview.confirmDraft();

    const result = interview.applyToEditor(editor, {
      applyQuestionCard: true,
      applySegmentDurations: false,
      applyCameraPresets: false,
      applyAttemptSelection: false,
    });
    expect(result.appliedFields).toEqual(["questionCard"]);
    expect(editor.getState().questionText).toContain("추진제 고갈 원인");
    expect(editor.getState().segments.attempt.durationS).toBe(DEFAULT_SEGMENT_DURATIONS_S.attempt);
    expect(editor.getState().segments.attempt.cameraPresetId).toBe(BUILTIN_PRESET_IDS.follow);
  });
});

describe("H-05 V1 honesty guard — declared hypothesis NEVER overrides verdict or locked captions", () => {
  it("preserves INFEASIBLE, FEASIBLE, none, and invalid verdicts untouched when user claims success", () => {
    const verdictCases: readonly HaloVerdictContext[] = [
      INFEASIBLE_VERDICT,
      FEASIBLE_VERDICT,
      { kind: "none" },
      { kind: "invalid", previousCode: "FEASIBLE_FOUND", reason: "행성 변경" },
    ];

    const captionGen = new HaloCaptionGenerator();

    for (const verdict of verdictCases) {
      const editor = new HaloEditor({
        projectName: "점프대 시험 1",
        planet: "mars",
        attempts: makeAttempts(),
        verdict,
      });

      const verdictBefore = JSON.stringify(editor.getEffectiveVerdict());
      const interview = IntentInterview.fromEditor(editor, { autoStart: true });
      interview.answerCurrent("내 설계는 목표 구간에 도달할 수 있을지 시험한다");
      interview.answerCurrent("목표 상자 도달 및 안전한 착지");
      interview.skipQuestion("narrative_emphasis");

      const draft = interview.confirmDraft();
      expect(draft.questionCard.provenance.badge).toBe("declared");
      expect(draft.questionCard.overridesVerdict).toBe(false);
      expect(JSON.stringify(draft.verdictSnapshot)).toBe(verdictBefore);

      const applied = interview.applyToEditor(editor);
      expect(applied.verdictUnchanged).toBe(true);
      expect(JSON.stringify(editor.getEffectiveVerdict())).toBe(verdictBefore);

      // Generated H-02b caption track remains 100% V1-compliant and locked
      const track = captionGen.generateFromEditor(editor);
      expect(track.audit.valid).toBe(true);
      expect(track.audit.mandatoryLinesLocked).toBe(true);
      expect(track.audit.hasL3Notice).toBe(true);

      const questionSeg = track.segments.find((s) => s.segmentId === "question")!;
      expect(questionSeg.lines[0]!.badge).toBe("declared");
      expect(questionSeg.lines[0]!.text).toBe(draft.questionCard.questionText);

      if (verdict.kind === "none") {
        expect(track.audit.hasNoVerdictNoticeWhenAbsent).toBe(true);
        expect(track.cues.map((c) => c.text).join("\n")).toContain(
          HALO_CAPTION_HONESTY_LABELS.noVerdict,
        );
      } else if (verdict.kind === "valid" && verdict.code === "INFEASIBLE_NECESSARY_CONDITION") {
        const revealText = track.segments
          .find((s) => s.segmentId === "verdict_reveal")!
          .lines.map((l) => l.text)
          .join("\n");
        expect(revealText).toContain("INFEASIBLE_NECESSARY_CONDITION");
        expect(revealText).toContain(verdict.violatedCondition);
      }
    }
  });

  it("blocks confirmation on V1 forbidden phrases (including preview verdict terms when verdict is none) and allows clean edit recovery", () => {
    const interview = new IntentInterview({
      projectName: "점프대 시험 1",
      planet: "earth",
      attempts: makeAttempts(),
      verdict: FEASIBLE_VERDICT,
      autoStart: true,
    });

    interview.answerCurrent("이 설계는 현실과 동일하게 성공을 보장한다");
    interview.answerCurrent("목표 지점 도달");
    interview.skipQuestion("narrative_emphasis");

    const draft = interview.getState().draft!;
    expect(draft.audit.valid).toBe(false);
    expect(draft.audit.v1HonestyOk).toBe(false);
    expect(draft.audit.forbiddenPhraseMatches).toContain("현실과 동일");
    expect(draft.audit.forbiddenPhraseMatches).toContain("보장");

    expect(() => interview.confirmDraft()).toThrow(IntentInterviewError);
    try {
      interview.confirmDraft();
    } catch (err) {
      expect(err).toBeInstanceOf(IntentInterviewError);
      expect((err as IntentInterviewError).code).toBe("FORBIDDEN_PHRASE");
    }

    // Re-answering the violating question with honest phrasing clears the V1 block
    interview.answer("showcase_focus", "점프대 발사 뒤 목표 상자 도달 가능성 시험");
    const fixedDraft = interview.confirmDraft();
    expect(fixedDraft.audit.valid).toBe(true);
    expect(fixedDraft.audit.forbiddenPhraseMatches).toHaveLength(0);
    expect(fixedDraft.confirmed).toBe(true);

    // Editing question card copy to forbidden text also invalidates confirmation and blocks
    const editedBad = interview.editDraftQuestionText("검증됨: 무조건 달성");
    expect(editedBad.confirmed).toBe(false);
    expect(editedBad.audit.forbiddenPhraseMatches).toContain("검증됨");
    expect(() => interview.confirmDraft()).toThrow(IntentInterviewError);

    // Clean question card edit restores valid state
    const editedClean = interview.editDraftQuestionText("화성 점프대 목표 구간 도달 가능성");
    expect(editedClean.audit.valid).toBe(true);
    expect(interview.confirmDraft().confirmed).toBe(true);

    // Context-aware V1 guard: preview-only (verdict: none) rejects verdict words like "통과" or "p_success"
    const noVerdictInterview = new IntentInterview({
      projectName: "점프대 시험 1",
      planet: "earth",
      attempts: makeAttempts(),
      verdict: { kind: "none" },
      autoStart: true,
    });
    noVerdictInterview.answerCurrent("이 설계는 p_success 통과 여부 시험");
    noVerdictInterview.answerCurrent("목표 상자 도달");
    noVerdictInterview.skipQuestion("narrative_emphasis");
    expect(noVerdictInterview.getState().draft!.audit.forbiddenPhraseMatches).toContain("p_success");
    expect(noVerdictInterview.getState().draft!.audit.forbiddenPhraseMatches).toContain("통과");
    expect(() => noVerdictInterview.confirmDraft()).toThrow(IntentInterviewError);
  });

  it("validates empty answers, unknown questions, and exposes pure helper functions cleanly", () => {
    const interview = new IntentInterview({ autoStart: true });

    expect(() => interview.answerCurrent(" ")).toThrow(IntentInterviewError);
    expect(() => interview.answerCurrent("a")).toThrow(IntentInterviewError);
    expect(() =>
      interview.answer("nonexistent" as unknown as "showcase_focus", "테스트"),
    ).toThrow(IntentInterviewError);

    expect(detectForbiddenIntentPhrases("현실과 동일 · 보장 · 성공 확인")).toEqual([
      "현실과 동일",
      "보장",
      "성공 확인",
    ]);
    expect(INTENT_INTERVIEW_FORBIDDEN_PHRASES.length).toBeGreaterThan(0);

    const longText = "가설 설명 ".repeat(80);
    const sanitized = sanitizeDeclaredIntentText(
      longText,
      INTENT_INTERVIEW_TEXT_LIMITS.maxAnswerChars,
    );
    expect(sanitized.truncated).toBe(true);
    expect(Array.from(sanitized.text).length).toBeLessThanOrEqual(
      INTENT_INTERVIEW_TEXT_LIMITS.maxAnswerChars,
    );

    expect(inferConditionKindsFromText("360도 회전 후 5초 이내 파단 없이 착지 및 도달")).toEqual([
      "reach",
      "rotation",
      "landing",
      "time_limit",
      "no_break",
    ]);

    const attempts = makeAttempts();
    expect(inferNarrativeModeFromText("실패 원인과 한계 중심", attempts)).toBe("honest_limit");
    expect(inferNarrativeModeFromText("핵심 시도 한 번 집중", attempts)).toBe("single_highlight");
    expect(inferNarrativeModeFromText("여러 시도 비교", attempts)).toBe("comparison");
    expect(inferNarrativeModeFromText("실패 뒤 성공 흐름", attempts)).toBe("failure_then_success");

    for (const mode of INTENT_INTERVIEW_NARRATIVE_MODES) {
      expect(INTENT_NARRATIVE_MODE_LABELS[mode].length).toBeGreaterThan(0);
    }

    const prov = makeIntentProvenance({
      badge: "declared",
      ref: "test",
      locator: "intent:test",
      declaredBy: "u1",
    });
    expect(prov.badge).toBe("declared");
    expect(prov.badgeLabel).toBe("사용자 선언");
    expect(prov.source.declared_by).toBe("u1");
  });
});

describe("H-05 V4 read-only physics separation, determinism, and source literal hygiene", () => {
  it("never mutates recorded trajectories and blocks confirmation/apply on trajectory hash tampering", () => {
    const attempts = makeAttempts();
    const hashesBefore = attempts.map((a) => computeTrajectoryHash(a.frames));

    const editor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts,
      verdict: FEASIBLE_VERDICT,
      currentPlatform: SAMPLE_PLATFORM_TAG,
    });

    const interview = IntentInterview.fromEditor(editor, {
      currentPlatform: SAMPLE_PLATFORM_TAG,
      autoStart: true,
    });
    interview.answerCurrent("화성 점프대 도달 가설");
    interview.answerCurrent("목표 구간 도달");
    interview.answerCurrent({ text: "한계 분석", narrativeMode: "honest_limit" });
    interview.confirmDraft();
    const applied = interview.applyToEditor(editor);

    const hashesAfter = attempts.map((a) => computeTrajectoryHash(a.frames));
    expect(hashesAfter).toEqual(hashesBefore);
    expect(applied.trajectoryAuditBefore.valid).toBe(true);
    expect(applied.trajectoryAuditAfter.valid).toBe(true);
    expect(applied.trajectoryAuditAfter.checkedAtHash).toBe(
      applied.trajectoryAuditBefore.checkedAtHash,
    );
    expect(applied.trajectoryAuditAfter.notice).toBe(
      INTENT_INTERVIEW_HONESTY_COPY.v4ReadonlyNotice,
    );

    // Tampered baseline hash fails draft audit and blocks confirmDraft
    const tamperedHash: Sha256Digest = `sha256:${"0".repeat(64)}`;
    const tampered = new IntentInterview({
      projectName: "점프대 시험 1",
      planet: "mars",
      attempts,
      verdict: FEASIBLE_VERDICT,
      baselineTrajectoryHashes: {
        "run-ok-3": tamperedHash,
      },
      autoStart: true,
    });
    tampered.answerCurrent("화성 점프대 도달 가설");
    tampered.answerCurrent("목표 구간 도달");
    tampered.skipQuestion("narrative_emphasis");

    const tamperedDraft = tampered.getState().draft!;
    expect(tamperedDraft.trajectoryAudit.valid).toBe(false);
    expect(tamperedDraft.trajectoryAudit.mismatchedRunIds).toEqual(["run-ok-3"]);
    expect(tamperedDraft.audit.v4TrajectoryValid).toBe(false);
    expect(tamperedDraft.audit.valid).toBe(false);
    expect(() => tampered.confirmDraft()).toThrow(IntentInterviewError);

    // Mid-session trajectory mutation on editor blocks applyToEditor
    const mutableAttempts = makeAttempts();
    const mutableEditor = new HaloEditor({
      projectName: "점프대 시험 1",
      planet: "earth",
      attempts: mutableAttempts,
      verdict: FEASIBLE_VERDICT,
    });
    const mutableInterview = IntentInterview.fromEditor(mutableEditor, { autoStart: true });
    mutableInterview.answerCurrent("도달 시험");
    mutableInterview.answerCurrent("파단 없음");
    mutableInterview.skipQuestion("narrative_emphasis");
    mutableInterview.confirmDraft();

    Object.assign(mutableAttempts[0]!.frames[0]!.poses[0]!.position, { x: 777.5 });
    expect(() => mutableInterview.applyToEditor(mutableEditor)).toThrow(IntentInterviewError);
    try {
      mutableInterview.applyToEditor(mutableEditor);
    } catch (err) {
      expect((err as IntentInterviewError).code).toBe("TRAJECTORY_HASH_MISMATCH");
    }
  });

  it("produces deterministic draft & snapshot hashes across identical runs and supports pure buildHaloIntentDraft", () => {
    const attempts = makeAttempts();
    const runFlow = (): { draftHash: Sha256Digest; interviewHash: Sha256Digest } => {
      const iv = new IntentInterview({
        projectName: "점프대 시험 1",
        planet: "mars",
        attempts,
        verdict: FEASIBLE_VERDICT,
        declaredBy: "founder",
        declaredAt: "2026-12-09T12:00:00Z",
        autoStart: true,
      });
      iv.answerCurrent("화성에서 점프대 넘기");
      iv.answerCurrent("파단 없이 착지");
      iv.skipQuestion("narrative_emphasis");
      return {
        draftHash: iv.getState().draft!.draftHash,
        interviewHash: iv.computeInterviewHash(),
      };
    };

    const a = runFlow();
    const b = runFlow();
    expect(a.draftHash).toBe(b.draftHash);
    expect(a.interviewHash).toBe(b.interviewHash);

    // Pure buildHaloIntentDraft with empty answers produces default fallback draft
    const defaultDraft = buildHaloIntentDraft({
      projectName: "점프대 시험 1",
      planet: "earth",
      answers: {},
      attempts,
      verdict: { kind: "none" },
    });
    expect(defaultDraft.interpretationBadge).toBe("default");
    expect(defaultDraft.questionCard.provenance.badge).toBe("default");
    expect(defaultDraft.questionCard.verdictStatusNotice).toBe(HALO_HONESTY_COPY.noVerdict);
    expect(auditHaloIntentDraft(defaultDraft)).toEqual(defaultDraft.audit);
  });

  it("contains zero hardcoded planet gravity or liquid density literals in src/halo/intent-interview.ts", () => {
    const source = readFileSync(join(STUDIO_DIR, "src/halo/intent-interview.ts"), "utf-8");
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
