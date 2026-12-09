import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BodyPose,
  Frame,
  MissingDefinition,
  PlatformTag,
  Project,
  Quaternion,
} from "@kinetra/schemas";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import { sha256BinaryDigest } from "../src/camera/frame-capture.ts";
import {
  HALO_PLAY_PAGE_COPY,
  HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS,
  HaloPlayPage,
  HaloPlayPageController,
  SC09_MAX_PERSISTENT_CONTROLS,
  SC09_P1_PERSISTENT_CONTROLS,
  auditPlayPageText,
  buildPlayPageVerdictInput,
  buildPlayPlatformDisplay,
  buildPlayProvenanceSummary,
  buildStudioForkPayload,
  classifyPlayPageError,
  estimatePlayPageFirstFrameBudget,
  extractPlayPageMarkers,
  interpolateReplayFrame,
  parseSharePlayUrl,
  slerpQuat,
  type HaloPlayStudioForkPayload,
} from "../src/halo/play-page.ts";
import {
  OfflineShareBundleAdapter,
  PLATFORM_TAG_COMPONENTS,
  ShareBundlePublisher,
  type BuiltShareBundle,
  type ShareBundleAsset,
  type ShareBundleFiles,
  type ShareBundleVerdictInput,
} from "../src/halo/share-bundle.ts";
import { VERDICT_CARD_COPY, computeWilsonCi } from "../src/verdict/card.ts";

Reflect.set(globalThis, "IS_REACT_ACT_ENVIRONMENT", true);

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");
const TEXT_ENCODER = new TextEncoder();

const PLATFORM_LINUX: PlatformTag = {
  os: { kind: "linux", kernel_release: "6.8.0" },
  cpu: { architecture: "x86_64", model: "AMD EPYC 7763" },
  image_digest: "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  engine: {
    name: "mujoco",
    version: "4.0.0",
    distribution: "wheel",
    artifact_hash: "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
  },
  runtime: { python: "3.12.7", numpy: "2.5.4" },
  core_build: { commit: "e21bb0e" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.004,
    substeps_per_tick: 1,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

const PLATFORM_MACOS: PlatformTag = {
  ...PLATFORM_LINUX,
  os: { kind: "darwin", kernel_release: "24.6.0" },
  cpu: { architecture: "arm64", model: "Apple M2 Pro" },
  image_digest: null,
};

function quatFromAxisAngle(ax: number, ay: number, az: number, angleRad: number): Quaternion {
  const norm = Math.hypot(ax, ay, az);
  const half = angleRad * 0.5;
  const s = Math.sin(half) / norm;
  return { x: ax * s, y: ay * s, z: az * s, w: Math.cos(half) };
}

function makeProject(planet: "earth" | "mars" | "moon" = "mars"): Project {
  const source = {
    ref: "Kinetra H-03b play-page test fixture",
    locator: "apps/studio/test/play-page.test.ts",
    declared_by: "test-author",
  };
  return {
    world: { planet },
    design: {
      materials: [
        {
          id: "al-6061",
          name: "Aluminum 6061",
          density: { value: 2700, unit: "kg/m^3", badge: "declared", source },
          yield_strength: { value: 276e6, unit: "Pa", badge: "declared", source },
          elastic_modulus: { value: 68.9e9, unit: "Pa", badge: "declared", source },
          friction: { value: 0.61, unit: "1", badge: "declared", source },
        },
      ],
      instances: [
        {
          id: "chassis-1",
          part: "chassis-box",
          material: "al-6061",
          pose: {
            badge: "declared",
            source,
            position: { x: 0, y: 0, z: 0.4 },
            orientation: { x: 0, y: 0, z: 0, w: 1 },
          },
        },
      ],
    },
  };
}

function makeFrames(options: {
  readonly runId?: string;
  readonly bodyCount?: number;
  readonly durationS?: number;
  readonly fps?: number;
  readonly withEvents?: boolean;
} = {}): Frame[] {
  const runId = options.runId ?? "run-h03b-001";
  const bodyCount = options.bodyCount ?? 5;
  const durationS = options.durationS ?? 2.0;
  const fps = options.fps ?? 30;
  const count = Math.floor(durationS * fps) + 1;
  const frames: Frame[] = [];
  const names = ["chassis", "wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"];

  for (let i = 0; i < count; i += 1) {
    const t = Math.round((i / fps) * 1e9) / 1e9;
    const poses: BodyPose[] = [];
    for (let b = 0; b < bodyCount; b += 1) {
      poses.push({
        body: names[b] ?? `body_${b}`,
        position: {
          x: t * 2.0 + b * 0.2,
          y: Math.sin(t + b) * 0.1,
          z: 0.4 + Math.abs(Math.sin(t * 1.2)) * 0.3,
        },
        orientation: quatFromAxisAngle(0, 0, 1, t * 0.8 + b * 0.25),
      });
    }
    const events: Frame["events"] = [];
    if (options.withEvents && i === Math.floor(count / 3)) {
      events.push({
        kind: "propellant_depleted",
        tick: i,
        actuator: "thruster_main",
        tank: "tank_main",
        requested: { value: 1200, unit: "N" },
        available: { value: 0, unit: "N" },
        remaining: { value: 0, unit: "kg" },
        unmet: true,
      });
    }
    if (options.withEvents && i === Math.floor((count * 2) / 3)) {
      events.push({
        kind: "break",
        tick: i,
        reason: "over_threshold",
        joint: "suspension_fl",
        load: { value: 5800, unit: "N" },
        threshold: { value: 5000, unit: "N" },
      });
    }
    frames.push({
      type: "frame",
      run_id: runId,
      tick: i,
      sim_time_s: t,
      poses,
      events,
    });
  }
  return frames;
}

function makeFeasibleVerdict(planet: "earth" | "mars" | "moon" = "mars"): ShareBundleVerdictInput {
  const nSamples = 500;
  const nMet = 76;
  const nFailed = 424;
  const ci = computeWilsonCi(nMet, nSamples);
  return {
    kind: "valid",
    planet,
    platform: PLATFORM_LINUX,
    seed: 42,
    durationS: 2.0,
    timestepS: 0.004,
    nMet,
    nFailed,
    nUndetermined: 0,
    ciMethod: "wilson_95",
    badge: "sim",
    verdict: {
      kind: "valid",
      code: "FEASIBLE_FOUND",
      pSuccess: ci.p,
      ciLow: ci.low,
      ciHigh: ci.high,
      sampleCount: nSamples,
      sensitivityTop: "노즐별 추력 잡음",
      computedAt: "2026-12-09T09:00:00Z",
      keyAssumptions: [
        {
          id: "nozzle_thrust",
          label: "노즐당 추력",
          valueText: "8",
          unit: "kN",
          badge: "declared",
          modifier: "카탈로그 밖",
        },
      ],
    },
  };
}

function buildVerifiedBundle(options: {
  readonly planet?: "earth" | "mars" | "moon";
  readonly verdict?: ShareBundleVerdictInput;
  readonly withAsset?: boolean;
  readonly withEvents?: boolean;
  readonly durationS?: number;
  readonly fps?: number;
} = {}): BuiltShareBundle {
  const planet = options.planet ?? "mars";
  const publisher = new ShareBundlePublisher();
  const assetBytes = TEXT_ENCODER.encode("mesh-payload-bytes");
  const assets: readonly ShareBundleAsset[] = options.withAsset
    ? [
        {
          id: "rover-shell",
          kind: "mesh",
          filename: "rover-shell.glb",
          imported: true,
          byteLength: assetBytes.byteLength,
          contentHash: sha256BinaryDigest(assetBytes),
          badge: "cite",
          source: {
            ref: "NASA Open 3D Rover Reference",
            url: "https://nasa3d.arc.nasa.gov/detail/mars-rover",
            license: "CC0-1.0",
          },
          data: assetBytes,
        },
      ]
    : [];

  return publisher.build({
    projectId: "mars-lander-demo",
    projectName: "화성 착륙 로버 데모",
    project: makeProject(planet),
    seed: 42,
    frames: makeFrames({
      durationS: options.durationS ?? 2.0,
      fps: options.fps ?? 30,
      withEvents: options.withEvents ?? true,
    }),
    platform: PLATFORM_LINUX,
    verdict: options.verdict ?? makeFeasibleVerdict(planet),
    assets,
  });
}

// ---------------------------------------------------------------------------
// 1. Pure Helpers: URL Parsing, Interpolation, Markers, Budget & Literal Hygiene
// ---------------------------------------------------------------------------

describe("H-03b pure helpers (interpolation, URL parsing, markers, A0-05 budget)", () => {
  it("parses share play URLs including compact v1j tokens and rejects malformed hashes", () => {
    const bundle = buildVerifiedBundle();
    const parsed = parseSharePlayUrl(bundle.playUrl);
    expect(parsed.version).toBe(1);
    expect(parsed.runtime).toBe("web");
    expect(parsed.mode).toBe("recorded_replay");
    expect(parsed.planet).toBe("mars");
    expect(parsed.projectId).toBe("mars-lander-demo");
    expect(parsed.bundleId).toBe(bundle.bundleId);
    expect(parsed.expectedHash).toBe(bundle.contentHash);
    expect(parsed.tokenSummary?.bundle_asset_hash).toBe(bundle.contentHash);

    expect(() =>
      parseSharePlayUrl("https://play.kinetra.app/play?hash=not-a-sha256"),
    ).toThrow(/sha256/);
  });

  it("interpolates poses deterministically via linear_slerp without mutating recorded frames", () => {
    const frames = makeFrames({ durationS: 1.0, fps: 10, bodyCount: 2 });
    const hashBefore = computeTrajectoryHash(frames);

    const mid = interpolateReplayFrame(frames, 0.05);
    expect(mid).not.toBeNull();
    expect(mid!.leftFrameIndex).toBe(0);
    expect(mid!.rightFrameIndex).toBe(1);
    expect(mid!.alpha).toBeCloseTo(0.5, 5);
    expect(mid!.poses[0]!.position.x).toBeCloseTo(
      (frames[0]!.poses[0]!.position.x + frames[1]!.poses[0]!.position.x) * 0.5,
      6,
    );

    // Clamps cleanly at boundaries without extrapolating
    const beforeStart = interpolateReplayFrame(frames, -5);
    expect(beforeStart!.simTimeS).toBe(frames[0]!.sim_time_s);
    const afterEnd = interpolateReplayFrame(frames, 999);
    expect(afterEnd!.simTimeS).toBe(frames[frames.length - 1]!.sim_time_s);

    // SLERP handles antipodal quaternions cleanly along shortest arc
    const q = quatFromAxisAngle(0, 0, 1, 0.5);
    const negQ: Quaternion = { x: -q.x, y: -q.y, z: -q.z, w: -q.w };
    const slerped = slerpQuat(q, negQ, 0.5);
    expect(Math.hypot(slerped.x, slerped.y, slerped.z, slerped.w)).toBeCloseTo(1, 6);

    expect(computeTrajectoryHash(frames)).toBe(hashBefore);
  });

  it("extracts J-06 failure/break markers with canonical glyphs and timestamps", () => {
    const frames = makeFrames({ durationS: 2.0, fps: 30, withEvents: true });
    const markers = extractPlayPageMarkers(frames);
    expect(markers.length).toBe(2);
    expect(markers[0]!.kind).toBe("propellant_depleted");
    expect(markers[0]!.glyph).toBe("▲");
    expect(markers[0]!.labelKo).toContain("추진제 고갈");
    expect(markers[1]!.kind).toBe("break");
    expect(markers[1]!.glyph).toBe("✕");
    expect(markers[1]!.labelKo).toContain("파단");
  });

  it("estimates A0-05 cold-load first-frame budget for reference 5-body 4.5 s bundle within Fast 4G (3 s) and Slow 4G (10 s)", () => {
    const refBundle = buildVerifiedBundle({ durationS: 4.5, fps: 250, withEvents: false });
    const report = estimatePlayPageFirstFrameBudget(refBundle.files, refBundle.manifest, 12);
    expect(report.bodyCount).toBe(5);
    expect(report.storageFps).toBe(30);
    expect(report.poseEncoding).toBe("quantized_f32_s3_i16");
    expect(report.fast4gEstimatedFirstFrameMs).toBeLessThanOrEqual(
      HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS.fast4gMaxMs,
    );
    expect(report.slow4gEstimatedFirstFrameMs).toBeLessThanOrEqual(
      HALO_PLAY_PAGE_LOAD_THRESHOLDS_MS.slow4gMaxMs,
    );
    expect(report.meetsFast4gThreshold).toBe(true);
    expect(report.meetsSlow4gThreshold).toBe(true);
    expect(report.badge).toBe("estimate");
  });

  it("contains zero hardcoded gravity or liquid density literals in play-page.ts", () => {
    const src = readFileSync(resolve(STUDIO_DIR, "src/halo/play-page.ts"), "utf-8");
    const forbidden = [/\b9\.81\b/, /\b9\.80665\b/, /\b3\.72\b/, /\b3\.71\b/, /\b1\.62\b/, /\b998\.2\b/, /\b1025\b/, /\b1026\b/];
    for (const pattern of forbidden) {
      expect(src).not.toMatch(pattern);
    }
  });
});

// ---------------------------------------------------------------------------
// 2. HaloPlayPageController: Verification, Playback, Tampering & Fork Export
// ---------------------------------------------------------------------------

describe("HaloPlayPageController (loading, integrity verification, playback, fork)", () => {
  it("loads and verifies a built bundle with FEASIBLE_FOUND verdict, H1 PlatformTag, and V5 provenance without auto-playing", async () => {
    const bundle = buildVerifiedBundle({ withAsset: true });
    const ctrl = new HaloPlayPageController({
      referencePlatform: PLATFORM_LINUX,
      attemptCounts: {
        successCount: 1,
        totalCount: 3,
        badge: "sim",
        unit: "건",
        definitionLabel: "기록된 시도",
      },
    });

    const state = await ctrl.load({ kind: "built", bundle });
    expect(state.status).toBe("ready");
    expect(state.transport).toBe("ready");
    expect(state.primaryButtonLabel).toBe(HALO_PLAY_PAGE_COPY.playActionLabel);
    expect(state.currentFrameIndex).toBe(0);
    expect(state.hasVerdict).toBe(true);
    expect(state.isVerdictLocked).toBe(true);
    expect(state.verdictViewModel?.statusDescriptor?.status).toBe("FEASIBLE_FOUND");
    expect(state.verdictViewModel?.wilsonCi?.percentText).toBe("15.2%");
    expect(state.platformDisplay?.components).toHaveLength(PLATFORM_TAG_COMPONENTS.length);
    expect(state.platformDisplay?.referenceComparison).toBe("match");
    expect(state.platformDisplay?.mismatchNotice).toBeNull();
    expect(state.provenance?.verifiedAssetCount).toBe(1);
    expect(state.provenance?.importedAssetCount).toBe(1);
    expect(state.attemptCounts?.totalCount).toBe(3);
  });

  it("loads from OfflineShareBundleAdapter and share URL fetcher, and reports H2/H5 platform mismatch honestly", async () => {
    const adapter = new OfflineShareBundleAdapter();
    const publisher = new ShareBundlePublisher({ adapter });
    const { bundle, published } = await publisher.publish({
      projectId: "moon-hopper",
      projectName: "달 호퍼",
      project: makeProject("moon"),
      seed: 7,
      frames: makeFrames({ durationS: 1.5, fps: 30 }),
      platform: PLATFORM_LINUX,
      verdict: makeFeasibleVerdict("moon"),
    });

    const ctrl = new HaloPlayPageController({ referencePlatform: PLATFORM_MACOS });
    const state = await ctrl.load({
      kind: "url",
      url: published.playUrl,
      fetcher: async (id) => adapter.fetch(id),
    });

    expect(state.status).toBe("ready");
    expect(state.bundleId).toBe(bundle.bundleId);
    expect(state.platformDisplay?.referenceComparison).toBe("not_comparable");
    expect(state.platformDisplay?.differingComponents).toContain("os");
    expect(state.platformDisplay?.differingComponents).toContain("cpu");
    expect(state.platformDisplay?.mismatchNotice).toBe(HALO_PLAY_PAGE_COPY.platformMismatchNotice);
  });

  it("replays deterministically across play, pause, speed changes, seek, step, marker jump, and replay while keeping trajectory hash invariant", async () => {
    const bundle = buildVerifiedBundle({ durationS: 2.0, fps: 30, withEvents: true });
    const ctrl = new HaloPlayPageController();
    await ctrl.load({ kind: "built", bundle });

    const initialHash = ctrl.getState().trajectoryHash;
    expect(initialHash).toMatch(/^sha256:[0-9a-f]{64}$/);

    ctrl.play();
    expect(ctrl.getState().transport).toBe("playing");
    expect(ctrl.getState().primaryButtonLabel).toBe(HALO_PLAY_PAGE_COPY.pauseActionLabel);

    // Advance 500 ms at 1x -> 0.5 s
    ctrl.advanceWallTimeMs(500);
    expect(ctrl.getState().currentSimTimeS).toBeCloseTo(0.5, 4);

    // Switch viewing speed to 2x and advance 500 ms -> +1.0 s (total 1.5 s)
    ctrl.setSpeed(2);
    expect(ctrl.getState().speed).toBe(2);
    expect(ctrl.getState().speedLabel).toBe("2×");
    ctrl.advanceWallTimeMs(500);
    expect(ctrl.getState().currentSimTimeS).toBeCloseTo(1.5, 4);

    // Advance past end -> stops cleanly with "↺ 다시 재생"
    ctrl.advanceWallTimeMs(1000);
    expect(ctrl.getState().transport).toBe("ended");
    expect(ctrl.getState().primaryButtonLabel).toBe(HALO_PLAY_PAGE_COPY.replayActionLabel);
    expect(ctrl.getState().currentSimTimeS).toBeCloseTo(2.0, 4);

    // Replay resets to t=0 and resumes playing
    ctrl.togglePlayPause();
    expect(ctrl.getState().transport).toBe("playing");
    expect(ctrl.getState().currentSimTimeS).toBe(0);

    // Jump to failure marker & step frame
    const firstMarker = ctrl.getState().markers[0]!;
    ctrl.jumpToMarker(firstMarker.id);
    expect(ctrl.getState().activeMarkerId).toBe(firstMarker.id);
    expect(ctrl.getState().currentSimTimeS).toBeCloseTo(firstMarker.simTimeS, 4);

    ctrl.stepFrames(1);
    expect(ctrl.getState().transport).toBe("paused");

    // V4 invariance check: trajectory hash never changed
    const invariance = ctrl.verifyTrajectoryInvariance();
    expect(invariance.unchanged).toBe(true);
    expect(invariance.currentHash).toBe(initialHash);
  });

  it("handles tampered poses.bin, tampered manifest contentHash, untagged PlatformTag, missing bundle, and unsupported browser honestly", async () => {
    const bundle = buildVerifiedBundle();

    // 1. Tampered poses.bin
    const tamperedPoses = new Uint8Array(bundle.files["poses.bin"]);
    tamperedPoses[tamperedPoses.byteLength - 1] = tamperedPoses[tamperedPoses.byteLength - 1]! ^ 0xff;
    const tamperedFiles: ShareBundleFiles = {
      ...bundle.files,
      "poses.bin": tamperedPoses,
    };
    const ctrl1 = new HaloPlayPageController();
    const s1 = await ctrl1.load({ kind: "files", files: tamperedFiles });
    expect(s1.status).toBe("error");
    expect(s1.error?.kind).toBe("tampered");
    expect(s1.error?.code).toBe("CONTENT_HASH_MISMATCH");
    expect(s1.frames).toHaveLength(0);
    expect(s1.verdictViewModel).toBeNull();

    // 2. Untagged bundle (missing H1 PlatformTag on trajectoryEvidence)
    const rawManifest = JSON.parse(new TextDecoder().decode(bundle.files["manifest.json"])) as Record<string, unknown>;
    const replayObj = rawManifest.replay as Record<string, unknown>;
    const trajEv = replayObj.trajectoryEvidence as Record<string, unknown>;
    delete trajEv.platform;
    const untaggedFiles: ShareBundleFiles = {
      ...bundle.files,
      "manifest.json": TEXT_ENCODER.encode(JSON.stringify(rawManifest)),
    };
    const ctrl2 = new HaloPlayPageController();
    const s2 = await ctrl2.load({ kind: "files", files: untaggedFiles });
    expect(s2.status).toBe("error");
    expect(s2.error?.kind).toBe("untagged");
    expect(s2.error?.code).toBe("UNTAGGED_EVIDENCE");
    expect(s2.error?.retryable).toBe(false);

    // 3. Expected URL hash mismatch (valid bundle swapped for another)
    const otherBundle = buildVerifiedBundle({ planet: "earth" });
    const ctrl3 = new HaloPlayPageController();
    const s3 = await ctrl3.load({
      kind: "files",
      files: otherBundle.files,
      expectedHash: bundle.contentHash,
    });
    expect(s3.status).toBe("error");
    expect(s3.error?.kind).toBe("tampered");
    expect(s3.error?.code).toBe("CONTENT_HASH_MISMATCH");

    // 4. Missing bundle (not found)
    const emptyAdapter = new OfflineShareBundleAdapter();
    const ctrl4 = new HaloPlayPageController();
    const s4 = await ctrl4.load({
      kind: "adapter",
      adapter: emptyAdapter,
      bundleIdOrHash: "sb-doesnotexist0000",
    });
    expect(s4.status).toBe("error");
    expect(s4.error?.kind).toBe("not_found");
    expect(s4.error?.code).toBe("BUNDLE_NOT_FOUND");
    expect(s4.error?.retryable).toBe(true);

    // 5. Unsupported browser
    const ctrl5 = new HaloPlayPageController({ supportsReplayPlayback: false });
    const s5 = await ctrl5.load({ kind: "built", bundle });
    expect(s5.status).toBe("error");
    expect(s5.error?.kind).toBe("unsupported_browser");
    expect(s5.error?.code).toBe("UNSUPPORTED_BROWSER");

    // 6. Generic network load failure classification
    const netErr = classifyPlayPageError(new Error("ECONNRESET"));
    expect(netErr.kind).toBe("load_failed");
    expect(netErr.retryable).toBe(true);
  });

  it("generates a clean, deterministic Studio fork and project download payload without mutating the loaded project", async () => {
    const missingDefs: readonly MissingDefinition[] = [
      { kind: "part", id: "custom-nozzle-x", instances: ["chassis-1"] },
    ];
    const bundle = buildVerifiedBundle();
    const ctrl = new HaloPlayPageController({
      missingDefinitions: missingDefs,
      studioBaseUrl: "https://studio.kinetra.app/open",
    });
    await ctrl.load({ kind: "built", bundle });

    const forkPayload = ctrl.forkToStudio();
    expect(forkPayload.format).toBe("kinetra-studio-fork");
    expect(forkPayload.action).toBe("open_in_studio");
    expect(forkPayload.filename).toBe("mars-lander-demo.kinetra.json");
    expect(forkPayload.sourceContentHash).toBe(bundle.contentHash);
    expect(forkPayload.sourceProjectHash).toBe(bundle.manifest.projectHash);
    expect(forkPayload.planet).toBe("mars");
    expect(forkPayload.seed).toBe(42);
    expect(forkPayload.studioDeepLinkUrl).toContain("action=fork");
    expect(forkPayload.studioDeepLinkUrl).toContain(`bundle_id=${bundle.bundleId}`);
    expect(forkPayload.missingDefinitions).toHaveLength(1);
    expect(forkPayload.noticeKo).toContain("정의 없음 1개");

    const dlPayload = ctrl.exportProjectFile();
    expect(dlPayload.action).toBe("download_project");
    expect(JSON.parse(dlPayload.projectJson)).toEqual(bundle.project);

    // Direct helper works identically
    const direct = buildStudioForkPayload(ctrl.getState().decoded!, {
      action: "download_project",
      bundleId: bundle.bundleId,
    });
    expect(direct.sourceProjectHash).toBe(bundle.manifest.projectHash);
  });

  it("exposes all 4 verdict outcomes and non-verdict L1 card via buildPlayPageVerdictInput", () => {
    const noVerdictBundle = buildVerifiedBundle({ verdict: { kind: "none" } });
    const l1Input = buildPlayPageVerdictInput(noVerdictBundle.manifest, noVerdictBundle.project);
    expect(l1Input.phase).toBe("l1_preview");

    const notFoundBundle = buildVerifiedBundle({
      verdict: {
        kind: "valid",
        planet: "mars",
        platform: PLATFORM_LINUX,
        seed: 42,
        durationS: 2.0,
        timestepS: 0.004,
        verdict: {
          kind: "valid",
          code: "NOT_FOUND_IN_BUDGET",
          budgetSummary: "후보 50개 탐색",
          probabilityReason: "예산 안에서 성공 사례를 찾지 못했습니다",
          sensitivityReason: "예산 안에서 성공 사례를 찾지 못했습니다",
          keyAssumptions: [],
        },
      },
    });
    const nfInput = buildPlayPageVerdictInput(notFoundBundle.manifest, notFoundBundle.project);
    expect(nfInput.phase).toBe("verdict");
    expect(nfInput.status).toBe("NOT_FOUND_IN_BUDGET");

    const platformDisplay = buildPlayPlatformDisplay(notFoundBundle.manifest);
    expect(platformDisplay.components).toHaveLength(8);

    const provSummary = buildPlayProvenanceSummary(notFoundBundle.manifest, notFoundBundle.project);
    expect(provSummary.projectBadgeCounts.declared).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------------------
// 3. React View Tests (`HaloPlayPage`, SC-09 P1~P10)
// ---------------------------------------------------------------------------

describe("HaloPlayPage React component (SC-09 P1~P10)", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  });

  it("renders SC-09 P1 with valid FEASIBLE_FOUND verdict, single primary Play button, H1 PlatformTag, V5 badges, and zero '다시 판정'", async () => {
    const bundle = buildVerifiedBundle({ withAsset: true, withEvents: true });
    const ctrl = new HaloPlayPageController({
      attemptCounts: {
        successCount: 1,
        totalCount: 3,
        badge: "sim",
        unit: "건",
        definitionLabel: "기록된 시도",
      },
    });
    await ctrl.load({ kind: "built", bundle });

    const onOpenInStudio = vi.fn<(payload: HaloPlayStudioForkPayload) => void>();
    const onDownloadProject = vi.fn<(payload: HaloPlayStudioForkPayload) => void>();

    await act(async () => {
      root.render(
        createElement(HaloPlayPage, {
          controller: ctrl,
          onOpenInStudio,
          onDownloadProject,
        }),
      );
    });

    const text = container.textContent ?? "";
    expect(text).toContain("화성 착륙 로버 데모");
    expect(text).toContain("화성");
    expect(text).toContain(HALO_PLAY_PAGE_COPY.replayOnlyBanner);
    expect(text).toContain(HALO_PLAY_PAGE_COPY.sampleOfManyLabel);
    expect(text).toContain("FEASIBLE_FOUND");
    expect(text).toContain("15.2%");
    expect(text).toContain("95% CI");
    expect(text).toContain(VERDICT_CARD_COPY.l3EmptyPhrase);
    expect(text).toContain("기록된 시도 성공 1 / 전체 3 건");
    expect(text).toContain("rover-shell.glb");

    // SC-09 0절 rule 2: exactly ONE primary action button (`▶ 재생`)
    const primaryButtons = container.querySelectorAll('[data-primary-action="1"]');
    expect(primaryButtons).toHaveLength(1);
    expect(primaryButtons[0]?.textContent).toBe(HALO_PLAY_PAGE_COPY.playActionLabel);

    // SC-09 5.1절: persistent controls list stays <= 10
    expect(SC09_P1_PERSISTENT_CONTROLS.length).toBeLessThanOrEqual(SC09_MAX_PERSISTENT_CONTROLS);

    // All 8 H1 platform tag components rendered
    const platformRows = container.querySelectorAll("[data-platform-component]");
    expect(platformRows).toHaveLength(8);

    // Honesty audit clean (zero forbidden phrases, zero "다시 판정")
    const audit = auditPlayPageText(text, {
      status: "ready",
      verdictKind: "valid",
      verdictStatus: "FEASIBLE_FOUND",
    });
    expect(audit).toEqual([]);

    // Toggle Play -> Pause via primary button
    await act(async () => {
      (primaryButtons[0] as HTMLButtonElement).click();
    });
    expect(primaryButtons[0]?.textContent).toBe(HALO_PLAY_PAGE_COPY.pauseActionLabel);

    // Open "프로젝트 열기" popover and click "스튜디오에서 열어 수정"
    const openBtn = container.querySelector('[data-ctl="프로젝트 열기"]') as HTMLButtonElement;
    await act(async () => {
      openBtn.click();
    });
    expect(container.querySelector('[data-popover="open-project"]')).not.toBeNull();

    const forkBtn = container.querySelector('[data-ctl="스튜디오에서 열어 수정"]') as HTMLButtonElement;
    await act(async () => {
      forkBtn.click();
    });
    expect(onOpenInStudio).toHaveBeenCalledTimes(1);
    expect(onOpenInStudio.mock.calls[0]?.[0].sourceContentHash).toBe(bundle.contentHash);

    // Re-open popover and trigger "프로젝트 파일 내려받기"
    await act(async () => {
      openBtn.click();
    });
    const dlBtn = container.querySelector('[data-ctl="프로젝트 파일 내려받기"]') as HTMLButtonElement;
    await act(async () => {
      dlBtn.click();
    });
    expect(onDownloadProject).toHaveBeenCalledTimes(1);
    expect(onDownloadProject.mock.calls[0]?.[0].filename).toBe("mars-lander-demo.kinetra.json");
  });

  it("renders SC-09 P3 no-verdict bundle with locked '판정 없음: 1회 실행' + L1 banner and zero fabricated probabilities", async () => {
    const bundle = buildVerifiedBundle({ verdict: { kind: "none" } });
    const ctrl = new HaloPlayPageController();
    await ctrl.load({ kind: "built", bundle });

    await act(async () => {
      root.render(createElement(HaloPlayPage, { controller: ctrl }));
    });

    const text = container.textContent ?? "";
    expect(text).toContain(HALO_PLAY_PAGE_COPY.noVerdictTitle);
    expect(text).toContain(HALO_PLAY_PAGE_COPY.l1Banner);
    expect(text).toContain(VERDICT_CARD_COPY.l3EmptyPhrase);
    expect(container.querySelector('[data-play-verdict-card="none"]')).not.toBeNull();
    expect(container.querySelector('[data-verdict-locked="true"]')).not.toBeNull();

    const audit = auditPlayPageText(text, {
      status: "ready",
      verdictKind: "none",
    });
    expect(audit).toEqual([]);
  });

  it("renders SC-09 P7 error state honestly for tampered bundles with copyable code and retry button", async () => {
    const bundle = buildVerifiedBundle();
    const badPoses = new Uint8Array(bundle.files["poses.bin"]);
    badPoses[0] = badPoses[0]! ^ 0xff;
    const ctrl = new HaloPlayPageController();
    await ctrl.load({
      kind: "files",
      files: { ...bundle.files, "poses.bin": badPoses },
    });

    const onCopyErrorCode = vi.fn<(code: string) => void>();
    await act(async () => {
      root.render(createElement(HaloPlayPage, { controller: ctrl, onCopyErrorCode }));
    });

    const text = container.textContent ?? "";
    expect(container.querySelector('[data-play-status="error"]')).not.toBeNull();
    expect(container.querySelector('[data-error-kind="tampered"]')).not.toBeNull();
    expect(text).toContain("변조되었거나 해시가 일치하지 않습니다");
    expect(text).toContain("KINETRA_PLAY_CONTENT_HASH_MISMATCH");

    const copyBtn = container.querySelector('[data-ctl="오류 코드 복사"]') as HTMLButtonElement;
    await act(async () => {
      copyBtn.click();
    });
    expect(onCopyErrorCode).toHaveBeenCalledWith("KINETRA_PLAY_CONTENT_HASH_MISMATCH");

    const audit = auditPlayPageText(text, { status: "error" });
    expect(audit).toEqual([]);
  });

  it("supports accordion inspection, read-only badge provenance inspection, and Escape popover dismissal (SC-09 P10)", async () => {
    const bundle = buildVerifiedBundle({ withAsset: true });
    const ctrl = new HaloPlayPageController();
    await ctrl.load({ kind: "built", bundle });

    await act(async () => {
      root.render(createElement(HaloPlayPage, { controller: ctrl, narrow: true }));
    });

    expect(container.querySelector(".kin-play-page--narrow")).not.toBeNull();

    // Expand assumptions accordion
    const assumptionsBtn = container.querySelector('[data-ctl="가정표"]') as HTMLButtonElement;
    await act(async () => {
      assumptionsBtn.click();
    });
    expect(container.querySelector('[data-section="assumptions"]')).not.toBeNull();
    expect(container.textContent).toContain("노즐당 추력");

    // Inspect evidence badge popover
    const evidenceBtn = container.querySelector('[data-ctl="증거 배지"]') as HTMLButtonElement;
    await act(async () => {
      evidenceBtn.click();
    });
    expect(container.querySelector('[data-popover="badge-inspect"]')).not.toBeNull();

    // Press Escape on root to dismiss popovers
    const mainEl = container.querySelector("main")!;
    await act(async () => {
      mainEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector('[data-popover="badge-inspect"]')).toBeNull();
  });
});
