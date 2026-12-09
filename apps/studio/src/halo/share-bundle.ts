import type {
  Badge,
  BodyPose,
  DefinitionHash,
  Frame,
  MissingDefinition,
  PlatformTag,
  Project,
  Quaternion,
  Source,
  TrajectoryComparison,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import {
  CAMERA_COORDINATE_FRAME,
  computeTrajectoryHash,
} from "../camera/presets.ts";
import { sha256BinaryDigest } from "../camera/frame-capture.ts";
import {
  canonicalJson,
  hashJson,
  sha256Digest,
  type Sha256Digest,
} from "../skins/hash.ts";
import { PLANETS, type PlanetId } from "../state.ts";
import { platformTagsEqual } from "../wasm-preview/compare.ts";
import {
  HALO_HONESTY_COPY,
  type HaloVerdictContext,
} from "./editor/contract.ts";

/**
 * H-03a Static Share Bundle Publisher (`apps/studio/src/halo/share-bundle.ts`, Issue #197).
 *
 * Packages a Kinetra project, deterministic simulation seed, encoded recorded replay trajectory,
 * optional Monte Carlo verdict summary, mandatory H1 8-component `PlatformTag` evidence, and
 * V5 asset/value provenance into a static, content-addressed share bundle that can be published
 * offline (in-memory/local archive) or to any static object/CDN backend without server-side
 * re-simulation.
 *
 * Design & Honesty Rules (`docs/decisions/engine.md` 5.4 H1–H8, `docs/architecture/client-adapter.md` F3/G1/A2):
 * - **V1 (정직한 판정)**:
 *   - Recorded replay first (`replayMode: "recorded_replay"`): shared links replay recorded
 *     trajectories without re-simulating.
 *   - Single-run previews (`verdict.kind === "none"`) are explicitly labeled with
 *     `"판정 없음: 1회 실행"` and zero fabricated probabilities.
 *   - Invalidated verdicts (`verdict.kind === "invalid"`) are blocked from publishing unless
 *     explicitly published without a verdict (`allowPublishWithoutVerdict: true`).
 *   - Monte Carlo verdicts MUST have `sampleCount >= 2` and a complete H1 8-component
 *     `PlatformTag` (matching `packages/engine/src/kinetra_engine/export/share_link.py`).
 * - **V4 (보여줄 수 있는 결과)**:
 *   - Strictly read-only over recorded `Frame[]` trajectories; verifies SHA-256 trajectory
 *     digests before and after encoding/round-trip.
 *   - Every encoded trajectory and verdict carries its H1 8-component `PlatformTag` (H8).
 *     Any bundle missing a platform tag or any H1 component fails round-trip verification with
 *     `UNTAGGED_EVIDENCE` / `INVALID_PLATFORM_TAG`.
 * - **V5 (깨끗한 출처)**:
 *   - Refuses publishing when any imported asset lacks verifiable provenance/license
 *     (`UNVERIFIED_ASSETS`) or when definitions are missing (`MISSING_DEFINITIONS`).
 *   - Refuses embedded planet constant keys (`gravity`, `air_density`, `ground_friction`, etc.)
 *     and contains zero hardcoded gravity or liquid density literals.
 * - **A0-05 Pose Encoding & Storage Frame Rate Decision**:
 *   - Reference measurement (A0-02c `spikes/web-client/REPORT.md`): 5 rigid bodies over 4.5 s at
 *     250 Hz raw float32 (`7 * 4 = 28 B/body/frame`) consumes `157,640 B` (`1,126 frames * 140 B`),
 *     scaling linearly with body count and frame rate.
 *   - Adopted default: **30 Hz uniform temporal downsampling** (`DEFAULT_SHARE_STORAGE_FPS = 30`)
 *     + **quantized smallest-three quaternion + float32 position** (`quantized_f32_s3_i16`,
 *     18 B/body/frame: `x, y, z` float32 [12 B] + smallest-three quaternion 2-bit index + 3x16-bit
 *     signed components [6 B] — 35.7% smaller per body than 28 B raw float32 while preserving
 *     sub-milliradian orientation accuracy `<= 5e-5 rad` and full float32 metric positions).
 *   - Combined with 250 Hz -> 30 Hz storage decimation (8.33x fewer frames), the A0-02c reference
 *     5-body 4.5 s trajectory shrinks from **157,640 B** (`1,126 * 140 B`) to **12,240 B**
 *     (`136 frames * 90 B`, **92.2% reduction**), keeping Fast 4G cold load comfortably within the
 *     3 s H-03b threshold while preserving smooth 60 Hz client interpolation (`linear_slerp`) and
 *     retaining lossless `raw_f32` (`28 B/body/frame`) as an explicit option.
 */

export const SHARE_BUNDLE_FORMAT = "kinetra-share-bundle" as const;
export const SHARE_BUNDLE_SCHEMA_VERSION = 1 as const;
export const SHARE_BUNDLE_BINARY_MAGIC = "KSBP" as const;
export const SHARE_BUNDLE_BINARY_VERSION = 1 as const;

export const DEFAULT_SHARE_PLAY_BASE_URL = "https://play.kinetra.app/play" as const;
export const DEFAULT_SHARE_GODOT_SCHEME_URL = "kinetra://play" as const;

/** Hard V1 lower bound: a 1-run preview is never a Monte Carlo verdict. */
export const MIN_VERDICT_SAMPLE_COUNT = 2;

/** Maximum legal deterministic simulation seed (`2^53 - 1`, matches `kinetra_core.frames.MAX_SEED`). */
export const MAX_SHARE_SEED = Number.MAX_SAFE_INTEGER;

/**
 * Storage frame rate [Hz] chosen for A0-05 share bundles.
 *
 * Rationale:
 * - Client play page interpolates poses (`linear_slerp`) to display refresh rate (60+ Hz).
 * - 30 Hz cuts frame count by 8.33x vs 250 Hz physics ticks while keeping temporal spacing at
 *   33.3 ms (matching video/Halo capture cadence and avoiding aliasing on vehicle dynamics).
 * - Endpoint frames (first and last recorded tick) are always preserved verbatim.
 */
export const DEFAULT_SHARE_STORAGE_FPS = 30;
export const MIN_SHARE_STORAGE_FPS = 1;
export const MAX_SHARE_STORAGE_FPS = 250;

/** Supported binary pose encodings for H-03a static share bundles. */
export const SHARE_POSE_ENCODINGS = [
  "quantized_f32_s3_i16",
  "raw_f32",
] as const;

export type SharePoseEncoding = (typeof SHARE_POSE_ENCODINGS)[number];

/** Byte footprint per body pose per frame for each encoding. */
export const POSE_BYTES_PER_BODY: Readonly<Record<SharePoseEncoding, number>> = Object.freeze({
  // 3 * float32 position (12 B) + smallest-three quaternion (u16 header/tag + 3 * i16 = 6 B? -> 18 B packed)
  // Exact layout per body (18 B):
  //   offset 0..11 : f32 x, f32 y, f32 z (little-endian, +Z up, metres)
  //   offset 12..17: 3x i16 quantized smallest-three quaternion components (little-endian),
  //                  with the omitted largest component index (0..3) packed in the top 2 bits of a
  //                  per-body 2-byte tag? Even cleaner & zero-loss at 15-bit precision:
  //                  offset 12..13: i16 c0 (14-bit signed value in [-16383..16383] + bit 14..15 = dropped index low/high? No:
  //                  signed i16 has 16 bits -> use 1-byte dropped-index + 3x i16 = 7 B? 12+7 = 19 B unaligned.)
  //                  Best aligned 18 B layout:
  //                  offset 0..11 : f32 x, f32 y, f32 z (12 B)
  //                  offset 12..17: 3x u16 packed words (6 B):
  //                    - 2 bits dropped index (0=x, 1=y, 2=z, 3=w) in top 2 bits of word0
  //                    - 14 bits unsigned quantized c0 in low 14 bits of word0 (range [-1/sqrt(2), +1/sqrt(2)])
  //                    - 16 bits unsigned quantized c1 in word1
  //                    - 16 bits unsigned quantized c2 in word2
  //                  Max quantization error: (sqrt(2)/2) / 16383 ~= 4.3e-5 rad (< 0.0025 deg).
  quantized_f32_s3_i16: 18,
  // 3 * float32 position (12 B) + 4 * float32 quaternion x,y,z,w (16 B) = 28 B (A0-02a/A0-02c baseline)
  raw_f32: 28,
});

/** Fixed binary header size for `poses.bin` (`KSBP` container): 24 bytes. */
export const POSE_BINARY_HEADER_BYTES = 24;

/** Per-frame timestamp & tick header size in `poses.bin`: `u32 tick` + `f64 sim_time_s` = 12 bytes. */
export const POSE_FRAME_HEADER_BYTES = 12;

/**
 * Default static bundle size budgets [bytes] derived from A0-02c network transfer budgets
 * (`docs/decisions/engine.md` 3.5절: Fast 4G <= 3 s, Slow 4G <= 10 s).
 *
 * Note: Fast 4G effective payload throughput in A0-02c is 1,012,500 B/s (~1.01 MB/s);
 * keeping total static bundle bytes <= 2 MiB (2,097,152 B) and raw pose data <= 1.5 MiB
 * leaves clear headroom for the web viewer script + RTT budget while preventing accidental
 * multi-megabyte unquantized dumps (e.g., 5,000 bodies @ 250 Hz = 157.6 MB).
 */
export const DEFAULT_SHARE_BUNDLE_BUDGET = Object.freeze({
  maxTotalBytes: 2 * 1024 * 1024,
  maxPoseBytes: 1_572_864,
  maxProjectBytes: 524_288,
  maxAssetBytes: 1_048_576,
  advisoryTotalBytes: 262_144,
} as const);

/** A0-02c reference benchmark constants recorded for H-03a DoD documentation & tests. */
export const A0_02C_REFERENCE_BENCHMARK = Object.freeze({
  referenceId: "A0-02c-rocket-car-nominal",
  bodyCount: 5,
  durationS: 4.5,
  sourceFps: 250,
  sourceFrameCount: 1126,
  rawFloat32PoseBytes: 157_640,
  sourceReportRef: "spikes/web-client/REPORT.md (A0-02c, #49)",
} as const);

/** All eight H1 platform-tag components (`docs/decisions/engine.md` 5.4절 H1). */
export const PLATFORM_TAG_COMPONENTS = [
  "os",
  "cpu",
  "image_digest",
  "engine",
  "runtime",
  "core_build",
  "compute",
  "threads",
] as const;

export type PlatformTagComponent = (typeof PLATFORM_TAG_COMPONENTS)[number];

/** Canonical share honesty labels aligned with `packages/engine/src/kinetra_engine/export/share_link.py`. */
export const SHARE_BUNDLE_LABELS = Object.freeze({
  replayOnly:
    "기록 재생 전용(F3/H8): 공유 페이지는 다시 시뮬하지 않고 기록된 궤적과 판정 플랫폼 태그를 그대로 재생한다",
  wasmPreview:
    "미리보기. 판정이 아닙니다: 브라우저 WASM 다시 실행은 미리보기이며 공식 판정이 아니다(H8/V1)",
  playPhysics:
    "플레이 물리. 판정이 아닙니다: Godot + Jolt 클라이언트 실행은 플레이 물리이며 판정이 아니다(P1/P3)",
  platformTagScope:
    "플랫폼 태그 범위(H1/H5): 첨부된 판정과 궤적 해시는 함께 기록한 8개 플랫폼 태그에서 나온 값이며, 태그가 다른 실행과 같은 값으로 비교하지 않는다",
  noVerdict:
    "판정 없음(V1): 이 공유 번들에는 몬테카를로 판정이 첨부되지 않았다. 1회 미리보기 실행은 판정이 아니다",
  l1SingleRun: HALO_HONESTY_COPY.l1Phrase,
  l3NoPhysicalVerification: HALO_HONESTY_COPY.l3Empty,
  v4ReadonlyTrajectory: HALO_HONESTY_COPY.recordedTrajectoryReadonly,
} as const);

/** Replay modes matching `packages/engine/src/kinetra_engine/export/share_link.py`. */
export const SHARE_REPLAY_MODES = [
  "recorded_replay",
  "wasm_preview",
  "play_physics",
] as const;

export type ShareReplayMode = (typeof SHARE_REPLAY_MODES)[number];

/** Client runtimes matching `packages/engine/src/kinetra_engine/export/share_link.py`. */
export const SHARE_CLIENT_RUNTIMES = ["web", "godot", "headless"] as const;
export type ShareClientRuntime = (typeof SHARE_CLIENT_RUNTIMES)[number];

/** Planet constant keys refused anywhere in share bundle payloads (C4 / planet isolation). */
export const FORBIDDEN_PLANET_CONSTANT_KEYS: ReadonlySet<string> = new Set([
  "gravity",
  "gravitational_acceleration",
  "g",
  "atmosphere_density",
  "air_density",
  "ground_friction",
  "solar_irradiance",
  "insolation",
]);

const ID_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/;
const SHA256_PATTERN = /^sha256:[0-9a-f]{64}$/;
const VALID_PLANETS: ReadonlySet<string> = new Set<string>(PLANETS);
const VALID_BADGES: ReadonlySet<string> = new Set<string>([
  "sim",
  "cite",
  "default",
  "declared",
  "estimate",
]);
const PLACEHOLDER_PHRASES: ReadonlySet<string> = new Set([
  "n a",
  "na",
  "none",
  "null",
  "nil",
  "unknown",
  "not available",
  "no source",
  "source missing",
  "missing",
  "없음",
  "모름",
  "미정",
  "출처 없음",
  "출처 미정",
  "해당 없음",
]);
const PLACEHOLDER_LEADING: ReadonlySet<string> = new Set([
  "tbd",
  "tba",
  "todo",
  "fixme",
  "xxx",
  "미정",
]);

/** Typed error codes emitted by `ShareBundlePublisher` and round-trip verification. */
export type ShareBundleErrorCode =
  | "INVALID_PROJECT"
  | "INVALID_SEED"
  | "EMPTY_TRAJECTORY"
  | "INVALID_TRAJECTORY"
  | "UNTAGGED_EVIDENCE"
  | "INVALID_PLATFORM_TAG"
  | "UNVERIFIED_ASSETS"
  | "MISSING_DEFINITIONS"
  | "INVALID_VERDICT"
  | "PLANET_MISMATCH"
  | "FORBIDDEN_PLANET_CONSTANT"
  | "SIZE_BUDGET_EXCEEDED"
  | "TRAJECTORY_HASH_MISMATCH"
  | "CONTENT_HASH_MISMATCH"
  | "CORRUPT_BUNDLE"
  | "UNSUPPORTED_VERSION"
  | "INVALID_CONFIG"
  | "PUBLISH_FAILED";

/** Structured error thrown when share bundle creation, verification, or publishing fails. */
export class ShareBundleError extends Error {
  readonly code: ShareBundleErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: ShareBundleErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "ShareBundleError";
    this.code = code;
    this.details = details;
  }
}

/** Imported or bundled asset manifest entry audited under V5 before publishing. */
export interface ShareBundleAsset {
  readonly id: string;
  readonly kind: "mesh" | "texture" | "material_map" | "audio" | "other";
  readonly filename: string;
  /** Whether the asset was imported externally (requires non-placeholder source + license under V5). */
  readonly imported: boolean;
  readonly byteLength: number;
  readonly contentHash: Sha256Digest;
  readonly badge?: Badge | null;
  readonly source?: Source | null;
  /** Optional explicit license override (SPDX identifier); falls back to `source.license`. */
  readonly license?: string | null;
  /** Optional raw static bytes included in the published artifact map. */
  readonly data?: Uint8Array;
}

/** Audited V5 provenance record stored inside the static share bundle manifest. */
export interface ShareAssetProvenanceRecord {
  readonly id: string;
  readonly kind: ShareBundleAsset["kind"];
  readonly filename: string;
  readonly imported: boolean;
  readonly byteLength: number;
  readonly contentHash: Sha256Digest;
  readonly badge: Badge;
  readonly source: Source;
  readonly license: string | null;
}

/** Single V5 provenance violation blocking publication. */
export interface ShareProvenanceViolation {
  readonly assetId: string;
  readonly reason:
    | "MISSING_SOURCE"
    | "PLACEHOLDER_SOURCE"
    | "MISSING_LICENSE"
    | "INVALID_BADGE"
    | "MISSING_CITATION_LOCATOR"
    | "MISSING_DECLARANT"
    | "UNVERIFIED_FLAGGED";
  readonly message: string;
}

/** Structured V5 asset provenance audit result. */
export interface ShareAssetProvenanceAudit {
  readonly passed: boolean;
  readonly verifiedAssets: readonly ShareAssetProvenanceRecord[];
  readonly violations: readonly ShareProvenanceViolation[];
}

/** Size budget configuration for static share bundles. */
export interface ShareBundleSizeBudget {
  readonly maxTotalBytes: number;
  readonly maxPoseBytes: number;
  readonly maxProjectBytes: number;
  readonly maxAssetBytes: number;
  readonly advisoryTotalBytes: number;
}

/** Measured byte breakdown for a built static share bundle. */
export interface ShareBundleSizeReport {
  readonly manifestBytes: number;
  readonly projectBytes: number;
  readonly posesBytes: number;
  readonly eventsBytes: number;
  readonly assetsBytes: number;
  readonly totalBytes: number;
  readonly budget: ShareBundleSizeBudget;
  readonly withinBudget: boolean;
  readonly exceedsAdvisoryBudget: boolean;
  readonly rawFloat32EquivalentPoseBytes: number;
  readonly poseSavingsBytes: number;
  readonly poseSavingsRatio: number;
  readonly exceededLimits: readonly string[];
}

/**
 * Structured verdict summary attached to a static share bundle.
 *
 * Enforces V1 + H1/H5:
 * - `kind: "none"` for single-run previews (`"판정 없음: 1회 실행"`).
 * - `kind: "valid"` for Monte Carlo verdicts with mandatory `platform: PlatformTag` (H8)
 *   and `sampleCount >= 2` for `FEASIBLE_FOUND`.
 */
export type ShareBundleVerdictInput =
  | {
      readonly kind: "none";
      readonly reason?: string;
    }
  | {
      readonly kind: "invalid";
      readonly reason?: string;
    }
  | {
      readonly kind: "valid";
      readonly verdict: Extract<HaloVerdictContext, { readonly kind: "valid" }>;
      readonly platform: PlatformTag;
      readonly planet: PlanetId;
      readonly seed: number;
      readonly durationS: number;
      readonly timestepS: number;
      readonly goalHash?: Sha256Digest | null;
      readonly assumptionsHash?: Sha256Digest | null;
      readonly nMet?: number;
      readonly nFailed?: number;
      readonly nUndetermined?: number;
      readonly ciMethod?: "wilson_95";
      readonly badge?: "sim";
    };

/** Serialized verdict summary stored inside the share bundle manifest. */
export type ShareBundleVerdictSummary =
  | {
      readonly kind: "none";
      readonly label: string;
      readonly l3Notice: string;
    }
  | {
      readonly kind: "valid";
      readonly badge: "sim";
      readonly code: Extract<HaloVerdictContext, { readonly kind: "valid" }>["code"];
      readonly planet: PlanetId;
      readonly projectHash: Sha256Digest;
      readonly seed: number;
      readonly durationS: number;
      readonly timestepS: number;
      readonly goalHash: Sha256Digest | null;
      readonly assumptionsHash: Sha256Digest | null;
      readonly sampleCount: number | null;
      readonly nMet: number | null;
      readonly nFailed: number | null;
      readonly nUndetermined: number | null;
      readonly pSuccess: number | null;
      readonly ciLow: number | null;
      readonly ciHigh: number | null;
      readonly ciMethod: "wilson_95" | null;
      readonly summaryText: string;
      readonly keyAssumptions: readonly {
        readonly id: string;
        readonly label: string;
        readonly valueText: string;
        readonly unit?: string;
        readonly badge: Badge;
        readonly modifier?: string;
      }[];
      readonly sensitivityTop: string | null;
      readonly computedAt: string | null;
      readonly stale: boolean;
      readonly l3Notice: string;
      readonly platform: PlatformTag;
      readonly verdictHash: Sha256Digest;
    };

/** Recorded replay metadata stored inside the share bundle manifest. */
export interface ShareBundleReplayMetadata {
  readonly runId: string;
  readonly seed: number;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly bodyIds: readonly string[];
  readonly sourceFrameCount: number;
  readonly sourceDurationS: number;
  readonly sourceEstimatedFps: number;
  readonly storedFrameCount: number;
  readonly storageFps: number;
  readonly poseEncoding: SharePoseEncoding;
  readonly bytesPerBodyPose: number;
  readonly posesFile: "poses.bin";
  readonly posesByteLength: number;
  readonly posesHash: Sha256Digest;
  readonly eventsFile: "events.json";
  readonly eventsByteLength: number;
  readonly eventsHash: Sha256Digest;
  readonly totalEvents: number;
  /** SHA-256 digest of the source recorded trajectory (`computeTrajectoryHash`). */
  readonly sourceTrajectoryHash: Sha256Digest;
  /** Mandatory H1 8-component platform tag + trajectory hash evidence (H8). */
  readonly trajectoryEvidence: TrajectoryEvidence;
  /** Encoding rationale & A0-02c comparison metadata recorded per A0-05 DoD. */
  readonly encodingDecision: {
    readonly selectedFps: number;
    readonly selectedEncoding: SharePoseEncoding;
    readonly rationale: string;
    readonly referenceBenchmark: typeof A0_02C_REFERENCE_BENCHMARK;
    readonly rawFloat32EquivalentBytes: number;
    readonly compressedBytes: number;
    readonly savingsRatio: number;
  };
}

/** Provenance metadata describing the publisher configuration itself (V5). */
export interface ShareBundleProvenance {
  readonly configBadge: "default" | "declared";
  readonly configSource: Source;
  readonly assets: readonly ShareAssetProvenanceRecord[];
  readonly verifiedAssetCount: number;
  readonly importedAssetCount: number;
}

/** Complete canonical manifest (`manifest.json`) of a published H-03a static share bundle. */
export interface ShareBundleManifest {
  readonly format: typeof SHARE_BUNDLE_FORMAT;
  readonly version: typeof SHARE_BUNDLE_SCHEMA_VERSION;
  readonly originRuntime: ShareClientRuntime;
  readonly replayMode: ShareReplayMode;
  readonly projectId: string;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly revision: number;
  readonly seed: number;
  readonly projectFile: "project.json";
  readonly projectHash: Sha256Digest;
  readonly definitionHashes: readonly DefinitionHash[];
  readonly replay: ShareBundleReplayMetadata;
  readonly verdict: ShareBundleVerdictSummary;
  readonly provenance: ShareBundleProvenance;
  readonly labels: readonly string[];
  /** Deterministic SHA-256 digest over the canonical manifest body (excluding `contentHash`). */
  readonly contentHash: Sha256Digest;
}

/** Decoded trajectory event bucket aligned to a stored frame index. */
export interface ShareBundleFrameEvents {
  readonly frameIndex: number;
  readonly tick: number;
  readonly simTimeS: number;
  readonly events: NonNullable<Frame["events"]>;
}

/** Static file map representing the complete publishable share bundle artifact. */
export interface ShareBundleFiles {
  readonly "manifest.json": Uint8Array;
  readonly "project.json": Uint8Array;
  readonly "poses.bin": Uint8Array;
  readonly "events.json": Uint8Array;
  readonly assets: Readonly<Record<string, Uint8Array>>;
}

/** Complete built static share bundle returned by `ShareBundlePublisher.build(...)`. */
export interface BuiltShareBundle {
  readonly bundleId: string;
  readonly contentHash: Sha256Digest;
  readonly manifest: ShareBundleManifest;
  readonly project: Project;
  readonly files: ShareBundleFiles;
  readonly sizeReport: ShareBundleSizeReport;
  readonly provenanceAudit: ShareAssetProvenanceAudit;
  /** Compact base64url token (`v1j.<b64>`) carrying share-link summary metadata for web/Godot URLs. */
  readonly shareToken: string;
  readonly playUrl: string;
  readonly godotUrl: string;
}

/** Input options for `ShareBundlePublisher.build(...)` and `.publish(...)`. */
export interface CreateShareBundleInput {
  readonly projectId: string;
  readonly projectName?: string;
  readonly project: Project;
  readonly revision?: number;
  /** Deterministic simulation seed (`0 <= seed <= MAX_SHARE_SEED`). */
  readonly seed: number;
  /** Recorded simulation frames (strictly read-only, V4). */
  readonly frames: readonly Frame[];
  /** Mandatory H1 8-component platform tag of the run that recorded `frames` (A0-05 / H8). */
  readonly platform: PlatformTag | null | undefined;
  /** Optional authoritative trajectory evidence from `RunEnded`; verified when present. */
  readonly expectedTrajectoryEvidence?: TrajectoryEvidence | null;
  /** Optional Monte Carlo verdict summary (defaults to `{ kind: "none" }`). */
  readonly verdict?: ShareBundleVerdictInput;
  /** Allow publishing when `verdict.kind === "invalid"` by downgrading to `"판정 없음: 1회 실행"`. */
  readonly allowPublishWithoutVerdict?: boolean;
  /** Optional imported/static assets to audit for V5 provenance and include in size budget. */
  readonly assets?: readonly ShareBundleAsset[];
  /** Explicit IDs of assets already flagged as unverified by Studio/C-07 (hard-blocks publishing). */
  readonly unverifiedAssetIds?: readonly string[];
  /** Missing definitions from C-07 (hard-blocks publishing). */
  readonly missingDefinitions?: readonly MissingDefinition[];
  /** Storage frame rate [Hz] (defaults to `DEFAULT_SHARE_STORAGE_FPS = 30`). */
  readonly storageFps?: number;
  /** Binary pose encoding (defaults to `"quantized_f32_s3_i16"`). */
  readonly poseEncoding?: SharePoseEncoding;
  /** Replay mode metadata (defaults to `"recorded_replay"`, F3/H8). */
  readonly replayMode?: ShareReplayMode;
  /** Origin client runtime (defaults to `"web"`). */
  readonly originRuntime?: ShareClientRuntime;
  /** Optional size budget overrides. */
  readonly sizeBudget?: Partial<ShareBundleSizeBudget>;
  /** Base URL for the static play page (defaults to `DEFAULT_SHARE_PLAY_BASE_URL`). */
  readonly playBaseUrl?: string;
  /** Scheme URL for Godot deep-link (defaults to `DEFAULT_SHARE_GODOT_SCHEME_URL`). */
  readonly godotSchemeUrl?: string;
  /** Optional declarant metadata when non-default publish options are chosen (V5). */
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
  /** Optional extra honesty labels appended without removing mandatory labels. */
  readonly extraLabels?: readonly string[];
}

/** Result returned by a `ShareBundlePublishAdapter`. */
export interface PublishedShareRecord {
  readonly bundleId: string;
  readonly contentHash: Sha256Digest;
  readonly playUrl: string;
  readonly godotUrl: string;
  readonly manifestUrl: string;
  readonly adapterKind: string;
  readonly offline: boolean;
  readonly publishedAt: string;
  readonly totalBytes: number;
  readonly deduplicated: boolean;
}

/** Pluggable publishing backend (offline in-memory archive, static object store, or HTTP CDN). */
export interface ShareBundlePublishAdapter {
  readonly kind: string;
  readonly offline: boolean;
  publish(bundle: BuiltShareBundle): Promise<PublishedShareRecord>;
  fetch?(bundleIdOrHash: string): Promise<ShareBundleFiles | null>;
}

/** Round-trip decode & verification result for a serialized share bundle. */
export interface DecodedShareBundle {
  readonly valid: true;
  readonly manifest: ShareBundleManifest;
  readonly project: Project;
  readonly frames: readonly Frame[];
  readonly contentHash: Sha256Digest;
  readonly projectHash: Sha256Digest;
  readonly posesHash: Sha256Digest;
  readonly eventsHash: Sha256Digest;
  readonly poseEncoding: SharePoseEncoding;
  readonly storageFps: number;
  readonly platformComparison: TrajectoryComparison | null;
  readonly maxPositionErrorM?: number;
  readonly maxOrientationErrorRad?: number;
}

/** Result of `ShareBundlePublisher.publish(...)`. */
export interface ShareBundlePublishResult {
  readonly bundle: BuiltShareBundle;
  readonly published: PublishedShareRecord;
}

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: true });

const INV_SQRT_2 = Math.SQRT1_2;
const Q14_MAX = 16383;
const Q16_MAX = 65535;

// --- Pure validation & normalization helpers -----------------------------------------------------------------

function normalizeNonZeroNumber(value: number): number {
  return Object.is(value, -0) ? 0 : value;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeTextToken(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\uac00-\ud7a3]+/g, " ")
    .trim();
}

function isPlaceholderText(raw: string): boolean {
  const norm = normalizeTextToken(raw);
  if (!norm) return true;
  if (PLACEHOLDER_PHRASES.has(norm)) return true;
  const first = norm.split(" ", 1)[0] ?? "";
  return PLACEHOLDER_LEADING.has(first);
}

function assertNoForbiddenPlanetConstants(value: unknown, pathLabel: string): void {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenPlanetConstants(value[i], `${pathLabel}[${i}]`);
    }
    return;
  }
  if (!isPlainRecord(value)) return;
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_PLANET_CONSTANT_KEYS.has(key)) {
      throw new ShareBundleError(
        "FORBIDDEN_PLANET_CONSTANT",
        `행성 상수 키(${key})는 ${pathLabel}에 직접 넣을 수 없습니다: planet ID만 기록하고 상수는 data/bodies에서 읽습니다.`,
        { key, path: pathLabel },
      );
    }
    assertNoForbiddenPlanetConstants(value[key], `${pathLabel}.${key}`);
  }
}

function assertValidPlanet(planet: unknown, context: string): asserts planet is PlanetId {
  if (typeof planet !== "string" || !VALID_PLANETS.has(planet)) {
    throw new ShareBundleError(
      "INVALID_PROJECT",
      `${context}: 지원하지 않는 행성입니다(${String(planet)}). 지원 행성: ${PLANETS.join(", ")}.`,
      { planet, context },
    );
  }
}

function assertValidSeed(seed: unknown): asserts seed is number {
  if (
    typeof seed !== "number" ||
    !Number.isInteger(seed) ||
    seed < 0 ||
    seed > MAX_SHARE_SEED
  ) {
    throw new ShareBundleError(
      "INVALID_SEED",
      `시드(seed)는 0 이상 ${MAX_SHARE_SEED} 이하의 정수여야 합니다 (입력: ${String(seed)}).`,
      { seed },
    );
  }
}

/**
 * Validate that `platform` carries all eight H1 components (`engine.md` 5.4절 H1 / H8).
 * Throws `ShareBundleError("UNTAGGED_EVIDENCE" | "INVALID_PLATFORM_TAG")` if absent or malformed.
 */
export function assertValidPlatformTag(
  platform: unknown,
  context = "bundle",
): asserts platform is PlatformTag {
  if (platform === null || platform === undefined) {
    throw new ShareBundleError(
      "UNTAGGED_EVIDENCE",
      `${context}: H1 8개 구성요소 플랫폼 태그(platform)가 빠졌습니다 (docs/decisions/engine.md 5.4절 H1/H8).`,
      { context },
    );
  }
  if (!isPlainRecord(platform)) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: 플랫폼 태그(platform)는 객체여야 합니다.`,
      { context },
    );
  }

  const missing: string[] = [];
  for (const comp of PLATFORM_TAG_COMPONENTS) {
    if (!Object.prototype.hasOwnProperty.call(platform, comp)) {
      missing.push(comp);
    } else if (comp !== "image_digest" && (platform[comp] === null || platform[comp] === undefined)) {
      missing.push(comp);
    }
  }
  if (missing.length > 0) {
    throw new ShareBundleError(
      "UNTAGGED_EVIDENCE",
      `${context}: 플랫폼 태그(H1)에서 필수 구성요소가 누락되었습니다: ${missing.join(", ")}.`,
      { context, missing },
    );
  }

  const os = platform.os;
  if (
    !isPlainRecord(os) ||
    typeof os.kind !== "string" ||
    !os.kind.trim() ||
    typeof os.kernel_release !== "string" ||
    !os.kernel_release.trim()
  ) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.os.kind와 platform.os.kernel_release는 비어 있지 않은 문자열이어야 합니다.`,
      { context, component: "os" },
    );
  }

  const cpu = platform.cpu;
  if (
    !isPlainRecord(cpu) ||
    typeof cpu.architecture !== "string" ||
    !cpu.architecture.trim() ||
    typeof cpu.model !== "string" ||
    !cpu.model.trim()
  ) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.cpu.architecture와 platform.cpu.model은 비어 있지 않은 문자열이어야 합니다.`,
      { context, component: "cpu" },
    );
  }

  const imageDigest = platform.image_digest;
  if (imageDigest !== null && (typeof imageDigest !== "string" || !imageDigest.trim())) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.image_digest는 비어 있지 않은 문자열 또는 null이어야 합니다.`,
      { context, component: "image_digest" },
    );
  }

  const engine = platform.engine;
  if (
    !isPlainRecord(engine) ||
    typeof engine.name !== "string" ||
    !engine.name.trim() ||
    typeof engine.version !== "string" ||
    !engine.version.trim() ||
    typeof engine.distribution !== "string"
  ) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.engine에는 name, version, distribution이 필요합니다.`,
      { context, component: "engine" },
    );
  }
  if (engine.distribution === "wheel" || engine.distribution === "wasm_package") {
    if (typeof engine.artifact_hash !== "string" || !SHA256_PATTERN.test(engine.artifact_hash)) {
      throw new ShareBundleError(
        "INVALID_PLATFORM_TAG",
        `${context}: platform.engine.artifact_hash는 sha256:<64-hex> 형식이어야 합니다.`,
        { context, component: "engine" },
      );
    }
  } else if (engine.distribution === "custom_build") {
    if (
      typeof engine.compiler !== "string" ||
      !engine.compiler.trim() ||
      typeof engine.build_flags !== "string"
    ) {
      throw new ShareBundleError(
        "INVALID_PLATFORM_TAG",
        `${context}: custom_build 엔진에는 compiler와 build_flags가 필요합니다.`,
        { context, component: "engine" },
      );
    }
  } else {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: 알 수 없는 engine.distribution입니다(${String(engine.distribution)}).`,
      { context, component: "engine" },
    );
  }

  const runtime = platform.runtime;
  if (
    !isPlainRecord(runtime) ||
    typeof runtime.python !== "string" ||
    !runtime.python.trim() ||
    typeof runtime.numpy !== "string" ||
    !runtime.numpy.trim()
  ) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.runtime.python과 platform.runtime.numpy가 필요합니다.`,
      { context, component: "runtime" },
    );
  }

  const coreBuild = platform.core_build;
  if (!isPlainRecord(coreBuild) || typeof coreBuild.commit !== "string" || !coreBuild.commit.trim()) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.core_build.commit이 필요합니다.`,
      { context, component: "core_build" },
    );
  }

  const compute = platform.compute;
  if (
    !isPlainRecord(compute) ||
    typeof compute.integrator !== "string" ||
    !compute.integrator.trim() ||
    typeof compute.timestep_s !== "number" ||
    !Number.isFinite(compute.timestep_s) ||
    compute.timestep_s <= 0 ||
    typeof compute.substeps_per_tick !== "number" ||
    !Number.isInteger(compute.substeps_per_tick) ||
    compute.substeps_per_tick < 1 ||
    !isPlainRecord(compute.solver)
  ) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.compute(integrator, timestep_s, substeps_per_tick, solver)가 유효하지 않습니다.`,
      { context, component: "compute" },
    );
  }

  const threads = platform.threads;
  if (
    !isPlainRecord(threads) ||
    typeof threads.physics !== "number" ||
    !Number.isInteger(threads.physics) ||
    threads.physics < 1 ||
    typeof threads.solver !== "number" ||
    !Number.isInteger(threads.solver) ||
    threads.solver < 1
  ) {
    throw new ShareBundleError(
      "INVALID_PLATFORM_TAG",
      `${context}: platform.threads.physics와 platform.threads.solver는 1 이상의 정수여야 합니다.`,
      { context, component: "threads" },
    );
  }
}

/** Return the list of differing H1 platform tag components in canonical order. */
export function diffPlatformTagComponents(
  a: PlatformTag,
  b: PlatformTag,
): readonly PlatformTagComponent[] {
  const differing: PlatformTagComponent[] = [];
  if (canonicalJson(a.os) !== canonicalJson(b.os)) differing.push("os");
  if (canonicalJson(a.cpu) !== canonicalJson(b.cpu)) differing.push("cpu");
  if (a.image_digest !== b.image_digest) differing.push("image_digest");
  if (canonicalJson(a.engine) !== canonicalJson(b.engine)) differing.push("engine");
  if (canonicalJson(a.runtime) !== canonicalJson(b.runtime)) differing.push("runtime");
  if (canonicalJson(a.core_build) !== canonicalJson(b.core_build)) differing.push("core_build");
  if (canonicalJson(a.compute) !== canonicalJson(b.compute)) differing.push("compute");
  if (canonicalJson(a.threads) !== canonicalJson(b.threads)) differing.push("threads");
  return Object.freeze(differing);
}

/** Deep-clone and canonicalize a `Project` (sorted definition collections, no mutation of input). */
export function canonicalizeProject(project: Project): Project {
  if (!isPlainRecord(project) || !isPlainRecord(project.world)) {
    throw new ShareBundleError(
      "INVALID_PROJECT",
      "프로젝트(project)에는 유효한 world 필드가 필요합니다.",
    );
  }
  assertNoForbiddenPlanetConstants(project.world, "project.world");
  if (project.assumptions) {
    for (const row of project.assumptions.assumptions ?? []) {
      if (FORBIDDEN_PLANET_CONSTANT_KEYS.has(row.key)) {
        throw new ShareBundleError(
          "FORBIDDEN_PLANET_CONSTANT",
          `프로젝트 가정표에 행성 상수 키(${row.key})를 넣을 수 없습니다.`,
          { key: row.key },
        );
      }
    }
  }
  assertValidPlanet(project.world.planet, "project.world.planet");

  const cloned = JSON.parse(canonicalJson(project)) as Project;
  if (cloned.design) {
    if (Array.isArray(cloned.design.materials)) {
      cloned.design.materials = [...cloned.design.materials].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
    }
    if (Array.isArray(cloned.design.parts)) {
      cloned.design.parts = [...cloned.design.parts].sort((a, b) => a.id.localeCompare(b.id));
    }
    if (Array.isArray(cloned.design.instances)) {
      cloned.design.instances = [...cloned.design.instances].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
    }
    if (Array.isArray(cloned.design.joints)) {
      cloned.design.joints = [...cloned.design.joints].sort((a, b) => a.id.localeCompare(b.id));
    }
    if (Array.isArray(cloned.design.actuators)) {
      cloned.design.actuators = [...cloned.design.actuators].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
    }
  }
  if (cloned.world && Array.isArray(cloned.world.terrain_props)) {
    cloned.world.terrain_props = [...cloned.world.terrain_props].sort((a, b) =>
      a.id.localeCompare(b.id),
    );
  }
  return cloned;
}

/** Compute deterministic `sha256:` hash of a canonicalized `Project`. */
export function computeProjectHash(project: Project): Sha256Digest {
  return hashJson(canonicalizeProject(project));
}

/** Compute per-definition hashes (`material` and `part`) in canonical `(kind, id)` order. */
export function computeDefinitionHashes(project: Project): readonly DefinitionHash[] {
  const ordered = canonicalizeProject(project);
  const out: DefinitionHash[] = [];
  for (const material of ordered.design?.materials ?? []) {
    out.push({
      kind: "material",
      id: material.id,
      hash: hashJson(material),
    });
  }
  for (const part of ordered.design?.parts ?? []) {
    out.push({
      kind: "part",
      id: part.id,
      hash: hashJson(part),
    });
  }
  out.sort((a, b) => {
    const kindCmp = a.kind.localeCompare(b.kind);
    return kindCmp !== 0 ? kindCmp : a.id.localeCompare(b.id);
  });
  return Object.freeze(out);
}

// --- V5 Asset Provenance Gate --------------------------------------------------------------------------------

/**
 * Audit all attached/imported assets under V5 ("출처를 모르는 가져온 에셋이 있으면 게시가 막힌다").
 *
 * Rules:
 * - Any asset ID listed in `unverifiedAssetIds` is unconditionally rejected.
 * - Every asset MUST have a valid `badge` and non-placeholder `source.ref`.
 * - Every imported asset (`imported === true`) MUST carry both a valid source (`ref` + for `cite`
 *   also `locator` or `url`) AND a non-placeholder SPDX `license` (`asset.license ?? source.license`).
 * - `declared` assets require a non-placeholder `source.declared_by`.
 */
export function auditShareAssetProvenance(
  assets: readonly ShareBundleAsset[] = [],
  unverifiedAssetIds: readonly string[] = [],
): ShareAssetProvenanceAudit {
  const violations: ShareProvenanceViolation[] = [];
  const verified: ShareAssetProvenanceRecord[] = [];
  const flaggedSet = new Set(
    unverifiedAssetIds.map((id) => id.trim()).filter((id) => id.length > 0),
  );

  for (const asset of assets) {
    const assetId = asset.id.trim();
    if (!assetId) {
      violations.push({
        assetId: "(empty)",
        reason: "MISSING_SOURCE",
        message: "에셋 ID가 비어 있습니다.",
      });
      continue;
    }

    if (flaggedSet.has(assetId)) {
      violations.push({
        assetId,
        reason: "UNVERIFIED_FLAGGED",
        message: `가져온 에셋 '${assetId}'의 출처가 확인되지 않아 게시가 차단되었습니다.`,
      });
      flaggedSet.delete(assetId);
      continue;
    }

    if (!asset.badge || !VALID_BADGES.has(asset.badge)) {
      violations.push({
        assetId,
        reason: "INVALID_BADGE",
        message: `에셋 '${assetId}'에 유효한 V5 배지가 없습니다.`,
      });
      continue;
    }

    if (!asset.source || typeof asset.source.ref !== "string" || !asset.source.ref.trim()) {
      violations.push({
        assetId,
        reason: "MISSING_SOURCE",
        message: `에셋 '${assetId}'에 출처(source.ref)가 기록되지 않았습니다.`,
      });
      continue;
    }

    if (isPlaceholderText(asset.source.ref)) {
      violations.push({
        assetId,
        reason: "PLACEHOLDER_SOURCE",
        message: `에셋 '${assetId}'의 출처('${asset.source.ref}')가 자리표시자라 게시할 수 없습니다.`,
      });
      continue;
    }

    if (asset.badge === "cite") {
      const hasLocator =
        typeof asset.source.locator === "string" && !isPlaceholderText(asset.source.locator);
      const hasUrl =
        typeof asset.source.url === "string" && /^https?:\/\/\S+/.test(asset.source.url.trim());
      if (!hasLocator && !hasUrl) {
        violations.push({
          assetId,
          reason: "MISSING_CITATION_LOCATOR",
          message: `인용(cite) 에셋 '${assetId}'에는 locator 또는 https URL이 필요합니다.`,
        });
        continue;
      }
    }

    if (asset.badge === "declared") {
      if (
        typeof asset.source.declared_by !== "string" ||
        isPlaceholderText(asset.source.declared_by)
      ) {
        violations.push({
          assetId,
          reason: "MISSING_DECLARANT",
          message: `사용자 선언(declared) 에셋 '${assetId}'에는 선언자(declared_by)가 필요합니다.`,
        });
        continue;
      }
    }

    const rawLicense = asset.license ?? asset.source.license ?? null;
    const license = typeof rawLicense === "string" && rawLicense.trim() ? rawLicense.trim() : null;
    if (asset.imported && (!license || isPlaceholderText(license))) {
      violations.push({
        assetId,
        reason: "MISSING_LICENSE",
        message: `가져온 에셋 '${assetId}'에 라이선스가 기록되지 않아 게시가 차단되었습니다(V5).`,
      });
      continue;
    }

    verified.push(
      Object.freeze({
        id: assetId,
        kind: asset.kind,
        filename: asset.filename,
        imported: asset.imported,
        byteLength: asset.data ? asset.data.byteLength : asset.byteLength,
        contentHash: asset.contentHash,
        badge: asset.badge,
        source: Object.freeze({ ...asset.source }),
        license,
      }),
    );
  }

  // Any remaining flagged unverified IDs not listed in `assets` still block publish
  for (const flaggedId of [...flaggedSet].sort()) {
    violations.push({
      assetId: flaggedId,
      reason: "UNVERIFIED_FLAGGED",
      message: `출처를 모르는 가져온 에셋 '${flaggedId}' 때문에 게시가 차단되었습니다(V5).`,
    });
  }

  verified.sort((a, b) => a.id.localeCompare(b.id));
  violations.sort((a, b) => a.assetId.localeCompare(b.assetId));

  return Object.freeze({
    passed: violations.length === 0,
    verifiedAssets: Object.freeze(verified),
    violations: Object.freeze(violations),
  });
}

// --- Deterministic Trajectory Downsampling & Binary Pose Codec -----------------------------------------------

function validateSourceFrames(frames: readonly Frame[]): {
  readonly runId: string;
  readonly bodyIds: readonly string[];
  readonly durationS: number;
  readonly estimatedFps: number;
} {
  if (!Array.isArray(frames) || frames.length === 0) {
    throw new ShareBundleError(
      "EMPTY_TRAJECTORY",
      "공유 번들에 포함할 기록된 궤적 프레임이 비어 있습니다.",
    );
  }

  const first = frames[0]!;
  const runId = first.run_id;
  if (typeof runId !== "string" || !runId.trim()) {
    throw new ShareBundleError(
      "INVALID_TRAJECTORY",
      "궤적 프레임의 run_id가 비어 있습니다.",
    );
  }

  const bodyIdSet = new Set<string>();
  let prevTime = -Infinity;
  let prevTick = -Infinity;

  for (let i = 0; i < frames.length; i += 1) {
    const f = frames[i]!;
    if (f.type !== "frame") {
      throw new ShareBundleError(
        "INVALID_TRAJECTORY",
        `프레임 #${i}의 type이 'frame'이 아닙니다.`,
        { frameIndex: i },
      );
    }
    if (f.run_id !== runId) {
      throw new ShareBundleError(
        "INVALID_TRAJECTORY",
        `프레임 #${i}의 run_id('${f.run_id}')가 첫 프레임('${runId}')과 다릅니다.`,
        { frameIndex: i },
      );
    }
    if (!Number.isFinite(f.sim_time_s) || f.sim_time_s < prevTime) {
      throw new ShareBundleError(
        "INVALID_TRAJECTORY",
        `프레임 #${i}의 sim_time_s(${String(f.sim_time_s)})가 단조 증가하지 않습니다.`,
        { frameIndex: i },
      );
    }
    if (!Number.isInteger(f.tick) || f.tick < 0 || f.tick < prevTick) {
      throw new ShareBundleError(
        "INVALID_TRAJECTORY",
        `프레임 #${i}의 tick(${String(f.tick)})이 유효하지 않습니다.`,
        { frameIndex: i },
      );
    }
    prevTime = f.sim_time_s;
    prevTick = f.tick;

    for (const pose of f.poses) {
      if (typeof pose.body !== "string" || !pose.body.trim()) {
        throw new ShareBundleError(
          "INVALID_TRAJECTORY",
          `프레임 #${i}에 빈 강체 ID가 포함되어 있습니다.`,
          { frameIndex: i },
        );
      }
      const { position: p, orientation: q } = pose;
      if (
        !Number.isFinite(p.x) ||
        !Number.isFinite(p.y) ||
        !Number.isFinite(p.z) ||
        !Number.isFinite(q.x) ||
        !Number.isFinite(q.y) ||
        !Number.isFinite(q.z) ||
        !Number.isFinite(q.w)
      ) {
        throw new ShareBundleError(
          "INVALID_TRAJECTORY",
          `프레임 #${i} 강체 '${pose.body}'에 유한하지 않은 좌표/쿼터니언 값이 있습니다.`,
          { frameIndex: i, body: pose.body },
        );
      }
      bodyIdSet.add(pose.body);
    }
  }

  const bodyIds = Object.freeze([...bodyIdSet].sort());
  const durationS = Math.max(0, frames[frames.length - 1]!.sim_time_s - first.sim_time_s);
  const estimatedFps =
    frames.length > 1 && durationS > 0 ? Math.round(((frames.length - 1) / durationS) * 100) / 100 : 0;

  return { runId, bodyIds, durationS, estimatedFps };
}

/**
 * Downsample recorded frames deterministically to `storageFps` [Hz].
 *
 * Always preserves the first frame, the last frame, and any frame carrying discrete events
 * (break, contact, separation, condition_met, overturn, slip, torque_shortage, propellant_depleted)
 * so timeline markers and failure reports stay exact even after temporal decimation.
 */
export function selectStoredFrames(
  frames: readonly Frame[],
  storageFps: number,
): readonly Frame[] {
  if (frames.length <= 2) {
    return Object.freeze([...frames]);
  }
  const minIntervalS = 1 / storageFps;
  const selected: Frame[] = [frames[0]!];
  let lastKeptTime = frames[0]!.sim_time_s;
  const lastIdx = frames.length - 1;

  for (let i = 1; i < lastIdx; i += 1) {
    const frame = frames[i]!;
    const hasEvents = Array.isArray(frame.events) && frame.events.length > 0;
    const elapsed = frame.sim_time_s - lastKeptTime;
    // Small epsilon guards binary float rounding (e.g. 0.033333333333 vs 1/30)
    if (hasEvents || elapsed + 1e-9 >= minIntervalS) {
      selected.push(frame);
      lastKeptTime = frame.sim_time_s;
    }
  }

  selected.push(frames[lastIdx]!);
  return Object.freeze(selected);
}

function normalizeUnitQuaternion(q: Quaternion): Quaternion {
  const norm = Math.hypot(q.x, q.y, q.z, q.w);
  if (!(norm > 0) || !Number.isFinite(norm)) {
    return { x: 0, y: 0, z: 0, w: 1 };
  }
  return {
    x: q.x / norm,
    y: q.y / norm,
    z: q.z / norm,
    w: q.w / norm,
  };
}

/**
 * Pack a unit quaternion `(x, y, z, w)` into 3x `u16` (6 bytes) using smallest-three encoding:
 * - Finds the component `largestIdx` in `{0:x, 1:y, 2:z, 3:w}` with greatest `|c|`.
 * - Negates the quaternion if `c[largestIdx] < 0` so the omitted component is always `>= 0`
 *   (sign-invariant rotation representation: `q == -q`).
 * - Remaining three components lie strictly in `[-1/sqrt(2), +1/sqrt(2)]`:
 *   - `word0`: `(largestIdx << 14) | quant14(c0)`
 *   - `word1`: `quant16(c1)`
 *   - `word2`: `quant16(c2)`
 */
export function packSmallestThreeQuat(q: Quaternion): readonly [number, number, number] {
  const u = normalizeUnitQuaternion(q);
  const comps: [number, number, number, number] = [u.x, u.y, u.z, u.w];

  let largestIdx = 0;
  let largestAbs = Math.abs(comps[0]);
  for (let i = 1; i < 4; i += 1) {
    const a = Math.abs(comps[i]!);
    if (a > largestAbs) {
      largestAbs = a;
      largestIdx = i;
    }
  }

  const sign = comps[largestIdx]! < 0 ? -1 : 1;
  const kept: number[] = [];
  for (let i = 0; i < 4; i += 1) {
    if (i !== largestIdx) {
      kept.push(comps[i]! * sign);
    }
  }

  const quantize = (val: number, maxInt: number): number => {
    const clamped = Math.max(-INV_SQRT_2, Math.min(INV_SQRT_2, val));
    const unit = (clamped + INV_SQRT_2) / (2 * INV_SQRT_2);
    return Math.max(0, Math.min(maxInt, Math.round(unit * maxInt)));
  };

  const q0 = quantize(kept[0]!, Q14_MAX);
  const q1 = quantize(kept[1]!, Q16_MAX);
  const q2 = quantize(kept[2]!, Q16_MAX);

  const word0 = ((largestIdx & 0x3) << 14) | (q0 & 0x3fff);
  return [word0, q1, q2];
}

/** Unpack 3x `u16` smallest-three quaternion back to a normalized unit `{ x, y, z, w }`. */
export function unpackSmallestThreeQuat(word0: number, word1: number, word2: number): Quaternion {
  const largestIdx = (word0 >>> 14) & 0x3;
  const q0 = word0 & 0x3fff;
  const q1 = word1 & 0xffff;
  const q2 = word2 & 0xffff;

  const dequantize = (qVal: number, maxInt: number): number =>
    (qVal / maxInt) * (2 * INV_SQRT_2) - INV_SQRT_2;

  const c0 = dequantize(q0, Q14_MAX);
  const c1 = dequantize(q1, Q16_MAX);
  const c2 = dequantize(q2, Q16_MAX);

  const sumSq = c0 * c0 + c1 * c1 + c2 * c2;
  const dropped = Math.sqrt(Math.max(0, 1 - sumSq));

  const out: [number, number, number, number] = [0, 0, 0, 0];
  const kept = [c0, c1, c2];
  let k = 0;
  for (let i = 0; i < 4; i += 1) {
    if (i === largestIdx) {
      out[i] = dropped;
    } else {
      out[i] = kept[k]!;
      k += 1;
    }
  }
  return normalizeUnitQuaternion({ x: out[0], y: out[1], z: out[2], w: out[3] });
}

/**
 * Encode `storedFrames` into deterministic binary `poses.bin` (`KSBP` v1).
 *
 * Binary layout (little-endian):
 * - Header (24 B):
 *   - `0..3`   : ASCII `"KSBP"` (Kinetra Share Bundle Poses)
 *   - `4..5`   : `u16` binary version (`1`)
 *   - `6`      : `u8` encoding id (`0` = `raw_f32`, `1` = `quantized_f32_s3_i16`)
 *   - `7`      : `u8` reserved (`0`)
 *   - `8..11`  : `u32` frame count
 *   - `12..15` : `u32` body count
 *   - `16..19` : `f32` storageFps
 *   - `20..23` : `u32` bytesPerBodyPose (`18` or `28`)
 * - Per frame (`12 + bodyCount * bytesPerBodyPose` B):
 *   - `u32 tick`, `f64 sim_time_s`
 *   - For each body in `bodyIds` order:
 *     - `raw_f32` (28 B): `f32 x, y, z, qx, qy, qz, qw`
 *     - `quantized_f32_s3_i16` (18 B): `f32 x, y, z` + `u16 w0, w1, w2`
 */
export function encodeReplayPosesBinary(
  frames: readonly Frame[],
  bodyIds: readonly string[],
  encoding: SharePoseEncoding,
  storageFps: number,
): Uint8Array {
  const frameCount = frames.length;
  const bodyCount = bodyIds.length;
  const bytesPerBody = POSE_BYTES_PER_BODY[encoding];
  const frameStride = POSE_FRAME_HEADER_BYTES + bodyCount * bytesPerBody;
  const totalBytes = POSE_BINARY_HEADER_BYTES + frameCount * frameStride;

  const buffer = new ArrayBuffer(totalBytes);
  const bytes = new Uint8Array(buffer);
  const view = new DataView(buffer);

  // Magic "KSBP"
  bytes[0] = 0x4b;
  bytes[1] = 0x53;
  bytes[2] = 0x42;
  bytes[3] = 0x50;
  view.setUint16(4, SHARE_BUNDLE_BINARY_VERSION, true);
  view.setUint8(6, encoding === "raw_f32" ? 0 : 1);
  view.setUint8(7, 0);
  view.setUint32(8, frameCount, true);
  view.setUint32(12, bodyCount, true);
  view.setFloat32(16, storageFps, true);
  view.setUint32(20, bytesPerBody, true);

  let offset = POSE_BINARY_HEADER_BYTES;
  for (let fi = 0; fi < frameCount; fi += 1) {
    const frame = frames[fi]!;
    view.setUint32(offset, frame.tick >>> 0, true);
    view.setFloat64(offset + 4, normalizeNonZeroNumber(frame.sim_time_s), true);
    offset += POSE_FRAME_HEADER_BYTES;

    const poseByBody = new Map<string, BodyPose>();
    for (const pose of frame.poses) {
      poseByBody.set(pose.body, pose);
    }

    for (let bi = 0; bi < bodyCount; bi += 1) {
      const bodyId = bodyIds[bi]!;
      const pose = poseByBody.get(bodyId);
      const px = pose ? normalizeNonZeroNumber(pose.position.x) : 0;
      const py = pose ? normalizeNonZeroNumber(pose.position.y) : 0;
      const pz = pose ? normalizeNonZeroNumber(pose.position.z) : 0;
      const q = pose ? normalizeUnitQuaternion(pose.orientation) : { x: 0, y: 0, z: 0, w: 1 };

      view.setFloat32(offset, px, true);
      view.setFloat32(offset + 4, py, true);
      view.setFloat32(offset + 8, pz, true);

      if (encoding === "raw_f32") {
        view.setFloat32(offset + 12, normalizeNonZeroNumber(q.x), true);
        view.setFloat32(offset + 16, normalizeNonZeroNumber(q.y), true);
        view.setFloat32(offset + 20, normalizeNonZeroNumber(q.z), true);
        view.setFloat32(offset + 24, normalizeNonZeroNumber(q.w), true);
      } else {
        const [w0, w1, w2] = packSmallestThreeQuat(q);
        view.setUint16(offset + 12, w0, true);
        view.setUint16(offset + 14, w1, true);
        view.setUint16(offset + 16, w2, true);
      }
      offset += bytesPerBody;
    }
  }

  return bytes;
}

/** Decode `poses.bin` (`KSBP` v1) back into `Frame[]` aligned with `bodyIds` and optional event buckets. */
export function decodeReplayPosesBinary(
  bytes: Uint8Array,
  runId: string,
  bodyIds: readonly string[],
  eventBuckets: readonly ShareBundleFrameEvents[] = [],
): {
  readonly encoding: SharePoseEncoding;
  readonly storageFps: number;
  readonly frames: readonly Frame[];
} {
  if (bytes.byteLength < POSE_BINARY_HEADER_BYTES) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `poses.bin 헤더가 잘렸습니다(${bytes.byteLength} B < ${POSE_BINARY_HEADER_BYTES} B).`,
    );
  }
  const magic = String.fromCharCode(bytes[0]!, bytes[1]!, bytes[2]!, bytes[3]!);
  if (magic !== SHARE_BUNDLE_BINARY_MAGIC) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `poses.bin 매직 바이트가 일치하지 않습니다(기대: ${SHARE_BUNDLE_BINARY_MAGIC}, 실제: ${JSON.stringify(magic)}).`,
    );
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(4, true);
  if (version !== SHARE_BUNDLE_BINARY_VERSION) {
    throw new ShareBundleError(
      "UNSUPPORTED_VERSION",
      `지원하지 않는 poses.bin 버전입니다: ${version}.`,
    );
  }

  const encodingCode = view.getUint8(6);
  const encoding: SharePoseEncoding =
    encodingCode === 0
      ? "raw_f32"
      : encodingCode === 1
        ? "quantized_f32_s3_i16"
        : (() => {
            throw new ShareBundleError(
              "CORRUPT_BUNDLE",
              `알 수 없는 포즈 인코딩 코드입니다: ${encodingCode}.`,
            );
          })();

  const frameCount = view.getUint32(8, true);
  const bodyCount = view.getUint32(12, true);
  const storageFps = view.getFloat32(16, true);
  const bytesPerBody = view.getUint32(20, true);

  if (bodyCount !== bodyIds.length) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `poses.bin 강체 수(${bodyCount})가 매니페스트(${bodyIds.length})와 다릅니다.`,
    );
  }
  if (bytesPerBody !== POSE_BYTES_PER_BODY[encoding]) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `poses.bin 강체당 바이트(${bytesPerBody})가 인코딩 '${encoding}' 규격(${POSE_BYTES_PER_BODY[encoding]})과 다릅니다.`,
    );
  }

  const expectedLength =
    POSE_BINARY_HEADER_BYTES + frameCount * (POSE_FRAME_HEADER_BYTES + bodyCount * bytesPerBody);
  if (bytes.byteLength !== expectedLength) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `poses.bin 바이트 길이(${bytes.byteLength})가 헤더 계산값(${expectedLength})과 다릅니다.`,
    );
  }

  const eventsByFrame = new Map<number, NonNullable<Frame["events"]>>();
  for (const bucket of eventBuckets) {
    eventsByFrame.set(bucket.frameIndex, bucket.events);
  }

  const frames: Frame[] = [];
  let offset = POSE_BINARY_HEADER_BYTES;

  for (let fi = 0; fi < frameCount; fi += 1) {
    const tick = view.getUint32(offset, true);
    const simTimeS = view.getFloat64(offset + 4, true);
    offset += POSE_FRAME_HEADER_BYTES;

    const poses: BodyPose[] = [];
    for (let bi = 0; bi < bodyCount; bi += 1) {
      const px = view.getFloat32(offset, true);
      const py = view.getFloat32(offset + 4, true);
      const pz = view.getFloat32(offset + 8, true);

      let orientation: Quaternion;
      if (encoding === "raw_f32") {
        orientation = normalizeUnitQuaternion({
          x: view.getFloat32(offset + 12, true),
          y: view.getFloat32(offset + 16, true),
          z: view.getFloat32(offset + 20, true),
          w: view.getFloat32(offset + 24, true),
        });
      } else {
        const w0 = view.getUint16(offset + 12, true);
        const w1 = view.getUint16(offset + 14, true);
        const w2 = view.getUint16(offset + 16, true);
        orientation = unpackSmallestThreeQuat(w0, w1, w2);
      }

      poses.push({
        body: bodyIds[bi]!,
        position: { x: px, y: py, z: pz },
        orientation,
      });
      offset += bytesPerBody;
    }

    frames.push({
      type: "frame",
      run_id: runId,
      tick,
      sim_time_s: simTimeS,
      poses,
      events: eventsByFrame.get(fi) ?? [],
    });
  }

  return {
    encoding,
    storageFps,
    frames: Object.freeze(frames),
  };
}

/**
 * Estimate static pose binary byte footprint for a given body count, duration [s], frame rate [Hz],
 * and pose encoding. Useful for documenting and testing A0-05 size budgets.
 */
export function estimatePoseBinaryBytes(options: {
  readonly bodyCount: number;
  readonly durationS: number;
  readonly fps: number;
  readonly encoding: SharePoseEncoding;
}): {
  readonly frameCount: number;
  readonly bytesPerFrame: number;
  readonly totalBytes: number;
} {
  const frameCount = Math.max(1, Math.floor(options.durationS * options.fps) + 1);
  const bytesPerFrame =
    POSE_FRAME_HEADER_BYTES + options.bodyCount * POSE_BYTES_PER_BODY[options.encoding];
  const totalBytes = POSE_BINARY_HEADER_BYTES + frameCount * bytesPerFrame;
  return { frameCount, bytesPerFrame, totalBytes };
}

// --- Verdict Summary Builder (V1 + H1/H5/H8) ----------------------------------------------------------------

function buildVerdictSummary(
  input: ShareBundleVerdictInput | undefined,
  projectPlanet: PlanetId,
  projectHash: Sha256Digest,
  allowPublishWithoutVerdict: boolean,
): ShareBundleVerdictSummary {
  if (!input || input.kind === "none") {
    return Object.freeze({
      kind: "none",
      label: HALO_HONESTY_COPY.noVerdict,
      l3Notice: HALO_HONESTY_COPY.l3Empty,
    });
  }

  if (input.kind === "invalid") {
    if (!allowPublishWithoutVerdict) {
      throw new ShareBundleError(
        "INVALID_VERDICT",
        `${HALO_HONESTY_COPY.invalidVerdict}: 무효 판정이 붙은 상태에서는 공유 번들을 게시할 수 없습니다. 다시 판정하거나 allowPublishWithoutVerdict를 지정하세요.`,
        { reason: input.reason ?? null },
      );
    }
    return Object.freeze({
      kind: "none",
      label: HALO_HONESTY_COPY.noVerdict,
      l3Notice: HALO_HONESTY_COPY.l3Empty,
    });
  }

  // `input.kind === "valid"`
  assertValidPlatformTag(input.platform, "verdict");
  assertValidPlanet(input.planet, "verdict.planet");
  assertValidSeed(input.seed);

  if (input.planet !== projectPlanet) {
    throw new ShareBundleError(
      "PLANET_MISMATCH",
      `판정 행성('${input.planet}')이 프로젝트 행성('${projectPlanet}')과 다릅니다.`,
      { verdictPlanet: input.planet, projectPlanet },
    );
  }
  if (!Number.isFinite(input.durationS) || input.durationS <= 0) {
    throw new ShareBundleError(
      "INVALID_VERDICT",
      `판정 durationS는 0보다 큰 유한 수여야 합니다(입력: ${String(input.durationS)}).`,
    );
  }
  if (!Number.isFinite(input.timestepS) || input.timestepS <= 0) {
    throw new ShareBundleError(
      "INVALID_VERDICT",
      `판정 timestepS는 0보다 큰 유한 수여야 합니다(입력: ${String(input.timestepS)}).`,
    );
  }
  if (input.badge !== undefined && input.badge !== "sim") {
    throw new ShareBundleError(
      "INVALID_VERDICT",
      `판정 배지는 반드시 'sim'이어야 합니다(V1, 입력: ${String(input.badge)}).`,
    );
  }

  const v = input.verdict;
  let sampleCount: number | null = null;
  let nMet: number | null = null;
  let nFailed: number | null = null;
  let nUndetermined: number | null = null;
  let pSuccess: number | null = null;
  let ciLow: number | null = null;
  let ciHigh: number | null = null;
  let ciMethod: "wilson_95" | null = null;
  let summaryText: string;
  let sensitivityTop: string | null = null;

  if (v.code === "FEASIBLE_FOUND") {
    if (!Number.isInteger(v.sampleCount) || v.sampleCount < MIN_VERDICT_SAMPLE_COUNT) {
      throw new ShareBundleError(
        "INVALID_VERDICT",
        `V1 정직한 판정: 몬테카를로 표본 수(sampleCount)는 ${MIN_VERDICT_SAMPLE_COUNT} 이상이어야 합니다(1회 실행은 판정이 아닙니다, 입력: ${String(v.sampleCount)}).`,
        { sampleCount: v.sampleCount },
      );
    }
    if (
      !Number.isFinite(v.pSuccess) ||
      !Number.isFinite(v.ciLow) ||
      !Number.isFinite(v.ciHigh) ||
      v.ciLow < 0 ||
      v.ciHigh > 1 ||
      v.ciLow > v.pSuccess ||
      v.pSuccess > v.ciHigh
    ) {
      throw new ShareBundleError(
        "INVALID_VERDICT",
        `판정 확률/신뢰구간이 유효하지 않습니다(0 <= ciLow <= pSuccess <= ciHigh <= 1).`,
      );
    }
    sampleCount = v.sampleCount;
    pSuccess = normalizeNonZeroNumber(v.pSuccess);
    ciLow = normalizeNonZeroNumber(v.ciLow);
    ciHigh = normalizeNonZeroNumber(v.ciHigh);
    ciMethod = input.ciMethod ?? "wilson_95";

    if (
      input.nMet !== undefined ||
      input.nFailed !== undefined ||
      input.nUndetermined !== undefined
    ) {
      const m = input.nMet ?? 0;
      const f = input.nFailed ?? 0;
      const u = input.nUndetermined ?? 0;
      if (m + f + u !== sampleCount) {
        throw new ShareBundleError(
          "INVALID_VERDICT",
          `nMet(${m}) + nFailed(${f}) + nUndetermined(${u})는 sampleCount(${sampleCount})와 같아야 합니다.`,
        );
      }
      nMet = m;
      nFailed = f;
      nUndetermined = u;
    }

    summaryText = HALO_HONESTY_COPY.feasibleSummary;
    sensitivityTop = v.sensitivityTop ?? null;
  } else if (v.code === "INFEASIBLE_NECESSARY_CONDITION") {
    summaryText = `${HALO_HONESTY_COPY.infeasibleSummary} (${v.violatedCondition}: ${v.marginText})`;
  } else if (v.code === "NOT_FOUND_IN_BUDGET") {
    summaryText = `${HALO_HONESTY_COPY.notFoundSummary} (${v.budgetSummary})`;
  } else {
    summaryText = `${HALO_HONESTY_COPY.outOfModel} (${v.phenomenon})`;
  }

  const keyAssumptions = Object.freeze(
    v.keyAssumptions.map((row) =>
      Object.freeze({
        id: row.id,
        label: row.label,
        valueText: row.valueText,
        ...(row.unit !== undefined ? { unit: row.unit } : {}),
        badge: row.badge,
        ...(row.modifier !== undefined ? { modifier: row.modifier } : {}),
      }),
    ),
  );

  const verdictBody = {
    kind: "valid" as const,
    badge: "sim" as const,
    code: v.code,
    planet: input.planet,
    projectHash,
    seed: input.seed,
    durationS: normalizeNonZeroNumber(input.durationS),
    timestepS: normalizeNonZeroNumber(input.timestepS),
    goalHash: input.goalHash ?? null,
    assumptionsHash: input.assumptionsHash ?? null,
    sampleCount,
    nMet,
    nFailed,
    nUndetermined,
    pSuccess,
    ciLow,
    ciHigh,
    ciMethod,
    summaryText,
    keyAssumptions,
    sensitivityTop,
    computedAt: v.computedAt ?? null,
    stale: Boolean(v.stale),
    l3Notice: HALO_HONESTY_COPY.l3Empty,
    platform: input.platform,
  };

  const verdictHash = hashJson(verdictBody);
  return Object.freeze({
    ...verdictBody,
    verdictHash,
  });
}

// --- URL & Base64url Token Encoding (parity with share_link.py `v1j.` wire format) ---------------------------

function base64UrlEncode(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      .toString("base64")
      .replace(/\+/g, "-")
      .replace(/\//g, "_")
      .replace(/=+$/g, "");
  }
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(encoded: string): Uint8Array {
  if (!encoded) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "비어 있는 base64url 토큰입니다.");
  }
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const pad = normalized.length % 4 === 0 ? "" : "=".repeat(4 - (normalized.length % 4));
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(normalized + pad, "base64"));
  }
  const binary = atob(normalized + pad);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Encode a compact URL-safe token (`v1j.<b64>`) compatible with `share_link.py`'s
 * `ShareLinkPayload` structure so the static play page and Godot clients share one canonical link.
 */
export function encodeShareLinkToken(manifest: ShareBundleManifest): string {
  const wirePayload: Record<string, unknown> = {
    format: SHARE_BUNDLE_FORMAT,
    version: SHARE_BUNDLE_SCHEMA_VERSION,
    origin_runtime: manifest.originRuntime,
    replay_mode: manifest.replayMode,
    project_id: manifest.projectId,
    project_hash: manifest.projectHash,
    planet: manifest.planet,
    revision: manifest.revision,
    definition_hashes: manifest.definitionHashes,
    mission: null,
    verdict:
      manifest.verdict.kind === "valid" &&
      manifest.verdict.sampleCount !== null &&
      manifest.verdict.goalHash !== null &&
      manifest.verdict.assumptionsHash !== null &&
      manifest.verdict.nMet !== null &&
      manifest.verdict.nFailed !== null &&
      manifest.verdict.nUndetermined !== null
        ? {
            verdict_hash: manifest.verdict.verdictHash,
            badge: "sim",
            planet: manifest.verdict.planet,
            definition_hash: manifest.verdict.projectHash,
            goal_hash: manifest.verdict.goalHash,
            assumptions_hash: manifest.verdict.assumptionsHash,
            duration_s: manifest.verdict.durationS,
            timestep_s: manifest.verdict.timestepS,
            seed: manifest.verdict.seed,
            n_samples: manifest.verdict.sampleCount,
            n_met: manifest.verdict.nMet,
            n_failed: manifest.verdict.nFailed,
            n_undetermined: manifest.verdict.nUndetermined,
            p_success: manifest.verdict.pSuccess,
            ci_low: manifest.verdict.ciLow,
            ci_high: manifest.verdict.ciHigh,
            ci_method: manifest.verdict.ciMethod ?? "wilson_95",
            platform: manifest.verdict.platform,
          }
        : null,
    trajectory: manifest.replay.trajectoryEvidence,
    bundle_asset_hash: manifest.contentHash,
    labels: manifest.labels,
  };
  const jsonText = canonicalJson(wirePayload);
  return `v1j.${base64UrlEncode(TEXT_ENCODER.encode(jsonText))}`;
}

/** Decode a `v1j.<b64>` share link token back into its canonical JSON payload object. */
export function decodeShareLinkToken(token: string): Record<string, unknown> {
  const trimmed = token.trim();
  if (!trimmed.startsWith("v1j.")) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `지원하지 않는 공유 토큰 접두사입니다(기대: v1j.).`,
    );
  }
  const bytes = base64UrlDecode(trimmed.slice(4));
  let parsed: unknown;
  try {
    parsed = JSON.parse(TEXT_DECODER.decode(bytes));
  } catch (err) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `공유 토큰 JSON 해석 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainRecord(parsed)) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "공유 토큰은 JSON 객체여야 합니다.");
  }
  if (parsed.format !== SHARE_BUNDLE_FORMAT) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `지원하지 않는 공유 형식입니다: ${String(parsed.format)}.`,
    );
  }
  if (parsed.version !== SHARE_BUNDLE_SCHEMA_VERSION) {
    throw new ShareBundleError(
      "UNSUPPORTED_VERSION",
      `지원하지 않는 공유 버전입니다: ${String(parsed.version)}.`,
    );
  }
  if (parsed.trajectory !== null && parsed.trajectory !== undefined) {
    if (!isPlainRecord(parsed.trajectory)) {
      throw new ShareBundleError("CORRUPT_BUNDLE", "trajectory 필드가 객체가 아닙니다.");
    }
    assertValidPlatformTag(parsed.trajectory.platform, "share_token.trajectory");
  }
  if (parsed.verdict !== null && parsed.verdict !== undefined) {
    if (!isPlainRecord(parsed.verdict)) {
      throw new ShareBundleError("CORRUPT_BUNDLE", "verdict 필드가 객체가 아닙니다.");
    }
    assertValidPlatformTag(parsed.verdict.platform, "share_token.verdict");
  }
  return parsed;
}

function buildShareUrl(
  baseUrl: string,
  manifest: ShareBundleManifest,
  bundleId: string,
  targetRuntime: ShareClientRuntime,
  token: string,
): string {
  const sep = baseUrl.includes("?") ? "&" : "?";
  const params = new URLSearchParams([
    ["v", String(manifest.version)],
    ["rt", targetRuntime],
    ["mode", targetRuntime === "web" && manifest.replayMode === "play_physics" ? "recorded_replay" : manifest.replayMode],
    ["origin", manifest.originRuntime],
    ["planet", manifest.planet],
    ["project", manifest.projectId],
    ["bundle_id", bundleId],
    ["hash", manifest.contentHash],
    ["bundle", token],
  ]);
  return `${baseUrl}${sep}${params.toString()}`;
}

// --- Round-Trip Verification (H8 / V1 / V4 / V5) -------------------------------------------------------------

/**
 * Parse and strictly verify a static share bundle's files (`manifest.json`, `project.json`,
 * `poses.bin`, `events.json`, and any attached static assets).
 *
 * Fails immediately when:
 * - Format or version is unsupported.
 * - Platform tag is missing or incomplete on trajectory or valid verdict (`UNTAGGED_EVIDENCE` / `INVALID_PLATFORM_TAG`).
 * - Any SHA-256 content hash (`contentHash`, `projectHash`, `posesHash`, `eventsHash`, `verdictHash`,
 *   or asset `contentHash`) does not match recomputed digests (`CONTENT_HASH_MISMATCH`).
 * - Embedded planet constants appear anywhere in the manifest or project (`FORBIDDEN_PLANET_CONSTANT`).
 * - Any imported asset lacks V5 source/license provenance (`UNVERIFIED_ASSETS`).
 */
export function verifyAndDecodeShareBundle(
  files: ShareBundleFiles,
  options: {
    readonly referencePlatform?: PlatformTag | null;
  } = {},
): DecodedShareBundle {
  let rawManifest: unknown;
  try {
    rawManifest = JSON.parse(TEXT_DECODER.decode(files["manifest.json"]));
  } catch (err) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `manifest.json 해석 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (!isPlainRecord(rawManifest)) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "manifest.json은 JSON 객체여야 합니다.");
  }
  if (rawManifest.format !== SHARE_BUNDLE_FORMAT) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `지원하지 않는 번들 형식입니다: ${String(rawManifest.format)}.`,
    );
  }
  if (rawManifest.version !== SHARE_BUNDLE_SCHEMA_VERSION) {
    throw new ShareBundleError(
      "UNSUPPORTED_VERSION",
      `지원하지 않는 번들 스키마 버전입니다: ${String(rawManifest.version)}.`,
    );
  }

  assertNoForbiddenPlanetConstants(rawManifest, "manifest");
  assertValidPlanet(rawManifest.planet, "manifest.planet");
  assertValidSeed(rawManifest.seed);

  const manifest = rawManifest as unknown as ShareBundleManifest;

  // 1. Strict H1/H8 platform-tag check on replay trajectory evidence (DoD: untagged bundle MUST fail)
  if (!manifest.replay || !isPlainRecord(manifest.replay)) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "manifest.replay 섹션이 없습니다.");
  }
  const trajEvidence = manifest.replay.trajectoryEvidence as unknown;
  if (!isPlainRecord(trajEvidence)) {
    throw new ShareBundleError(
      "UNTAGGED_EVIDENCE",
      "manifest.replay.trajectoryEvidence가 누락되었습니다(H8).",
    );
  }
  if (typeof trajEvidence.hash !== "string" || !SHA256_PATTERN.test(trajEvidence.hash)) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      "manifest.replay.trajectoryEvidence.hash가 유효한 sha256 형식이 아닙니다.",
    );
  }
  assertValidPlatformTag(trajEvidence.platform, "manifest.replay.trajectoryEvidence");

  // 2. Strict H1/H8 + V1 check on verdict summary
  if (!manifest.verdict || !isPlainRecord(manifest.verdict)) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "manifest.verdict 섹션이 없습니다.");
  }
  if (manifest.verdict.kind === "valid") {
    assertValidPlatformTag(manifest.verdict.platform, "manifest.verdict");
    if (manifest.verdict.badge !== "sim") {
      throw new ShareBundleError(
        "INVALID_VERDICT",
        "유효 판정의 배지는 반드시 'sim'이어야 합니다(V1).",
      );
    }
    if (
      manifest.verdict.code === "FEASIBLE_FOUND" &&
      (manifest.verdict.sampleCount === null ||
        manifest.verdict.sampleCount < MIN_VERDICT_SAMPLE_COUNT)
    ) {
      throw new ShareBundleError(
        "INVALID_VERDICT",
        "판정 표본 수는 2 이상이어야 합니다(V1).",
      );
    }
    if (manifest.verdict.planet !== manifest.planet) {
      throw new ShareBundleError(
        "PLANET_MISMATCH",
        `번들 판정 행성('${manifest.verdict.planet}')이 프로젝트 행성('${manifest.planet}')과 다릅니다.`,
      );
    }
    const { verdictHash: claimedVerdictHash, ...verdictRest } = manifest.verdict;
    const expectedVerdictHash = hashJson(verdictRest);
    if (claimedVerdictHash !== expectedVerdictHash) {
      throw new ShareBundleError(
        "CONTENT_HASH_MISMATCH",
        `판정 해시가 일치하지 않습니다(매니페스트: ${claimedVerdictHash}, 재계산: ${expectedVerdictHash}).`,
      );
    }
  } else if (manifest.verdict.kind !== "none") {
    throw new ShareBundleError(
      "INVALID_VERDICT",
      `지원하지 않는 판정 kind입니다: ${String((manifest.verdict as { kind?: unknown }).kind)}.`,
    );
  }

  // 3. Recompute manifest contentHash
  if (typeof manifest.contentHash !== "string" || !SHA256_PATTERN.test(manifest.contentHash)) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "manifest.contentHash가 유효하지 않습니다.");
  }
  const { contentHash: claimedContentHash, ...manifestWithoutHash } = manifest;
  const computedContentHash = hashJson(manifestWithoutHash);
  if (claimedContentHash !== computedContentHash) {
    throw new ShareBundleError(
      "CONTENT_HASH_MISMATCH",
      `번들 contentHash가 일치하지 않습니다(매니페스트: ${claimedContentHash}, 재계산: ${computedContentHash}).`,
      { claimed: claimedContentHash, computed: computedContentHash },
    );
  }

  // 4. Verify project.json & projectHash
  let parsedProject: Project;
  try {
    parsedProject = JSON.parse(TEXT_DECODER.decode(files["project.json"])) as Project;
  } catch (err) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `project.json 해석 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const canonicalProject = canonicalizeProject(parsedProject);
  const recomputedProjectHash = computeProjectHash(canonicalProject);
  if (recomputedProjectHash !== manifest.projectHash) {
    throw new ShareBundleError(
      "CONTENT_HASH_MISMATCH",
      `project.json 해시가 매니페스트와 다릅니다(매니페스트: ${manifest.projectHash}, 재계산: ${recomputedProjectHash}).`,
    );
  }
  if (canonicalProject.world.planet !== manifest.planet) {
    throw new ShareBundleError(
      "PLANET_MISMATCH",
      `project.json 행성('${canonicalProject.world.planet}')이 매니페스트 행성('${manifest.planet}')과 다릅니다.`,
    );
  }
  if (
    manifest.verdict.kind === "valid" &&
    manifest.verdict.projectHash !== recomputedProjectHash
  ) {
    throw new ShareBundleError(
      "INVALID_VERDICT",
      "판정의 projectHash가 번들 프로젝트 해시와 다릅니다(V1).",
    );
  }

  // 5. Verify V5 provenance for all assets listed in manifest
  if (!manifest.provenance || !Array.isArray(manifest.provenance.assets)) {
    throw new ShareBundleError("CORRUPT_BUNDLE", "manifest.provenance 섹션이 누락되었습니다.");
  }
  const assetCheckInputs: ShareBundleAsset[] = manifest.provenance.assets.map((rec) => ({
    id: rec.id,
    kind: rec.kind,
    filename: rec.filename,
    imported: rec.imported,
    byteLength: rec.byteLength,
    contentHash: rec.contentHash,
    badge: rec.badge,
    source: rec.source,
    license: rec.license,
  }));
  const provenanceAudit = auditShareAssetProvenance(assetCheckInputs);
  if (!provenanceAudit.passed) {
    throw new ShareBundleError(
      "UNVERIFIED_ASSETS",
      `번들 내 에셋 V5 출처 검증에 실패했습니다: ${provenanceAudit.violations.map((v) => v.message).join("; ")}`,
      { violations: provenanceAudit.violations },
    );
  }
  for (const rec of manifest.provenance.assets) {
    const assetBytes = files.assets[rec.filename];
    if (assetBytes) {
      const actualHash = sha256BinaryDigest(assetBytes);
      if (actualHash !== rec.contentHash) {
        throw new ShareBundleError(
          "CONTENT_HASH_MISMATCH",
          `에셋 '${rec.filename}' 해시가 매니페스트와 다릅니다.`,
        );
      }
    }
  }

  // 6. Verify events.json hash & decode
  const eventsBytes = files["events.json"];
  const actualEventsHash = sha256BinaryDigest(eventsBytes);
  if (actualEventsHash !== manifest.replay.eventsHash) {
    throw new ShareBundleError(
      "CONTENT_HASH_MISMATCH",
      `events.json 해시가 매니페스트와 다릅니다(매니페스트: ${manifest.replay.eventsHash}, 재계산: ${actualEventsHash}).`,
    );
  }
  let eventBuckets: ShareBundleFrameEvents[];
  try {
    const parsedEvents = JSON.parse(TEXT_DECODER.decode(eventsBytes)) as unknown;
    if (!Array.isArray(parsedEvents)) {
      throw new Error("events.json은 배열이어야 합니다.");
    }
    eventBuckets = parsedEvents as ShareBundleFrameEvents[];
  } catch (err) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `events.json 해석 실패: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  // 7. Verify poses.bin hash & decode binary frames
  const posesBytes = files["poses.bin"];
  const actualPosesHash = sha256BinaryDigest(posesBytes);
  if (actualPosesHash !== manifest.replay.posesHash) {
    throw new ShareBundleError(
      "CONTENT_HASH_MISMATCH",
      `poses.bin 해시가 매니페스트와 다릅니다(매니페스트: ${manifest.replay.posesHash}, 재계산: ${actualPosesHash}).`,
    );
  }
  const decodedPoses = decodeReplayPosesBinary(
    posesBytes,
    manifest.replay.runId,
    manifest.replay.bodyIds,
    eventBuckets,
  );
  if (decodedPoses.frames.length !== manifest.replay.storedFrameCount) {
    throw new ShareBundleError(
      "CORRUPT_BUNDLE",
      `복원된 프레임 수(${decodedPoses.frames.length})가 매니페스트(${manifest.replay.storedFrameCount})와 다릅니다.`,
    );
  }

  let platformComparison: TrajectoryComparison | null = null;
  if (options.referencePlatform) {
    assertValidPlatformTag(options.referencePlatform, "referencePlatform");
    platformComparison = platformTagsEqual(
      manifest.replay.trajectoryEvidence.platform,
      options.referencePlatform,
    )
      ? "match"
      : "not_comparable";
  }

  return Object.freeze({
    valid: true,
    manifest,
    project: canonicalProject,
    frames: decodedPoses.frames,
    contentHash: computedContentHash,
    projectHash: recomputedProjectHash,
    posesHash: actualPosesHash,
    eventsHash: actualEventsHash,
    poseEncoding: decodedPoses.encoding,
    storageFps: decodedPoses.storageFps,
    platformComparison,
  });
}

// --- Built-in Offline & HTTP Publish Adapters ----------------------------------------------------------------

/**
 * Deterministic in-memory offline publish adapter for local authoring, testing, and air-gapped workflows.
 *
 * Stores published static bundles keyed by both `bundleId` and `contentHash` (content-addressed
 * deduplication: re-publishing identical content yields `deduplicated: true` with the same URL).
 */
export class OfflineShareBundleAdapter implements ShareBundlePublishAdapter {
  readonly kind = "offline_memory";
  readonly offline = true;

  private readonly byId = new Map<string, { files: ShareBundleFiles; record: PublishedShareRecord }>();
  private readonly byHash = new Map<Sha256Digest, PublishedShareRecord>();
  private readonly nowIso: () => string;
  private readonly baseManifestUrl: string;

  constructor(options: {
    readonly baseManifestUrl?: string;
    readonly nowIso?: () => string;
  } = {}) {
    this.baseManifestUrl = (options.baseManifestUrl ?? "offline://kinetra-bundles").replace(/\/+$/, "");
    this.nowIso = options.nowIso ?? (() => "2026-01-01T00:00:00Z");
  }

  async publish(bundle: BuiltShareBundle): Promise<PublishedShareRecord> {
    const existing = this.byHash.get(bundle.contentHash);
    if (existing) {
      return Object.freeze({
        ...existing,
        deduplicated: true,
      });
    }

    const record: PublishedShareRecord = Object.freeze({
      bundleId: bundle.bundleId,
      contentHash: bundle.contentHash,
      playUrl: bundle.playUrl,
      godotUrl: bundle.godotUrl,
      manifestUrl: `${this.baseManifestUrl}/${bundle.bundleId}/manifest.json`,
      adapterKind: this.kind,
      offline: true,
      publishedAt: this.nowIso(),
      totalBytes: bundle.sizeReport.totalBytes,
      deduplicated: false,
    });

    // Deep-copy byte buffers so external mutation cannot corrupt archived bundles
    const copiedAssets: Record<string, Uint8Array> = {};
    for (const [name, data] of Object.entries(bundle.files.assets)) {
      copiedAssets[name] = new Uint8Array(data);
    }
    const storedFiles: ShareBundleFiles = Object.freeze({
      "manifest.json": new Uint8Array(bundle.files["manifest.json"]),
      "project.json": new Uint8Array(bundle.files["project.json"]),
      "poses.bin": new Uint8Array(bundle.files["poses.bin"]),
      "events.json": new Uint8Array(bundle.files["events.json"]),
      assets: Object.freeze(copiedAssets),
    });

    this.byId.set(bundle.bundleId, { files: storedFiles, record });
    this.byHash.set(bundle.contentHash, record);
    return record;
  }

  async fetch(bundleIdOrHash: string): Promise<ShareBundleFiles | null> {
    const direct = this.byId.get(bundleIdOrHash);
    if (direct) return direct.files;
    const byHashRec = this.byHash.get(bundleIdOrHash as Sha256Digest);
    if (byHashRec) {
      return this.byId.get(byHashRec.bundleId)?.files ?? null;
    }
    return null;
  }

  listPublished(): readonly PublishedShareRecord[] {
    return Object.freeze([...this.byHash.values()]);
  }
}

/** Minimal HTTP upload contract for static object/CDN publish adapters. */
export interface StaticHttpPublisherTransport {
  uploadFile(params: {
    readonly path: string;
    readonly contentType: string;
    readonly body: Uint8Array;
    readonly contentHash: Sha256Digest;
  }): Promise<{ readonly url: string }>;
}

/**
 * Static HTTP/CDN publish adapter (uploads content-addressed immutable bundle files
 * `bundles/<bundleId>/{manifest.json,project.json,poses.bin,events.json,assets/*}` via
 * an injected transport — no accounts or server-side simulation required).
 */
export class StaticHttpShareBundleAdapter implements ShareBundlePublishAdapter {
  readonly kind = "static_http";
  readonly offline = false;

  private readonly transport: StaticHttpPublisherTransport;
  private readonly nowIso: () => string;

  constructor(options: {
    readonly transport: StaticHttpPublisherTransport;
    readonly nowIso?: () => string;
  }) {
    this.transport = options.transport;
    this.nowIso = options.nowIso ?? (() => new Date().toISOString());
  }

  async publish(bundle: BuiltShareBundle): Promise<PublishedShareRecord> {
    const prefix = `bundles/${bundle.bundleId}`;
    try {
      await this.transport.uploadFile({
        path: `${prefix}/project.json`,
        contentType: "application/json; charset=utf-8",
        body: bundle.files["project.json"],
        contentHash: bundle.manifest.projectHash,
      });
      await this.transport.uploadFile({
        path: `${prefix}/poses.bin`,
        contentType: "application/octet-stream",
        body: bundle.files["poses.bin"],
        contentHash: bundle.manifest.replay.posesHash,
      });
      await this.transport.uploadFile({
        path: `${prefix}/events.json`,
        contentType: "application/json; charset=utf-8",
        body: bundle.files["events.json"],
        contentHash: bundle.manifest.replay.eventsHash,
      });
      for (const [filename, data] of Object.entries(bundle.files.assets)) {
        await this.transport.uploadFile({
          path: `${prefix}/assets/${filename}`,
          contentType: "application/octet-stream",
          body: data,
          contentHash: sha256BinaryDigest(data),
        });
      }
      const manifestUpload = await this.transport.uploadFile({
        path: `${prefix}/manifest.json`,
        contentType: "application/json; charset=utf-8",
        body: bundle.files["manifest.json"],
        contentHash: bundle.contentHash,
      });

      return Object.freeze({
        bundleId: bundle.bundleId,
        contentHash: bundle.contentHash,
        playUrl: bundle.playUrl,
        godotUrl: bundle.godotUrl,
        manifestUrl: manifestUpload.url,
        adapterKind: this.kind,
        offline: false,
        publishedAt: this.nowIso(),
        totalBytes: bundle.sizeReport.totalBytes,
        deduplicated: false,
      });
    } catch (err) {
      throw new ShareBundleError(
        "PUBLISH_FAILED",
        `정적 공유 번들 업로드 실패: ${err instanceof Error ? err.message : String(err)}`,
        { bundleId: bundle.bundleId },
      );
    }
  }
}

// --- ShareBundlePublisher ------------------------------------------------------------------------------------

export interface ShareBundlePublisherOptions {
  readonly adapter?: ShareBundlePublishAdapter;
  readonly defaultStorageFps?: number;
  readonly defaultPoseEncoding?: SharePoseEncoding;
  readonly defaultSizeBudget?: Partial<ShareBundleSizeBudget>;
  readonly defaultPlayBaseUrl?: string;
  readonly defaultGodotSchemeUrl?: string;
}

/**
 * H-03a Static Share Bundle Publisher (`ShareBundlePublisher`).
 *
 * Orchestrates:
 * 1. V5 provenance & C-07 missing-definition preflight gates (blocks unverified imported assets).
 * 2. H1/H8 mandatory 8-component `PlatformTag` validation on both trajectory and verdict.
 * 3. V4 read-only SHA-256 trajectory hashing before and after encoding.
 * 4. A0-05 deterministic temporal decimation (`30 Hz` default) and binary pose encoding
 *    (`quantized_f32_s3_i16` default, 18 B/body/frame vs 28 B raw float32).
 * 5. Size budget enforcement against Fast 4G / Slow 4G loading thresholds.
 * 6. Deterministic SHA-256 content-addressed hashing (`contentHash` + `bundleId`).
 * 7. Publishing via offline (`OfflineShareBundleAdapter`) or static HTTP/CDN adapter.
 */
export class ShareBundlePublisher {
  readonly adapter: ShareBundlePublishAdapter;
  private readonly defaultStorageFps: number;
  private readonly defaultPoseEncoding: SharePoseEncoding;
  private readonly defaultSizeBudget: ShareBundleSizeBudget;
  private readonly defaultPlayBaseUrl: string;
  private readonly defaultGodotSchemeUrl: string;

  constructor(options: ShareBundlePublisherOptions = {}) {
    this.adapter = options.adapter ?? new OfflineShareBundleAdapter();
    this.defaultStorageFps = options.defaultStorageFps ?? DEFAULT_SHARE_STORAGE_FPS;
    this.defaultPoseEncoding = options.defaultPoseEncoding ?? "quantized_f32_s3_i16";
    this.defaultSizeBudget = Object.freeze({
      ...DEFAULT_SHARE_BUNDLE_BUDGET,
      ...(options.defaultSizeBudget ?? {}),
    });
    this.defaultPlayBaseUrl = options.defaultPlayBaseUrl ?? DEFAULT_SHARE_PLAY_BASE_URL;
    this.defaultGodotSchemeUrl = options.defaultGodotSchemeUrl ?? DEFAULT_SHARE_GODOT_SCHEME_URL;

    this.validateConfig(this.defaultStorageFps, this.defaultPoseEncoding, this.defaultSizeBudget);
  }

  private validateConfig(
    storageFps: number,
    poseEncoding: SharePoseEncoding,
    budget: ShareBundleSizeBudget,
  ): void {
    if (
      !Number.isFinite(storageFps) ||
      storageFps < MIN_SHARE_STORAGE_FPS ||
      storageFps > MAX_SHARE_STORAGE_FPS
    ) {
      throw new ShareBundleError(
        "INVALID_CONFIG",
        `storageFps는 ${MIN_SHARE_STORAGE_FPS}~${MAX_SHARE_STORAGE_FPS} Hz 범위여야 합니다(입력: ${String(storageFps)}).`,
      );
    }
    if (!SHARE_POSE_ENCODINGS.includes(poseEncoding)) {
      throw new ShareBundleError(
        "INVALID_CONFIG",
        `지원하지 않는 포즈 인코딩입니다: ${String(poseEncoding)}.`,
      );
    }
    if (
      !Number.isFinite(budget.maxTotalBytes) ||
      budget.maxTotalBytes <= 0 ||
      !Number.isFinite(budget.maxPoseBytes) ||
      budget.maxPoseBytes <= 0 ||
      !Number.isFinite(budget.maxProjectBytes) ||
      budget.maxProjectBytes <= 0 ||
      !Number.isFinite(budget.maxAssetBytes) ||
      budget.maxAssetBytes <= 0
    ) {
      throw new ShareBundleError(
        "INVALID_CONFIG",
        "번들 크기 예산(sizeBudget)의 모든 상한은 양수여야 합니다.",
      );
    }
  }

  /**
   * Build and verify a deterministic static share bundle without uploading it.
   */
  build(input: CreateShareBundleInput): BuiltShareBundle {
    // 1. Validate project ID & C-07 missing definitions gate
    if (typeof input.projectId !== "string" || !ID_PATTERN.test(input.projectId)) {
      throw new ShareBundleError(
        "INVALID_PROJECT",
        `projectId('${String(input.projectId)}')는 소문자·숫자·'-'·'_'로 된 유효한 식별자여야 합니다.`,
      );
    }
    if (input.missingDefinitions && input.missingDefinitions.length > 0) {
      throw new ShareBundleError(
        "MISSING_DEFINITIONS",
        `빠진 정의가 ${input.missingDefinitions.length}개 있어 공유 번들을 게시할 수 없습니다(C-07).`,
        { missingDefinitions: input.missingDefinitions },
      );
    }

    // 2. V5 imported asset provenance gate (hard-blocks unverified imported assets)
    const provenanceAudit = auditShareAssetProvenance(input.assets, input.unverifiedAssetIds);
    if (!provenanceAudit.passed) {
      throw new ShareBundleError(
        "UNVERIFIED_ASSETS",
        `출처를 모르는 가져온 에셋이 있어 게시가 막혔습니다(V5): ${provenanceAudit.violations.map((v) => v.message).join("; ")}`,
        { violations: provenanceAudit.violations },
      );
    }

    // 3. Validate seed, platform tag (H1/H8), and config
    assertValidSeed(input.seed);
    assertValidPlatformTag(input.platform, "replay");

    const storageFps = input.storageFps ?? this.defaultStorageFps;
    const poseEncoding = input.poseEncoding ?? this.defaultPoseEncoding;
    const replayMode = input.replayMode ?? "recorded_replay";
    const originRuntime = input.originRuntime ?? "web";
    const sizeBudget: ShareBundleSizeBudget = Object.freeze({
      ...this.defaultSizeBudget,
      ...(input.sizeBudget ?? {}),
    });
    this.validateConfig(storageFps, poseEncoding, sizeBudget);

    if (!SHARE_REPLAY_MODES.includes(replayMode)) {
      throw new ShareBundleError("INVALID_CONFIG", `알 수 없는 replayMode: ${String(replayMode)}.`);
    }
    if (!SHARE_CLIENT_RUNTIMES.includes(originRuntime)) {
      throw new ShareBundleError(
        "INVALID_CONFIG",
        `알 수 없는 originRuntime: ${String(originRuntime)}.`,
      );
    }

    const revision = input.revision ?? 0;
    if (!Number.isInteger(revision) || revision < 0) {
      throw new ShareBundleError("INVALID_PROJECT", `revision은 0 이상의 정수여야 합니다.`);
    }

    // 4. Canonicalize project & hash
    const canonicalProject = canonicalizeProject(input.project);
    const planet = canonicalProject.world.planet as PlanetId;
    const projectHash = computeProjectHash(canonicalProject);
    const definitionHashes = computeDefinitionHashes(canonicalProject);
    const projectJsonText = canonicalJson(canonicalProject);
    const projectBytes = TEXT_ENCODER.encode(projectJsonText);

    // 5. Validate trajectory frames & V4 pre-hash
    const { runId, bodyIds, durationS, estimatedFps } = validateSourceFrames(input.frames);
    const sourceTrajectoryHashBefore = computeTrajectoryHash(input.frames);

    let trajectoryEvidence: TrajectoryEvidence = {
      hash: sourceTrajectoryHashBefore,
      platform: input.platform,
    };
    if (input.expectedTrajectoryEvidence) {
      assertValidPlatformTag(
        input.expectedTrajectoryEvidence.platform,
        "expectedTrajectoryEvidence",
      );
      if (
        !platformTagsEqual(input.expectedTrajectoryEvidence.platform, input.platform)
      ) {
        const diff = diffPlatformTagComponents(
          input.expectedTrajectoryEvidence.platform,
          input.platform,
        );
        throw new ShareBundleError(
          "INVALID_PLATFORM_TAG",
          `기대 궤적 증거의 플랫폼 태그와 현재 실행 플랫폼 태그가 다릅니다(차이: ${diff.join(", ")}).`,
          { differingComponents: diff },
        );
      }
      if (input.expectedTrajectoryEvidence.hash !== sourceTrajectoryHashBefore) {
        throw new ShareBundleError(
          "TRAJECTORY_HASH_MISMATCH",
          `${HALO_HONESTY_COPY.hashMismatchTitle}: 기록된 궤적 해시가 기대 증거와 다릅니다.`,
          {
            expected: input.expectedTrajectoryEvidence.hash,
            actual: sourceTrajectoryHashBefore,
          },
        );
      }
      trajectoryEvidence = {
        hash: input.expectedTrajectoryEvidence.hash,
        platform: input.expectedTrajectoryEvidence.platform,
      };
    }

    // 6. Downsample & encode binary poses + discrete event buckets
    const storedFrames = selectStoredFrames(input.frames, storageFps);
    const posesBytes = encodeReplayPosesBinary(storedFrames, bodyIds, poseEncoding, storageFps);
    const posesHash = sha256BinaryDigest(posesBytes);

    const eventBuckets: ShareBundleFrameEvents[] = [];
    let totalEvents = 0;
    for (let i = 0; i < storedFrames.length; i += 1) {
      const f = storedFrames[i]!;
      if (Array.isArray(f.events) && f.events.length > 0) {
        eventBuckets.push({
          frameIndex: i,
          tick: f.tick,
          simTimeS: normalizeNonZeroNumber(f.sim_time_s),
          events: f.events,
        });
        totalEvents += f.events.length;
      }
    }
    const eventsBytes = TEXT_ENCODER.encode(canonicalJson(eventBuckets));
    const eventsHash = sha256BinaryDigest(eventsBytes);

    // Verify V4 immutability: input frames were never mutated during encoding
    const sourceTrajectoryHashAfter = computeTrajectoryHash(input.frames);
    if (sourceTrajectoryHashAfter !== sourceTrajectoryHashBefore) {
      throw new ShareBundleError(
        "TRAJECTORY_HASH_MISMATCH",
        `${HALO_HONESTY_COPY.hashMismatchTitle}: 번들 생성 전후 궤적 해시가 다릅니다.`,
      );
    }

    // 7. Build V1 + H1/H8 verdict summary
    const verdictSummary = buildVerdictSummary(
      input.verdict,
      planet,
      projectHash,
      Boolean(input.allowPublishWithoutVerdict),
    );

    // 8. Assemble static asset byte map & verify asset content hashes
    const assetBytesMap: Record<string, Uint8Array> = {};
    let assetsTotalBytes = 0;
    for (const asset of input.assets ?? []) {
      if (asset.data) {
        const computedAssetHash = sha256BinaryDigest(asset.data);
        if (computedAssetHash !== asset.contentHash) {
          throw new ShareBundleError(
            "CONTENT_HASH_MISMATCH",
            `에셋 '${asset.id}'의 실제 바이트 해시(${computedAssetHash})가 선언된 contentHash(${asset.contentHash})와 다릅니다.`,
          );
        }
        assetBytesMap[asset.filename] = new Uint8Array(asset.data);
        assetsTotalBytes += asset.data.byteLength;
      } else {
        assetsTotalBytes += asset.byteLength;
      }
    }

    // 9. Compute A0-05 encoding comparison metrics
    const rawFloat32EquivalentPoseBytes =
      input.frames.length * bodyIds.length * POSE_BYTES_PER_BODY.raw_f32;
    const poseSavingsBytes = Math.max(0, rawFloat32EquivalentPoseBytes - posesBytes.byteLength);
    const poseSavingsRatio =
      rawFloat32EquivalentPoseBytes > 0
        ? Math.round((poseSavingsBytes / rawFloat32EquivalentPoseBytes) * 10_000) / 10_000
        : 0;

    // 10. Assemble honesty labels
    const labels: string[] = [
      SHARE_BUNDLE_LABELS.replayOnly,
      SHARE_BUNDLE_LABELS.platformTagScope,
      SHARE_BUNDLE_LABELS.v4ReadonlyTrajectory,
    ];
    if (replayMode === "wasm_preview") {
      labels.push(SHARE_BUNDLE_LABELS.wasmPreview);
    } else if (replayMode === "play_physics") {
      labels.push(SHARE_BUNDLE_LABELS.playPhysics);
    }
    if (verdictSummary.kind === "none") {
      labels.push(SHARE_BUNDLE_LABELS.noVerdict);
    }
    for (const extra of input.extraLabels ?? []) {
      const s = extra.trim();
      if (s && !labels.includes(s)) {
        labels.push(s);
      }
    }

    // 11. Publisher configuration provenance (V5)
    const isDefaultConfig =
      storageFps === DEFAULT_SHARE_STORAGE_FPS &&
      poseEncoding === "quantized_f32_s3_i16" &&
      replayMode === "recorded_replay";
    const configBadge: "default" | "declared" = isDefaultConfig ? "default" : "declared";
    const configSource: Source = isDefaultConfig
      ? {
          ref: "Kinetra Studio H-03a default share bundle encoding (30 Hz, quantized_f32_s3_i16, A0-05)",
          locator: "apps/studio/src/halo/share-bundle.ts",
        }
      : {
          ref: `사용자 선언 공유 번들 설정 (${storageFps} Hz, ${poseEncoding}, ${replayMode})`,
          declared_by:
            typeof input.declaredBy === "string" && !isPlaceholderText(input.declaredBy)
              ? input.declaredBy.trim()
              : "studio-user",
          ...(input.declaredAt ? { declared_at: input.declaredAt } : {}),
        };

    const projectName = (input.projectName ?? input.projectId).trim() || input.projectId;

    const manifestBody: Omit<ShareBundleManifest, "contentHash"> = {
      format: SHARE_BUNDLE_FORMAT,
      version: SHARE_BUNDLE_SCHEMA_VERSION,
      originRuntime,
      replayMode,
      projectId: input.projectId,
      projectName,
      planet,
      revision,
      seed: input.seed,
      projectFile: "project.json",
      projectHash,
      definitionHashes,
      replay: {
        runId,
        seed: input.seed,
        coordinateFrame: CAMERA_COORDINATE_FRAME,
        bodyIds,
        sourceFrameCount: input.frames.length,
        sourceDurationS: Math.round(durationS * 1e9) / 1e9,
        sourceEstimatedFps: estimatedFps,
        storedFrameCount: storedFrames.length,
        storageFps,
        poseEncoding,
        bytesPerBodyPose: POSE_BYTES_PER_BODY[poseEncoding],
        posesFile: "poses.bin",
        posesByteLength: posesBytes.byteLength,
        posesHash,
        eventsFile: "events.json",
        eventsByteLength: eventsBytes.byteLength,
        eventsHash,
        totalEvents,
        sourceTrajectoryHash: sourceTrajectoryHashBefore,
        trajectoryEvidence,
        encodingDecision: {
          selectedFps: storageFps,
          selectedEncoding: poseEncoding,
          rationale:
            poseEncoding === "quantized_f32_s3_i16"
              ? `30 Hz 균일 샘플링 + f32 위치(12 B) + smallest-three u16x3 쿼터니언(6 B) = 강체당 18 B/프레임. A0-02c 기준(250 Hz float32 28 B/강체, 157,640 B) 대비 전송 크기를 대폭 줄여 Fast 4G 3 s·Slow 4G 10 s 문턱을 지키고 클라이언트는 linear_slerp로 재생한다.`
              : `무손실 f32 위치+쿼터니언(28 B/강체/프레임)을 ${storageFps} Hz로 저장한다(A0-02c 250 Hz 원본과 동일 포맷, 프레임률만 조정).`,
          referenceBenchmark: A0_02C_REFERENCE_BENCHMARK,
          rawFloat32EquivalentBytes: rawFloat32EquivalentPoseBytes,
          compressedBytes: posesBytes.byteLength,
          savingsRatio: poseSavingsRatio,
        },
      },
      verdict: verdictSummary,
      provenance: {
        configBadge,
        configSource,
        assets: provenanceAudit.verifiedAssets,
        verifiedAssetCount: provenanceAudit.verifiedAssets.length,
        importedAssetCount: provenanceAudit.verifiedAssets.filter((a) => a.imported).length,
      },
      labels: Object.freeze(labels),
    };

    const contentHash = hashJson(manifestBody);
    const manifest: ShareBundleManifest = Object.freeze({
      ...manifestBody,
      contentHash,
    });
    const manifestBytes = TEXT_ENCODER.encode(canonicalJson(manifest));

    // 12. Size budget check
    const totalBytes =
      manifestBytes.byteLength +
      projectBytes.byteLength +
      posesBytes.byteLength +
      eventsBytes.byteLength +
      assetsTotalBytes;

    const exceededLimits: string[] = [];
    if (projectBytes.byteLength > sizeBudget.maxProjectBytes) {
      exceededLimits.push(
        `project.json (${projectBytes.byteLength} B > ${sizeBudget.maxProjectBytes} B)`,
      );
    }
    if (posesBytes.byteLength > sizeBudget.maxPoseBytes) {
      exceededLimits.push(
        `poses.bin (${posesBytes.byteLength} B > ${sizeBudget.maxPoseBytes} B)`,
      );
    }
    if (assetsTotalBytes > sizeBudget.maxAssetBytes) {
      exceededLimits.push(
        `assets (${assetsTotalBytes} B > ${sizeBudget.maxAssetBytes} B)`,
      );
    }
    if (totalBytes > sizeBudget.maxTotalBytes) {
      exceededLimits.push(`total (${totalBytes} B > ${sizeBudget.maxTotalBytes} B)`);
    }

    const sizeReport: ShareBundleSizeReport = Object.freeze({
      manifestBytes: manifestBytes.byteLength,
      projectBytes: projectBytes.byteLength,
      posesBytes: posesBytes.byteLength,
      eventsBytes: eventsBytes.byteLength,
      assetsBytes: assetsTotalBytes,
      totalBytes,
      budget: sizeBudget,
      withinBudget: exceededLimits.length === 0,
      exceedsAdvisoryBudget: totalBytes > sizeBudget.advisoryTotalBytes,
      rawFloat32EquivalentPoseBytes,
      poseSavingsBytes,
      poseSavingsRatio,
      exceededLimits: Object.freeze(exceededLimits),
    });

    if (!sizeReport.withinBudget) {
      throw new ShareBundleError(
        "SIZE_BUDGET_EXCEEDED",
        `공유 번들 크기 예산을 초과했습니다: ${exceededLimits.join(", ")}.`,
        { sizeReport },
      );
    }

    // 13. Deterministic bundleId + share URLs
    const bundleId = `sb-${contentHash.slice("sha256:".length, "sha256:".length + 16)}`;
    const shareToken = encodeShareLinkToken(manifest);
    const playUrl = buildShareUrl(
      input.playBaseUrl ?? this.defaultPlayBaseUrl,
      manifest,
      bundleId,
      "web",
      shareToken,
    );
    const godotUrl = buildShareUrl(
      input.godotSchemeUrl ?? this.defaultGodotSchemeUrl,
      manifest,
      bundleId,
      "godot",
      shareToken,
    );

    const files: ShareBundleFiles = Object.freeze({
      "manifest.json": manifestBytes,
      "project.json": projectBytes,
      "poses.bin": posesBytes,
      "events.json": eventsBytes,
      assets: Object.freeze(assetBytesMap),
    });

    return Object.freeze({
      bundleId,
      contentHash,
      manifest,
      project: canonicalProject,
      files,
      sizeReport,
      provenanceAudit,
      shareToken,
      playUrl,
      godotUrl,
    });
  }

  /**
   * Build, round-trip verify, and publish a static share bundle through the configured adapter.
   */
  async publish(input: CreateShareBundleInput): Promise<ShareBundlePublishResult> {
    const bundle = this.build(input);
    // Self-check round-trip before publishing so corrupt or untagged bundles can never leave Studio
    verifyAndDecodeShareBundle(bundle.files, { referencePlatform: input.platform });
    const published = await this.adapter.publish(bundle);
    return Object.freeze({ bundle, published });
  }

  /**
   * Fetch and verify a previously published bundle from the adapter (if the adapter supports `fetch`).
   */
  async fetchAndVerify(
    bundleIdOrHash: string,
    options?: { readonly referencePlatform?: PlatformTag | null },
  ): Promise<DecodedShareBundle | null> {
    if (!this.adapter.fetch) {
      return null;
    }
    const files = await this.adapter.fetch(bundleIdOrHash);
    if (!files) {
      return null;
    }
    return verifyAndDecodeShareBundle(files, options);
  }
}

/** Convenience helper computing deterministic content digest of any UTF-8 JSON text. */
export function sha256ShareText(text: string): Sha256Digest {
  return sha256Digest(text);
}
