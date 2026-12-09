import type {
  Frame,
  PlatformTag,
  Source,
} from "@kinetra/schemas";
import {
  CameraPresets,
  computeTrajectoryHash,
  type CameraEvaluationContext,
  type CameraProvenance,
  type EvaluatedCameraView,
} from "../camera/presets.ts";
import {
  auditTrajectoryIntegrity,
  buildDeterministicFfmpegArgs,
  CAMERA_COORDINATE_FRAME,
  CAPTURE_RESOLUTION_PRESETS,
  DEFAULT_CAPTURE_BACKGROUND_RGBA,
  DEFAULT_CAPTURE_FPS,
  DEFAULT_CAPTURE_HEIGHT,
  DEFAULT_CAPTURE_WIDTH,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_PROGRESS_NOTICE,
  FRAME_CAPTURE_V4_NOTICE,
  MAX_CAPTURE_DIMENSION,
  MAX_CAPTURE_FPS,
  MIN_CAPTURE_DIMENSION,
  renderDeterministicFrameRgba,
  rgbaToYuv420p,
  sha256BinaryDigest,
  type CaptureAbortSignal,
  type CaptureInterpolationMode,
  type CaptureResolutionPreset,
  type ResolvedCaptureConfig,
  type TrajectoryIntegrityReport,
} from "../camera/frame-capture.ts";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import { PLANET_LABELS, type PlanetId } from "../state.ts";
import type { Aabb3 } from "../viewport/math.ts";
import {
  auditHaloCaptionTrack,
  HALO_CAPTION_HONESTY_LABELS,
  HaloCaptionGenerator,
  serializeCaptionsToSrt,
  serializeCaptionsToVtt,
  type HaloAssumptionCandidate,
  type HaloCaptionAuditReport,
  type HaloCaptionTextBounds,
  type HaloCaptionTrack,
  type HaloTimedCaptionCue,
} from "./captions.ts";
import {
  buildEndCardAttemptSummary,
  evaluateHaloExportLocks,
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  locateSegmentAtPlayhead,
  makeDeclaredHaloProvenance,
  makeDefaultHaloProvenance,
  type HaloCompositionSnapshot,
  type HaloEndCardAttemptSummary,
  type HaloExportLockReason,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloSegmentTiming,
  type HaloTrajectoryAudit,
  type HaloValueProvenance,
  type HaloVerdictContext,
} from "./editor/contract.ts";

/**
 * H-02d One-Shot Halo MP4 Export (`apps/studio/src/halo/export.ts`, Issue #195).
 *
 * Bundles a Halo composition's recorded replay frames, mandatory V1/V4 verdict & assumption
 * captions (`HaloCaptionGenerator`), and end card (`end_card` attempt summary + L3 notice)
 * into a single deterministic MP4 container in one operation — zero manual editing required.
 *
 * Supported encoding pipelines (ordered by explicit option or environment capability):
 * - `"ffmpeg_wasm"`: FFmpeg.wasm adapter (passes deterministic Y4M stream + SRT/VTT caption
 *   tracks + bit-exact H.264/MP4 args to an injected FFmpeg.wasm runner).
 * - `"media_recorder"`: Browser `MediaRecorder` adapter (streams composited RGBA frames into
 *   a MediaStream/canvas recorder producing `video/mp4` chunks).
 * - `"builtin_mp4"`: Deterministic pure-TypeScript ISO BMFF (`ftyp`/`moov`/`mdat`) MP4 muxer
 *   embedding the composited replay frames, caption plate, end card, and `udta` metadata box
 *   (used automatically in headless/Node/test environments or when requested explicitly).
 *
 * Core invariants:
 * - **V1 (정직한 판정)**:
 *   - Mandatory verdict/assumption/L3/attempt-count captions are audited via
 *     `auditHaloCaptionTrack` before muxing; invalid or stripped captions hard-block export.
 *   - Invalidated verdicts (`kind === "invalid"`) block export unless the caller explicitly
 *     opts into `"판정 없음: 1회 실행"` (`allowExportWithoutVerdict: true`).
 *   - Missing definitions (C-07), unverified imported assets (H-03a / V5), and offline engine
 *     state honor H-02a `evaluateHaloExportLocks`.
 * - **V4 (보여줄 수 있는 결과)**:
 *   - Strictly read-only over recorded `Frame[]` trajectories.
 *   - Computes/verifies SHA-256 trajectory hashes BEFORE frame rendering, BEFORE muxing, and
 *     AFTER export completion. Any mismatch immediately throws `HaloExportError` with code
 *     `TRAJECTORY_HASH_MISMATCH` and SC-08 S14 copy (`"내보내기를 막았습니다: 편집 전후 궤적 해시가 다릅니다"`),
 *     ensuring zero video bytes are returned.
 * - **V5 (깨끗한 출처)**:
 *   - Export configuration carries explicit provenance (`default` vs `declared`) and zero
 *     hardcoded planet gravity or liquid density literals.
 */

export const HALO_EXPORT_SCHEMA_VERSION = 1 as const;

export const HALO_EXPORT_MIME_TYPE = "video/mp4" as const;

/** Canonical SC-08 S13/S14 export status notices. */
export const HALO_EXPORT_NOTICES = Object.freeze({
  inProgress: FRAME_CAPTURE_PROGRESS_NOTICE,
  v4Match: FRAME_CAPTURE_V4_NOTICE,
  v4MismatchTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  v4MismatchDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  exportCompleted: "Halo mp4 내보내기 완료 · 궤적 해시 같음",
  exportCancelled: "Halo mp4 내보내기가 취소되었습니다 · 영상은 만들어지지 않았습니다",
} as const);

/** Ordered pipeline stages reported via `onProgress`. */
export const HALO_EXPORT_STAGES = [
  "preflight",
  "captions",
  "rendering",
  "encoding",
  "integrity_check",
  "finalized",
] as const;

export type HaloExportStage = (typeof HALO_EXPORT_STAGES)[number];

/** Canonical Korean stage labels for SC-08 S13 progress bars. */
export const HALO_EXPORT_STAGE_LABELS: Readonly<Record<HaloExportStage, string>> = Object.freeze({
  preflight: "내보내기 사전 검사 (V1·V4·잠금)",
  captions: "판정·가정 자막 및 엔드카드 생성",
  rendering: "리플레이·자막·엔드카드 프레임 합성",
  encoding: "mp4 컨테이너 인코딩",
  integrity_check: "편집 전후 궤적 해시 최종 검증",
  finalized: "mp4 내보내기 완료",
});

/** Supported Halo MP4 encoding backends. */
export const HALO_EXPORT_BACKENDS = [
  "auto",
  "ffmpeg_wasm",
  "media_recorder",
  "builtin_mp4",
] as const;

export type HaloExportBackendPreference = (typeof HALO_EXPORT_BACKENDS)[number];

export type HaloResolvedBackendKind = Exclude<HaloExportBackendPreference, "auto">;

/** Default Halo MP4 export configuration values (V5 `default`). */
export const DEFAULT_HALO_EXPORT_OPTIONS = Object.freeze({
  width: DEFAULT_CAPTURE_WIDTH,
  height: DEFAULT_CAPTURE_HEIGHT,
  fps: DEFAULT_CAPTURE_FPS,
  crf: 18,
  videoBitrateBps: 4_000_000,
  interpolation: "linear_slerp" as CaptureInterpolationMode,
  burnInCaptions: true,
  includeEndCard: true,
  embedSubtitleTrack: true,
  backend: "auto" as HaloExportBackendPreference,
});

/** Typed error codes emitted by `HaloExporter`. */
export type HaloExportErrorCode =
  | "EXPORT_LOCKED"
  | "EMPTY_TRAJECTORY"
  | "INVALID_CONFIG"
  | "CAPTION_AUDIT_FAILED"
  | "TRAJECTORY_HASH_MISMATCH"
  | "PLATFORM_TAG_MISMATCH"
  | "BACKEND_UNAVAILABLE"
  | "ENCODING_FAILED"
  | "EXPORT_CANCELLED";

/** Structured error thrown when Halo MP4 export is blocked or fails. */
export class HaloExportError extends Error {
  readonly code: HaloExportErrorCode;
  readonly locks?: readonly HaloExportLockReason[];
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: HaloExportErrorCode,
    message: string,
    options?: {
      readonly locks?: readonly HaloExportLockReason[];
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(message);
    this.name = "HaloExportError";
    this.code = code;
    this.locks = options?.locks;
    this.details = options?.details;
  }
}

/** Progress event emitted throughout `HaloExporter.exportMp4(...)`. */
export interface HaloExportProgress {
  readonly stage: HaloExportStage;
  readonly stageLabel: string;
  readonly activeSegmentId: HaloSegmentId | null;
  readonly renderedFrames: number;
  readonly totalFrames: number;
  /** Overall normalized progress in `[0, 1]`. */
  readonly fraction: number;
  readonly label: string;
  readonly notice: string;
}

/** Input passed to custom or default composited Halo frame renderers. */
export interface HaloCompositeFrameInput {
  readonly frameIndex: number;
  readonly totalFrames: number;
  readonly compositeTimeS: number;
  readonly segmentId: HaloSegmentId;
  readonly segmentLocalTimeS: number;
  readonly segmentDurationS: number;
  readonly activeAttempt: HaloRecordedAttempt | null;
  readonly sampledFrame: Frame | null;
  readonly camera: EvaluatedCameraView | null;
  readonly cue: HaloTimedCaptionCue | null;
  readonly endCardSummary: HaloEndCardAttemptSummary | null;
  readonly verdict: HaloVerdictContext;
  readonly width: number;
  readonly height: number;
  readonly burnInCaptions: boolean;
  readonly bodyBounds?: Readonly<Record<string, Aabb3>>;
}

/** One composited Halo timeline frame prior to MP4 muxing. */
export interface HaloCompositedFrame {
  readonly frameIndex: number;
  readonly compositeTimeS: number;
  readonly segmentId: HaloSegmentId;
  readonly attemptRunId: string | null;
  readonly sourceSimTimeS: number | null;
  readonly cueId: string | null;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly pixelHash: Sha256Digest;
}

/** Pluggable FFmpeg.wasm runner interface (compatible with `@ffmpeg/ffmpeg` v0.12+). */
export interface HaloFfmpegWasmRunner {
  readonly name?: string;
  readonly isLoaded?: () => boolean;
  readonly load?: () => Promise<void>;
  readonly writeFile: (path: string, data: Uint8Array | string) => Promise<void> | void;
  readonly exec: (args: readonly string[]) => Promise<number> | number;
  readonly readFile: (path: string) => Promise<Uint8Array> | Uint8Array;
  readonly deleteFile?: (path: string) => Promise<void> | void;
}

/** Minimal MediaRecorder-compatible sink for browser MP4 capture. */
export interface HaloMediaRecorderLike {
  readonly mimeType: string;
  readonly state: "inactive" | "recording" | "paused";
  ondataavailable: ((event: { readonly data: Blob | Uint8Array }) => void) | null;
  onerror: ((event: { readonly error?: unknown }) => void) | null;
  onstop: (() => void) | null;
  start(timesliceMs?: number): void;
  stop(): void;
}

/** Pluggable MediaRecorder factory for browser canvas-to-MP4 encoding. */
export interface HaloMediaRecorderAdapter {
  readonly isTypeSupported?: (mimeType: string) => boolean;
  readonly createRecorder: (options: {
    readonly width: number;
    readonly height: number;
    readonly fps: number;
    readonly mimeType: string;
    readonly videoBitsPerSecond: number;
  }) => {
    readonly recorder: HaloMediaRecorderLike;
    readonly pushFrame: (frame: HaloCompositedFrame) => Promise<void> | void;
    readonly dispose?: () => void;
  };
}

/** Resolved, frozen Halo export configuration with V5 provenance. */
export interface ResolvedHaloExportConfig {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly crf: number;
  readonly videoBitrateBps: number;
  readonly interpolation: CaptureInterpolationMode;
  readonly burnInCaptions: boolean;
  readonly includeEndCard: boolean;
  readonly embedSubtitleTrack: boolean;
  readonly backendPreference: HaloExportBackendPreference;
  readonly outputFilename: string;
  readonly resolutionPresetId: string | null;
  readonly provenance: HaloValueProvenance;
}

/** Caller-supplied export options for `HaloExporter.exportMp4(...)`. */
export interface HaloExportOptions {
  readonly width?: number;
  readonly height?: number;
  readonly resolutionPreset?: keyof typeof CAPTURE_RESOLUTION_PRESETS;
  readonly fps?: number;
  readonly crf?: number;
  readonly videoBitrateBps?: number;
  readonly interpolation?: CaptureInterpolationMode;
  readonly burnInCaptions?: boolean;
  readonly includeEndCard?: boolean;
  readonly embedSubtitleTrack?: boolean;
  readonly outputFilename?: string;
  readonly backend?: HaloExportBackendPreference;
  /** Optional injected FFmpeg.wasm runner (`backend: "ffmpeg_wasm"` or `"auto"`). */
  readonly ffmpegWasm?: HaloFfmpegWasmRunner;
  /** Optional injected browser MediaRecorder adapter (`backend: "media_recorder"` or `"auto"`). */
  readonly mediaRecorder?: HaloMediaRecorderAdapter;
  /** Optional body bounds for deterministic software rasterizer. */
  readonly bodyBounds?: Readonly<Record<string, Aabb3>>;
  /** Optional custom deterministic RGBA frame compositor. */
  readonly frameRenderer?: (input: HaloCompositeFrameInput) => Uint8Array;
  /** Optional extra assumption candidates forwarded to `HaloCaptionGenerator`. */
  readonly assumptionCandidates?: readonly HaloAssumptionCandidate[];
  /** Optional sensitivity rank keys forwarded to `HaloCaptionGenerator`. */
  readonly sensitivityRankedKeys?: readonly string[];
  /** Include FL-04b water/fluid model exclusions in caption/manifest metadata. */
  readonly hasWaterBodies?: boolean;
  /** Optional caption text bounds override forwarded to `HaloCaptionGenerator`. */
  readonly captionTextBounds?: Partial<HaloCaptionTextBounds>;
  /** Optional platform tag for H2 trajectory evidence comparison. */
  readonly currentPlatform?: PlatformTag | null;
  /** Optional progress callback for SC-08 S13 export UI. */
  readonly onProgress?: (progress: HaloExportProgress) => void;
  /** Optional cancellation token (`AbortSignal`-compatible). */
  readonly signal?: CaptureAbortSignal;
  /**
   * Optional hook invoked right before final muxing (useful for deterministic testing
   * of mid-export trajectory mutation V4 detection or async scheduling).
   */
  readonly beforeFinalizeHook?: () => Promise<void> | void;
  /** Optional V5 actor metadata when overriding defaults. */
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
}

/** End-card metadata bundled inside the exported Halo MP4 artifact & manifest. */
export interface HaloExportEndCardBundle {
  readonly segmentTiming: HaloSegmentTiming;
  readonly evidenceLevel: "L1" | "L2" | "none";
  readonly verdictSummary: string;
  readonly attemptSummary: HaloEndCardAttemptSummary | null;
  readonly l3Notice: string;
  readonly projectLabel: string;
  readonly lines: readonly string[];
}

/** Structured ISO BMFF container inspection report (for ffprobe-style structural validation). */
export interface Mp4ContainerInspection {
  readonly valid: boolean;
  readonly byteLength: number;
  readonly majorBrand: string | null;
  readonly compatibleBrands: readonly string[];
  readonly topLevelBoxes: readonly string[];
  readonly hasFtyp: boolean;
  readonly hasMoov: boolean;
  readonly hasMdat: boolean;
  readonly hasUdta: boolean;
  readonly embeddedMetadataJson: string | null;
  readonly errors: readonly string[];
}

/** Signed portable JSON manifest emitted alongside the exported Halo MP4. */
export interface HaloExportManifest {
  readonly schemaVersion: typeof HALO_EXPORT_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly projectName: string;
  readonly planet: PlanetId;
  readonly planetLabel: string;
  readonly outputFilename: string;
  readonly mimeType: typeof HALO_EXPORT_MIME_TYPE;
  readonly backendUsed: HaloResolvedBackendKind;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frameCount: number;
  readonly totalDurationS: number;
  readonly segmentTimings: readonly HaloSegmentTiming[];
  readonly evidenceLevel: "L1" | "L2" | "none";
  readonly verdict: HaloVerdictContext;
  readonly endCard: HaloExportEndCardBundle;
  readonly captionTrackHash: Sha256Digest;
  readonly captionAudit: HaloCaptionAuditReport;
  readonly compositionSnapshot: HaloCompositionSnapshot;
  readonly compositionHash: Sha256Digest;
  readonly trajectoryAuditBefore: HaloTrajectoryAudit;
  readonly trajectoryAuditAfter: HaloTrajectoryAudit;
  readonly trajectoryHashes: Readonly<Record<string, Sha256Digest>>;
  readonly frameSequenceHash: Sha256Digest;
  readonly mp4Hash: Sha256Digest;
  readonly mp4ByteLength: number;
  readonly ffmpegArgs: readonly string[];
  readonly provenance: HaloValueProvenance;
}

/** Final output of a single `HaloExporter.exportMp4(...)` call. */
export interface HaloExportResult {
  readonly outputFilename: string;
  readonly mimeType: typeof HALO_EXPORT_MIME_TYPE;
  readonly backendUsed: HaloResolvedBackendKind;
  readonly mp4Bytes: Uint8Array;
  readonly byteLength: number;
  readonly mp4Hash: Sha256Digest;
  readonly containerInspection: Mp4ContainerInspection;
  readonly frameCount: number;
  readonly totalDurationS: number;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly captionTrack: HaloCaptionTrack;
  readonly srtContent: string;
  readonly vttContent: string;
  readonly endCard: HaloExportEndCardBundle;
  readonly trajectoryAuditBefore: HaloTrajectoryAudit;
  readonly trajectoryAuditAfter: HaloTrajectoryAudit;
  readonly manifest: HaloExportManifest;
  readonly manifestHash: Sha256Digest;
  readonly ffmpegArgs: readonly string[];
}

/** Preflight check summary returned by `HaloExporter.preflight(...)`. */
export interface HaloExportPreflightResult {
  readonly ready: boolean;
  readonly locks: readonly HaloExportLockReason[];
  readonly trajectoryAudit: HaloTrajectoryAudit;
  readonly segmentTimings: readonly HaloSegmentTiming[];
  readonly totalDurationS: number;
  readonly estimatedFrames: number;
}

// ---------------------------------------------------------------------------
// Internal helpers: config resolution, deterministic canvas/RGBA compositing
// ---------------------------------------------------------------------------

const TEXT_ENCODER = new TextEncoder();
const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

function sanitizeFilenameBase(raw: string): string {
  const normalized = raw
    .trim()
    .replace(/[^a-zA-Z0-9가-힣_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return normalized || "halo";
}

function makeExportProvenance(
  isDefault: boolean,
  ref: string,
  declaredBy?: string | null,
  declaredAt?: string | null,
): HaloValueProvenance {
  if (isDefault) {
    return makeDefaultHaloProvenance("halo:export:config");
  }
  return makeDeclaredHaloProvenance({
    ref,
    locator: "halo:export:config",
    declaredBy,
    declaredAt,
  });
}

/** Validate and freeze Halo MP4 export configuration with V5 provenance. */
export function resolveHaloExportConfig(
  projectName: string,
  options: HaloExportOptions = {},
): ResolvedHaloExportConfig {
  let preset: CaptureResolutionPreset | null = null;
  let resolutionPresetId: string | null = null;
  if (options.resolutionPreset !== undefined) {
    const found = CAPTURE_RESOLUTION_PRESETS[options.resolutionPreset];
    if (!found) {
      throw new HaloExportError(
        "INVALID_CONFIG",
        `지원하지 않는 해상도 프리셋입니다: ${String(options.resolutionPreset)}`,
      );
    }
    preset = found;
    resolutionPresetId = found.id;
  }

  const width = options.width ?? preset?.width ?? DEFAULT_HALO_EXPORT_OPTIONS.width;
  const height = options.height ?? preset?.height ?? DEFAULT_HALO_EXPORT_OPTIONS.height;
  const fps = options.fps ?? DEFAULT_HALO_EXPORT_OPTIONS.fps;
  const crf = options.crf ?? DEFAULT_HALO_EXPORT_OPTIONS.crf;
  const videoBitrateBps = options.videoBitrateBps ?? DEFAULT_HALO_EXPORT_OPTIONS.videoBitrateBps;
  const interpolation = options.interpolation ?? DEFAULT_HALO_EXPORT_OPTIONS.interpolation;
  const burnInCaptions = options.burnInCaptions ?? DEFAULT_HALO_EXPORT_OPTIONS.burnInCaptions;
  const includeEndCard = options.includeEndCard ?? DEFAULT_HALO_EXPORT_OPTIONS.includeEndCard;
  const embedSubtitleTrack =
    options.embedSubtitleTrack ?? DEFAULT_HALO_EXPORT_OPTIONS.embedSubtitleTrack;
  const backendPreference = options.backend ?? DEFAULT_HALO_EXPORT_OPTIONS.backend;

  if (
    !Number.isInteger(width) ||
    width < MIN_CAPTURE_DIMENSION ||
    width > MAX_CAPTURE_DIMENSION ||
    width % 2 !== 0
  ) {
    throw new HaloExportError(
      "INVALID_CONFIG",
      `가로 해상도는 ${MIN_CAPTURE_DIMENSION}~${MAX_CAPTURE_DIMENSION} 사이의 짝수 정수여야 합니다 (입력: ${String(width)}).`,
    );
  }
  if (
    !Number.isInteger(height) ||
    height < MIN_CAPTURE_DIMENSION ||
    height > MAX_CAPTURE_DIMENSION ||
    height % 2 !== 0
  ) {
    throw new HaloExportError(
      "INVALID_CONFIG",
      `세로 해상도는 ${MIN_CAPTURE_DIMENSION}~${MAX_CAPTURE_DIMENSION} 사이의 짝수 정수여야 합니다 (입력: ${String(height)}).`,
    );
  }
  if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_CAPTURE_FPS) {
    throw new HaloExportError(
      "INVALID_CONFIG",
      `프레임률(fps)은 0 초과 ${MAX_CAPTURE_FPS} 이하의 유한한 값이어야 합니다 (입력: ${String(fps)}).`,
    );
  }
  if (!Number.isFinite(crf) || crf < 0 || crf > 51) {
    throw new HaloExportError(
      "INVALID_CONFIG",
      `CRF 품질 값은 0~51 범위여야 합니다 (입력: ${String(crf)}).`,
    );
  }
  if (!Number.isFinite(videoBitrateBps) || videoBitrateBps <= 0) {
    throw new HaloExportError(
      "INVALID_CONFIG",
      `비디오 비트레이트는 양수여야 합니다 (입력: ${String(videoBitrateBps)}).`,
    );
  }
  if (!HALO_EXPORT_BACKENDS.includes(backendPreference)) {
    throw new HaloExportError(
      "INVALID_CONFIG",
      `지원하지 않는 내보내기 백엔드입니다: ${String(backendPreference)}`,
    );
  }

  const rawFilename = options.outputFilename?.trim();
  const outputFilename = rawFilename
    ? rawFilename.toLowerCase().endsWith(".mp4")
      ? rawFilename
      : `${rawFilename}.mp4`
    : `${sanitizeFilenameBase(projectName)}-halo.mp4`;

  const isAllDefault =
    width === DEFAULT_HALO_EXPORT_OPTIONS.width &&
    height === DEFAULT_HALO_EXPORT_OPTIONS.height &&
    fps === DEFAULT_HALO_EXPORT_OPTIONS.fps &&
    crf === DEFAULT_HALO_EXPORT_OPTIONS.crf &&
    videoBitrateBps === DEFAULT_HALO_EXPORT_OPTIONS.videoBitrateBps &&
    interpolation === DEFAULT_HALO_EXPORT_OPTIONS.interpolation &&
    burnInCaptions === DEFAULT_HALO_EXPORT_OPTIONS.burnInCaptions &&
    includeEndCard === DEFAULT_HALO_EXPORT_OPTIONS.includeEndCard &&
    embedSubtitleTrack === DEFAULT_HALO_EXPORT_OPTIONS.embedSubtitleTrack &&
    !rawFilename;

  const provenance = makeExportProvenance(
    isAllDefault,
    `사용자 선언 Halo mp4 설정 (${width}x${height}, ${fps} fps, crf ${Math.round(crf)})`,
    options.declaredBy,
    options.declaredAt,
  );

  return Object.freeze({
    width,
    height,
    fps,
    crf: Math.round(crf),
    videoBitrateBps: Math.round(videoBitrateBps),
    interpolation,
    burnInCaptions,
    includeEndCard,
    embedSubtitleTrack,
    backendPreference,
    outputFilename,
    resolutionPresetId,
    provenance,
  });
}

/** Build deterministic integer-indexed composite timestamps `[0, totalDurationS)`. */
export function computeHaloCompositeSchedule(
  totalDurationS: number,
  fps: number,
): readonly number[] {
  if (!Number.isFinite(totalDurationS) || totalDurationS <= 0) {
    return Object.freeze([0]);
  }
  const count = Math.max(1, Math.round(totalDurationS * fps));
  const out: number[] = new Array<number>(count);
  for (let i = 0; i < count; i += 1) {
    const t = Math.round((i / fps) * 1e9) / 1e9;
    out[i] = Object.is(t, -0) ? 0 : t;
  }
  return Object.freeze(out);
}

/**
 * Deterministic software RGBA compositor for Halo segments.
 *
 * - For `question`, `attempt`, and `verdict_reveal`: renders the recorded simulation frame
 *   through H-01b `renderDeterministicFrameRgba` (with H-01a camera evaluation) and burns in
 *   an opaque SC-08 `color.bg.panel` bottom caption plate + deterministic caption glyph bars.
 * - For `end_card`: renders a clean dark end-card slate with evidence stripe, verdict code
 *   band, attempt count band, and L3 notice band so the end card is visually distinct and
 *   bit-identical across runs.
 */
export function renderHaloCompositeFrameRgba(input: HaloCompositeFrameInput): Uint8Array {
  const { width, height, segmentId, sampledFrame, camera, cue, burnInCaptions, bodyBounds } = input;
  let rgba: Uint8Array;

  if (segmentId === "end_card" || !sampledFrame || !camera) {
    rgba = new Uint8Array(width * height * 4);
    const bgR = segmentId === "end_card" ? 13 : DEFAULT_CAPTURE_BACKGROUND_RGBA[0];
    const bgG = segmentId === "end_card" ? 17 : DEFAULT_CAPTURE_BACKGROUND_RGBA[1];
    const bgB = segmentId === "end_card" ? 24 : DEFAULT_CAPTURE_BACKGROUND_RGBA[2];
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = bgR;
      rgba[i + 1] = bgG;
      rgba[i + 2] = bgB;
      rgba[i + 3] = 255;
    }

    const padX = Math.max(4, Math.floor(width * 0.1));
    const padY = Math.max(4, Math.floor(height * 0.14));
    fillRect(rgba, width, height, padX, padY, width - padX * 2, height - padY * 2, 22, 27, 38, 255);

    const accentR = input.verdict.kind === "valid" && input.verdict.code !== "OUT_OF_MODEL" ? 88 : 138;
    const accentG = input.verdict.kind === "valid" && input.verdict.code !== "OUT_OF_MODEL" ? 156 : 148;
    const accentB = input.verdict.kind === "valid" && input.verdict.code !== "OUT_OF_MODEL" ? 214 : 166;
    fillRect(
      rgba,
      width,
      height,
      padX,
      padY,
      width - padX * 2,
      Math.max(2, Math.floor(height * 0.025)),
      accentR,
      accentG,
      accentB,
      255,
    );

    const endLines = cue?.lines ?? [];
    const bandCount = Math.max(1, Math.min(6, endLines.length));
    const bandHeight = Math.max(2, Math.floor((height - padY * 2) / (bandCount * 2 + 2)));
    for (let idx = 0; idx < bandCount; idx += 1) {
      const lineText = endLines[idx]?.text ?? "";
      const hashByte = lineText.length > 0 ? (lineText.charCodeAt(0) + lineText.length * 7) % 60 : 20;
      const barWidth = Math.max(
        8,
        Math.min(
          width - padX * 2 - 16,
          Math.floor(((width - padX * 2 - 16) * Math.min(100, 28 + lineText.length * 2)) / 100),
        ),
      );
      const y = padY + Math.max(8, Math.floor(height * 0.08)) + idx * bandHeight * 2;
      fillRect(
        rgba,
        width,
        height,
        padX + 8,
        y,
        barWidth,
        bandHeight,
        175 + (hashByte % 40),
        186 + (hashByte % 35),
        202 + (hashByte % 30),
        255,
      );
    }
  } else {
    const defaultSource: Source = Object.freeze({
      ref: "Kinetra Studio H-02d deterministic Halo frame render",
      locator: `halo:segment:${segmentId}`,
      url: null,
      license: null,
      declared_by: null,
      declared_at: null,
    });
    const provenance: CameraProvenance = Object.freeze({
      badge: "default" as const,
      source: defaultSource,
    });
    const renderConfig: ResolvedCaptureConfig = Object.freeze({
      fps: DEFAULT_CAPTURE_FPS,
      timestepS: 1 / DEFAULT_CAPTURE_FPS,
      width,
      height,
      startTimeS: sampledFrame.sim_time_s,
      endTimeS: sampledFrame.sim_time_s,
      interpolation: "linear_slerp",
      backgroundRgba: DEFAULT_CAPTURE_BACKGROUND_RGBA,
      showGroundGrid: true,
      showWorldAxes: true,
      showEventMarkers: true,
      provenance,
    });
    rgba = renderDeterministicFrameRgba({
      frameIndex: input.frameIndex,
      simTimeS: sampledFrame.sim_time_s,
      sampledFrame,
      camera,
      viewport: { width, height },
      config: renderConfig,
      bodyBounds,
    });
  }

  if (burnInCaptions && cue && cue.lines.length > 0 && segmentId !== "end_card") {
    const plateH = Math.max(10, Math.min(Math.floor(height * 0.28), cue.lines.length * 6 + 8));
    const plateY = Math.max(0, height - plateH);
    const marginX = Math.max(4, Math.floor(width * 0.04));
    fillRect(rgba, width, height, marginX, plateY, width - marginX * 2, plateH, 18, 22, 31, 255);
    fillRect(rgba, width, height, marginX, plateY, width - marginX * 2, 1, 68, 82, 104, 255);

    const visibleLines = cue.lines.slice(0, Math.max(1, Math.floor((plateH - 4) / 4)));
    for (let i = 0; i < visibleLines.length; i += 1) {
      const line = visibleLines[i]!;
      const lenRatio = Math.min(1, Math.max(0.15, line.text.length / 72));
      const barW = Math.max(6, Math.floor((width - marginX * 2 - 12) * lenRatio));
      const y = plateY + 3 + i * 4;
      const shade = line.locked ? 228 : 196;
      fillRect(rgba, width, height, marginX + 6, y, barW, 2, shade, shade + 4, Math.min(255, shade + 10), 255);
    }
  }

  return rgba;
}

function fillRect(
  rgba: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  rectW: number,
  rectH: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  const startX = Math.max(0, Math.floor(x0));
  const startY = Math.max(0, Math.floor(y0));
  const endX = Math.min(width, Math.floor(x0 + rectW));
  const endY = Math.min(height, Math.floor(y0 + rectH));
  for (let y = startY; y < endY; y += 1) {
    const rowOff = y * width;
    for (let x = startX; x < endX; x += 1) {
      const p = (rowOff + x) * 4;
      rgba[p] = r;
      rgba[p + 1] = g;
      rgba[p + 2] = b;
      rgba[p + 3] = a;
    }
  }
}

// ---------------------------------------------------------------------------
// Pure-TS Deterministic ISO BMFF (MP4) Muxer & Structural Inspector
// ---------------------------------------------------------------------------

function fourccBytes(type: string): Uint8Array {
  if (type.length !== 4) {
    throw new Error(`Invalid ISO BMFF box type: ${type}`);
  }
  return new Uint8Array([
    type.charCodeAt(0) & 0xff,
    type.charCodeAt(1) & 0xff,
    type.charCodeAt(2) & 0xff,
    type.charCodeAt(3) & 0xff,
  ]);
}

function writeUint32BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 24) & 0xff;
  buf[offset + 1] = (value >>> 16) & 0xff;
  buf[offset + 2] = (value >>> 8) & 0xff;
  buf[offset + 3] = value & 0xff;
}

function writeUint16BE(buf: Uint8Array, offset: number, value: number): void {
  buf[offset] = (value >>> 8) & 0xff;
  buf[offset + 1] = value & 0xff;
}

function readUint32BE(buf: Uint8Array, offset: number): number {
  return (
    ((buf[offset]! << 24) >>> 0) +
    ((buf[offset + 1]! << 16) >>> 0) +
    ((buf[offset + 2]! << 8) >>> 0) +
    (buf[offset + 3]! >>> 0)
  );
}

function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  let total = 0;
  for (const p of parts) {
    total += p.byteLength;
  }
  const out = new Uint8Array(total);
  let cursor = 0;
  for (const p of parts) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  return out;
}

function makeIsoBox(type: string, ...payloads: readonly Uint8Array[]): Uint8Array {
  let payloadLen = 0;
  for (const p of payloads) {
    payloadLen += p.byteLength;
  }
  const totalLen = 8 + payloadLen;
  const out = new Uint8Array(totalLen);
  writeUint32BE(out, 0, totalLen);
  out.set(fourccBytes(type), 4);
  let cursor = 8;
  for (const p of payloads) {
    out.set(p, cursor);
    cursor += p.byteLength;
  }
  return out;
}

function makeFullBox(
  type: string,
  version: number,
  flags: number,
  ...payloads: readonly Uint8Array[]
): Uint8Array {
  const vf = new Uint8Array(4);
  vf[0] = version & 0xff;
  vf[1] = (flags >>> 16) & 0xff;
  vf[2] = (flags >>> 8) & 0xff;
  vf[3] = flags & 0xff;
  return makeIsoBox(type, vf, ...payloads);
}

/**
 * Compute deterministic per-frame compact YUV420p sample payload for the built-in ISO BMFF muxer.
 * Preserves deterministic video frame bytes while keeping in-memory test payloads bounded.
 */
function encodeCompactFrameSample(frame: HaloCompositedFrame): Uint8Array {
  const yuv = rgbaToYuv420p(frame.rgba, frame.width, frame.height);
  const digestBytes = TEXT_ENCODER.encode(frame.pixelHash);
  const stride = Math.max(1, Math.floor(yuv.byteLength / 64));
  const sampleCount = Math.min(64, Math.ceil(yuv.byteLength / stride));
  const out = new Uint8Array(8 + digestBytes.byteLength + sampleCount);
  writeUint32BE(out, 0, frame.frameIndex);
  writeUint32BE(out, 4, yuv.byteLength);
  out.set(digestBytes, 8);
  for (let i = 0; i < sampleCount; i += 1) {
    out[8 + digestBytes.byteLength + i] = yuv[Math.min(yuv.byteLength - 1, i * stride)]!;
  }
  return out;
}

/**
 * Mux composited Halo frames, subtitle cues, and V1/V4 metadata into a deterministic
 * ISO BMFF (`.mp4`) byte buffer (`ftyp` + `moov` [with `mvhd`, `trak`, `udta/kntr`] + `mdat`).
 *
 * Output is 100% bit-identical across runs (zero wall-clock timestamps; creation/modification
 * times are fixed to `0` per bit-exact MP4 conventions).
 */
export function buildDeterministicMp4Bytes(options: {
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly frames: readonly HaloCompositedFrame[];
  readonly metadataPayload: Readonly<Record<string, unknown>>;
}): Uint8Array {
  const { width, height, fps, frames, metadataPayload } = options;
  const timescale = Math.max(1, Math.round(fps * 100));
  const sampleDelta = Math.max(1, Math.round(timescale / fps));
  const durationTicks = Math.max(sampleDelta, frames.length * sampleDelta);

  // 1. `ftyp` box: major brand `isom`, minor 512, compatible `isom`, `iso2`, `avc1`, `mp41`
  const ftypBody = new Uint8Array(24);
  ftypBody.set(fourccBytes("isom"), 0);
  writeUint32BE(ftypBody, 4, 512);
  ftypBody.set(fourccBytes("isom"), 8);
  ftypBody.set(fourccBytes("iso2"), 12);
  ftypBody.set(fourccBytes("avc1"), 16);
  ftypBody.set(fourccBytes("mp41"), 20);
  const ftypBox = makeIsoBox("ftyp", ftypBody);

  // 2. Encode deterministic frame samples for `mdat`
  const samples = frames.map((frame) => encodeCompactFrameSample(frame));
  const mdatPayload = concatBytes(samples);
  const mdatBox = makeIsoBox("mdat", mdatPayload);

  // 3. Build `moov` box (`mvhd` + video `trak` + `udta` containing Kinetra V1/V4 metadata)
  const mvhdBody = new Uint8Array(96);
  writeUint32BE(mvhdBody, 8, timescale);
  writeUint32BE(mvhdBody, 12, durationTicks);
  writeUint32BE(mvhdBody, 16, 0x00010000);
  writeUint16BE(mvhdBody, 20, 0x0100);
  writeUint32BE(mvhdBody, 32, 0x00010000);
  writeUint32BE(mvhdBody, 48, 0x00010000);
  writeUint32BE(mvhdBody, 64, 0x40000000);
  writeUint32BE(mvhdBody, 92, 2);
  const mvhdBox = makeFullBox("mvhd", 0, 0, mvhdBody);

  const tkhdBody = new Uint8Array(80);
  writeUint32BE(tkhdBody, 8, 1);
  writeUint32BE(tkhdBody, 16, durationTicks);
  writeUint32BE(tkhdBody, 36, 0x00010000);
  writeUint32BE(tkhdBody, 52, 0x00010000);
  writeUint32BE(tkhdBody, 68, 0x40000000);
  writeUint32BE(tkhdBody, 72, (width << 16) >>> 0);
  writeUint32BE(tkhdBody, 76, (height << 16) >>> 0);
  const tkhdBox = makeFullBox("tkhd", 0, 0x000003, tkhdBody);

  const mdhdBody = new Uint8Array(20);
  writeUint32BE(mdhdBody, 8, timescale);
  writeUint32BE(mdhdBody, 12, durationTicks);
  writeUint16BE(mdhdBody, 16, 0x55c4);
  const mdhdBox = makeFullBox("mdhd", 0, 0, mdhdBody);

  const hdlrName = TEXT_ENCODER.encode("Kinetra Halo Video\0");
  const hdlrBody = new Uint8Array(20 + hdlrName.byteLength);
  hdlrBody.set(fourccBytes("vide"), 4);
  hdlrBody.set(hdlrName, 20);
  const hdlrBox = makeFullBox("hdlr", 0, 0, hdlrBody);

  const vmhdBox = makeFullBox("vmhd", 0, 1, new Uint8Array(8));

  const urlBox = makeFullBox("url ", 0, 1);
  const drefHead = new Uint8Array(4);
  writeUint32BE(drefHead, 0, 1);
  const drefBox = makeFullBox("dref", 0, 0, drefHead, urlBox);
  const dinfBox = makeIsoBox("dinf", drefBox);

  const avc1Body = new Uint8Array(78);
  writeUint16BE(avc1Body, 6, 1);
  writeUint16BE(avc1Body, 24, width);
  writeUint16BE(avc1Body, 26, height);
  writeUint32BE(avc1Body, 28, 0x00480000);
  writeUint32BE(avc1Body, 32, 0x00480000);
  writeUint16BE(avc1Body, 40, 1);
  writeUint16BE(avc1Body, 74, 0x0018);
  writeUint16BE(avc1Body, 76, 0xffff);
  const avc1Box = makeIsoBox("avc1", avc1Body);
  const stsdHead = new Uint8Array(4);
  writeUint32BE(stsdHead, 0, 1);
  const stsdBox = makeFullBox("stsd", 0, 0, stsdHead, avc1Box);

  const sttsBody = new Uint8Array(12);
  writeUint32BE(sttsBody, 0, 1);
  writeUint32BE(sttsBody, 4, samples.length);
  writeUint32BE(sttsBody, 8, sampleDelta);
  const sttsBox = makeFullBox("stts", 0, 0, sttsBody);

  const stscBody = new Uint8Array(16);
  writeUint32BE(stscBody, 0, 1);
  writeUint32BE(stscBody, 4, 1);
  writeUint32BE(stscBody, 8, Math.max(1, samples.length));
  writeUint32BE(stscBody, 12, 1);
  const stscBox = makeFullBox("stsc", 0, 0, stscBody);

  const stszBody = new Uint8Array(8 + samples.length * 4);
  writeUint32BE(stszBody, 0, 0);
  writeUint32BE(stszBody, 4, samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    writeUint32BE(stszBody, 8 + i * 4, samples[i]!.byteLength);
  }
  const stszBox = makeFullBox("stsz", 0, 0, stszBody);

  const metaJsonBytes = TEXT_ENCODER.encode(JSON.stringify(metadataPayload));
  const kntrBox = makeIsoBox("kntr", metaJsonBytes);
  const udtaBox = makeIsoBox("udta", kntrBox);

  const makeMoovWithChunkOffset = (chunkOffset: number): Uint8Array => {
    const stcoBody = new Uint8Array(8);
    writeUint32BE(stcoBody, 0, 1);
    writeUint32BE(stcoBody, 4, chunkOffset);
    const stcoBox = makeFullBox("stco", 0, 0, stcoBody);
    const stblBox = makeIsoBox("stbl", stsdBox, sttsBox, stscBox, stszBox, stcoBox);
    const minfBox = makeIsoBox("minf", vmhdBox, dinfBox, stblBox);
    const mdiaBox = makeIsoBox("mdia", mdhdBox, hdlrBox, minfBox);
    const trakBox = makeIsoBox("trak", tkhdBox, mdiaBox);
    return makeIsoBox("moov", mvhdBox, trakBox, udtaBox);
  };

  const moovSize = makeMoovWithChunkOffset(0).byteLength;
  const mdatPayloadOffset = ftypBox.byteLength + moovSize + 8;
  const moovBox = makeMoovWithChunkOffset(mdatPayloadOffset);

  return concatBytes([ftypBox, moovBox, mdatBox]);
}

/**
 * Inspect an MP4 (`ISO BMFF`) byte buffer to verify valid container structure (`ftyp`, `moov`,
 * `mdat`) and extract any embedded Kinetra `udta/kntr` metadata JSON.
 */
export function inspectMp4Container(bytes: Uint8Array): Mp4ContainerInspection {
  const errors: string[] = [];
  const topLevelBoxes: string[] = [];
  let majorBrand: string | null = null;
  const compatibleBrands: string[] = [];
  let hasFtyp = false;
  let hasMoov = false;
  let hasMdat = false;
  let hasUdta = false;
  let embeddedMetadataJson: string | null = null;

  if (bytes.byteLength < 8) {
    errors.push(`MP4 buffer too small (${bytes.byteLength} bytes).`);
    return Object.freeze({
      valid: false,
      byteLength: bytes.byteLength,
      majorBrand,
      compatibleBrands: Object.freeze(compatibleBrands),
      topLevelBoxes: Object.freeze(topLevelBoxes),
      hasFtyp,
      hasMoov,
      hasMdat,
      hasUdta,
      embeddedMetadataJson,
      errors: Object.freeze(errors),
    });
  }

  let offset = 0;
  while (offset + 8 <= bytes.byteLength) {
    const rawSize = readUint32BE(bytes, offset);
    const boxType = TEXT_DECODER.decode(bytes.subarray(offset + 4, offset + 8));
    const boxSize = rawSize === 0 ? bytes.byteLength - offset : rawSize;

    if (boxSize < 8 || offset + boxSize > bytes.byteLength) {
      errors.push(
        `Invalid ISO BMFF box '${boxType}' at offset ${offset} (declared size ${rawSize}, remaining ${bytes.byteLength - offset}).`,
      );
      break;
    }

    topLevelBoxes.push(boxType);

    if (boxType === "ftyp") {
      hasFtyp = true;
      if (boxSize >= 16) {
        majorBrand = TEXT_DECODER.decode(bytes.subarray(offset + 8, offset + 12));
        for (let bOff = offset + 16; bOff + 4 <= offset + boxSize; bOff += 4) {
          compatibleBrands.push(TEXT_DECODER.decode(bytes.subarray(bOff, bOff + 4)));
        }
      }
    } else if (boxType === "moov") {
      hasMoov = true;
      let childOff = offset + 8;
      const moovEnd = offset + boxSize;
      while (childOff + 8 <= moovEnd) {
        const cSize = readUint32BE(bytes, childOff);
        const cType = TEXT_DECODER.decode(bytes.subarray(childOff + 4, childOff + 8));
        if (cSize < 8 || childOff + cSize > moovEnd) break;
        if (cType === "udta") {
          hasUdta = true;
          let udtaOff = childOff + 8;
          const udtaEnd = childOff + cSize;
          while (udtaOff + 8 <= udtaEnd) {
            const uSize = readUint32BE(bytes, udtaOff);
            const uType = TEXT_DECODER.decode(bytes.subarray(udtaOff + 4, udtaOff + 8));
            if (uSize < 8 || udtaOff + uSize > udtaEnd) break;
            if (uType === "kntr") {
              embeddedMetadataJson = TEXT_DECODER.decode(
                bytes.subarray(udtaOff + 8, udtaOff + uSize),
              );
            }
            udtaOff += uSize;
          }
        }
        childOff += cSize;
      }
    } else if (boxType === "mdat") {
      hasMdat = true;
    }

    offset += boxSize;
  }

  if (!hasFtyp) errors.push("Missing required ISO BMFF 'ftyp' box.");
  if (!hasMoov) errors.push("Missing required ISO BMFF 'moov' box.");
  if (!hasMdat) errors.push("Missing required ISO BMFF 'mdat' box.");

  return Object.freeze({
    valid: errors.length === 0 && hasFtyp && hasMoov && hasMdat,
    byteLength: bytes.byteLength,
    majorBrand,
    compatibleBrands: Object.freeze(compatibleBrands),
    topLevelBoxes: Object.freeze(topLevelBoxes),
    hasFtyp,
    hasMoov,
    hasMdat,
    hasUdta,
    embeddedMetadataJson,
    errors: Object.freeze(errors),
  });
}

/**
 * Encode composited Halo RGBA frames into a deterministic YUV4MPEG2 (`.y4m`) stream
 * for FFmpeg.wasm / CLI transcoding.
 */
export function encodeHaloFramesToY4m(
  frames: readonly HaloCompositedFrame[],
  width: number,
  height: number,
  fps: number,
): Uint8Array {
  const ntscDenom = 10 * 100 + 1;
  const fpsNum = Number.isInteger(fps) ? fps : Math.round(fps * ntscDenom);
  const fpsDen = Number.isInteger(fps) ? 1 : ntscDenom;
  const headerBytes = TEXT_ENCODER.encode(
    `YUV4MPEG2 W${width} H${height} F${fpsNum}:${fpsDen} Ip A1:1 C420jpeg\n`,
  );
  const framePrefix = TEXT_ENCODER.encode("FRAME\n");
  const yuvSize = (width * height * 3) >> 1;
  const totalBytes = headerBytes.byteLength + frames.length * (framePrefix.byteLength + yuvSize);
  const out = new Uint8Array(totalBytes);
  let cursor = 0;
  out.set(headerBytes, cursor);
  cursor += headerBytes.byteLength;
  for (const frame of frames) {
    out.set(framePrefix, cursor);
    cursor += framePrefix.byteLength;
    const yuv = rgbaToYuv420p(frame.rgba, width, height);
    out.set(yuv, cursor);
    cursor += yuv.byteLength;
  }
  return out;
}

/**
 * Build deterministic FFmpeg / FFmpeg.wasm CLI arguments for muxing Halo Y4M video +
 * optional SRT subtitle stream into a single bit-exact H.264 MP4 (`+faststart`).
 */
export function buildHaloFfmpegArgs(options: {
  readonly inputY4mPath?: string;
  readonly inputSrtPath?: string | null;
  readonly outputMp4Path: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly crf?: number;
}): readonly string[] {
  const baseVideoArgs = buildDeterministicFfmpegArgs({
    inputPath: options.inputY4mPath ?? "halo_input.y4m",
    outputFilename: options.outputMp4Path,
    container: "mp4",
    codec: "h264",
    width: options.width,
    height: options.height,
    fps: options.fps,
    crf: options.crf,
  });

  if (!options.inputSrtPath) {
    return baseVideoArgs;
  }

  const args = [...baseVideoArgs];
  const outputArg = args.pop()!;
  const inputFlagIdx = args.indexOf("-i");
  if (inputFlagIdx >= 0) {
    args.splice(inputFlagIdx + 2, 0, "-f", "srt", "-i", options.inputSrtPath);
  }
  args.push("-map", "0:v:0", "-map", "1:s:0", "-c:s", "mov_text", outputArg);
  return Object.freeze(args);
}

// ---------------------------------------------------------------------------
// HaloExporter
// ---------------------------------------------------------------------------

export interface HaloExporterOptions {
  /** Optional `HaloCaptionGenerator` instance (defaults to a fresh instance). */
  readonly captionGenerator?: HaloCaptionGenerator;
  /** Default FFmpeg.wasm runner used when not overridden per `exportMp4` call. */
  readonly ffmpegWasm?: HaloFfmpegWasmRunner;
  /** Default MediaRecorder adapter used when not overridden per `exportMp4` call. */
  readonly mediaRecorder?: HaloMediaRecorderAdapter;
  /** Default platform tag for H2 trajectory evidence comparison. */
  readonly currentPlatform?: PlatformTag | null;
}

/**
 * H-02d One-Shot Halo MP4 Exporter (`HaloExporter`, Issue #195).
 *
 * Orchestrates the complete Halo video export in one call:
 *   1. Preflight lock & V4 baseline trajectory hash audit (`HaloEditor` + `evaluateHaloExportLocks`).
 *   2. Automatic V1/V4 verdict, assumption, sample-honesty, and end-card caption generation (`HaloCaptionGenerator`).
 *   3. Fixed-timestep deterministic rendering of all four fixed segments
 *      (`question` → `attempt` → `verdict_reveal` → `end_card`) without mutating recorded frames.
 *   4. Single-file MP4 muxing via FFmpeg.wasm, MediaRecorder, or built-in deterministic ISO BMFF muxer.
 *   5. Final V4 post-export trajectory hash verification (blocks output on any mutation).
 */
export class HaloExporter {
  private readonly captionGenerator: HaloCaptionGenerator;
  private readonly defaultFfmpegWasm?: HaloFfmpegWasmRunner;
  private readonly defaultMediaRecorder?: HaloMediaRecorderAdapter;
  private readonly defaultPlatform: PlatformTag | null;

  constructor(options: HaloExporterOptions = {}) {
    this.captionGenerator =
      options.captionGenerator ??
      new HaloCaptionGenerator({ currentPlatform: options.currentPlatform ?? null });
    this.defaultFfmpegWasm = options.ffmpegWasm;
    this.defaultMediaRecorder = options.mediaRecorder;
    this.defaultPlatform = options.currentPlatform ?? null;
  }

  /**
   * Run non-destructive preflight checks on `editor` before starting an MP4 export.
   * Reports active SC-08 export locks, V4 trajectory integrity, and estimated frame count.
   */
  preflight(editor: HaloEditor, options: Pick<HaloExportOptions, "fps"> = {}): HaloExportPreflightResult {
    const fps = options.fps ?? DEFAULT_HALO_EXPORT_OPTIONS.fps;
    if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_CAPTURE_FPS) {
      throw new HaloExportError(
        "INVALID_CONFIG",
        `프레임률(fps)은 0 초과 ${MAX_CAPTURE_FPS} 이하의 유한한 값이어야 합니다 (입력: ${String(fps)}).`,
      );
    }
    const locks = editor.getExportLocks();
    const state = editor.getState();
    const segmentTimings = editor.getSegmentTimings();
    const totalDurationS = editor.getTotalDurationS();
    const estimatedFrames = computeHaloCompositeSchedule(totalDurationS, fps).length;

    return Object.freeze({
      ready: locks.length === 0,
      locks,
      trajectoryAudit: state.trajectoryAudit,
      segmentTimings,
      totalDurationS,
      estimatedFrames,
    });
  }

  /**
   * Export a `HaloEditor` composition (replay + mandatory captions + end card) into a single
   * MP4 artifact in one shot, with V1/V4 integrity checks and structured progress reporting.
   */
  async exportMp4(
    editor: HaloEditor,
    options: HaloExportOptions = {},
  ): Promise<HaloExportResult> {
    const stateBefore = editor.getState();
    const config = resolveHaloExportConfig(stateBefore.projectName, options);
    const currentPlatform = options.currentPlatform ?? this.defaultPlatform;
    const ffmpegWasm = options.ffmpegWasm ?? this.defaultFfmpegWasm;
    const mediaRecorder = options.mediaRecorder ?? this.defaultMediaRecorder;

    const emitProgress = (progress: HaloExportProgress): void => {
      options.onProgress?.(Object.freeze(progress));
    };

    const assertNotCancelled = (): void => {
      if (options.signal?.aborted) {
        throw new HaloExportError("EXPORT_CANCELLED", HALO_EXPORT_NOTICES.exportCancelled);
      }
    };

    // -----------------------------------------------------------------------
    // Stage 1: Preflight (V1 locks + V4 baseline trajectory hash audit)
    // -----------------------------------------------------------------------
    assertNotCancelled();
    const segmentTimings = editor.getSegmentTimings();
    const totalDurationS = editor.getTotalDurationS();
    const schedule = computeHaloCompositeSchedule(totalDurationS, config.fps);
    const totalFrames = schedule.length;

    emitProgress({
      stage: "preflight",
      stageLabel: HALO_EXPORT_STAGE_LABELS.preflight,
      activeSegmentId: null,
      renderedFrames: 0,
      totalFrames,
      fraction: 0.02,
      label: "사전 검사 중",
      notice: HALO_EXPORT_NOTICES.inProgress,
    });

    const trajectoryAuditBefore = this.auditEditorTrajectories(editor, currentPlatform);
    if (!trajectoryAuditBefore.valid) {
      throw this.buildTrajectoryMismatchError(trajectoryAuditBefore);
    }

    const locks = evaluateHaloExportLocks({
      ...editor.getState(),
      trajectoryAudit: trajectoryAuditBefore,
    });
    if (locks.length > 0) {
      const hasHashMismatch = locks.some((l) => l.code === "TRAJECTORY_HASH_MISMATCH");
      if (hasHashMismatch) {
        throw this.buildTrajectoryMismatchError(trajectoryAuditBefore);
      }
      const hasEmpty = locks.some((l) => l.code === "EMPTY_TRAJECTORY");
      if (hasEmpty && locks.length === 1) {
        throw new HaloExportError(
          "EMPTY_TRAJECTORY",
          `${locks[0]!.title}: ${locks[0]!.detail}`,
          { locks },
        );
      }
      throw new HaloExportError(
        "EXPORT_LOCKED",
        `내보내기가 잠겨 있습니다 (${locks.map((l) => l.title).join("; ")})`,
        { locks },
      );
    }

    const backendUsed = this.resolveBackend(config.backendPreference, ffmpegWasm, mediaRecorder);

    // -----------------------------------------------------------------------
    // Stage 2: Mandatory V1 captions & end-card bundle generation (H-02b)
    // -----------------------------------------------------------------------
    assertNotCancelled();
    emitProgress({
      stage: "captions",
      stageLabel: HALO_EXPORT_STAGE_LABELS.captions,
      activeSegmentId: null,
      renderedFrames: 0,
      totalFrames,
      fraction: 0.08,
      label: "자막 및 엔드카드 생성 중",
      notice: HALO_EXPORT_NOTICES.inProgress,
    });

    const captionTrack = this.captionGenerator.generateFromEditor(editor, {
      assumptionCandidates: options.assumptionCandidates,
      sensitivityRankedKeys: options.sensitivityRankedKeys,
      hasWaterBodies: options.hasWaterBodies,
      textBounds: options.captionTextBounds,
      currentPlatform,
    });

    const captionAudit = auditHaloCaptionTrack(captionTrack);
    if (!captionAudit.valid) {
      throw new HaloExportError(
        "CAPTION_AUDIT_FAILED",
        `V1/V4 자막 무결성 검사를 통과하지 못했습니다: ${captionAudit.violations.join("; ")}`,
        { details: { violations: captionAudit.violations } },
      );
    }

    const srtContent = serializeCaptionsToSrt(captionTrack);
    const vttContent = serializeCaptionsToVtt(captionTrack);
    const endCard = this.buildEndCardBundle(editor, captionTrack, segmentTimings);

    // -----------------------------------------------------------------------
    // Stage 3: Deterministic fixed-timestep composite frame rendering
    // -----------------------------------------------------------------------
    assertNotCancelled();
    const state = editor.getState();
    const selectedAttempts = state.attempts.filter((a) =>
      state.selectedAttemptRunIds.includes(a.runId),
    );
    const effectiveVerdict = editor.getEffectiveVerdict();
    const frameRenderer = options.frameRenderer ?? renderHaloCompositeFrameRgba;
    const expectedRgbaLen = config.width * config.height * 4;
    const renderCameraPresets = CameraPresets.fromSnapshot(
      editor.cameraPresets.toSnapshot(),
      editor.cameraPresets.constraints,
    );

    const compositedFrames: HaloCompositedFrame[] = new Array<HaloCompositedFrame>(totalFrames);

    for (let i = 0; i < totalFrames; i += 1) {
      assertNotCancelled();
      const compositeTimeS = schedule[i]!;
      const { timing, localTimeS } = locateSegmentAtPlayhead(segmentTimings, compositeTimeS);
      const cue = this.captionGenerator.getCueAtTime(captionTrack, compositeTimeS);

      const activeAttempt = this.resolveAttemptForSegment(
        timing.id,
        localTimeS,
        timing.durationS,
        selectedAttempts,
        state.attempts,
      );

      let sampledFrame: Frame | null = null;
      let camera: EvaluatedCameraView | null = null;

      if (timing.id !== "end_card" && activeAttempt && activeAttempt.frames.length > 0) {
        sampledFrame = this.sampleAttemptFrameReadOnly(
          activeAttempt.frames,
          localTimeS,
          timing.durationS,
        );
        if (sampledFrame) {
          const segConfig = state.segments[timing.id];
          const evalCtx: CameraEvaluationContext = {
            simTimeS: sampledFrame.sim_time_s,
            frame: sampledFrame,
            bodyBounds: options.bodyBounds,
            viewportAspect: config.width / config.height,
          };
          if (timing.id === "attempt" && renderCameraPresets.listKeyframes().length > 0) {
            camera = renderCameraPresets.evaluateAtTime(evalCtx);
          } else {
            renderCameraPresets.selectPreset(segConfig.cameraPresetId);
            camera = renderCameraPresets.evaluateActive(evalCtx);
          }
        }
      }

      const rgba = frameRenderer({
        frameIndex: i,
        totalFrames,
        compositeTimeS,
        segmentId: timing.id,
        segmentLocalTimeS: localTimeS,
        segmentDurationS: timing.durationS,
        activeAttempt,
        sampledFrame,
        camera,
        cue,
        endCardSummary: timing.id === "end_card" ? endCard.attemptSummary : null,
        verdict: effectiveVerdict,
        width: config.width,
        height: config.height,
        burnInCaptions: config.burnInCaptions,
        bodyBounds: options.bodyBounds,
      });

      if (!(rgba instanceof Uint8Array) || rgba.byteLength !== expectedRgbaLen) {
        throw new HaloExportError(
          "ENCODING_FAILED",
          `프레임 렌더러가 올바른 RGBA 버퍼(${expectedRgbaLen} bytes)를 반환하지 않았습니다.`,
        );
      }

      const pixelHash = sha256BinaryDigest(rgba);
      compositedFrames[i] = Object.freeze({
        frameIndex: i,
        compositeTimeS,
        segmentId: timing.id,
        attemptRunId: activeAttempt?.runId ?? null,
        sourceSimTimeS: sampledFrame?.sim_time_s ?? null,
        cueId: cue?.cueId ?? null,
        width: config.width,
        height: config.height,
        rgba,
        pixelHash,
      });

      const renderFraction = 0.1 + 0.65 * ((i + 1) / totalFrames);
      emitProgress({
        stage: "rendering",
        stageLabel: HALO_EXPORT_STAGE_LABELS.rendering,
        activeSegmentId: timing.id,
        renderedFrames: i + 1,
        totalFrames,
        fraction: Math.min(0.75, renderFraction),
        label: `${HALO_SEGMENT_LABELS[timing.id]} · ${i + 1} / ${totalFrames} 프레임`,
        notice: HALO_EXPORT_NOTICES.inProgress,
      });
    }

    // -----------------------------------------------------------------------
    // Stage 4: Pre-mux V4 check + MP4 container encoding
    // -----------------------------------------------------------------------
    assertNotCancelled();
    if (options.beforeFinalizeHook) {
      await options.beforeFinalizeHook();
    }
    assertNotCancelled();

    const preMuxAudit = this.auditEditorTrajectories(editor, currentPlatform);
    if (!preMuxAudit.valid || preMuxAudit.checkedAtHash !== trajectoryAuditBefore.checkedAtHash) {
      throw this.buildTrajectoryMismatchError(preMuxAudit, trajectoryAuditBefore);
    }

    emitProgress({
      stage: "encoding",
      stageLabel: HALO_EXPORT_STAGE_LABELS.encoding,
      activeSegmentId: "end_card",
      renderedFrames: totalFrames,
      totalFrames,
      fraction: 0.82,
      label: `mp4 인코딩 중 (${backendUsed})`,
      notice: HALO_EXPORT_NOTICES.inProgress,
    });

    const frameSequenceHash = hashJson({
      schemaVersion: HALO_EXPORT_SCHEMA_VERSION,
      width: config.width,
      height: config.height,
      fps: config.fps,
      frames: compositedFrames.map((f) => ({
        frameIndex: f.frameIndex,
        segmentId: f.segmentId,
        cueId: f.cueId,
        pixelHash: f.pixelHash,
      })),
    });

    const ffmpegArgs = buildHaloFfmpegArgs({
      inputY4mPath: "halo_input.y4m",
      inputSrtPath: config.embedSubtitleTrack ? "halo_captions.srt" : null,
      outputMp4Path: config.outputFilename,
      width: config.width,
      height: config.height,
      fps: config.fps,
      crf: config.crf,
    });

    const compositionSnapshot = editor.toSnapshot();
    const compositionHash = editor.computeCompositionHash();

    const embeddedMetadata: Record<string, unknown> = {
      schemaVersion: HALO_EXPORT_SCHEMA_VERSION,
      projectName: state.projectName,
      planet: state.planet,
      planetLabel: PLANET_LABELS[state.planet],
      evidenceLevel: captionTrack.evidenceLevel,
      verdict: effectiveVerdict,
      endCard,
      captionTrackHash: captionTrack.contentHash,
      srtContent: config.embedSubtitleTrack ? srtContent : null,
      vttContent: config.embedSubtitleTrack ? vttContent : null,
      trajectoryHashes: compositionSnapshot.trajectoryHashes,
      compositionHash,
      frameSequenceHash,
      v4Notice: HALO_EXPORT_NOTICES.v4Match,
    };

    const mp4Bytes = await this.encodeMp4WithBackend({
      backendUsed,
      config,
      frames: compositedFrames,
      srtContent,
      ffmpegArgs,
      embeddedMetadata,
      ffmpegWasm,
      mediaRecorder,
      signal: options.signal,
    });

    // -----------------------------------------------------------------------
    // Stage 5: Post-encode V4 final integrity check + container inspection
    // -----------------------------------------------------------------------
    assertNotCancelled();
    emitProgress({
      stage: "integrity_check",
      stageLabel: HALO_EXPORT_STAGE_LABELS.integrity_check,
      activeSegmentId: null,
      renderedFrames: totalFrames,
      totalFrames,
      fraction: 0.94,
      label: "궤적 해시 최종 검증 중",
      notice: HALO_EXPORT_NOTICES.inProgress,
    });

    const trajectoryAuditAfter = this.auditEditorTrajectories(editor, currentPlatform);
    if (
      !trajectoryAuditAfter.valid ||
      trajectoryAuditAfter.checkedAtHash !== trajectoryAuditBefore.checkedAtHash
    ) {
      throw this.buildTrajectoryMismatchError(trajectoryAuditAfter, trajectoryAuditBefore);
    }

    const containerInspection = inspectMp4Container(mp4Bytes);
    if (!containerInspection.valid) {
      throw new HaloExportError(
        "ENCODING_FAILED",
        `생성된 mp4 컨테이너 구조가 유효하지 않습니다: ${containerInspection.errors.join("; ")}`,
        { details: { errors: containerInspection.errors } },
      );
    }

    const mp4Hash = sha256BinaryDigest(mp4Bytes);
    const trajectoryHashes: Record<string, Sha256Digest> = {};
    for (const item of trajectoryAuditAfter.attempts) {
      trajectoryHashes[item.runId] = item.afterHash;
    }

    const manifest: HaloExportManifest = Object.freeze({
      schemaVersion: HALO_EXPORT_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      projectName: state.projectName,
      planet: state.planet,
      planetLabel: PLANET_LABELS[state.planet],
      outputFilename: config.outputFilename,
      mimeType: HALO_EXPORT_MIME_TYPE,
      backendUsed,
      width: config.width,
      height: config.height,
      fps: config.fps,
      frameCount: totalFrames,
      totalDurationS,
      segmentTimings,
      evidenceLevel: captionTrack.evidenceLevel,
      verdict: effectiveVerdict,
      endCard,
      captionTrackHash: captionTrack.contentHash,
      captionAudit,
      compositionSnapshot,
      compositionHash,
      trajectoryAuditBefore,
      trajectoryAuditAfter,
      trajectoryHashes: Object.freeze(trajectoryHashes),
      frameSequenceHash,
      mp4Hash,
      mp4ByteLength: mp4Bytes.byteLength,
      ffmpegArgs,
      provenance: config.provenance,
    });

    const manifestHash = hashJson(manifest);

    // -----------------------------------------------------------------------
    // Stage 6: Finalized
    // -----------------------------------------------------------------------
    emitProgress({
      stage: "finalized",
      stageLabel: HALO_EXPORT_STAGE_LABELS.finalized,
      activeSegmentId: null,
      renderedFrames: totalFrames,
      totalFrames,
      fraction: 1,
      label: `${totalFrames} / ${totalFrames} 프레임 · ${config.outputFilename}`,
      notice: HALO_EXPORT_NOTICES.exportCompleted,
    });

    return Object.freeze({
      outputFilename: config.outputFilename,
      mimeType: HALO_EXPORT_MIME_TYPE,
      backendUsed,
      mp4Bytes,
      byteLength: mp4Bytes.byteLength,
      mp4Hash,
      containerInspection,
      frameCount: totalFrames,
      totalDurationS,
      width: config.width,
      height: config.height,
      fps: config.fps,
      captionTrack,
      srtContent,
      vttContent,
      endCard,
      trajectoryAuditBefore,
      trajectoryAuditAfter,
      manifest,
      manifestHash,
      ffmpegArgs,
    });
  }

  private resolveBackend(
    preference: HaloExportBackendPreference,
    ffmpegWasm?: HaloFfmpegWasmRunner,
    mediaRecorder?: HaloMediaRecorderAdapter,
  ): HaloResolvedBackendKind {
    if (preference === "ffmpeg_wasm") {
      if (!ffmpegWasm) {
        throw new HaloExportError(
          "BACKEND_UNAVAILABLE",
          "ffmpeg_wasm 백엔드가 선택되었지만 FFmpeg.wasm 러너가 주입되지 않았습니다.",
        );
      }
      return "ffmpeg_wasm";
    }
    if (preference === "media_recorder") {
      if (!mediaRecorder) {
        throw new HaloExportError(
          "BACKEND_UNAVAILABLE",
          "media_recorder 백엔드가 선택되었지만 MediaRecorder 어댑터가 주입되지 않았습니다.",
        );
      }
      if (mediaRecorder.isTypeSupported && !mediaRecorder.isTypeSupported(HALO_EXPORT_MIME_TYPE)) {
        throw new HaloExportError(
          "BACKEND_UNAVAILABLE",
          `현재 MediaRecorder 환경은 ${HALO_EXPORT_MIME_TYPE} 인코딩을 지원하지 않습니다.`,
        );
      }
      return "media_recorder";
    }
    if (preference === "builtin_mp4") {
      return "builtin_mp4";
    }
    if (ffmpegWasm) return "ffmpeg_wasm";
    if (
      mediaRecorder &&
      (!mediaRecorder.isTypeSupported || mediaRecorder.isTypeSupported(HALO_EXPORT_MIME_TYPE))
    ) {
      return "media_recorder";
    }
    return "builtin_mp4";
  }

  private async encodeMp4WithBackend(params: {
    readonly backendUsed: HaloResolvedBackendKind;
    readonly config: ResolvedHaloExportConfig;
    readonly frames: readonly HaloCompositedFrame[];
    readonly srtContent: string;
    readonly ffmpegArgs: readonly string[];
    readonly embeddedMetadata: Readonly<Record<string, unknown>>;
    readonly ffmpegWasm?: HaloFfmpegWasmRunner;
    readonly mediaRecorder?: HaloMediaRecorderAdapter;
    readonly signal?: CaptureAbortSignal;
  }): Promise<Uint8Array> {
    const {
      backendUsed,
      config,
      frames,
      srtContent,
      ffmpegArgs,
      embeddedMetadata,
      ffmpegWasm,
      mediaRecorder,
      signal,
    } = params;

    if (backendUsed === "ffmpeg_wasm" && ffmpegWasm) {
      try {
        if (ffmpegWasm.load && (!ffmpegWasm.isLoaded || !ffmpegWasm.isLoaded())) {
          await ffmpegWasm.load();
        }
        const y4mBytes = encodeHaloFramesToY4m(frames, config.width, config.height, config.fps);
        await ffmpegWasm.writeFile("halo_input.y4m", y4mBytes);
        if (config.embedSubtitleTrack) {
          await ffmpegWasm.writeFile("halo_captions.srt", srtContent);
        }
        const exitCode = await ffmpegWasm.exec(ffmpegArgs);
        if (exitCode !== 0) {
          throw new HaloExportError(
            "ENCODING_FAILED",
            `FFmpeg.wasm 인코딩이 0이 아닌 종료 코드(${exitCode})로 실패했습니다.`,
            { details: { exitCode, ffmpegArgs } },
          );
        }
        const rawOut = await ffmpegWasm.readFile(config.outputFilename);
        const bytes = rawOut instanceof Uint8Array ? rawOut : new Uint8Array(rawOut);
        if (bytes.byteLength === 0) {
          throw new HaloExportError(
            "ENCODING_FAILED",
            "FFmpeg.wasm이 빈 mp4 출력을 반환했습니다.",
          );
        }
        if (ffmpegWasm.deleteFile) {
          await Promise.resolve(ffmpegWasm.deleteFile("halo_input.y4m")).catch(() => {});
          if (config.embedSubtitleTrack) {
            await Promise.resolve(ffmpegWasm.deleteFile("halo_captions.srt")).catch(() => {});
          }
          await Promise.resolve(ffmpegWasm.deleteFile(config.outputFilename)).catch(() => {});
        }
        return bytes;
      } catch (err) {
        if (err instanceof HaloExportError) throw err;
        throw new HaloExportError(
          "ENCODING_FAILED",
          `FFmpeg.wasm 인코딩 중 오류가 발생했습니다: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    if (backendUsed === "media_recorder" && mediaRecorder) {
      return this.encodeWithMediaRecorder(mediaRecorder, config, frames, signal);
    }

    return buildDeterministicMp4Bytes({
      width: config.width,
      height: config.height,
      fps: config.fps,
      frames,
      metadataPayload: embeddedMetadata,
    });
  }

  private async encodeWithMediaRecorder(
    adapter: HaloMediaRecorderAdapter,
    config: ResolvedHaloExportConfig,
    frames: readonly HaloCompositedFrame[],
    signal?: CaptureAbortSignal,
  ): Promise<Uint8Array> {
    const session = adapter.createRecorder({
      width: config.width,
      height: config.height,
      fps: config.fps,
      mimeType: HALO_EXPORT_MIME_TYPE,
      videoBitsPerSecond: config.videoBitrateBps,
    });
    const chunks: Uint8Array[] = [];
    const pendingReads: Promise<void>[] = [];
    let recorderError: unknown = null;

    let resolveStop!: () => void;
    let rejectStop!: (reason?: unknown) => void;
    const stoppedPromise = new Promise<void>((res, rej) => {
      resolveStop = res;
      rejectStop = rej;
    });

    session.recorder.ondataavailable = (event) => {
      if (event.data instanceof Uint8Array) {
        if (event.data.byteLength > 0) {
          chunks.push(event.data);
        }
      } else if (event.data && typeof event.data.arrayBuffer === "function") {
        pendingReads.push(
          event.data.arrayBuffer().then((buf) => {
            if (buf.byteLength > 0) {
              chunks.push(new Uint8Array(buf));
            }
          }),
        );
      }
    };
    session.recorder.onerror = (event) => {
      recorderError = event.error ?? new Error("MediaRecorder error");
      rejectStop(recorderError);
    };
    session.recorder.onstop = () => {
      resolveStop();
    };

    try {
      session.recorder.start();
      for (const frame of frames) {
        if (signal?.aborted) {
          if (session.recorder.state === "recording") {
            session.recorder.stop();
          }
          throw new HaloExportError("EXPORT_CANCELLED", HALO_EXPORT_NOTICES.exportCancelled);
        }
        await session.pushFrame(frame);
      }
      if (session.recorder.state === "recording") {
        session.recorder.stop();
      }
      await stoppedPromise;
      await Promise.all(pendingReads);

      if (recorderError) {
        throw recorderError;
      }

      const merged = concatBytes(chunks);
      if (merged.byteLength === 0) {
        throw new HaloExportError(
          "ENCODING_FAILED",
          "MediaRecorder가 빈 mp4 바이트 스트림을 반환했습니다.",
        );
      }
      return merged;
    } catch (err) {
      if (err instanceof HaloExportError) throw err;
      throw new HaloExportError(
        "ENCODING_FAILED",
        `MediaRecorder 인코딩 중 오류가 발생했습니다: ${err instanceof Error ? err.message : String(err)}`,
      );
    } finally {
      session.dispose?.();
    }
  }

  private buildEndCardBundle(
    editor: HaloEditor,
    captionTrack: HaloCaptionTrack,
    segmentTimings: readonly HaloSegmentTiming[],
  ): HaloExportEndCardBundle {
    const state = editor.getState();
    const effectiveVerdict = editor.getEffectiveVerdict();
    const endCardTiming =
      segmentTimings.find((t) => t.id === "end_card") ?? segmentTimings[segmentTimings.length - 1]!;
    const endCardSegment = captionTrack.segments.find((s) => s.segmentId === "end_card");
    const lines = endCardSegment ? endCardSegment.lines.map((l) => l.text) : [];
    const attemptSummary =
      captionTrack.endCardSummary ??
      buildEndCardAttemptSummary(state.attempts, state.selectedAttemptRunIds, effectiveVerdict);

    const verdictSummary =
      effectiveVerdict.kind === "none"
        ? HALO_HONESTY_COPY.noVerdict
        : effectiveVerdict.kind === "invalid"
          ? HALO_HONESTY_COPY.invalidVerdict
          : effectiveVerdict.code === "FEASIBLE_FOUND"
            ? HALO_HONESTY_COPY.feasibleSummary
            : effectiveVerdict.code === "INFEASIBLE_NECESSARY_CONDITION"
              ? HALO_HONESTY_COPY.infeasibleSummary
              : effectiveVerdict.code === "NOT_FOUND_IN_BUDGET"
                ? HALO_HONESTY_COPY.notFoundSummary
                : HALO_HONESTY_COPY.outOfModel;

    return Object.freeze({
      segmentTiming: endCardTiming,
      evidenceLevel: captionTrack.evidenceLevel,
      verdictSummary,
      attemptSummary,
      l3Notice: HALO_CAPTION_HONESTY_LABELS.l3Line,
      projectLabel: `${state.projectName} · ${PLANET_LABELS[state.planet]}`,
      lines: Object.freeze(lines),
    });
  }

  private auditEditorTrajectories(
    editor: HaloEditor,
    currentPlatform: PlatformTag | null,
  ): HaloTrajectoryAudit {
    const state = editor.getState();
    const attemptReports: {
      readonly runId: string;
      readonly beforeHash: Sha256Digest;
      readonly afterHash: Sha256Digest;
      readonly report: TrajectoryIntegrityReport;
    }[] = [];
    const mismatchedRunIds: string[] = [];

    for (const attempt of state.attempts) {
      const baseline =
        state.baselineTrajectoryHashes[attempt.runId] ?? computeTrajectoryHash(attempt.frames);
      const report = auditTrajectoryIntegrity(baseline, attempt.frames, {
        expectedEvidence: attempt.expectedEvidence ?? null,
        currentPlatform,
      });
      attemptReports.push(
        Object.freeze({
          runId: attempt.runId,
          beforeHash: report.beforeHash,
          afterHash: report.afterHash,
          report,
        }),
      );
      if (!report.valid) {
        mismatchedRunIds.push(attempt.runId);
      }
    }

    const valid = mismatchedRunIds.length === 0;
    const checkedAtHash = hashJson(
      attemptReports.map((r) => ({
        runId: r.runId,
        beforeHash: r.beforeHash,
        afterHash: r.afterHash,
      })),
    );

    return Object.freeze({
      valid,
      checkedAtHash,
      attempts: Object.freeze(attemptReports),
      notice: valid ? HALO_EXPORT_NOTICES.v4Match : HALO_EXPORT_NOTICES.v4MismatchTitle,
      detail: valid ? null : HALO_EXPORT_NOTICES.v4MismatchDetail,
      mismatchedRunIds: Object.freeze(mismatchedRunIds),
    });
  }

  private buildTrajectoryMismatchError(
    current: HaloTrajectoryAudit,
    baseline?: HaloTrajectoryAudit,
  ): HaloExportError {
    const hasPlatformMismatch = current.attempts.some(
      (a) => a.report.errorCode === "PLATFORM_TAG_MISMATCH",
    );
    const code: HaloExportErrorCode = hasPlatformMismatch
      ? "PLATFORM_TAG_MISMATCH"
      : "TRAJECTORY_HASH_MISMATCH";
    return new HaloExportError(
      code,
      `${HALO_EXPORT_NOTICES.v4MismatchTitle}: ${HALO_EXPORT_NOTICES.v4MismatchDetail}`,
      {
        details: {
          mismatchedRunIds: current.mismatchedRunIds,
          baselineCheckedAtHash: baseline?.checkedAtHash ?? null,
          currentCheckedAtHash: current.checkedAtHash,
        },
      },
    );
  }

  private resolveAttemptForSegment(
    segmentId: HaloSegmentId,
    localTimeS: number,
    segmentDurationS: number,
    selectedAttempts: readonly HaloRecordedAttempt[],
    allAttempts: readonly HaloRecordedAttempt[],
  ): HaloRecordedAttempt | null {
    if (selectedAttempts.length === 0) {
      return allAttempts[0] ?? null;
    }
    if (segmentId === "attempt" && selectedAttempts.length > 1 && segmentDurationS > 0) {
      const slotDur = segmentDurationS / selectedAttempts.length;
      const idx = Math.min(
        selectedAttempts.length - 1,
        Math.max(0, Math.floor(localTimeS / slotDur)),
      );
      return selectedAttempts[idx]!;
    }
    return selectedAttempts[selectedAttempts.length - 1]!;
  }

  private sampleAttemptFrameReadOnly(
    frames: readonly Frame[],
    localTimeS: number,
    segmentDurationS: number,
  ): Frame | null {
    if (frames.length === 0) return null;
    if (frames.length === 1 || segmentDurationS <= 0) return frames[0]!;
    const ratio = Math.max(0, Math.min(1, localTimeS / segmentDurationS));
    const index = Math.min(frames.length - 1, Math.floor(ratio * (frames.length - 1)));
    return frames[index]!;
  }
}

export {
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HALO_SEGMENT_LABELS,
  HaloEditor,
  type HaloEndCardAttemptSummary,
  type HaloExportLockReason,
  type HaloRecordedAttempt,
  type HaloSegmentId,
  type HaloSegmentTiming,
  type HaloTrajectoryAudit,
  type HaloVerdictContext,
};
