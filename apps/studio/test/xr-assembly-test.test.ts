import { describe, expect, it } from "vitest";
import { L1_HONESTY_LABEL, L3_HONESTY_LABEL } from "../src/xr/run-view/contract.ts";
import {
  createFourWheelCarAssemblyFixture,
  FOUR_WHEEL_CAR_SLOTS,
  runXRAssemblyTestProtocol,
  XR_ASSEMBLY_STAGE_IDS,
  XR_ASSEMBLY_TEST_PROTOCOL_VERSION,
  XR_ASSEMBLY_TEST_PROVENANCE,
  XRAssemblyTestProtocol,
  type XRPhysicalHeadsetMeasurementInput,
} from "../src/xr/verification/assembly-test.ts";
import {
  XR_VERIFICATION_CHECK_IDS,
  XR_VERIFICATION_UNVERIFIED_TAG,
} from "../src/xr/verification/contract.ts";
import { validateHardwareVerificationEvidence } from "../src/xr/verification/validator.ts";

function buildValidPhysicalMeasurementInput(): XRPhysicalHeadsetMeasurementInput {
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
    gitCommitSha: "acb8d7d",
    studioOrigin: "https://192.168.0.10:5173",
    coreHubUrl: "wss://192.168.0.10:8799",
    transport: "lan-https",
    sttBackend: "whisper-local-small",
    assemblyDurationS: 138.4,
    voiceEditCount: 1,
    meanFps: 88.2,
    p50FrameTimeMs: 11.3,
    p99FrameTimeMs: 15.4,
    droppedFrameCount: 1,
    handTrackingDropCount: 0,
    coreHubRoundTripMs: 7.8,
    sttEndToEndMs: 590,
    videoArtifact: {
      id: "vid-xr07a-quest3",
      pathOrUrl: "docs/research/xr-quest3-4wheel-assembly.mp4",
      sha256: "b".repeat(64),
      descriptionKo: "Quest 3 실기 4륜차 조립 및 음성 수정 1건 전체 녹화",
    },
  };
}

describe("XR-07a real-device assembly test harness & checklist runner", () => {
  it("initializes with honest [확인 필요] physical-headset evidence and null metrics before any run", () => {
    const protocol = new XRAssemblyTestProtocol({
      captureId: "xr07a-quest3-lan-pending",
      modelId: "meta-quest-3",
      transport: "lan-https",
    });

    const snapshot = protocol.getSnapshot();
    expect(snapshot.protocolVersion).toBe(XR_ASSEMBLY_TEST_PROTOCOL_VERSION);
    expect(snapshot.issueId).toBe("XR-07a");
    expect(snapshot.issueNumber).toBe(223);
    expect(snapshot.emulatorBaseline).toBeNull();
    expect(snapshot.provenance).toEqual(XR_ASSEMBLY_TEST_PROVENANCE);
    expect(snapshot.provenance.badge).toBe("default");

    const hw = snapshot.hardwareEvidence;
    expect(hw.overallHardwareStatus).toBe("unverified");
    expect(hw.hardwareMode).toBe("physical-headset");
    expect(hw.honestyBannerKo).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
    expect(hw.checks).toHaveLength(XR_VERIFICATION_CHECK_IDS.length);
    expect(hw.checks.every((c) => c.status === "unverified" && !c.verifiedOnHardware)).toBe(true);
    expect(hw.metrics.meanFps).toBeNull();
    expect(hw.metrics.assemblyDurationS).toBeNull();
    expect(hw.metrics.voiceEditCount).toBeNull();
    expect(hw.metrics.coreHubRoundTripMs).toBeNull();
    expect(hw.metrics.sttEndToEndMs).toBeNull();
    expect(hw.metrics.badge).toBe("unverified");

    expect(snapshot.hardwareValidation.valid).toBe(true);
    expect(snapshot.hardwareValidation.summary.hardwareVerified).toBe(false);
    expect(snapshot.hardwareValidation.summary.unverified).toBe(XR_VERIFICATION_CHECK_IDS.length);
  });

  it("runs full WebXR emulator 4-wheel-car assembly, snap rejection, undo, voice edit, and run-view end to end", async () => {
    const snapshot = await runXRAssemblyTestProtocol({
      captureId: "xr07a-emulator-ci-baseline",
      modelId: "meta-quest-3",
      transport: "lan-https",
    });

    const baseline = snapshot.emulatorBaseline;
    expect(baseline).not.toBeNull();

    // Every canonical stage executed and passed in order
    expect(baseline!.stages.map((s) => s.id)).toEqual([...XR_ASSEMBLY_STAGE_IDS]);
    for (const stage of baseline!.stages) {
      expect(stage.passed, `${stage.id}: ${stage.failureReasons.join("; ")}`).toBe(true);
      expect(stage.failureReasons).toEqual([]);
    }

    expect(baseline!.passed).toBe(true);
    expect(baseline!.countsAsHardwareVerification).toBe(false);
    expect(baseline!.honestyNoticeKo).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
    expect(baseline!.allOriginsXr).toBe(true);

    // 4 wheels snapped cleanly with haptic feedback
    expect(baseline!.attachedWheelJointIds).toHaveLength(FOUR_WHEEL_CAR_SLOTS.length);
    expect(baseline!.hapticPulseCount).toBeGreaterThanOrEqual(FOUR_WHEEL_CAR_SLOTS.length);

    // Incompatible snap rejected with zero emitted commands
    const rejectStage = baseline!.stages.find((s) => s.id === "incompatible_snap_rejection");
    expect(rejectStage?.emittedPublishCount).toBe(0);
    expect(baseline!.rejectedSnapCount).toBeGreaterThanOrEqual(1);

    // Single-step undo verified
    expect(baseline!.undoVerified).toBe(true);
    expect(baseline!.totalHistoryRequests).toBeGreaterThanOrEqual(1);

    // Voice edit 1 verified with strict PTT (no always-listening / conversational voice)
    expect(baseline!.voiceEditEvidence.passed).toBe(true);
    expect(baseline!.voiceEditEvidence.alwaysListeningAllowed).toBe(false);
    expect(baseline!.voiceEditEvidence.conversationalVoiceAllowed).toBe(false);
    expect(baseline!.voiceEditEvidence.emittedPublishes).toHaveLength(1);
    expect(baseline!.voiceEditEvidence.emittedPublishes[0]!.origin).toBe("xr");

    // Run view L1/L3 honesty banners + zero-drift return verified
    expect(baseline!.runViewVerified).toBe(true);
    expect(baseline!.runViewHonestyLabels.l1).toBe(L1_HONESTY_LABEL);
    expect(baseline!.runViewHonestyLabels.l3).toBe(L3_HONESTY_LABEL);

    // Deterministic emulator frame cadence recorded separately from hardware metrics
    expect(baseline!.emulatorFramePacing.frames).toBeGreaterThanOrEqual(12);
    expect(baseline!.emulatorFramePacing.honestyNote).toContain("not a headset measurement");

    // CRITICAL V1/V3/V5 INVARIANT: emulator pass NEVER fabricates physical hardware metrics
    const hw = snapshot.hardwareEvidence;
    expect(hw.overallHardwareStatus).toBe("unverified");
    expect(hw.metrics.meanFps).toBeNull();
    expect(hw.metrics.assemblyDurationS).toBeNull();
    expect(hw.metrics.p50FrameTimeMs).toBeNull();
    expect(hw.metrics.p99FrameTimeMs).toBeNull();
    expect(hw.metrics.coreHubRoundTripMs).toBeNull();
    expect(hw.metrics.sttEndToEndMs).toBeNull();
    expect(hw.checks.every((c) => !c.verifiedOnHardware && c.status === "unverified")).toBe(true);
    expect(snapshot.hardwareValidation.valid).toBe(true);
    expect(snapshot.hardwareValidation.summary.hardwareVerified).toBe(false);
  });

  it("formats honest [확인 필요] markdown report aligned with docs/process/xr-hardware-verification.md when headset is pending", async () => {
    const protocol = new XRAssemblyTestProtocol({
      captureId: "xr07a-pending-report",
      modelId: "meta-quest-3",
      transport: "adb-reverse",
    });
    await protocol.runEmulatorBaseline();

    const markdown = protocol.formatMarkdownReport();
    expect(markdown).toContain("# XR 헤드셋 실기 조립 테스트 결과 (XR-07a)");
    expect(markdown).toContain("4륜차 조립 총 소요 시간 | [확인 필요] s");
    expect(markdown).toContain("실기 평균 프레임률 (mean FPS) | [확인 필요] fps");
    expect(markdown).toContain("에뮬레이터 기준선 자동 검증 (실기 대체 불가)");
    expect(markdown).toContain("S1 Go (V-05) 판정 메모");
    for (const stageId of XR_ASSEMBLY_STAGE_IDS) {
      expect(markdown).toContain(`\`${stageId}\``);
    }
  });

  it("records and validates real physical-headset measurements with video artifact and transitions to verified", () => {
    const protocol = new XRAssemblyTestProtocol({
      captureId: "xr07a-quest3-lan",
      modelId: "meta-quest-3",
      transport: "lan-https",
    });

    const { evidence, validation } = protocol.recordPhysicalHeadsetResult(
      buildValidPhysicalMeasurementInput(),
    );

    expect(validation.valid).toBe(true);
    expect(validation.issues).toEqual([]);
    expect(validation.summary.hardwareVerified).toBe(true);
    expect(validation.summary.passed).toBe(XR_VERIFICATION_CHECK_IDS.length);
    expect(evidence.overallHardwareStatus).toBe("verified");
    expect(evidence.metrics.badge).toBe("measured-hardware");
    expect(evidence.metrics.meanFps).toBe(88.2);
    expect(evidence.metrics.assemblyDurationS).toBe(138.4);

    // Re-validating through canonical XR-07 validator also passes
    const recheck = validateHardwareVerificationEvidence(evidence);
    expect(recheck.valid).toBe(true);

    const report = protocol.formatMarkdownReport();
    expect(report).toContain("138.4 s");
    expect(report).toContain("88.2 fps");
    expect(report).toContain("docs/research/xr-quest3-4wheel-assembly.mp4");
  });

  it("marks overallHardwareStatus as failed and enforces P0 issue linking when a blocking defect is recorded", () => {
    const protocol = new XRAssemblyTestProtocol({
      captureId: "xr07a-quest3-p0-defect",
      modelId: "meta-quest-3",
      transport: "lan-https",
    });

    const unlinked = protocol.recordPhysicalHeadsetResult({
      ...buildValidPhysicalMeasurementInput(),
      checkOverrides: {
        interaction_snap_ghost_and_haptics: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          notes: "손 핀치 놓기 직전 스냅 고스트가 끊김",
        },
      },
      observedIssues: [
        {
          id: "p0-1",
          severity: "P0",
          checkId: "interaction_snap_ghost_and_haptics",
          summaryKo: "핀치 해제 시 스냅 결합 실패",
          reproStepsKo: "Quest 3 손 추적으로 앞왼쪽 바퀴를 차축에 스냅",
          blocksAssembly: true,
          linkedIssueNumber: null,
          linkedPrNumber: null,
        },
      ],
    });

    expect(unlinked.evidence.overallHardwareStatus).toBe("failed");
    expect(unlinked.validation.valid).toBe(false);
    expect(unlinked.validation.issues.some((i) => i.code === "p0_blocker_unlinked")).toBe(true);

    const linked = protocol.recordPhysicalHeadsetResult({
      ...buildValidPhysicalMeasurementInput(),
      checkOverrides: {
        interaction_snap_ghost_and_haptics: {
          status: "fail",
          inputModeUsed: "hand-tracking",
          notes: "이슈 #224 연계 추적 중",
          blockerIssueNumber: 224,
        },
      },
      observedIssues: [
        {
          id: "p0-1",
          severity: "P0",
          checkId: "interaction_snap_ghost_and_haptics",
          summaryKo: "핀치 해제 시 스냅 결합 실패",
          reproStepsKo: "Quest 3 손 추적으로 앞왼쪽 바퀴를 차축에 스냅",
          blocksAssembly: true,
          linkedIssueNumber: 224,
          linkedPrNumber: null,
        },
      ],
    });

    expect(linked.evidence.overallHardwareStatus).toBe("failed");
    expect(linked.validation.valid).toBe(true);
    expect(linked.validation.summary.hardwareVerified).toBe(false);
    expect(linked.validation.summary.p0IssueCount).toBe(1);
  });

  it("provides a clean 4-wheel-car starter fixture with 4 axle mounts, 4 wheels, and 1 incompatible sensor block", () => {
    const project = createFourWheelCarAssemblyFixture();
    expect(project.world.planet).toBe("earth");
    expect(project.design?.joints).toEqual([]);
    expect((project.design?.instances ?? []).map((i) => i.id)).toEqual([
      "chassis-1",
      "wheel-fl",
      "wheel-fr",
      "wheel-rl",
      "wheel-rr",
      "sensor-block-1",
    ]);
    const chassis = (project.design?.parts ?? []).find((p) => p.id === "chassis");
    expect((chassis?.snap_points ?? []).filter((s) => s.kind === "axle_mount")).toHaveLength(4);
  });
});
