import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Project, Publish } from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import {
  buildGrabMoveReleaseScenario,
  buildPlaywrightInitPayload,
  buildViewerWalkAndInterruptionScenario,
  checkEmulatorCiGuard,
  createDevRuntimeConfig,
  createPlaywrightRuntimeSpec,
  DEFAULT_GRAB_MOVE_LEGS_Y_UP,
  expectedGrabFinalPositionYUp,
  getEmulatorDeviceProfile,
  installEmulatedNavigatorXr,
  maxAxisErrorM,
  META_QUEST_3_PROFILE_ID,
  META_QUEST_PRO_AR_PROFILE_ID,
  runGrabMoveReleaseScenario,
  runViewerWalkAndInterruptionScenario,
  summarizeFramePacing,
  validateEmulatorToolProvenance,
  validateLoopbackRequests,
  XR_CI_GUARD_EXIT_CODE,
  XR_EMULATOR_TOOL_PROVENANCE,
  XR_POSITION_TOLERANCE_M,
  XREmulatorCIHarness,
  type BrowserEmulatorTarget,
} from "../src/xr/emulator-ci/index.ts";
import { SharedSceneAdapter } from "../src/xr/index.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const REPO_ROOT = resolve(STUDIO_DIR, "..", "..");

function loadFourWheelCarProject(): Project {
  const raw = readFileSync(
    resolve(REPO_ROOT, "schemas", "examples", "Project.four-wheel-car.json"),
    "utf8",
  );
  return JSON.parse(raw) as Project;
}

function createCarScene(): {
  readonly scene: SharedSceneAdapter;
  readonly targetInstanceId: string;
  readonly targetStartYUp: { readonly x: number; readonly y: number; readonly z: number };
} {
  const project = loadFourWheelCarProject();
  const scene = new SharedSceneAdapter({
    projectId: "car-proj-xr01b",
    initialProject: project,
    initialRevision: 1,
  });
  const firstNode = scene.snapshot.nodes[0];
  if (!firstNode) {
    throw new Error("Project.four-wheel-car.json must have at least one instance");
  }
  return {
    scene,
    targetInstanceId: firstNode.instanceId,
    targetStartYUp: firstNode.xrPosition,
  };
}

describe("XR-01b emulator tool provenance and license registry (V5)", () => {
  it("passes provenance validation for all emulator/CI dependencies", () => {
    const res = validateEmulatorToolProvenance(XR_EMULATOR_TOOL_PROVENANCE);
    expect(res.valid).toBe(true);
    expect(res.errors).toEqual([]);
  });

  it("matches every recorded ledgerId and tarball sha256 against assets/LEDGER.csv and CREDITS.md", () => {
    const ledgerCsv = readFileSync(resolve(REPO_ROOT, "assets", "LEDGER.csv"), "utf8");
    const creditsMd = readFileSync(resolve(REPO_ROOT, "CREDITS.md"), "utf8");

    for (const tool of XR_EMULATOR_TOOL_PROVENANCE) {
      expect(ledgerCsv).toContain(`${tool.ledgerId},`);
      expect(ledgerCsv).toContain(tool.tarballSha256);
      expect(ledgerCsv).toContain(tool.license);
      expect(creditsMd).toContain(`### ${tool.ledgerId}`);
      expect(creditsMd).toContain(tool.tarballSha256);
    }
  });

  it("rejects missing required roles, bad hashes, and unapproved licenses", () => {
    const bad = validateEmulatorToolProvenance([
      {
        ...XR_EMULATOR_TOOL_PROVENANCE[0]!,
        license: "PROPRIETARY",
        tarballSha256: "sha256:not-hex" as `sha256:${string}`,
      },
    ]);
    expect(bad.valid).toBe(false);
    expect(bad.errors.some((e) => e.includes("Unapproved license"))).toBe(true);
    expect(bad.errors.some((e) => e.includes("Invalid sha256 hash"))).toBe(true);
    expect(bad.errors.some((e) => e.includes("Missing provenance record"))).toBe(true);
  });

  it("exposes verified Meta Quest 3 VR and AR profiles and rejects unknown IDs", () => {
    const vrProfile = getEmulatorDeviceProfile(META_QUEST_3_PROFILE_ID);
    expect(vrProfile.supportedModes).toContain("immersive-vr");
    expect(vrProfile.nominalFrameRateHz).toBe(120);

    const arProfile = getEmulatorDeviceProfile(META_QUEST_PRO_AR_PROFILE_ID);
    expect(arProfile.supportedModes).toContain("immersive-ar");

    expect(() => getEmulatorDeviceProfile("nonexistent-headset")).toThrow(/Unknown WebXR emulator/);
  });
});

describe("XR-01b local dev & Playwright CI runtime invariants", () => {
  it("enforces A0-02b IWER forceInstall, pmndrsEmulate=false, and local profiles path", () => {
    const cfg = createDevRuntimeConfig({ localProfilesPath: "profiles" });
    expect(cfg.forceInstall).toBe(true);
    expect(cfg.pmndrsEmulate).toBe(false);
    expect(cfg.localProfilesPath).toBe("/profiles/");
    expect(cfg.controllerModelLoading).toBe(false);

    const spec = createPlaywrightRuntimeSpec({ port: 4180 });
    expect(spec.loopbackHost).toBe("127.0.0.1");
    expect(spec.allowedOrigins).toEqual(["http://127.0.0.1:4180"]);
    expect(spec.enterButtonSelector).toBe('[data-testid="xr-enter-vr-button"]');
    expect(spec.guardRefusalExitCode).toBe(XR_CI_GUARD_EXIT_CODE);

    const initJson = JSON.parse(buildPlaywrightInitPayload(spec)) as Record<string, unknown>;
    expect(initJson.forceInstall).toBe(true);
    expect(initJson.pmndrsEmulate).toBe(false);
    expect(initJson.localProfilesPath).toBe("/profiles/");
  });

  it("enforces resource guard rule (CI=true or KINETRA_GUARD_PASSED=1, else exit code 3)", () => {
    const blocked = checkEmulatorCiGuard({});
    expect(blocked.allowed).toBe(false);
    expect(blocked.exitCode).toBe(3);
    expect(blocked.reason).toContain("resource guard");

    const blockedFalse = checkEmulatorCiGuard({ CI: "false", KINETRA_GUARD_PASSED: "0" });
    expect(blockedFalse.allowed).toBe(false);
    expect(blockedFalse.exitCode).toBe(3);

    expect(checkEmulatorCiGuard({ CI: "true" })).toEqual({
      allowed: true,
      reason: null,
      exitCode: 0,
    });
    expect(checkEmulatorCiGuard({ KINETRA_GUARD_PASSED: "1" })).toEqual({
      allowed: true,
      reason: null,
      exitCode: 0,
    });
  });

  it("audits loopback requests and flags any external CDN URL", () => {
    const clean = validateLoopbackRequests([
      "http://127.0.0.1:4173/",
      "http://127.0.0.1:4173/profiles/profilesList.json",
      "http://127.0.0.1:4173/profiles/meta-quest-touch-plus/profile.json",
      "data:image/png;base64,AAAA",
    ]);
    expect(clean.allLoopback).toBe(true);
    expect(clean.disallowedUrls).toEqual([]);
    expect(clean.requestedOrigins).toEqual(["http://127.0.0.1:4173"]);

    const leaked = validateLoopbackRequests([
      "http://127.0.0.1:4173/",
      "https://cdn.jsdelivr.net/npm/@webxr-input-profiles/assets@1.0/dist/profiles/profilesList.json",
    ]);
    expect(leaked.allLoopback).toBe(false);
    expect(leaked.disallowedUrls).toHaveLength(1);
    expect(leaked.disallowedUrls[0]).toContain("cdn.jsdelivr.net");
  });

  it("force-installs emulated navigator.xr over an existing Chromium stub and cleanly restores it", () => {
    const { scene } = createCarScene();
    const harness = new XREmulatorCIHarness({ sharedScene: scene });
    const nativeStub = { isSessionSupported: async () => false };
    const target: BrowserEmulatorTarget = {
      navigator: { xr: nativeStub, userAgent: "HeadlessChrome/158.0" },
    };

    const { result, uninstall } = installEmulatedNavigatorXr({
      target,
      xrSystem: harness.xrSystem,
      config: harness.runtimeConfig,
      getState: () => harness.getBridgeState(),
    });

    expect(result.installed).toBe(true);
    expect(result.nativeXrDetectedBeforeInstall).toBe(true);
    expect(target.navigator?.xr).toBe(harness.xrSystem);
    expect(target.__kinetraXrBridge?.config.forceInstall).toBe(true);
    expect(target.__kinetraXrBridge?.getState().deviceProfileId).toBe(META_QUEST_3_PROFILE_ID);

    uninstall();
    expect(target.navigator?.xr).toBe(nativeStub);
    expect(target.__kinetraXrBridge).toBeUndefined();
    scene.dispose();
  });
});

describe("XR-01b deterministic scripted grab-move-release & pose scenarios (CI)", () => {
  it("passes all A0-02b / XR-01b checks for scripted 3-leg grab-move-release and emits origin='xr' Core command", async () => {
    const { scene, targetInstanceId, targetStartYUp } = createCarScene();
    const published: Publish[] = [];
    const harness = new XREmulatorCIHarness({
      sharedScene: scene,
      deviceProfileId: META_QUEST_3_PROFILE_ID,
      frameIntervalMs: 1000 / 60,
      onPublishCommand: (msg) => published.push(msg),
    });

    const evidence = await runGrabMoveReleaseScenario(harness, {
      targetInstanceId,
      targetStartPositionYUp: targetStartYUp,
      hand: "right",
      moveLegsYUp: DEFAULT_GRAB_MOVE_LEGS_Y_UP,
      stepsPerLeg: 6,
      pacingFrames: 40,
    });

    expect(evidence.passed).toBe(true);
    for (const check of evidence.checks) {
      expect(check.passed, `check failed: ${check.name} (${check.detail})`).toBe(true);
    }
    expect(evidence.runtimeSource).toBe("emulator");
    expect(evidence.toolProvenanceIds).toContain("dep-iwer-2.8.0");
    expect(evidence.framePacing).not.toBeNull();
    expect(evidence.framePacing!.fps).toBeCloseTo(60, 6);
    expect(evidence.framePacing!.nominalFrameRateHz).toBe(120);
    expect(evidence.framePacing!.honestyNote).toContain("not a headset measurement");

    expect(published).toHaveLength(1);
    const msg = published[0]!;
    expect(msg.type).toBe("publish");
    expect(msg.origin).toBe("xr");
    expect(msg.command.type).toBe("move_instance");
    if (msg.command.type === "move_instance") {
      expect(msg.command.id).toBe(targetInstanceId);
      // Net commanded delta in +Y-up: (+0.20, +0.20, -0.25) -> in Kinetra +Z-up: (+0.20, +0.25, +0.20)
      const originalNode = scene.snapshot.nodeById[targetInstanceId]!;
      expect(msg.command.pose.position.x).toBeCloseTo(originalNode.kinetraPosition.x + 0.2, 6);
      expect(msg.command.pose.position.y).toBeCloseTo(originalNode.kinetraPosition.y + 0.25, 6);
      expect(msg.command.pose.position.z).toBeCloseTo(originalNode.kinetraPosition.z + 0.2, 6);
    }

    // Bridge state remains JSON-serialisable for Playwright page.evaluate consumption.
    const serialized = JSON.parse(JSON.stringify(harness.getBridgeState())) as Record<
      string,
      unknown
    >;
    expect(serialized.grabStarts).toBe(1);
    expect(serialized.grabEnds).toBe(1);
    expect(serialized.emittedCommandsCount).toBe(1);

    await harness.dispose();
    scene.dispose();
  });

  it("is bit-for-bit deterministic across repeated independent CI runs", async () => {
    const runOnce = async () => {
      const { scene, targetInstanceId, targetStartYUp } = createCarScene();
      const harness = new XREmulatorCIHarness({
        sharedScene: scene,
        frameIntervalMs: 16,
      });
      const evidence = await runGrabMoveReleaseScenario(harness, {
        targetInstanceId,
        targetStartPositionYUp: targetStartYUp,
        pacingFrames: 20,
      });
      await harness.dispose();
      scene.dispose();
      return {
        passed: evidence.passed,
        totalFrames: evidence.totalFrames,
        afterReleaseYUp: evidence.checkpoints["after_release"]?.instancePositionsYUp[targetInstanceId],
        afterReleaseZUp:
          evidence.checkpoints["after_release"]?.instancePositionsKinetraZUp[targetInstanceId],
        emitted: evidence.emittedMessages,
      };
    };

    const run1 = await runOnce();
    const run2 = await runOnce();
    expect(run1).toEqual(run2);
    expect(run1.passed).toBe(true);
  });

  it("does not grab a part when squeezing far outside the grab sphere", async () => {
    const { scene, targetInstanceId, targetStartYUp } = createCarScene();
    const harness = new XREmulatorCIHarness({ sharedScene: scene });

    await harness.enterSession("immersive-vr");
    harness.stepFrames(1);
    // Position controller 2.5 metres away from the target part.
    harness.setControllerPositionYUp("right", {
      x: targetStartYUp.x + 2.5,
      y: targetStartYUp.y + 1.0,
      z: targetStartYUp.z,
    });
    harness.setControllerButton("right", "squeeze", 1);
    harness.stepFrames(2);
    harness.setControllerPositionYUp("right", {
      x: targetStartYUp.x + 3.0,
      y: targetStartYUp.y + 1.0,
      z: targetStartYUp.z,
    });
    harness.stepFrames(2);
    harness.setControllerButton("right", "squeeze", 0);
    harness.stepFrames(1);

    expect(harness.recordedGrabEvents).toHaveLength(0);
    expect(harness.publishedMessages).toHaveLength(0);
    const finalPos = harness.getInstancePositionYUp(targetInstanceId)!;
    expect(maxAxisErrorM(finalPos, targetStartYUp)).toBe(0);

    await harness.dispose();
    scene.dispose();
  });

  it("tracks scripted viewer head-pose walk (+Y-up → +Z-up) and handles headset-initiated interruption", async () => {
    const { scene } = createCarScene();
    const harness = new XREmulatorCIHarness({ sharedScene: scene });

    const evidence = await runViewerWalkAndInterruptionScenario(harness);
    expect(evidence.passed).toBe(true);
    for (const check of evidence.checks) {
      expect(check.passed, `check failed: ${check.name} (${check.detail})`).toBe(true);
    }

    const walked = evidence.checkpoints["walked_pose"];
    expect(walked?.viewerPoseYUp?.position).toEqual({ x: 0.4, y: 1.65, z: -0.8 });
    expect(walked?.viewerPoseKinetraZUp?.position).toEqual({ x: 0.4, y: 0.8, z: 1.65 });
    expect(evidence.finalSessionState.fallbackReason).toBe("session_interrupted");

    await harness.dispose();
    scene.dispose();
  });

  it("supports immersive-ar sessions on the Passthrough AR profile and pure math helpers", async () => {
    const { scene } = createCarScene();
    const harness = new XREmulatorCIHarness({
      sharedScene: scene,
      deviceProfileId: META_QUEST_PRO_AR_PROFILE_ID,
    });

    const state = await harness.enterSession("immersive-ar");
    expect(state.phase).toBe("active");
    expect(state.mode).toBe("immersive-ar");
    expect(state.metrics.nominalFrameRateHz).toBe(90);

    const expected = expectedGrabFinalPositionYUp(
      { x: 1, y: 2, z: 3 },
      { x: 0, y: 0, z: 0 },
      { x: 0.5, y: -1, z: 2 },
    );
    expect(expected).toEqual({ x: 1.5, y: 1, z: 5 });
    expect(maxAxisErrorM({ x: 1, y: 2, z: 3 }, { x: 1, y: 2.00005, z: 3 })).toBeLessThan(
      XR_POSITION_TOLERANCE_M,
    );

    const pacing = summarizeFramePacing([0, 10, 20, 30, 130], 90);
    expect(pacing.frames).toBe(5);
    expect(pacing.maxIntervalMs).toBe(100);
    expect(() => summarizeFramePacing([0], 90)).toThrow(/at least two/);

    const scenario = buildGrabMoveReleaseScenario({
      targetInstanceId: scene.snapshot.nodes[0]!.instanceId,
      targetStartPositionYUp: scene.snapshot.nodes[0]!.xrPosition,
    });
    expect(scenario.steps.length).toBeGreaterThan(10);

    const walkScenario = buildViewerWalkAndInterruptionScenario(META_QUEST_PRO_AR_PROFILE_ID);
    expect(walkScenario.deviceProfileId).toBe(META_QUEST_PRO_AR_PROFILE_ID);

    await harness.dispose();
    scene.dispose();
  });
});
