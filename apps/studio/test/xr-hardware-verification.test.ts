import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  createUnverifiedHardwareEvidenceTemplate,
  summarizeHardwareVerification,
  validateHardwareVerificationEvidence,
  XR_REQUIRED_HARDWARE_TARGETS,
  XR_REQUIRED_TRANSPORTS,
  XR_VERIFICATION_CHECK_IDS,
  XR_VERIFICATION_CHECK_SPECS,
  XR_VERIFICATION_SCHEMA_PROVENANCE,
  XR_VERIFICATION_SCHEMA_VERSION,
  XR_VERIFICATION_UNVERIFIED_TAG,
  type XRHardwareVerificationEvidence,
} from "../src/xr/verification/index.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../..");
const RUNBOOK_PATH = resolve(REPO_ROOT, "docs/process/xr-hardware-verification.md");
const SCHEMA_PATH = resolve(REPO_ROOT, "apps/studio/src/xr/verification/evidence.schema.json");

function buildVerifiedPhysicalEvidence(): XRHardwareVerificationEvidence {
  const base = createUnverifiedHardwareEvidenceTemplate({
    captureId: "quest3-lan-https-2026-12-09",
    modelId: "meta-quest-3",
    transport: "lan-https",
    issueId: "XR-07a",
    issueNumber: 223,
    gitCommitSha: "8ec688c",
    operator: "founder",
    capturedAtIso: "2026-12-09T12:00:00Z",
  });

  return {
    ...base,
    overallHardwareStatus: "verified",
    honestyBannerKo: "Meta Quest 3 실기 검증 완료 (LAN HTTPS + adb reverse)",
    headset: {
      ...base.headset,
      osVersion: "Horizon OS v72",
      browserName: "Meta Quest Browser",
      browserVersion: "36.0",
      userAgent: "Mozilla/5.0 (X11; Linux x86_64; Quest 3) OculusBrowser/36.0",
      webXrSupported: true,
      handTrackingSupported: true,
      nominalRefreshRateHz: 90,
    },
    host: {
      ...base.host,
      hostOs: "macOS 15.2 arm64",
      studioOrigin: "https://192.168.0.10:5173",
      coreHubUrl: "wss://192.168.0.10:8799",
      sttBackend: "whisper-local-small",
    },
    checks: base.checks.map((check) => ({
      ...check,
      status: "pass",
      statusTag: "실기 통과",
      transportUsed: check.id === "conn_adb_reverse_loopback" ? "adb-reverse" : "lan-https",
      inputModeUsed: "hand-tracking",
      verifiedOnHardware: true,
      observedLatencyMs: 14.2,
      observedFps: 88.5,
      notes: "Quest 3 실기에서 정상 동작 확인",
      blockerIssueNumber: null,
      artifactRefs: ["vid-e2e-car"],
    })),
    metrics: {
      assemblyDurationS: 142.5,
      voiceEditCount: 1,
      meanFps: 88.5,
      p50FrameTimeMs: 11.2,
      p99FrameTimeMs: 15.8,
      droppedFrameCount: 2,
      handTrackingDropCount: 0,
      coreHubRoundTripMs: 8.4,
      sttEndToEndMs: 620,
      badge: "measured-hardware",
      honestyNoteKo: "Meta Quest 3 OVR Metrics 실측값",
    },
    artifacts: [
      {
        id: "vid-e2e-car",
        kind: "video",
        pathOrUrl: "docs/research/xr-quest3-4wheel-demo.mp4",
        sha256: "a".repeat(64),
        capturedAtIso: "2026-12-09T12:00:00Z",
        descriptionKo: "Quest 3 실기 4륜차 조립 및 음성 수정 1건 영상",
      },
    ],
    observedIssues: [],
    goDecisionNoteKo: "Quest 3 실기 12항목 통과, S1 Go XR 근거 확보.",
  };
}

describe("XR-07 physical hardware verification schema, runbook & validator", () => {
  it("keeps unverified template honest with [확인 필요] and null measured metrics", () => {
    const template = createUnverifiedHardwareEvidenceTemplate({
      captureId: "quest3-pending-baseline",
      modelId: "meta-quest-3",
      transport: "lan-https",
    });

    expect(template.schemaVersion).toBe(XR_VERIFICATION_SCHEMA_VERSION);
    expect(template.overallHardwareStatus).toBe("unverified");
    expect(template.honestyBannerKo).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
    expect(template.checks).toHaveLength(XR_VERIFICATION_CHECK_IDS.length);
    expect(template.metrics.meanFps).toBeNull();
    expect(template.metrics.assemblyDurationS).toBeNull();
    expect(template.metrics.badge).toBe("unverified");
    expect(XR_VERIFICATION_SCHEMA_PROVENANCE.badge).toBe("default");

    const validation = validateHardwareVerificationEvidence(template);
    expect(validation.valid).toBe(true);
    expect(validation.issues).toEqual([]);
    expect(validation.summary.hardwareVerified).toBe(false);
    expect(validation.summary.unverified).toBe(XR_VERIFICATION_CHECK_IDS.length);
    expect(validation.summary.statusTag).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
  });

  it("supports both required S1 hardware targets (Quest 3, Quest Pro) and required transports (LAN HTTPS, adb reverse)", () => {
    expect(XR_REQUIRED_HARDWARE_TARGETS).toEqual(["meta-quest-3", "meta-quest-pro"]);
    expect(XR_REQUIRED_TRANSPORTS).toEqual(["lan-https", "adb-reverse"]);

    for (const modelId of XR_REQUIRED_HARDWARE_TARGETS) {
      for (const transport of XR_REQUIRED_TRANSPORTS) {
        const evidence = createUnverifiedHardwareEvidenceTemplate({
          captureId: `${modelId}-${transport}-check`,
          modelId,
          transport,
        });
        const result = validateHardwareVerificationEvidence(evidence);
        expect(result.valid).toBe(true);
        expect(evidence.headset.modelId).toBe(modelId);
        expect(evidence.host.transport).toBe(transport);
      }
    }
  });

  it("rejects emulator runs claiming physical hardware verification", () => {
    const fakeVerified = {
      ...buildVerifiedPhysicalEvidence(),
      hardwareMode: "emulator-baseline" as const,
    };

    const result = validateHardwareVerificationEvidence(fakeVerified);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.code === "emulator_cannot_verify_hardware")).toBe(true);
    expect(result.summary.hardwareVerified).toBe(false);
  });

  it("rejects unverified checks that omit the explicit [확인 필요] tag", () => {
    const template = createUnverifiedHardwareEvidenceTemplate({
      captureId: "missing-tag-test",
    });
    const mutated: XRHardwareVerificationEvidence = {
      ...template,
      honestyBannerKo: "헤드셋 대기 중",
      checks: template.checks.map((c, idx) =>
        idx === 0 ? { ...c, statusTag: "미측정" } : c,
      ),
    };

    const result = validateHardwareVerificationEvidence(mutated);
    expect(result.valid).toBe(false);
    const missingTags = result.issues.filter((i) => i.code === "unverified_tag_missing");
    expect(missingTags.length).toBeGreaterThanOrEqual(2);
  });

  it("validates a complete physical headset verification capture with video and measured metrics", () => {
    const verified = buildVerifiedPhysicalEvidence();
    const result = validateHardwareVerificationEvidence(verified);

    expect(result.valid).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.summary.hardwareVerified).toBe(true);
    expect(result.summary.passed).toBe(XR_VERIFICATION_CHECK_IDS.length);
    expect(result.summary.unverified).toBe(0);
  });

  it("rejects verified status when video artifact, measured metrics, or required checks are missing", () => {
    const incomplete = buildVerifiedPhysicalEvidence();
    const withoutVideoAndMetrics: XRHardwareVerificationEvidence = {
      ...incomplete,
      artifacts: [],
      checks: incomplete.checks.slice(0, incomplete.checks.length - 1),
      metrics: {
        ...incomplete.metrics,
        meanFps: null,
        assemblyDurationS: null,
      },
    };

    const result = validateHardwareVerificationEvidence(withoutVideoAndMetrics);
    expect(result.valid).toBe(false);
    const codes = new Set(result.issues.map((i) => i.code));
    expect(codes.has("missing_required_check")).toBe(true);
    expect(codes.has("missing_verified_metrics")).toBe(true);
    expect(codes.has("missing_verified_artifact")).toBe(true);
  });

  it("requires P0 assembly-blocking observed issues to link a GitHub issue number", () => {
    const template = createUnverifiedHardwareEvidenceTemplate({
      captureId: "p0-blocker-check",
    });
    const withUnlinkedP0: XRHardwareVerificationEvidence = {
      ...template,
      observedIssues: [
        {
          id: "obs-1",
          severity: "P0",
          checkId: "interaction_grab_direct_and_ray",
          summaryKo: "핀치 잡기 해제 시 부품 위치 튐",
          reproStepsKo: "Quest 3에서 손 핀치로 차체 잡기 후 놓기",
          blocksAssembly: true,
          linkedIssueNumber: null,
          linkedPrNumber: null,
        },
      ],
    };

    const result = validateHardwareVerificationEvidence(withUnlinkedP0);
    expect(result.valid).toBe(false);
    expect(result.issues.some((i) => i.code === "p0_blocker_unlinked")).toBe(true);

    const summary = summarizeHardwareVerification(withUnlinkedP0);
    expect(summary.p0IssueCount).toBe(1);
  });

  it("keeps JSON Schema and runbook markdown synchronized with all canonical check IDs", () => {
    const schemaRaw = readFileSync(SCHEMA_PATH, "utf-8");
    const schema = JSON.parse(schemaRaw) as {
      properties: {
        checks: {
          minItems: number;
          items: { properties: { id: { enum: string[] } } };
        };
        headset: {
          properties: { modelId: { enum: string[] } };
        };
        host: {
          properties: { transport: { enum: string[] } };
        };
      };
    };

    expect(schema.properties.checks.minItems).toBe(XR_VERIFICATION_CHECK_IDS.length);
    expect(schema.properties.checks.items.properties.id.enum).toEqual([...XR_VERIFICATION_CHECK_IDS]);
    expect(schema.properties.headset.properties.modelId.enum).toContain("meta-quest-3");
    expect(schema.properties.headset.properties.modelId.enum).toContain("meta-quest-pro");
    expect(schema.properties.host.properties.transport.enum).toContain("lan-https");
    expect(schema.properties.host.properties.transport.enum).toContain("adb-reverse");

    const runbook = readFileSync(RUNBOOK_PATH, "utf-8");
    expect(runbook).toContain("Meta Quest 3");
    expect(runbook).toContain("Meta Quest Pro");
    expect(runbook).toContain("lan-https");
    expect(runbook).toContain("adb-reverse");
    expect(runbook).toContain(XR_VERIFICATION_UNVERIFIED_TAG);
    for (const spec of XR_VERIFICATION_CHECK_SPECS) {
      expect(runbook).toContain(`\`${spec.id}\``);
    }
  });
});
