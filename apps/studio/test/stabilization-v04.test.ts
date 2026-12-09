import { describe, expect, it } from "vitest";
import {
  createInitialV04Snapshot,
  evaluateChangeProposalAgainstFreeze,
  evaluateV04StabilizationGate,
  formatV04StabilizationMarkdown,
  FREEZE_ALLOWED_P0_SCOPES,
  REGRESSION_SUITE_IDS,
  V04_DEPENDENCY_ISSUES,
  V04_DONE_DEFINITION_IDS,
  V04_FREEZE_POLICY_STATEMENT_KO,
  V04_ISSUE_ID,
  V04_ISSUE_NUMBER,
  V04_PROTOCOL_PROVENANCE,
  V04_SCHEMA_VERSION,
  V04_UNVERIFIED_TAG,
  V04StabilizationGate,
  type RegressionSuiteResult,
  type StabilizationChangeProposal,
  type StabilizationDefectRecord,
  type UpstreamVerificationSourceStatus,
  type V04DoneDefinitionId,
} from "../src/verification/stabilization-v04.ts";

function allDoneDefinitionTrue(): Record<V04DoneDefinitionId, boolean> {
  return {
    dod_1_checkboxes_with_evidence: true,
    dod_2_tests_and_green_ci: true,
    dod_3_visual_or_repro_seed: true,
    dod_4_docs_match_code: true,
    dod_5_asset_dependency_ledger: true,
    dod_6_no_stubs_or_todos: true,
    dod_7_number_provenance_badge: true,
    dod_8_out_of_scope_new_issue: true,
  };
}

function greenRegressionSuites(): readonly RegressionSuiteResult[] {
  return [
    {
      suite: "core",
      status: "pass",
      command: "uv run pytest packages/core -q",
      passedTests: 420,
      failedTests: 0,
      skippedTests: 0,
      commitSha: "3d0575d",
      executedAtIso: "2026-12-09T12:00:00Z",
    },
    {
      suite: "engine",
      status: "pass",
      command: "uv run pytest packages/engine -q",
      passedTests: 615,
      failedTests: 0,
      skippedTests: 0,
      commitSha: "3d0575d",
      executedAtIso: "2026-12-09T12:02:00Z",
    },
    {
      suite: "studio",
      status: "pass",
      command: "pnpm --filter @kinetra/studio lint && pnpm --filter @kinetra/studio test && pnpm --filter @kinetra/studio build",
      passedTests: 1450,
      failedTests: 0,
      skippedTests: 0,
      commitSha: "3d0575d",
      executedAtIso: "2026-12-09T12:05:00Z",
    },
  ];
}

function verifiedUpstreamSources(): readonly UpstreamVerificationSourceStatus[] {
  return [
    {
      sourceId: "v03-usability",
      issueId: "V-03",
      issueNumber: 235,
      status: "verified",
      statusTag: "검증 완료 (비개발자 3명 중 3명 성공)",
      humanOrHardwareMeasured: true,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: "docs/research/usability-s1.md",
      honestyNoteKo: "비개발자 3명 실측 완료 (수요 검증 아님).",
    },
    {
      sourceId: "xr07a-assembly",
      issueId: "XR-07a",
      issueNumber: 223,
      status: "verified",
      statusTag: "검증 완료 (Quest 3 실기 4륜차 조립·음성 수정 1건)",
      humanOrHardwareMeasured: true,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: "docs/research/xr-headset-test.md",
      honestyNoteKo: "실기 Quest 3에서 4륜차 조립 및 음성 수정 1건 완료.",
    },
    {
      sourceId: "xr07b-p0-triage",
      issueId: "XR-07b",
      issueNumber: 224,
      status: "verified",
      statusTag: "검증 완료 (실기 P0 0건)",
      humanOrHardwareMeasured: true,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: "docs/research/xr-headset-test.md#p0-retest",
      honestyNoteKo: "실기에서 나온 P0 버그 수정 및 재시험 완료.",
    },
  ];
}

function buildValidP0Proposal(
  overrides?: Partial<StabilizationChangeProposal>,
): StabilizationChangeProposal {
  return {
    id: "prop-p0-snap",
    title: "Fix Halo export crash when separator schedule has empty stage",
    kind: "bugfix",
    severity: "P0",
    blockerScope: "halo-authoring",
    issueNumber: 750,
    prNumber: 751,
    labels: ["type:bug", "prio:P0", "stage:S1-studio"],
    touchesNewFeatureSurface: false,
    includesUnrequestedEnhancement: false,
    retestVerified: true,
    doneDefinitionSatisfied: allDoneDefinitionTrue(),
    ...overrides,
  };
}

function buildGateWithGreenRegressions(): V04StabilizationGate {
  const gate = new V04StabilizationGate({
    gateId: "v04-s1-stabilization-2026-12-09",
    evaluatedAtIso: "2026-12-09T13:00:00Z",
    commitSha: "3d0575d",
  });
  for (const suite of greenRegressionSuites()) {
    gate.recordRegressionResult(suite);
  }
  return gate;
}

describe("V-04 P0-only stabilization freeze policy", () => {
  it("accepts a genuine P0 blocker bugfix with dedicated issue, PR, and full 8-item DoD", () => {
    for (const scope of FREEZE_ALLOWED_P0_SCOPES) {
      const decision = evaluateChangeProposalAgainstFreeze(
        buildValidP0Proposal({ id: `p0-${scope}`, blockerScope: scope }),
      );
      expect(decision.allowedInV04).toBe(true);
      expect(decision.recommendedDisposition).toBe("accept-v04-p0-fix");
      expect(decision.rejectionCodes).toEqual([]);
      expect(decision.reasonsKo).toEqual([]);
    }
  });

  it("rejects non-P0 severity (P1/P2), feature creep, enhancements, refactors, and non-blocking scopes", () => {
    const p1Proposal = evaluateChangeProposalAgainstFreeze(
      buildValidP0Proposal({ id: "prop-p1", severity: "P1" }),
    );
    expect(p1Proposal.allowedInV04).toBe(false);
    expect(p1Proposal.recommendedDisposition).toBe("defer-to-s2-issue");
    expect(p1Proposal.rejectionCodes).toContain("NON_P0_SEVERITY");

    const featureProposal = evaluateChangeProposalAgainstFreeze(
      buildValidP0Proposal({
        id: "prop-feature",
        kind: "feature",
        labels: ["type:feature", "stage:S2-mission"],
        touchesNewFeatureSurface: true,
        includesUnrequestedEnhancement: true,
      }),
    );
    expect(featureProposal.allowedInV04).toBe(false);
    expect(featureProposal.recommendedDisposition).toBe("defer-to-s2-issue");
    expect(featureProposal.rejectionCodes).toEqual(
      expect.arrayContaining([
        "DISALLOWED_CHANGE_KIND",
        "FEATURE_CREEP_LABEL",
        "NEW_FEATURE_SURFACE",
        "UNREQUESTED_ENHANCEMENT",
      ]),
    );

    const cosmeticProposal = evaluateChangeProposalAgainstFreeze(
      buildValidP0Proposal({
        id: "prop-non-blocking",
        kind: "enhancement",
        blockerScope: "non-blocking",
      }),
    );
    expect(cosmeticProposal.allowedInV04).toBe(false);
    expect(cosmeticProposal.recommendedDisposition).toBe("defer-to-s2-issue");
    expect(cosmeticProposal.rejectionCodes).toEqual(
      expect.arrayContaining(["DISALLOWED_CHANGE_KIND", "NON_BLOCKING_SCOPE"]),
    );
  });

  it("rejects P0 bugfixes missing dedicated issue/PR link or incomplete 8-item DoD", () => {
    const missingLinks = evaluateChangeProposalAgainstFreeze(
      buildValidP0Proposal({
        id: "prop-no-links",
        issueNumber: null,
        prNumber: null,
        doneDefinitionSatisfied: {
          ...allDoneDefinitionTrue(),
          dod_6_no_stubs_or_todos: false,
        },
      }),
    );
    expect(missingLinks.allowedInV04).toBe(false);
    expect(missingLinks.recommendedDisposition).toBe("reject-until-evidence-complete");
    expect(missingLinks.rejectionCodes).toEqual([
      "MISSING_ISSUE_LINK",
      "MISSING_PR_LINK",
      "INCOMPLETE_DONE_DEFINITION",
    ]);
    expect(V04_DONE_DEFINITION_IDS).toHaveLength(8);
  });
});

describe("V04StabilizationGate end-to-end evaluation & honest [확인 필요] preservation", () => {
  it("initializes with honest [확인 필요] upstream placeholders and blocks until regressions run", () => {
    const initial = createInitialV04Snapshot({
      gateId: "v04-init",
      evaluatedAtIso: "2026-12-09T10:00:00Z",
    });

    expect(initial.schemaVersion).toBe(V04_SCHEMA_VERSION);
    expect(initial.provenance).toEqual(V04_PROTOCOL_PROVENANCE);
    expect(initial.upstreamSources).toHaveLength(3);
    for (const src of initial.upstreamSources) {
      expect(src.status).toBe("unverified");
      expect(src.humanOrHardwareMeasured).toBe(false);
      expect(src.statusTag).toContain(V04_UNVERIFIED_TAG);
    }

    const evaluation = evaluateV04StabilizationGate(initial);
    expect(evaluation.issueId).toBe(V04_ISSUE_ID);
    expect(evaluation.issueNumber).toBe(V04_ISSUE_NUMBER);
    expect(evaluation.verdict).toBe("blocked");
    expect(evaluation.readyForS1GoSignoff).toBe(false);
    expect(evaluation.softwareStabilizationGreen).toBe(false);
    expect(
      evaluation.findings.filter((f) => f.code === "REGRESSION_SUITE_NOT_PASSED"),
    ).toHaveLength(REGRESSION_SUITE_IDS.length);
  });

  it("reports 'unverified' with [확인 필요] (never 'pass') when regressions pass but human/hardware inputs remain unmeasured", () => {
    const gate = buildGateWithGreenRegressions();
    const result = gate.evaluate();

    expect(result.verdict).toBe("unverified");
    expect(result.softwareStabilizationGreen).toBe(true);
    expect(result.readyForS1GoSignoff).toBe(false);
    expect(result.statusTag).toContain(V04_UNVERIFIED_TAG);
    expect(result.honestyBannerKo).toContain(V04_UNVERIFIED_TAG);
    expect(result.unverifiedItems).toHaveLength(3);
    expect(result.counts.p0Open).toBe(0);
    expect(result.counts.regressionSuitesPassed).toBe(3);
    expect(result.counts.upstreamUnverifiedCount).toBe(3);
  });

  it("blocks when an upstream source claims 'verified' without human/hardware measurement or omits [확인 필요]", () => {
    const gate = buildGateWithGreenRegressions();
    gate.setUpstreamSourceStatus({
      sourceId: "v03-usability",
      issueId: "V-03",
      issueNumber: V04_DEPENDENCY_ISSUES.v03.number,
      status: "verified",
      statusTag: "자동화 스모크 통과",
      humanOrHardwareMeasured: false,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: null,
      honestyNoteKo: "스모크만 돌림",
    });
    gate.setUpstreamSourceStatus({
      sourceId: "xr07a-assembly",
      issueId: "XR-07a",
      issueNumber: V04_DEPENDENCY_ISSUES.xr07a.number,
      status: "unverified",
      statusTag: "미완료", // missing [확인 필요] tag
      humanOrHardwareMeasured: false,
      automatedBaselinePassed: true,
      openP0CountReported: 0,
      evidenceRef: null,
      honestyNoteKo: "실기 없음",
    });

    const result = gate.evaluate();
    expect(result.verdict).toBe("blocked");
    expect(result.findings.some((f) => f.code === "UPSTREAM_VERIFIED_WITHOUT_MEASUREMENT")).toBe(true);
    expect(result.findings.some((f) => f.code === "UPSTREAM_UNVERIFIED_MISSING_TAG")).toBe(true);
  });

  it("enforces zero open P0 defects across V-03, XR-07a/b, and regression checks, plus 1-bug-1-PR and S2 deferral for non-P0", () => {
    const gate = buildGateWithGreenRegressions();
    for (const src of verifiedUpstreamSources()) {
      gate.setUpstreamSourceStatus(src);
    }

    // Record one open P0 from V-03 and one P1 polish item from XR-07a
    const p0Defect: StabilizationDefectRecord = {
      id: "V03-P0-01",
      title: "Halo export button disabled after planet switch",
      source: "v03-usability",
      severity: "P0",
      blockerScope: "halo-authoring",
      status: "open",
      issueNumber: 760,
      fixPrNumber: null,
      deferredS2IssueNumber: null,
      retestPassed: false,
      retestEvidenceRef: null,
      requiresPhysicalOrHumanRetest: false,
      notesKo: "비개발자 세션 #1에서 행성 전환 직후 Halo 내보내기 막힘",
    };
    const p1Defect: StabilizationDefectRecord = {
      id: "XR07A-P1-01",
      title: "Wrist palette tooltip font slightly small in peripheral view",
      source: "xr07a-assembly",
      severity: "P1",
      blockerScope: "non-blocking",
      status: "open",
      issueNumber: 761,
      fixPrNumber: null,
      deferredS2IssueNumber: null,
      retestPassed: false,
      retestEvidenceRef: null,
      requiresPhysicalOrHumanRetest: false,
      notesKo: "조립은 가능하나 시인성 개선 희망",
    };

    gate.recordDefect(p0Defect);
    gate.recordDefect(p1Defect);

    // Gate must be blocked by both open P0 and un-deferred P1
    let evalResult = gate.evaluate();
    expect(evalResult.verdict).toBe("blocked");
    expect(evalResult.counts.p0Open).toBe(1);
    expect(evalResult.counts.nonP0MissingS2Issue).toBe(1);
    expect(evalResult.findings.some((f) => f.code === "OPEN_P0_DEFECT")).toBe(true);
    expect(evalResult.findings.some((f) => f.code === "NON_P0_MISSING_S2_DEFERRAL")).toBe(true);

    // Guard rails on controller methods
    expect(() => gate.deferNonP0ToS2("V03-P0-01", 800)).toThrow();
    expect(() =>
      gate.resolveP0Defect({
        defectId: "XR07A-P1-01",
        issueNumber: 761,
        fixPrNumber: 762,
        retestEvidenceRef: "ci-run#1",
      }),
    ).toThrow();

    // Fix the P0 with its own issue + PR + retest, and defer P1 to S2 issue
    gate.resolveP0Defect({
      defectId: "V03-P0-01",
      issueNumber: 760,
      fixPrNumber: 765,
      retestEvidenceRef: "apps/studio/test/halo-export.test.ts#planet-switch",
    });
    gate.deferNonP0ToS2("XR07A-P1-01", 766);

    // Submit the matching P0 fix proposal
    const accepted = gate.submitChangeProposal(
      buildValidP0Proposal({
        id: "prop-765",
        issueNumber: 760,
        prNumber: 765,
      }),
    );
    expect(accepted.allowedInV04).toBe(true);

    // Now every upstream source is verified, 0 open P0, P1 deferred to S2, all 3 regressions green -> pass
    evalResult = gate.evaluate();
    expect(evalResult.verdict).toBe("pass");
    expect(evalResult.readyForS1GoSignoff).toBe(true);
    expect(evalResult.softwareStabilizationGreen).toBe(true);
    expect(evalResult.counts.p0Open).toBe(0);
    expect(evalResult.counts.p0FixedVerified).toBe(1);
    expect(evalResult.counts.nonP0DeferredToS2).toBe(1);
    expect(evalResult.fixPrList).toHaveLength(1);
    expect(evalResult.fixPrList[0]?.prNumber).toBe(765);
    expect(evalResult.deferredS2List).toHaveLength(1);
    expect(evalResult.deferredS2List[0]?.s2IssueNumber).toBe(766);
  });

  it("blocks when two P0 bugs share one PR, when a non-P0 bug is modified in V-04, or when a freeze violation is recorded", () => {
    const gate = buildGateWithGreenRegressions();
    for (const src of verifiedUpstreamSources()) {
      gate.setUpstreamSourceStatus(src);
    }

    gate.recordDefect({
      id: "P0-A",
      title: "Snap ghost fails on axle",
      source: "xr07b-p0-triage",
      severity: "P0",
      blockerScope: "xr-assembly",
      status: "fixed-verified",
      issueNumber: 770,
      fixPrNumber: 775,
      deferredS2IssueNumber: null,
      retestPassed: true,
      retestEvidenceRef: "retest-a",
      requiresPhysicalOrHumanRetest: false,
      notesKo: "수정됨",
    });
    gate.recordDefect({
      id: "P0-B",
      title: "Wheel joint drops on undo",
      source: "xr07b-p0-triage",
      severity: "P0",
      blockerScope: "xr-assembly",
      status: "fixed-verified",
      issueNumber: 771,
      fixPrNumber: 775, // duplicate PR across two P0 bugs!
      deferredS2IssueNumber: null,
      retestPassed: true,
      retestEvidenceRef: "retest-b",
      requiresPhysicalOrHumanRetest: false,
      notesKo: "같은 PR에 묶임",
    });
    gate.recordDefect({
      id: "P2-SNEAK",
      title: "Add dark theme glow",
      source: "studio-regression",
      severity: "P2",
      blockerScope: "non-blocking",
      status: "fixed-verified",
      issueNumber: 772,
      fixPrNumber: 776,
      deferredS2IssueNumber: null,
      retestPassed: true,
      retestEvidenceRef: "retest-c",
      requiresPhysicalOrHumanRetest: false,
      notesKo: "범위 밖 개선",
    });

    const rejected = gate.submitChangeProposal(
      buildValidP0Proposal({
        id: "prop-feature-creep",
        kind: "feature",
        severity: "P2",
        blockerScope: "non-blocking",
        labels: ["type:feature"],
      }),
      { recordRejected: true },
    );
    expect(rejected.allowedInV04).toBe(false);

    const evalResult = gate.evaluate();
    expect(evalResult.verdict).toBe("blocked");
    expect(evalResult.findings.some((f) => f.code === "P0_DUPLICATE_PR_FOR_MULTIPLE_BUGS")).toBe(true);
    expect(evalResult.findings.some((f) => f.code === "NON_P0_MODIFIED_IN_V04")).toBe(true);
    expect(evalResult.findings.some((f) => f.code === "FREEZE_POLICY_VIOLATION")).toBe(true);
  });

  it("preserves [확인 필요] when a fixed XR P0 still awaits physical-headset retest", () => {
    const gate = buildGateWithGreenRegressions();
    for (const src of verifiedUpstreamSources()) {
      gate.setUpstreamSourceStatus(src);
    }

    gate.recordDefect({
      id: "XR07B-P0-01",
      title: "Two-hand rotate jitter on Quest 3",
      source: "xr07b-p0-triage",
      severity: "P0",
      blockerScope: "xr-assembly",
      status: "open",
      issueNumber: 780,
      fixPrNumber: null,
      deferredS2IssueNumber: null,
      retestPassed: false,
      retestEvidenceRef: null,
      requiresPhysicalOrHumanRetest: true,
      notesKo: "에뮬레이터 패치 후 실기 재시험 필요",
    });

    gate.resolveP0Defect({
      defectId: "XR07B-P0-01",
      issueNumber: 780,
      fixPrNumber: 781,
      retestEvidenceRef: "apps/studio/test/xr-rotate.test.ts",
      requiresPhysicalOrHumanRetest: true,
    });

    const evalResult = gate.evaluate();
    expect(evalResult.verdict).toBe("unverified");
    expect(evalResult.softwareStabilizationGreen).toBe(true);
    expect(evalResult.readyForS1GoSignoff).toBe(false);
    expect(evalResult.counts.p0AwaitingHumanOrHardwareRetest).toBe(1);
    expect(evalResult.unverifiedItems[0]).toContain(V04_UNVERIFIED_TAG);
  });

  it("blocks when an upstream source reports open P0 defects not tracked in defects or a regression suite fails", () => {
    const gate = buildGateWithGreenRegressions();
    gate.recordRegressionResult({
      suite: "engine",
      status: "fail",
      command: "uv run pytest packages/engine -q",
      passedTests: 614,
      failedTests: 1,
      skippedTests: 0,
      commitSha: "3d0575d",
      executedAtIso: "2026-12-09T12:02:00Z",
    });
    gate.setUpstreamSourceStatus({
      sourceId: "v03-usability",
      issueId: "V-03",
      issueNumber: 235,
      status: "unverified",
      statusTag: `${V04_UNVERIFIED_TAG} 세션 1/3 진행 중`,
      humanOrHardwareMeasured: false,
      automatedBaselinePassed: true,
      openP0CountReported: 2,
      evidenceRef: null,
      honestyNoteKo: "세션 1에서 P0 2건 보고됨",
    });

    const evalResult = gate.evaluate();
    expect(evalResult.verdict).toBe("blocked");
    expect(evalResult.findings.some((f) => f.code === "REGRESSION_SUITE_NOT_PASSED")).toBe(true);
    expect(evalResult.findings.some((f) => f.code === "UPSTREAM_OPEN_P0_MISMATCH")).toBe(true);
  });

  it("formats a deterministic Korean Markdown report with PR list, S2 deferrals, and [확인 필요] section", () => {
    const gate = buildGateWithGreenRegressions();
    gate.recordDefect({
      id: "V03-P0-02",
      title: "Assembly undo loses joint reference",
      source: "v03-usability",
      severity: "P0",
      blockerScope: "desktop-assembly",
      status: "open",
      issueNumber: 790,
      fixPrNumber: null,
      deferredS2IssueNumber: null,
      retestPassed: false,
      retestEvidenceRef: null,
      requiresPhysicalOrHumanRetest: false,
      notesKo: "되돌리기 시 결합 소실",
    });
    gate.resolveP0Defect({
      defectId: "V03-P0-02",
      issueNumber: 790,
      fixPrNumber: 791,
      retestEvidenceRef: "apps/studio/test/assembly-ops.test.ts",
    });
    gate.recordDefect({
      id: "V03-P2-01",
      title: "Add keyboard shortcut cheat sheet modal",
      source: "v03-usability",
      severity: "P2",
      blockerScope: "non-blocking",
      status: "open",
      issueNumber: null,
      fixPrNumber: null,
      deferredS2IssueNumber: null,
      retestPassed: false,
      retestEvidenceRef: null,
      requiresPhysicalOrHumanRetest: false,
      notesKo: "개선 아이디어",
    });
    gate.deferNonP0ToS2("V03-P2-01", 792);

    const md = gate.formatMarkdownReport();
    expect(md).toContain("[V-04] 안정화 게이트 보고서");
    expect(md).toContain(V04_FREEZE_POLICY_STATEMENT_KO);
    expect(md).toContain(V04_UNVERIFIED_TAG);
    expect(md).toContain("#790");
    expect(md).toContain("#791");
    expect(md).toContain("#792");
    expect(md).toContain("`core`");
    expect(md).toContain("`engine`");
    expect(md).toContain("`studio`");

    // Formatting via standalone function matches controller output verbatim
    expect(formatV04StabilizationMarkdown(gate.getSnapshot())).toBe(md);
  });
});
