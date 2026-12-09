import { describe, expect, it } from "vitest";
import {
  runXRAssemblyTestProtocol,
  XRAssemblyTestProtocol,
  type XRPhysicalHeadsetMeasurementInput,
} from "../src/xr/verification/assembly-test.ts";
import {
  XR_VERIFICATION_UNVERIFIED_TAG,
  type XRHardwareObservedIssue,
  type XRHardwareVerificationEvidence,
} from "../src/xr/verification/contract.ts";
import {
  evaluateXRP0Triage,
  XR_P0_TRIAGE_ISSUE_ID,
  XR_P0_TRIAGE_ISSUE_NUMBER,
  XR_P0_TRIAGE_PROTOCOL_VERSION,
  XR_P0_TRIAGE_PROVENANCE,
  XRP0TriageGate,
} from "../src/xr/verification/p0-triage.ts";
import { createUnverifiedHardwareEvidenceTemplate } from "../src/xr/verification/validator.ts";

function buildPhysicalInput(
  overrides: Partial<XRPhysicalHeadsetMeasurementInput> = {},
): XRPhysicalHeadsetMeasurementInput {
  return {
    capturedAtIso: "2026-12-09T14:30:00Z",
    operator: "founder",
    modelId: "meta-quest-3",
    osVersion: "Horizon OS v72",
    browserName: "Meta Quest Browser",
    browserVersion: "36.0",
    userAgent: "Mozilla/5.0 (X11; Linux x86_64; Quest 3) OculusBrowser/36.0",
    webXrSupported: true,
    handTrackingSupported: true,
    nominalRefreshRateHz: 90,
    hostOs: "macOS 15.2 arm64",
    gitCommitSha: "3d0575d",
    studioOrigin: "https://192.168.0.10:5173",
    coreHubUrl: "wss://192.168.0.10:8799",
    transport: "lan-https",
    sttBackend: "whisper-local-small",
    assemblyDurationS: 141.2,
    voiceEditCount: 1,
    meanFps: 88.4,
    p50FrameTimeMs: 11.2,
    p99FrameTimeMs: 15.6,
    droppedFrameCount: 1,
    handTrackingDropCount: 0,
    coreHubRoundTripMs: 8.1,
    sttEndToEndMs: 580,
    videoArtifact: {
      id: "vid-xr07a-initial",
      pathOrUrl: "docs/research/xr-quest3-initial.mp4",
      sha256: "a".repeat(64),
      descriptionKo: "Quest 3 실기 조립 시험 녹화",
    },
    ...overrides,
  };
}

function buildPhysicalEvidence(
  captureId: string,
  overrides: Partial<XRPhysicalHeadsetMeasurementInput> = {},
): XRHardwareVerificationEvidence {
  const protocol = new XRAssemblyTestProtocol({
    captureId,
    modelId: overrides.modelId ?? "meta-quest-3",
    transport: overrides.transport ?? "lan-https",
  });
  const { evidence } = protocol.recordPhysicalHeadsetResult(buildPhysicalInput(overrides));
  return {
    ...evidence,
    captureId,
  };
}

describe("XR-07b P0 triage & regression verification gate", () => {
  it("preserves honest [확인 필요] status and blocks S1 XR Go when no physical headset run has occurred", async () => {
    const xr07aSnapshot = await runXRAssemblyTestProtocol({
      captureId: "xr07a-quest3-pending",
      modelId: "meta-quest-3",
      transport: "lan-https",
    });

    const gate = new XRP0TriageGate({ targetModelId: "meta-quest-3" });
    const evaluation = gate.ingestAssemblyProtocolSnapshot(xr07aSnapshot);

    expect(evaluation.protocolVersion).toBe(XR_P0_TRIAGE_PROTOCOL_VERSION);
    expect(evaluation.issueId).toBe(XR_P0_TRIAGE_ISSUE_ID);
    expect(evaluation.issueNumber).toBe(XR_P0_TRIAGE_ISSUE_NUMBER);
    expect(evaluation.provenance).toEqual(XR_P0_TRIAGE_PROVENANCE);
    expect(evaluation.provenance.badge).toBe("default");

    // Emulator baseline passed, yet physical headset has NOT run.
    expect(evaluation.emulatorBaseline?.passed).toBe(true);
    expect(evaluation.physicalRunOccurred).toBe(false);
    expect(evaluation.readyForS1XRGo).toBe(false);
    expect(evaluation.countsAsHardwareVerification).toBe(false);
    expect(evaluation.verdict).toBe("pending-physical-headset");
    expect(evaluation.honestyBannerKo).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
    expect(evaluation.s1GoHandoffNoteKo).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
    expect(evaluation.violations.some((v) => v.code === "physical_headset_unverified")).toBe(true);

    const report = gate.formatMarkdownReport();
    expect(report).toContain("# XR 실기 P0 분류·수정 및 재시험 판정 보고서 (XR-07b)");
    expect(report).toContain("pending-physical-headset");
    expect(report).toContain(`실기 헤드셋 시험 수행 여부: ${XR_VERIFICATION_UNVERIFIED_TAG}`);
    expect(report).toContain(`4륜차 조립 소요 시간 | ${XR_VERIFICATION_UNVERIFIED_TAG} s | ${XR_VERIFICATION_UNVERIFIED_TAG} s`);
    expect(report).toContain(`실기 평균 프레임률 (mean FPS) | ${XR_VERIFICATION_UNVERIFIED_TAG} fps | ${XR_VERIFICATION_UNVERIFIED_TAG} fps`);
  });

  it("partitions P0 blockers vs P1/P2 deferrals, enforces 1-issue-1-PR per P0, and requires physical re-run before Go", () => {
    const initialIssues: XRHardwareObservedIssue[] = [
      {
        id: "p0-snap-pinch",
        severity: "P0",
        checkId: "interaction_snap_ghost_and_haptics",
        summaryKo: "손 핀치 해제 시 바퀴 스냅 결합 누락",
        reproStepsKo: "Quest 3 손 추적으로 wheel-fl을 axle-fl에 스냅 후 핀치 해제",
        blocksAssembly: true,
        linkedIssueNumber: 801,
        linkedPrNumber: null,
      },
      {
        id: "p0-ptt-drop",
        severity: "P0",
        checkId: "interaction_voice_ptt_confirm_and_delete",
        summaryKo: "컨트롤러 트리거 PTT 해제 직후 오디오 버퍼 누락",
        reproStepsKo: "Quest 3 컨트롤러 PTT 1.2초 발화 후 해제",
        blocksAssembly: true,
        linkedIssueNumber: 802,
        linkedPrNumber: null,
      },
      {
        id: "p1-palette-contrast",
        severity: "P1",
        checkId: "interaction_move_workbench_scale",
        summaryKo: "1:1 배율에서 작업대 경계선 대비 약함",
        reproStepsKo: "작업대를 1:1 배율로 전환 후 밝은 배경에서 확인",
        blocksAssembly: false,
        linkedIssueNumber: null,
        linkedPrNumber: null,
      },
    ];

    const initialEvidence = buildPhysicalEvidence("xr07a-quest3-run1", {
      capturedAtIso: "2026-12-09T14:00:00Z",
      checkOverrides: {
        interaction_snap_ghost_and_haptics: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          notes: "핀치 해제 시 스냅 결합 실패 (#801)",
          blockerIssueNumber: 801,
        },
        interaction_voice_ptt_confirm_and_delete: {
          status: "fail",
          inputModeUsed: "tracked-controllers",
          notes: "PTT 버퍼 누락 (#802)",
          blockerIssueNumber: 802,
        },
      },
      observedIssues: initialIssues,
    });

    const gate = new XRP0TriageGate({ initialEvidence });

    // Step 1: Initial triage shows 2 open P0s + 1 untracked P1 deferral -> No-Go.
    const initialEval = gate.evaluate();
    expect(initialEval.physicalRunOccurred).toBe(true);
    expect(initialEval.verdict).toBe("no-go-open-p0");
    expect(initialEval.readyForS1XRGo).toBe(false);
    expect(initialEval.summary.totalP0Count).toBe(2);
    expect(initialEval.summary.openP0Count).toBe(2);
    expect(initialEval.summary.deferredCount).toBe(1);
    expect(initialEval.summary.deferredUntrackedCount).toBe(1);

    // Scope guard: refusing to link a fix PR to a non-blocking P1 deferral.
    expect(() =>
      gate.linkP0Fix({
        defectId: "p1-palette-contrast",
        issueNumber: 803,
        prNumber: 903,
        fixSummaryKo: "범위 밖 UI 대비 조정",
      }),
    ).toThrow(/non-blocking P1\/P2 deferral/);

    // Step 2: Record follow-up issue for the P1 deferral & link individual issue + PR per P0.
    gate.recordFollowupIssue({
      defectId: "p1-palette-contrast",
      followupIssueNumber: 803,
      rationaleKo: "조립을 막지 않는 시인성 개선으로 후속 이슈 이관",
    });
    const fix1 = gate.linkP0Fix({
      defectId: "p0-snap-pinch",
      issueNumber: 801,
      prNumber: 901,
      fixCommitSha: "abcdef1",
      fixSummaryKo: "손 핀치 해제 히스테리시스 윈도우 동안 마지막 스냅 타깃 유지",
    });
    const fix2 = gate.linkP0Fix({
      defectId: "p0-ptt-drop",
      issueNumber: 802,
      prNumber: 902,
      fixCommitSha: "1234567",
      fixSummaryKo: "PTT 해제 시 오디오 링 버퍼 120ms 플러시 대기",
    });
    expect(fix1.status).toBe("pr-linked");
    expect(fix2.status).toBe("pr-linked");

    // Linking PRs is NOT enough: physical re-run is still required.
    const afterPrLinkEval = gate.evaluate();
    expect(afterPrLinkEval.verdict).toBe("no-go-missing-rerun");
    expect(afterPrLinkEval.readyForS1XRGo).toBe(false);
    expect(afterPrLinkEval.summary.prLinkedP0Count).toBe(2);
    expect(afterPrLinkEval.summary.verifiedFixedP0Count).toBe(0);
    expect(afterPrLinkEval.summary.deferredTrackedCount).toBe(1);

    // Step 3: Record clean physical-headset re-run verification -> Go!
    const rerunEvidence = buildPhysicalEvidence("xr07b-quest3-rerun2", {
      capturedAtIso: "2026-12-09T17:15:00Z",
      gitCommitSha: "1234567",
      assemblyDurationS: 129.5,
      meanFps: 89.1,
      p99FrameTimeMs: 14.3,
      coreHubRoundTripMs: 7.4,
      videoArtifact: {
        id: "vid-xr07b-rerun",
        pathOrUrl: "docs/research/xr-quest3-rerun2.mp4",
        sha256: "b".repeat(64),
        descriptionKo: "Quest 3 P0 수정 후 실기 재시험 4륜차 조립 + 음성 수정 녹화",
      },
    });

    const finalEval = gate.recordRerunEvidence(rerunEvidence);
    expect(finalEval.verdict).toBe("go");
    expect(finalEval.readyForS1XRGo).toBe(true);
    expect(finalEval.countsAsHardwareVerification).toBe(true);
    expect(finalEval.rerunCompleted).toBe(true);
    expect(finalEval.violations).toEqual([]);
    expect(finalEval.summary.verifiedFixedP0Count).toBe(2);
    expect(finalEval.summary.fixPrNumbers).toEqual([901, 902]);
    expect(finalEval.summary.followupIssueNumbers).toEqual([803]);
    expect(finalEval.p0Defects.every((d) => d.status === "verified-fixed")).toBe(true);
    expect(finalEval.p0Defects.every((d) => d.verifiedInRerunCaptureId === "xr07b-quest3-rerun2")).toBe(true);

    const report = gate.formatMarkdownReport();
    expect(report).toContain("PR #901");
    expect(report).toContain("PR #902");
    expect(report).toContain("#803");
    expect(report).toContain("129.5 s");
    expect(report).toContain("89.1 fps");
    expect(report).toContain("docs/research/xr-quest3-rerun2.mp4");
  });

  it("blocks Go when P0s share a PR/issue, use umbrella #224, leave failed checks untracked, or attach scope-creep PR to P1", () => {
    const initialEvidence = buildPhysicalEvidence("xr07a-quest3-violations", {
      capturedAtIso: "2026-12-09T14:00:00Z",
      checkOverrides: {
        interaction_snap_ghost_and_haptics: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          blockerIssueNumber: 224,
        },
        interaction_grab_direct_and_ray: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          blockerIssueNumber: 810,
        },
        session_enter_exit_recovery: {
          status: "fail",
          inputModeUsed: "mixed",
          notes: "세션 종료 후 복구 실패 (결함 미등록)",
        },
      },
      observedIssues: [
        {
          id: "p0-umbrella",
          severity: "P0",
          checkId: "interaction_snap_ghost_and_haptics",
          summaryKo: "상위 이슈 #224만 연결된 P0",
          reproStepsKo: "재현 절차",
          blocksAssembly: true,
          linkedIssueNumber: 224,
          linkedPrNumber: 910,
        },
        {
          id: "p0-dup-pr",
          severity: "P0",
          checkId: "interaction_grab_direct_and_ray",
          summaryKo: "다른 P0와 동일 PR #910 공유",
          reproStepsKo: "재현 절차",
          blocksAssembly: true,
          linkedIssueNumber: 810,
          linkedPrNumber: 910,
        },
        {
          id: "p2-scope-creep",
          severity: "P2",
          checkId: "perf_frame_rate_and_comfort",
          summaryKo: "미세한 텍스트 정렬 어긋남",
          reproStepsKo: "재현 절차",
          blocksAssembly: false,
          linkedIssueNumber: 223,
          linkedPrNumber: 911,
        },
      ],
    });

    const evalResult = evaluateXRP0Triage({ initialEvidence });
    const codes = new Set(evalResult.violations.map((v) => v.code));

    expect(evalResult.verdict).toBe("no-go-open-p0");
    expect(evalResult.readyForS1XRGo).toBe(false);
    expect(codes.has("p0_umbrella_issue_used")).toBe(true);
    expect(codes.has("p0_duplicate_pr")).toBe(true);
    expect(codes.has("untracked_failed_check")).toBe(true);
    expect(codes.has("deferral_umbrella_issue_used")).toBe(true);
    expect(codes.has("deferral_scope_creep_pr")).toBe(true);
    expect(evalResult.untrackedFailedChecks).toEqual(["session_enter_exit_recovery"]);
  });

  it("rejects emulator-baseline evidence and emulator preflight runs from closing physical P0s", async () => {
    const initialEvidence = buildPhysicalEvidence("xr07a-quest3-p0-emu-guard", {
      capturedAtIso: "2026-12-09T14:00:00Z",
      checkOverrides: {
        interaction_snap_ghost_and_haptics: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          blockerIssueNumber: 820,
        },
      },
      observedIssues: [
        {
          id: "p0-snap",
          severity: "P0",
          checkId: "interaction_snap_ghost_and_haptics",
          summaryKo: "스냅 고스트 깜빡임으로 결합 불가",
          reproStepsKo: "Quest 3 실기 스냅",
          blocksAssembly: true,
          linkedIssueNumber: 820,
          linkedPrNumber: null,
        },
      ],
    });

    const gate = new XRP0TriageGate({ initialEvidence });
    gate.linkP0Fix({
      defectId: "p0-snap",
      issueNumber: 820,
      prNumber: 920,
      fixSummaryKo: "스냅 반경 안정화",
    });

    // Running emulator regression preflight passes in IWER, but MUST NOT close the physical P0.
    const preflight = await gate.runEmulatorRegressionPreflight({
      captureId: "xr07b-preflight-emu",
      modelId: "meta-quest-3",
    });
    expect(preflight.emulatorBaseline.passed).toBe(true);
    expect(preflight.evaluation.verdict).toBe("no-go-missing-rerun");
    expect(preflight.evaluation.readyForS1XRGo).toBe(false);
    expect(preflight.evaluation.p0Defects[0]?.status).toBe("pr-linked");

    // Submitting emulator-mode evidence as a "re-run" MUST fail validation and block Go.
    const fakeEmulatorRerun = createUnverifiedHardwareEvidenceTemplate({
      captureId: "xr07b-fake-emu-rerun",
      modelId: "meta-quest-3",
      transport: "lan-https",
      hardwareMode: "emulator-baseline",
      issueId: "XR-07b",
      issueNumber: 224,
    });
    const afterFakeRerun = gate.recordRerunEvidence(fakeEmulatorRerun);
    expect(afterFakeRerun.verdict).toBe("no-go-invalid-evidence");
    expect(afterFakeRerun.readyForS1XRGo).toBe(false);
    expect(afterFakeRerun.violations.some((v) => v.code === "emulator_cannot_close_p0")).toBe(true);
    expect(afterFakeRerun.p0Defects[0]?.status).toBe("pr-linked");
  });

  it("rejects mismatched headset, reused captureId, backdated timestamp, and regressed checks in re-run", () => {
    const initialEvidence = buildPhysicalEvidence("xr07a-quest3-base", {
      capturedAtIso: "2026-12-09T15:00:00Z",
      checkOverrides: {
        interaction_rotate_wrist_and_two_hand: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          blockerIssueNumber: 830,
        },
      },
      observedIssues: [
        {
          id: "p0-rotate",
          severity: "P0",
          checkId: "interaction_rotate_wrist_and_two_hand",
          summaryKo: "양손 회전 시 90도 스냅 튐",
          reproStepsKo: "Quest 3 양손 핀치 회전",
          blocksAssembly: true,
          linkedIssueNumber: 830,
          linkedPrNumber: null,
        },
      ],
    });

    const gate = new XRP0TriageGate({ initialEvidence });
    gate.linkP0Fix({
      defectId: "p0-rotate",
      issueNumber: 830,
      prNumber: 930,
      fixSummaryKo: "양손 회전 쿼터니언 부호 일관화",
    });

    // 1. Same captureId, wrong headset model, older timestamp -> rejected.
    const badRerun = buildPhysicalEvidence("xr07a-quest3-base", {
      modelId: "meta-quest-pro",
      capturedAtIso: "2026-12-09T13:00:00Z",
    });
    const badEval = gate.recordRerunEvidence(badRerun);
    const badCodes = new Set(badEval.violations.map((v) => v.code));
    expect(badEval.readyForS1XRGo).toBe(false);
    expect(badCodes.has("rerun_same_capture_id")).toBe(true);
    expect(badCodes.has("rerun_headset_mismatch")).toBe(true);
    expect(badCodes.has("rerun_older_than_initial")).toBe(true);
    expect(badEval.p0Defects[0]?.status).toBe("pr-linked");

    // 2. Re-run where the P0 check still fails AND a new regression appears -> still No-Go & regression ingested.
    const regressedRerun = buildPhysicalEvidence("xr07b-quest3-rerun-fail", {
      capturedAtIso: "2026-12-09T16:00:00Z",
      checkOverrides: {
        interaction_rotate_wrist_and_two_hand: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          blockerIssueNumber: 830,
        },
        interaction_delete_confirm_and_undo: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          blockerIssueNumber: 831,
        },
      },
      observedIssues: [
        {
          id: "p0-rotate",
          severity: "P0",
          checkId: "interaction_rotate_wrist_and_two_hand",
          summaryKo: "양손 회전 시 90도 스냅 튐 (재발)",
          reproStepsKo: "Quest 3 양손 핀치 회전",
          blocksAssembly: true,
          linkedIssueNumber: 830,
          linkedPrNumber: null,
        },
        {
          id: "p0-undo-regression",
          severity: "P0",
          checkId: "interaction_delete_confirm_and_undo",
          summaryKo: "재시험 중 되돌리기 1회 후 고아 관절 잔존",
          reproStepsKo: "바퀴 결합 직후 Left X undo",
          blocksAssembly: true,
          linkedIssueNumber: 831,
          linkedPrNumber: null,
        },
      ],
    });
    const regressedEval = gate.recordRerunEvidence(regressedRerun);
    expect(regressedEval.verdict).toBe("no-go-open-p0");
    expect(regressedEval.readyForS1XRGo).toBe(false);
    expect(regressedEval.summary.totalP0Count).toBe(2);
    expect(regressedEval.violations.some((v) => v.code === "p0_still_failing_in_rerun")).toBe(true);
    expect(regressedEval.p0Defects.some((d) => d.id === "p0-undo-regression" && d.status === "open")).toBe(
      true,
    );
  });

  it("allows immediate Go when initial physical XR-07a run passes 12/12 with zero P0s and all P1/P2 deferrals tracked", () => {
    const cleanInitial = buildPhysicalEvidence("xr07a-quest3-clean", {
      capturedAtIso: "2026-12-09T18:00:00Z",
      observedIssues: [
        {
          id: "p2-tooltip-wrap",
          severity: "P2",
          checkId: "interaction_snap_ghost_and_haptics",
          summaryKo: "스냅 힌트 2줄 줄바꿈 여백 미세 조정 필요",
          reproStepsKo: "근접 스냅 시 힌트 확인",
          blocksAssembly: false,
          linkedIssueNumber: 840,
          linkedPrNumber: null,
        },
      ],
    });

    const evalResult = evaluateXRP0Triage({ initialEvidence: cleanInitial });
    expect(evalResult.verdict).toBe("go");
    expect(evalResult.readyForS1XRGo).toBe(true);
    expect(evalResult.countsAsHardwareVerification).toBe(true);
    expect(evalResult.rerunRequired).toBe(false);
    expect(evalResult.summary.totalP0Count).toBe(0);
    expect(evalResult.summary.deferredTrackedCount).toBe(1);
    expect(evalResult.summary.followupIssueNumbers).toEqual([840]);
  });
});
