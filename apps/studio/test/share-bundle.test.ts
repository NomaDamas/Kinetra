import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  BodyPose,
  Frame,
  PlatformTag,
  Project,
  Quaternion,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import { describe, expect, it } from "vitest";
import { computeTrajectoryHash } from "../src/camera/presets.ts";
import { sha256BinaryDigest } from "../src/camera/frame-capture.ts";
import {
  A0_02C_REFERENCE_BENCHMARK,
  auditShareAssetProvenance,
  canonicalizeProject,
  computeDefinitionHashes,
  computeProjectHash,
  decodeReplayPosesBinary,
  decodeShareLinkToken,
  DEFAULT_SHARE_BUNDLE_BUDGET,
  DEFAULT_SHARE_STORAGE_FPS,
  diffPlatformTagComponents,
  encodeReplayPosesBinary,
  encodeShareLinkToken,
  estimatePoseBinaryBytes,
  OfflineShareBundleAdapter,
  packSmallestThreeQuat,
  PLATFORM_TAG_COMPONENTS,
  POSE_BYTES_PER_BODY,
  selectStoredFrames,
  SHARE_BUNDLE_FORMAT,
  SHARE_BUNDLE_LABELS,
  SHARE_BUNDLE_SCHEMA_VERSION,
  ShareBundleError,
  ShareBundlePublisher,
  StaticHttpShareBundleAdapter,
  unpackSmallestThreeQuat,
  verifyAndDecodeShareBundle,
  type ShareBundleAsset,
  type ShareBundleFiles,
  type ShareBundleVerdictInput,
  type StaticHttpPublisherTransport,
} from "../src/halo/share-bundle.ts";
import type { HaloVerdictContext } from "../src/halo/editor/contract.ts";

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const STUDIO_DIR = resolve(TEST_DIR, "..");

const SAMPLE_PLATFORM_LINUX: PlatformTag = {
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
  core_build: { commit: "cae87ea" },
  compute: {
    integrator: "implicitfast",
    timestep_s: 0.004,
    substeps_per_tick: 1,
    solver: { iterations: 50, tolerance: 1e-8 },
  },
  threads: { physics: 1, solver: 1 },
};

const SAMPLE_PLATFORM_MACOS: PlatformTag = {
  ...SAMPLE_PLATFORM_LINUX,
  os: { kind: "darwin", kernel_release: "24.6.0" },
  cpu: { architecture: "arm64", model: "Apple M2 Pro" },
  image_digest: null,
};

function quatFromAxisAngle(
  ax: number,
  ay: number,
  az: number,
  angleRad: number,
): Quaternion {
  const norm = Math.hypot(ax, ay, az);
  const half = angleRad * 0.5;
  const s = Math.sin(half) / norm;
  return { x: ax * s, y: ay * s, z: az * s, w: Math.cos(half) };
}

function quatGeodesicErrorRad(a: Quaternion, b: Quaternion): number {
  const dot = Math.abs(a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w);
  return 2 * Math.acos(Math.min(1, Math.max(0, dot)));
}

function makeProject(planet: "earth" | "mars" | "moon" = "mars", reversed = false): Project {
  const source = {
    ref: "Kinetra H-03a unit test fixture",
    locator: "apps/studio/test/share-bundle.test.ts",
    declared_by: "test-author",
  };
  const materials = [
    {
      id: "al-6061",
      name: "Aluminum 6061",
      density: { value: 2700, unit: "kg/m^3" as const, badge: "declared" as const, source },
      yield_strength: { value: 276e6, unit: "Pa" as const, badge: "declared" as const, source },
      elastic_modulus: { value: 68.9e9, unit: "Pa" as const, badge: "declared" as const, source },
      friction: { value: 0.61, unit: "1" as const, badge: "declared" as const, source },
    },
    {
      id: "rubber-tire",
      name: "Tire Rubber",
      density: { value: 1150, unit: "kg/m^3" as const, badge: "declared" as const, source },
      yield_strength: { value: 15e6, unit: "Pa" as const, badge: "declared" as const, source },
      elastic_modulus: { value: 5e7, unit: "Pa" as const, badge: "declared" as const, source },
      friction: { value: 0.85, unit: "1" as const, badge: "declared" as const, source },
    },
  ];
  const instances = [
    {
      id: "chassis-1",
      part: "chassis-box",
      material: "al-6061",
      pose: {
        badge: "declared" as const,
        source,
        position: { x: 0, y: 0, z: 0.4 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    },
    {
      id: "wheel-fl",
      part: "wheel-cyl",
      material: "rubber-tire",
      pose: {
        badge: "declared" as const,
        source,
        position: { x: 0.8, y: 0.5, z: 0.25 },
        orientation: { x: 0, y: 0, z: 0, w: 1 },
      },
    },
  ];
  return {
    world: { planet },
    design: {
      materials: reversed ? [...materials].reverse() : materials,
      instances: reversed ? [...instances].reverse() : instances,
    },
  };
}

function makeRecordedFrames(options: {
  readonly runId?: string;
  readonly bodyCount?: number;
  readonly durationS?: number;
  readonly fps?: number;
  readonly withEventAtMid?: boolean;
} = {}): Frame[] {
  const runId = options.runId ?? "run-share-001";
  const bodyCount = options.bodyCount ?? 5;
  const durationS = options.durationS ?? 4.5;
  const fps = options.fps ?? 250;
  const count = Math.floor(durationS * fps) + 1;
  const midIdx = Math.floor(count / 2);
  const bodyNames = ["chassis", "wheel_fl", "wheel_fr", "wheel_rl", "wheel_rr"];
  const frames: Frame[] = [];

  for (let i = 0; i < count; i += 1) {
    const t = Math.round((i / fps) * 1e9) / 1e9;
    const poses: BodyPose[] = [];
    for (let b = 0; b < bodyCount; b += 1) {
      const name = bodyNames[b] ?? `body_${b}`;
      poses.push({
        body: name,
        position: {
          x: t * 2.1 + b * 0.25,
          y: Math.sin(t * 0.7 + b) * 0.15,
          z: 0.35 + Math.abs(Math.sin(t * 1.4)) * 0.5 + b * 0.02,
        },
        orientation: quatFromAxisAngle(0.3, 0.7, 0.65, t * 0.9 + b * 0.4),
      });
    }
    const events: Frame["events"] =
      options.withEventAtMid && i === midIdx
        ? [
            {
              kind: "condition_met",
              tick: i,
              condition: "reach_landing_zone",
            },
          ]
        : [];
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

const VALID_FEASIBLE_VERDICT: Extract<HaloVerdictContext, { readonly kind: "valid" }> = {
  kind: "valid",
  code: "FEASIBLE_FOUND",
  pSuccess: 0.72,
  ciLow: 0.653,
  ciHigh: 0.779,
  sampleCount: 200,
  keyAssumptions: [
    {
      id: "nozzle_thrust",
      label: "노즐 추력",
      valueText: "8000",
      unit: "N",
      badge: "declared",
    },
  ],
  sensitivityTop: "지면 마찰 계수",
  computedAt: "2026-12-09T06:00:00Z",
};

function makeVerdictInput(
  overrides: Partial<Extract<ShareBundleVerdictInput, { readonly kind: "valid" }>> = {},
): Extract<ShareBundleVerdictInput, { readonly kind: "valid" }> {
  return {
    kind: "valid",
    verdict: VALID_FEASIBLE_VERDICT,
    platform: SAMPLE_PLATFORM_LINUX,
    planet: "mars",
    seed: 42,
    durationS: 4.5,
    timestepS: 0.004,
    goalHash: "sha256:1111111111111111111111111111111111111111111111111111111111111111",
    assumptionsHash: "sha256:2222222222222222222222222222222222222222222222222222222222222222",
    nMet: 144,
    nFailed: 56,
    nUndetermined: 0,
    ...overrides,
  };
}

function makeVerifiedImportedAsset(id = "rover-shell-glb"): ShareBundleAsset {
  const bytes = new Uint8Array([0x67, 0x6c, 0x54, 0x46, 0x02, 0x00, 0x00, 0x00]);
  return {
    id,
    kind: "mesh",
    filename: `${id}.glb`,
    imported: true,
    byteLength: bytes.byteLength,
    contentHash: sha256BinaryDigest(bytes),
    badge: "cite",
    source: {
      ref: "NASA Mars 2020 Rover 3D Resource",
      locator: "Perseverance.glb",
      url: "https://science.nasa.gov/resource/perseverance-mars-rover-3d-model/",
      license: "CC0-1.0",
    },
    data: bytes,
  };
}

describe("H-03a ShareBundlePublisher (Issue #197)", () => {
  it("round-trips project, seed, recorded trajectory, verdict summary, platform tag, and assets via offline adapter", async () => {
    const adapter = new OfflineShareBundleAdapter({
      nowIso: () => "2026-12-09T07:00:00Z",
    });
    const publisher = new ShareBundlePublisher({ adapter });
    const project = makeProject("mars");
    const frames = makeRecordedFrames({ bodyCount: 5, durationS: 4.5, fps: 250, withEventAtMid: true });
    const expectedTrajHash = computeTrajectoryHash(frames);
    const expectedEvidence: TrajectoryEvidence = {
      hash: expectedTrajHash,
      platform: SAMPLE_PLATFORM_LINUX,
    };
    const asset = makeVerifiedImportedAsset();

    const { bundle, published } = await publisher.publish({
      projectId: "rocket-car-mars",
      projectName: "화성 로켓 자동차",
      project,
      revision: 7,
      seed: 42,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      expectedTrajectoryEvidence: expectedEvidence,
      verdict: makeVerdictInput(),
      assets: [asset],
    });

    expect(bundle.manifest.format).toBe(SHARE_BUNDLE_FORMAT);
    expect(bundle.manifest.version).toBe(SHARE_BUNDLE_SCHEMA_VERSION);
    expect(bundle.manifest.seed).toBe(42);
    expect(bundle.manifest.planet).toBe("mars");
    expect(bundle.manifest.replayMode).toBe("recorded_replay");
    expect(bundle.manifest.replay.trajectoryEvidence.platform).toEqual(SAMPLE_PLATFORM_LINUX);
    expect(bundle.manifest.verdict.kind).toBe("valid");
    if (bundle.manifest.verdict.kind === "valid") {
      expect(bundle.manifest.verdict.platform).toEqual(SAMPLE_PLATFORM_LINUX);
      expect(bundle.manifest.verdict.pSuccess).toBe(0.72);
      expect(bundle.manifest.verdict.sampleCount).toBe(200);
    }
    expect(published.offline).toBe(true);
    expect(published.deduplicated).toBe(false);
    expect(published.playUrl).toContain("https://play.kinetra.app/play?");
    expect(published.godotUrl).toContain("kinetra://play?");

    // Fetch from offline adapter and round-trip verify
    const decoded = await publisher.fetchAndVerify(published.bundleId, {
      referencePlatform: SAMPLE_PLATFORM_LINUX,
    });
    expect(decoded).not.toBeNull();
    expect(decoded!.valid).toBe(true);
    expect(decoded!.contentHash).toBe(bundle.contentHash);
    expect(decoded!.projectHash).toBe(bundle.manifest.projectHash);
    expect(decoded!.manifest.seed).toBe(42);
    expect(decoded!.platformComparison).toBe("match");
    expect(decoded!.poseEncoding).toBe("quantized_f32_s3_i16");
    expect(decoded!.storageFps).toBe(DEFAULT_SHARE_STORAGE_FPS);
    expect(decoded!.frames.length).toBe(bundle.manifest.replay.storedFrameCount);

    // Event frame at midpoint was preserved verbatim despite 250 Hz -> 30 Hz decimation
    const eventFrames = decoded!.frames.filter((f) => (f.events?.length ?? 0) > 0);
    expect(eventFrames.length).toBe(1);
    expect(eventFrames[0]!.events![0]!.kind).toBe("condition_met");

    // Share token round-trip carries H1 platform tags and matches content hash
    const tokenObj = decodeShareLinkToken(bundle.shareToken);
    expect(tokenObj.bundle_asset_hash).toBe(bundle.contentHash);
    expect(tokenObj.planet).toBe("mars");
    expect(tokenObj.project_id).toBe("rocket-car-mars");

    // Re-publishing identical content deduplicates deterministically
    const second = await publisher.publish({
      projectId: "rocket-car-mars",
      projectName: "화성 로켓 자동차",
      project: makeProject("mars", true), // reversed order still hashes identically
      revision: 7,
      seed: 42,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      verdict: makeVerdictInput(),
      assets: [asset],
    });
    expect(second.bundle.contentHash).toBe(bundle.contentHash);
    expect(second.published.deduplicated).toBe(true);
  });

  it("produces deterministic SHA-256 content hashes invariant to project collection ordering", () => {
    const publisher = new ShareBundlePublisher();
    const frames = makeRecordedFrames({ bodyCount: 3, durationS: 1.0, fps: 60 });

    const pA = makeProject("earth", false);
    const pB = makeProject("earth", true);
    expect(computeProjectHash(pA)).toBe(computeProjectHash(pB));
    expect(computeDefinitionHashes(pA)).toEqual(computeDefinitionHashes(pB));
    expect(canonicalizeProject(pA)).toEqual(canonicalizeProject(pB));

    const b1 = publisher.build({
      projectId: "order-test",
      project: pA,
      seed: 101,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
    });
    const b2 = publisher.build({
      projectId: "order-test",
      project: pB,
      seed: 101,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
    });

    expect(b1.contentHash).toBe(b2.contentHash);
    expect(b1.bundleId).toBe(b2.bundleId);
    expect(b1.shareToken).toBe(b2.shareToken);
    expect(b1.files["poses.bin"]).toEqual(b2.files["poses.bin"]);
    expect(b1.files["manifest.json"]).toEqual(b2.files["manifest.json"]);

    // Changing seed must change contentHash
    const b3 = publisher.build({
      projectId: "order-test",
      project: pA,
      seed: 102,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
    });
    expect(b3.contentHash).not.toBe(b1.contentHash);
  });

  it("blocks publishing and fails round-trip when platform tag is missing or incomplete (A0-05 / H8)", () => {
    const publisher = new ShareBundlePublisher();
    const project = makeProject("mars");
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 1.0, fps: 60 });

    // 1. Missing platform tag at build time -> UNTAGGED_EVIDENCE
    expect(() =>
      publisher.build({
        projectId: "no-tag",
        project,
        seed: 7,
        frames,
        platform: null,
      }),
    ).toThrow(ShareBundleError);

    try {
      publisher.build({
        projectId: "no-tag",
        project,
        seed: 7,
        frames,
        platform: undefined,
      });
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("UNTAGGED_EVIDENCE");
    }

    // 2. Omitting ANY of the 8 H1 components must fail
    for (const component of PLATFORM_TAG_COMPONENTS) {
      const broken = { ...SAMPLE_PLATFORM_LINUX } as Record<string, unknown>;
      delete broken[component];
      expect(() =>
        publisher.build({
          projectId: "partial-tag",
          project,
          seed: 7,
          frames,
          platform: broken as unknown as PlatformTag,
        }),
      ).toThrow(ShareBundleError);
    }

    // 3. Round-trip verification fails when platform tag is stripped from serialized manifest (DoD test!)
    const validBundle = publisher.build({
      projectId: "strip-tag-test",
      project,
      seed: 7,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      verdict: makeVerdictInput({ seed: 7 }),
    });

    const manifestObj = JSON.parse(new TextDecoder().decode(validBundle.files["manifest.json"]));
    delete manifestObj.replay.trajectoryEvidence.platform;
    const tamperedFiles: ShareBundleFiles = {
      ...validBundle.files,
      "manifest.json": new TextEncoder().encode(JSON.stringify(manifestObj)),
    };

    try {
      verifyAndDecodeShareBundle(tamperedFiles);
      expect.unreachable("Expected untagged bundle to fail round-trip verification");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("UNTAGGED_EVIDENCE");
    }

    // 4. Round-trip verification also fails when verdict platform tag is stripped
    const manifestObj2 = JSON.parse(new TextDecoder().decode(validBundle.files["manifest.json"]));
    delete manifestObj2.verdict.platform;
    const tamperedVerdictFiles: ShareBundleFiles = {
      ...validBundle.files,
      "manifest.json": new TextEncoder().encode(JSON.stringify(manifestObj2)),
    };

    try {
      verifyAndDecodeShareBundle(tamperedVerdictFiles);
      expect.unreachable("Expected untagged verdict in bundle to fail round-trip");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("UNTAGGED_EVIDENCE");
    }

    // 5. Comparing against a different platform returns explicit `not_comparable` (H2/H5)
    const decodedOther = verifyAndDecodeShareBundle(validBundle.files, {
      referencePlatform: SAMPLE_PLATFORM_MACOS,
    });
    expect(decodedOther.platformComparison).toBe("not_comparable");
    expect(diffPlatformTagComponents(SAMPLE_PLATFORM_LINUX, SAMPLE_PLATFORM_MACOS)).toEqual([
      "os",
      "cpu",
      "image_digest",
    ]);
  });

  it("blocks publishing when imported assets have unknown provenance, placeholder sources, or missing license (V5)", () => {
    const publisher = new ShareBundlePublisher();
    const project = makeProject("earth");
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 1.0, fps: 30 });
    const raw = new Uint8Array([1, 2, 3, 4]);
    const digest = sha256BinaryDigest(raw);

    // 1. Missing source on imported asset
    const missingSourceAsset: ShareBundleAsset = {
      id: "mystery-mesh",
      kind: "mesh",
      filename: "mystery.glb",
      imported: true,
      byteLength: raw.byteLength,
      contentHash: digest,
      badge: "cite",
      source: null,
      data: raw,
    };
    expect(() =>
      publisher.build({
        projectId: "bad-asset-1",
        project,
        seed: 1,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        assets: [missingSourceAsset],
      }),
    ).toThrow(ShareBundleError);

    // 2. Placeholder source ("TBD" / "출처 없음")
    const placeholderAudit = auditShareAssetProvenance([
      {
        ...missingSourceAsset,
        id: "tbd-mesh",
        source: { ref: "TBD", url: "https://example.com/a.glb", license: "MIT" },
      },
      {
        ...missingSourceAsset,
        id: "korean-placeholder-mesh",
        source: { ref: "출처 없음", url: "https://example.com/b.glb", license: "MIT" },
      },
    ]);
    expect(placeholderAudit.passed).toBe(false);
    expect(placeholderAudit.violations.map((v) => v.reason)).toEqual([
      "PLACEHOLDER_SOURCE",
      "PLACEHOLDER_SOURCE",
    ]);

    // 3. Imported asset with valid citation but missing SPDX license
    const noLicenseAsset: ShareBundleAsset = {
      ...missingSourceAsset,
      id: "unlicensed-mesh",
      source: {
        ref: "Community CAD Library",
        url: "https://example.org/cad/wheel.glb",
      },
    };
    try {
      publisher.build({
        projectId: "bad-asset-license",
        project,
        seed: 1,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        assets: [noLicenseAsset],
      });
      expect.unreachable("Expected missing license to block publish");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("UNVERIFIED_ASSETS");
    }

    // 4. Explicitly flagged `unverifiedAssetIds` blocks even if `assets` list is omitted
    try {
      publisher.build({
        projectId: "flagged-unverified",
        project,
        seed: 1,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        unverifiedAssetIds: ["imported-wheel-01"],
      });
      expect.unreachable("Expected unverifiedAssetIds to block publish");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("UNVERIFIED_ASSETS");
    }

    // 5. Missing C-07 definitions also block publish
    try {
      publisher.build({
        projectId: "missing-def",
        project,
        seed: 1,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        missingDefinitions: [{ kind: "part", id: "unknown-wheel", instances: ["wheel-fl"] }],
      });
      expect.unreachable("Expected missingDefinitions to block publish");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("MISSING_DEFINITIONS");
    }
  });

  it("achieves A0-05 pose encoding compression on the 5-body 4.5 s 250 Hz reference benchmark with sub-milliradian accuracy", () => {
    const publisher = new ShareBundlePublisher();
    const project = makeProject("earth");
    // Exact A0-02c benchmark shape: 5 bodies, 4.5 s, 250 Hz -> 1,126 source frames (157,640 B raw float32)
    const frames = makeRecordedFrames({
      bodyCount: A0_02C_REFERENCE_BENCHMARK.bodyCount,
      durationS: A0_02C_REFERENCE_BENCHMARK.durationS,
      fps: A0_02C_REFERENCE_BENCHMARK.sourceFps,
    });
    expect(frames.length).toBe(A0_02C_REFERENCE_BENCHMARK.sourceFrameCount);

    const bundle = publisher.build({
      projectId: "a0-02c-reference",
      project,
      seed: 0,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
    });

    // Reference raw float32 size matches A0-02c REPORT.md exactly (157,640 B)
    expect(bundle.sizeReport.rawFloat32EquivalentPoseBytes).toBe(157_640);
    // Stored at 30 Hz + quantized_f32_s3_i16 (18 B/body/frame): ~136 frames * (12 + 5*18) + 24 ~= 13,896 B
    expect(bundle.manifest.replay.storageFps).toBe(30);
    expect(bundle.manifest.replay.poseEncoding).toBe("quantized_f32_s3_i16");
    expect(bundle.manifest.replay.bytesPerBodyPose).toBe(POSE_BYTES_PER_BODY.quantized_f32_s3_i16);
    expect(bundle.sizeReport.posesBytes).toBeLessThan(16_000);
    expect(bundle.sizeReport.poseSavingsRatio).toBeGreaterThan(0.9);
    expect(bundle.sizeReport.withinBudget).toBe(true);
    expect(bundle.sizeReport.exceedsAdvisoryBudget).toBe(false);

    // Verify decoded pose accuracy across all stored frames
    const decoded = verifyAndDecodeShareBundle(bundle.files);
    const storedSource = selectStoredFrames(frames, 30);
    expect(decoded.frames.length).toBe(storedSource.length);

    let maxPosErrM = 0;
    let maxRotErrRad = 0;
    for (let i = 0; i < storedSource.length; i += 1) {
      const srcFrame = storedSource[i]!;
      const decFrame = decoded.frames[i]!;
      expect(decFrame.tick).toBe(srcFrame.tick);
      expect(decFrame.sim_time_s).toBe(srcFrame.sim_time_s);

      const srcByBody = new Map(srcFrame.poses.map((p) => [p.body, p]));
      for (const dp of decFrame.poses) {
        const sp = srcByBody.get(dp.body)!;
        const posErr = Math.hypot(
          dp.position.x - sp.position.x,
          dp.position.y - sp.position.y,
          dp.position.z - sp.position.z,
        );
        const rotErr = quatGeodesicErrorRad(dp.orientation, sp.orientation);
        if (posErr > maxPosErrM) maxPosErrM = posErr;
        if (rotErr > maxRotErrRad) maxRotErrRad = rotErr;
      }
    }

    // Float32 positions (< 1e-5 m) and smallest-three 14/16/16-bit quaternions (< 2e-4 rad)
    expect(maxPosErrM).toBeLessThan(1e-5);
    expect(maxRotErrRad).toBeLessThan(2e-4);

    // Also verify raw_f32 encoding option and estimate helper
    const rawEstimate = estimatePoseBinaryBytes({
      bodyCount: 5,
      durationS: 4.5,
      fps: 30,
      encoding: "raw_f32",
    });
    const quantEstimate = estimatePoseBinaryBytes({
      bodyCount: 5,
      durationS: 4.5,
      fps: 30,
      encoding: "quantized_f32_s3_i16",
    });
    expect(quantEstimate.totalBytes).toBeLessThan(rawEstimate.totalBytes);

    const rawBundle = publisher.build({
      projectId: "a0-02c-raw-f32",
      project,
      seed: 0,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      poseEncoding: "raw_f32",
      storageFps: 30,
      declaredBy: "benchmark-runner",
    });
    expect(rawBundle.manifest.provenance.configBadge).toBe("declared");
    expect(verifyAndDecodeShareBundle(rawBundle.files).poseEncoding).toBe("raw_f32");
  });

  it("enforces size budget ceiling and reports exceeded limits", () => {
    const publisher = new ShareBundlePublisher();
    const project = makeProject("moon");
    const frames = makeRecordedFrames({ bodyCount: 5, durationS: 2.0, fps: 60 });

    try {
      publisher.build({
        projectId: "over-budget",
        project,
        seed: 5,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        sizeBudget: {
          ...DEFAULT_SHARE_BUNDLE_BUDGET,
          maxPoseBytes: 512,
        },
      });
      expect.unreachable("Expected SIZE_BUDGET_EXCEEDED");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("SIZE_BUDGET_EXCEEDED");
    }
  });

  it("enforces V1 honest verdict rules (single-run labeling, n_samples >= 2, invalid verdict lock, planet match)", () => {
    const publisher = new ShareBundlePublisher();
    const project = makeProject("mars");
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 1.0, fps: 30 });

    // 1. Default absent verdict -> explicit "판정 없음: 1회 실행" + noVerdict label
    const noVerdictBundle = publisher.build({
      projectId: "preview-only",
      project,
      seed: 12,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
    });
    expect(noVerdictBundle.manifest.verdict.kind).toBe("none");
    expect(noVerdictBundle.manifest.labels).toContain(SHARE_BUNDLE_LABELS.noVerdict);
    expect(noVerdictBundle.manifest.labels).toContain(SHARE_BUNDLE_LABELS.replayOnly);

    // 2. Invalid verdict blocks publishing unless allowPublishWithoutVerdict is explicitly true
    expect(() =>
      publisher.build({
        projectId: "invalid-verdict",
        project,
        seed: 12,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        verdict: { kind: "invalid", reason: "설계 변경됨" },
      }),
    ).toThrow(ShareBundleError);

    const downgraded = publisher.build({
      projectId: "invalid-verdict-downgraded",
      project,
      seed: 12,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      verdict: { kind: "invalid", reason: "설계 변경됨" },
      allowPublishWithoutVerdict: true,
    });
    expect(downgraded.manifest.verdict.kind).toBe("none");

    // 3. Single-sample verdict (sampleCount < 2) refused under V1
    expect(() =>
      publisher.build({
        projectId: "one-sample-verdict",
        project,
        seed: 12,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        verdict: makeVerdictInput({
          verdict: { ...VALID_FEASIBLE_VERDICT, sampleCount: 1 },
          nMet: 1,
          nFailed: 0,
        }),
      }),
    ).toThrow(ShareBundleError);

    // 4. Cross-planet verdict refused
    try {
      publisher.build({
        projectId: "cross-planet",
        project,
        seed: 12,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
        verdict: makeVerdictInput({ planet: "earth" }),
      });
      expect.unreachable("Expected PLANET_MISMATCH");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("PLANET_MISMATCH");
    }
  });

  it("detects binary or manifest tampering via SHA-256 content hash verification", () => {
    const publisher = new ShareBundlePublisher();
    const project = makeProject("earth");
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 0.5, fps: 30 });

    const bundle = publisher.build({
      projectId: "tamper-check",
      project,
      seed: 9,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
    });

    // Tamper 1 byte in poses.bin
    const badPoses = new Uint8Array(bundle.files["poses.bin"]);
    badPoses[badPoses.length - 1] = badPoses[badPoses.length - 1]! ^ 0xff;
    try {
      verifyAndDecodeShareBundle({ ...bundle.files, "poses.bin": badPoses });
      expect.unreachable("Expected CONTENT_HASH_MISMATCH on poses.bin");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("CONTENT_HASH_MISMATCH");
    }

    // Tamper project.json
    const badProject = new TextEncoder().encode(
      JSON.stringify({ ...makeProject("moon") }),
    );
    try {
      verifyAndDecodeShareBundle({ ...bundle.files, "project.json": badProject });
      expect.unreachable("Expected CONTENT_HASH_MISMATCH on project.json");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("CONTENT_HASH_MISMATCH");
    }

    // Reject embedded planet constant in project
    const forbiddenProject = {
      world: { planet: "mars", gravity: 3.7 },
    } as unknown as Project;
    try {
      publisher.build({
        projectId: "forbidden-gravity",
        project: forbiddenProject,
        seed: 1,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
      });
      expect.unreachable("Expected FORBIDDEN_PLANET_CONSTANT");
    } catch (err) {
      expect(err).toBeInstanceOf(ShareBundleError);
      expect((err as ShareBundleError).code).toBe("FORBIDDEN_PLANET_CONSTANT");
    }
  });

  it("publishes static files via StaticHttpShareBundleAdapter and surfaces upload failures", async () => {
    const uploadedPaths: string[] = [];
    const transport: StaticHttpPublisherTransport = {
      async uploadFile(params) {
        uploadedPaths.push(params.path);
        return { url: `https://cdn.kinetra.app/${params.path}` };
      },
    };
    const adapter = new StaticHttpShareBundleAdapter({
      transport,
      nowIso: () => "2026-12-09T08:00:00Z",
    });
    const publisher = new ShareBundlePublisher({ adapter });
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 0.5, fps: 30 });
    const asset = makeVerifiedImportedAsset("chassis-shell");

    const { bundle, published } = await publisher.publish({
      projectId: "cdn-publish",
      project: makeProject("moon"),
      seed: 99,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      assets: [asset],
    });

    expect(published.offline).toBe(false);
    expect(published.adapterKind).toBe("static_http");
    expect(published.manifestUrl).toBe(
      `https://cdn.kinetra.app/bundles/${bundle.bundleId}/manifest.json`,
    );
    expect(uploadedPaths).toEqual([
      `bundles/${bundle.bundleId}/project.json`,
      `bundles/${bundle.bundleId}/poses.bin`,
      `bundles/${bundle.bundleId}/events.json`,
      `bundles/${bundle.bundleId}/assets/chassis-shell.glb`,
      `bundles/${bundle.bundleId}/manifest.json`,
    ]);

    // Upload failure wraps into ShareBundleError("PUBLISH_FAILED")
    const failingPublisher = new ShareBundlePublisher({
      adapter: new StaticHttpShareBundleAdapter({
        transport: {
          async uploadFile() {
            throw new Error("503 service unavailable");
          },
        },
      }),
    });
    await expect(
      failingPublisher.publish({
        projectId: "cdn-fail",
        project: makeProject("moon"),
        seed: 99,
        frames,
        platform: SAMPLE_PLATFORM_LINUX,
      }),
    ).rejects.toMatchObject({ code: "PUBLISH_FAILED" });
  });

  it("packs and unpacks smallest-three quaternions sign-invariantly across all axes", () => {
    const samples: Quaternion[] = [
      { x: 0, y: 0, z: 0, w: 1 },
      { x: 0, y: 0, z: 0, w: -1 },
      quatFromAxisAngle(1, 0, 0, Math.PI * 0.5),
      quatFromAxisAngle(0, 1, 0, Math.PI * 0.75),
      quatFromAxisAngle(0, 0, 1, -Math.PI * 0.6),
      quatFromAxisAngle(1, -2, 3, 2.4),
    ];
    for (const q of samples) {
      const [w0, w1, w2] = packSmallestThreeQuat(q);
      const decoded = unpackSmallestThreeQuat(w0, w1, w2);
      expect(quatGeodesicErrorRad(q, decoded)).toBeLessThan(2e-4);

      // Negated quaternion encodes identically
      const neg: Quaternion = { x: -q.x, y: -q.y, z: -q.z, w: -q.w };
      const [nw0, nw1, nw2] = packSmallestThreeQuat(neg);
      expect([nw0, nw1, nw2]).toEqual([w0, w1, w2]);
    }

    // Binary pose round-trip on single frame
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 0.1, fps: 10 });
    const bin = encodeReplayPosesBinary(frames, ["chassis", "wheel_fl"], "quantized_f32_s3_i16", 10);
    const dec = decodeReplayPosesBinary(bin, "run-share-001", ["chassis", "wheel_fl"]);
    expect(dec.frames.length).toBe(frames.length);
  });

  it("contains zero hardcoded gravity or liquid density literals in share-bundle.ts", () => {
    const src = readFileSync(join(STUDIO_DIR, "src/halo/share-bundle.ts"), "utf-8");
    const stripped = src
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "")
      .replace(/"(?:\\.|[^"\\])*"/g, '""')
      .replace(/'(?:\\.|[^'\\])*'/g, "''");
    expect(stripped).not.toMatch(/\b(9\.81|9\.806|3\.72|3\.71|1\.62|998\.2|1025|1026)\b/);
  });

  it("re-exports shareLinkToken compatibility with Python share_link.py format", () => {
    const publisher = new ShareBundlePublisher();
    const frames = makeRecordedFrames({ bodyCount: 2, durationS: 0.5, fps: 30 });
    const bundle = publisher.build({
      projectId: "token-compat",
      project: makeProject("mars"),
      seed: 77,
      frames,
      platform: SAMPLE_PLATFORM_LINUX,
      verdict: makeVerdictInput({ seed: 77 }),
    });
    const token = encodeShareLinkToken(bundle.manifest);
    expect(token.startsWith("v1j.")).toBe(true);
    const decoded = decodeShareLinkToken(token);
    expect(decoded.format).toBe("kinetra-share-bundle");
    expect(decoded.version).toBe(1);
    expect(decoded.replay_mode).toBe("recorded_replay");
    expect((decoded.verdict as Record<string, unknown>).n_samples).toBe(200);
    expect((decoded.trajectory as Record<string, unknown>).platform).toEqual(SAMPLE_PLATFORM_LINUX);
  });
});
