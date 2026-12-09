import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Project } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  computeMedian,
  createUnverifiedUsabilityStudyTemplate,
  formatUsabilityStudyMarkdown,
  runStudioUsabilitySmokeHarness,
  summarizeUsabilityStudy,
  USABILITY_GO_MIN_SUCCESS_COUNT,
  USABILITY_ISSUE_ID,
  USABILITY_ISSUE_NUMBER,
  USABILITY_JOURNEY_STEP_IDS,
  USABILITY_JOURNEY_STEPS,
  USABILITY_NOT_DEMAND_VALIDATION_STATEMENT_KO,
  USABILITY_PROTOCOL_PROVENANCE,
  USABILITY_PROTOCOL_SCHEMA_VERSION,
  USABILITY_REQUIRED_PARTICIPANTS,
  USABILITY_SESSION_TIMEBOX_MINUTES,
  USABILITY_SESSION_TIMEBOX_S,
  USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO,
  USABILITY_UNVERIFIED_TAG,
  validateUsabilityStudyRecord,
  type UsabilityParticipantSession,
  type UsabilityStepObservation,
  type UsabilityStudyRecord,
} from "../src/verification/usability-test.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const RUNBOOK_PATH = resolve(REPO_ROOT, "docs/process/usability-test-v03.md");
const STARTER_FOUR_WHEEL_CAR_PATH = resolve(REPO_ROOT, "data/starters/four-wheel-car.json");

function loadStarterFourWheelCarProject(): Project {
  const raw = JSON.parse(readFileSync(STARTER_FOUR_WHEEL_CAR_PATH, "utf8")) as {
    project: Project;
  };
  return raw.project;
}

function buildAllStepObservations(
  overrides: Partial<Record<(typeof USABILITY_JOURNEY_STEP_IDS)[number], Partial<UsabilityStepObservation>>> = {},
): UsabilityStepObservation[] {
  let offset = 60;
  return USABILITY_JOURNEY_STEP_IDS.map((stepId) => {
    const base: UsabilityStepObservation = {
      stepId,
      outcome: "completed",
      durationS: 120,
      completedAtOffsetS: offset,
      intervention: "none",
      notesKo: `${stepId} 단계 완료`,
    };
    offset += 120;
    return { ...base, ...(overrides[stepId] ?? {}) };
  });
}

function buildHumanSession(
  participantId: string,
  overrides: Partial<UsabilityParticipantSession> = {},
): UsabilityParticipantSession {
  return {
    participantId,
    isNonDeveloper: true,
    isFirstTimeUser: true,
    backgroundCategory: "non_developer_designer",
    backgroundSummaryKo: "산업 디자이너 (코딩 경험 없음)",
    sessionDateIso: "2026-12-10T05:00:00Z",
    moderator: "founder",
    starterProjectId: "four-wheel-car",
    targetPlanet: "earth",
    totalSessionDurationS: 1680,
    builtRollingVehicle: true,
    timeToFirstRollS: 840,
    withinTimebox: true,
    distinguishedPreviewFromVerdict: true,
    steps: buildAllStepObservations(),
    recordingArtifactRef: `recordings/${participantId}-session.mp4`,
    summaryNotesKo: "30분 안에 4륜차 재질을 변경하고 실행하여 굴러가는 것을 확인함.",
    ...overrides,
  };
}

function buildThreeSessionVerifiedStudy(): UsabilityStudyRecord {
  const sessions: UsabilityParticipantSession[] = [
    buildHumanSession("P1", {
      backgroundCategory: "non_developer_designer",
      backgroundSummaryKo: "제품 디자이너",
      timeToFirstRollS: 720,
      withinTimebox: true,
    }),
    buildHumanSession("P2", {
      backgroundCategory: "non_developer_student",
      backgroundSummaryKo: "인문계 대학생",
      timeToFirstRollS: 1140,
      withinTimebox: true,
    }),
    buildHumanSession("P3", {
      backgroundCategory: "non_developer_business_ops",
      backgroundSummaryKo: "운영 매니저",
      totalSessionDurationS: 1800,
      builtRollingVehicle: false,
      timeToFirstRollS: null,
      withinTimebox: false,
      distinguishedPreviewFromVerdict: null,
      steps: buildAllStepObservations({
        preview_run: {
          outcome: "blocked",
          durationS: 600,
          completedAtOffsetS: null,
          intervention: "moderator_rescue",
          notesKo: "실행 버튼 위치를 찾지 못해 시간 초과",
        },
        verdict_review: {
          outcome: "not_attempted",
          durationS: null,
          completedAtOffsetS: null,
          intervention: "none",
          notesKo: "시간 부족으로 미진행",
        },
        halo_export: {
          outcome: "not_attempted",
          durationS: null,
          completedAtOffsetS: null,
          intervention: "none",
          notesKo: "시간 부족으로 미진행",
        },
      }),
    }),
  ];

  return {
    schemaVersion: USABILITY_PROTOCOL_SCHEMA_VERSION,
    issueId: USABILITY_ISSUE_ID,
    issueNumber: USABILITY_ISSUE_NUMBER,
    studyId: "v03-s1-2026-12-10",
    gitCommitSha: "577bcaf",
    status: "verified",
    requiredParticipantCount: USABILITY_REQUIRED_PARTICIPANTS,
    goMinSuccessCount: USABILITY_GO_MIN_SUCCESS_COUNT,
    sessionTimeboxMinutes: USABILITY_SESSION_TIMEBOX_MINUTES,
    humanSessionsRecorded: 3,
    honestyBannerKo: "비개발자 3명 실사용 세션 완료 (3/3명 기록, 2/3명 30분 내 굴림 성공).",
    notDemandValidationNoteKo: USABILITY_NOT_DEMAND_VALIDATION_STATEMENT_KO,
    sessions,
    frictionItems: [
      {
        id: "F-01",
        participantId: "P3",
        stepId: "preview_run",
        severity: "P0",
        blocksTaskCompletion: true,
        occurredAtOffsetS: 1100,
        summaryKo: "상단바 '실행하기' 버튼과 모드 전환 탭을 혼동함",
        observedBehaviorKo: "인스펙터 안에서 실행 버튼을 찾다가 10분 소모",
        participantQuoteKo: "어디를 눌러야 차가 움직이나요?",
        linkedIssueNumber: 901,
        linkedPrNumber: null,
      },
      {
        id: "F-02",
        participantId: "P2",
        stepId: "inspect_part",
        severity: "P1",
        blocksTaskCompletion: false,
        occurredAtOffsetS: 420,
        summaryKo: "값 배지 '시뮬'과 '인용'의 차이를 툴팁 열기 전까지 이해하지 못함",
        observedBehaviorKo: "배지를 클릭해 출처 팝오버를 본 뒤에야 이해함",
        participantQuoteKo: null,
        linkedIssueNumber: 902,
        linkedPrNumber: null,
      },
    ],
    automatedSmokeBaseline: null,
    goDecisionNoteKo: "비개발자 3명 중 2명이 30분 안에 굴러가는 것을 제작하여 S1 Go 기준(2/3) 충족.",
  };
}

describe("V-03 usability protocol, anti-fabrication guards, and Markdown formatter", () => {
  it("produces an honest initial unverified template with [확인 필요], 0 human sessions, and non-demand-validation notice", () => {
    const template = createUnverifiedUsabilityStudyTemplate({
      studyId: "v03-s1-pending",
      gitCommitSha: "577bcaf",
    });

    expect(template.schemaVersion).toBe(USABILITY_PROTOCOL_SCHEMA_VERSION);
    expect(template.issueId).toBe("V-03");
    expect(template.issueNumber).toBe(235);
    expect(template.status).toBe("unverified");
    expect(template.humanSessionsRecorded).toBe(0);
    expect(template.sessions).toEqual([]);
    expect(template.honestyBannerKo).toContain(USABILITY_UNVERIFIED_TAG);
    expect(template.goDecisionNoteKo).toContain(USABILITY_UNVERIFIED_TAG);
    expect(template.notDemandValidationNoteKo).toContain("수요 검증");
    expect(USABILITY_PROTOCOL_PROVENANCE.badge).toBe("default");

    const validation = validateUsabilityStudyRecord(template);
    expect(validation.valid).toBe(true);
    expect(validation.issues).toEqual([]);
    expect(validation.summary.humanSessionsRecorded).toBe(0);
    expect(validation.summary.remainingParticipantsNeeded).toBe(3);
    expect(validation.summary.medianTimeToFirstRollS).toBeNull();
    expect(validation.summary.meanTimeToFirstRollS).toBeNull();
    expect(validation.summary.goGatePass).toBe(false);
    expect(validation.summary.isVerified).toBe(false);
    expect(validation.summary.statusTag).toContain(USABILITY_UNVERIFIED_TAG);
  });

  it("blocks claiming verified status or dropping [확인 필요] when fewer than 3 real human sessions are recorded", () => {
    const fakeVerifiedZero = {
      ...createUnverifiedUsabilityStudyTemplate({ studyId: "v03-fake-zero" }),
      status: "verified" as const,
      honestyBannerKo: "모든 사용성 테스트 완료",
      goDecisionNoteKo: "S1 Go 통과",
    };

    const resZero = validateUsabilityStudyRecord(fakeVerifiedZero);
    expect(resZero.valid).toBe(false);
    expect(resZero.issues.map((i) => i.code)).toContain("insufficient_human_sessions");
    expect(resZero.issues.map((i) => i.code)).toContain("unverified_tag_missing");
    expect(resZero.summary.goGatePass).toBe(false);

    // 2 sessions still < 3 required participants
    const twoSessionsStudy: UsabilityStudyRecord = {
      ...createUnverifiedUsabilityStudyTemplate({ studyId: "v03-two-only" }),
      status: "verified",
      humanSessionsRecorded: 2,
      honestyBannerKo: "2명 완료",
      goDecisionNoteKo: "통과",
      sessions: [buildHumanSession("P1"), buildHumanSession("P2")],
    };
    const resTwo = validateUsabilityStudyRecord(twoSessionsStudy);
    expect(resTwo.valid).toBe(false);
    expect(resTwo.issues.map((i) => i.code)).toContain("insufficient_human_sessions");
    expect(resTwo.summary.remainingParticipantsNeeded).toBe(1);
    expect(resTwo.summary.goGatePass).toBe(false);
  });

  it("rejects mismatched humanSessionsRecorded, developer sessions, unlinked P0 frictions, and missing demand disclaimer", () => {
    const base = buildThreeSessionVerifiedStudy();

    // 1. Mismatched humanSessionsRecorded count
    const badCount = validateUsabilityStudyRecord({ ...base, humanSessionsRecorded: 1 });
    expect(badCount.valid).toBe(false);
    expect(badCount.issues.map((i) => i.code)).toContain("human_session_count_mismatch");

    // 2. Developer masquerading as non-developer
    const devSession = validateUsabilityStudyRecord({
      ...base,
      sessions: [
        buildHumanSession("P1", { isNonDeveloper: false }),
        base.sessions[1]!,
        base.sessions[2]!,
      ],
    });
    expect(devSession.valid).toBe(false);
    expect(devSession.issues.map((i) => i.code)).toContain("invalid_non_developer_flag");

    // 3. Unlinked P0 friction (must link GitHub issue for V-04)
    const unlinkedP0 = validateUsabilityStudyRecord({
      ...base,
      frictionItems: [
        {
          ...base.frictionItems[0]!,
          linkedIssueNumber: null,
        },
      ],
    });
    expect(unlinkedP0.valid).toBe(false);
    expect(unlinkedP0.issues.map((i) => i.code)).toContain("p0_issue_unlinked");

    // 4. Missing non-demand-validation disclaimer
    const noDisclaimer = validateUsabilityStudyRecord({
      ...base,
      notDemandValidationNoteKo: "사용성 결과 기록",
    });
    expect(noDisclaimer.valid).toBe(false);
    expect(noDisclaimer.issues.map((i) => i.code)).toContain("demand_disclaimer_missing");

    // 5. Fabricated timing mismatch (builtRollingVehicle=false with non-null timeToFirstRollS)
    const badTiming = validateUsabilityStudyRecord({
      ...base,
      sessions: [
        base.sessions[0]!,
        base.sessions[1]!,
        buildHumanSession("P3", {
          builtRollingVehicle: false,
          timeToFirstRollS: 450,
          withinTimebox: false,
        }),
      ],
    });
    expect(badTiming.valid).toBe(false);
    expect(badTiming.issues.map((i) => i.code)).toContain("fabricated_metric_mismatch");
  });

  it("validates a complete 3-participant study and computes exact summary timings & Go gate", () => {
    const study = buildThreeSessionVerifiedStudy();
    const result = validateUsabilityStudyRecord(study);

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.summary.humanSessionsRecorded).toBe(3);
    expect(result.summary.remainingParticipantsNeeded).toBe(0);
    expect(result.summary.rollingSuccessCount).toBe(2);
    expect(result.summary.rollingSuccessWithinTimeboxCount).toBe(2);
    expect(result.summary.medianTimeToFirstRollS).toBe(930);
    expect(result.summary.meanTimeToFirstRollS).toBe(930);
    expect(result.summary.p0FrictionCount).toBe(1);
    expect(result.summary.unlinkedP0FrictionCount).toBe(0);
    expect(result.summary.isVerified).toBe(true);
    expect(result.summary.goGatePass).toBe(true);

    expect(computeMedian([])).toBeNull();
    expect(computeMedian([300, 900, 600])).toBe(600);
    expect(computeMedian([300, 900])).toBe(600);
    expect(USABILITY_SESSION_TIMEBOX_S).toBe(1800);
  });

  it("marks S1 Go gate false if 3 participants completed but fewer than 2 rolled within 30 minutes", () => {
    const base = buildThreeSessionVerifiedStudy();
    const lowSuccessStudy: UsabilityStudyRecord = {
      ...base,
      sessions: [
        base.sessions[0]!,
        buildHumanSession("P2", {
          builtRollingVehicle: false,
          timeToFirstRollS: null,
          withinTimebox: false,
        }),
        base.sessions[2]!,
      ],
    };
    const summary = summarizeUsabilityStudy(lowSuccessStudy);
    expect(summary.isVerified).toBe(true);
    expect(summary.rollingSuccessWithinTimeboxCount).toBe(1);
    expect(summary.goGatePass).toBe(false);
    expect(summary.statusTag).toContain("미달");
  });

  it("formats Markdown report honestly for both 0-session unverified and 3-session verified records", () => {
    const unverified = createUnverifiedUsabilityStudyTemplate({
      studyId: "v03-s1-initial",
      gitCommitSha: "577bcaf",
    });
    const unverifiedMd = formatUsabilityStudyMarkdown(unverified);
    expect(unverifiedMd).toContain("# S1 비개발자 3명 사용성 점검 결과 (V-03)");
    expect(unverifiedMd).toContain(USABILITY_UNVERIFIED_TAG);
    expect(unverifiedMd).toContain(USABILITY_NOT_DEMAND_VALIDATION_STATEMENT_KO);
    expect(unverifiedMd).toContain(USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO);
    expect(unverifiedMd).toContain("0 / 3명");
    expect(unverifiedMd).toContain("P1 ([확인 필요])");
    expect(unverifiedMd).toContain("P3 ([확인 필요])");

    const verified = buildThreeSessionVerifiedStudy();
    const verifiedMd = formatUsabilityStudyMarkdown(verified);
    expect(verifiedMd).toContain("3 / 3명");
    expect(verifiedMd).toContain("2 / 3명");
    expect(verifiedMd).toContain("930 s (15분 30초)");
    expect(verifiedMd).toContain("#901");
    expect(verifiedMd).toContain("P1");
    expect(verifiedMd).toContain("P2");
    expect(verifiedMd).toContain("P3");
    expect(verifiedMd).toContain(USABILITY_NOT_DEMAND_VALIDATION_STATEMENT_KO);
  });

  it("keeps runbook docs/process/usability-test-v03.md aligned with all 7 journey step IDs and honesty notices", () => {
    const runbook = readFileSync(RUNBOOK_PATH, "utf8");
    expect(runbook).toContain("#235");
    expect(runbook).toContain(USABILITY_UNVERIFIED_TAG);
    expect(runbook).toContain("수요 검증");
    expect(runbook).toContain("docs/research/usability-s1.md");
    expect(runbook).toContain("humanSessionsRecorded: 0");
    for (const step of USABILITY_JOURNEY_STEPS) {
      expect(runbook).toContain(step.id);
    }
  });
});

describe("V-03 automated Studio end-to-end UX smoke harness", () => {
  it("runs starter open → inspect → edit → precheck → run → verdict → Halo on real four-wheel-car starter without counting as human sessions", async () => {
    const starterProject = loadStarterFourWheelCarProject();
    const smoke = await runStudioUsabilitySmokeHarness({
      project: starterProject,
      starterId: "four-wheel-car",
      projectName: "4륜차 사용성 스모크",
    });

    expect(smoke.schemaVersion).toBe(USABILITY_PROTOCOL_SCHEMA_VERSION);
    expect(smoke.executionKind).toBe("automated-ux-smoke");
    expect(smoke.countsTowardHumanSessions).toBe(0);
    expect(smoke.honestyNoteKo).toBe(USABILITY_SMOKE_IS_NOT_HUMAN_STATEMENT_KO);
    expect(smoke.starterId).toBe("four-wheel-car");
    expect(smoke.planet).toBe("earth");
    expect(smoke.allStepsPassed).toBe(true);
    expect(smoke.steps.map((s) => s.stepId)).toEqual([...USABILITY_JOURNEY_STEP_IDS]);
    for (const step of smoke.steps) {
      expect(step.passed).toBe(true);
      expect(step.durationMs).toBeGreaterThanOrEqual(0);
    }

    // Verify real observable stage metrics
    expect(smoke.metrics.initialInstanceCount).toBeGreaterThanOrEqual(5);
    expect(smoke.metrics.inspectedMassKg).toBeGreaterThan(0);
    expect(smoke.metrics.editedMaterialTo).not.toBe(smoke.metrics.editedMaterialFrom);
    expect(smoke.metrics.precheckBlockingCount).toBe(0);
    expect(smoke.metrics.previewFrameCount).toBeGreaterThanOrEqual(10);
    expect(smoke.metrics.previewChassisDisplacementM).toBeGreaterThan(0.5);
    expect(smoke.metrics.previewDriftMaxM).toBe(0);
    expect(smoke.metrics.verdictStatus).toBe("FEASIBLE_FOUND");
    expect(smoke.metrics.verdictAuditViolations).toBe(0);
    expect(smoke.metrics.haloMp4ByteLength).toBeGreaterThan(256);
    expect(smoke.metrics.haloFrameCount).toBeGreaterThan(0);
    expect(smoke.metrics.haloTrajectoryHashMatch).toBe(true);
    expect(smoke.metrics.haloCaptionAuditValid).toBe(true);

    // Attaching smoke baseline to an unverified study MUST keep humanSessionsRecorded === 0 and status === "unverified"
    const studyWithSmoke = createUnverifiedUsabilityStudyTemplate({
      studyId: "v03-s1-smoke-attached",
      gitCommitSha: "577bcaf",
      automatedSmokeBaseline: smoke,
    });
    const validation = validateUsabilityStudyRecord(studyWithSmoke);
    expect(validation.valid).toBe(true);
    expect(validation.summary.humanSessionsRecorded).toBe(0);
    expect(validation.summary.automatedSmokePassed).toBe(true);
    expect(validation.summary.isVerified).toBe(false);
    expect(validation.summary.goGatePass).toBe(false);

    // Reject tampering with countsTowardHumanSessions on smoke baseline
    const tamperedSmoke = validateUsabilityStudyRecord({
      ...studyWithSmoke,
      automatedSmokeBaseline: {
        ...smoke,
        countsTowardHumanSessions: 3,
      },
    });
    expect(tamperedSmoke.valid).toBe(false);
    expect(tamperedSmoke.issues.map((i) => i.code)).toContain("smoke_counted_as_human");

    // Rendered Markdown includes smoke table while keeping human sessions explicitly [확인 필요]
    const md = formatUsabilityStudyMarkdown(studyWithSmoke);
    expect(md).toContain("자동화 스튜디오 UX 스모크 기준선");
    expect(md).toContain("사람 세션 반영 건수: `0`");
    expect(md).toContain("halo_export");
    expect(md).toContain(USABILITY_UNVERIFIED_TAG);
  });
});
