import type {
  BodyPose,
  Frame,
  PlatformTag,
  Quaternion,
  TrajectoryComparison,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import {
  CAMERA_COORDINATE_FRAME,
  cameraProjectionMatrix,
  cameraViewMatrix,
  projectWorldToScreen,
  type CameraState,
  type ViewportSize,
} from "../viewport/camera.ts";
import {
  aabbCenter,
  aabbSize,
  add3,
  clamp,
  normalizeQuat,
  rotateVec3ByQuat,
  type Aabb3,
  type Mat4,
  type Vec3,
} from "../viewport/math.ts";
import {
  CAMERA_V4_HONESTY_NOTICE,
  CameraPresets,
  computeTrajectoryHash,
  createDeclaredCameraProvenance,
  type CameraEvaluationContext,
  type CameraProvenance,
  type EvaluatedCameraView,
} from "./presets.ts";

/**
 * H-01b Deterministic Frame Capture & Replay Video Export (Issue #190).
 *
 * Extracts fixed-timestep frames from a recorded simulation trajectory (`Frame[]`)
 * evaluated through H-01a `CameraPresets` (presets and viewpoint keyframes) so that
 * capturing the same replay with the same configuration always yields bit-identical
 * frame pixels, per-frame SHA-256 digests, sequence hashes, and replay video exports.
 *
 * Guarantees:
 * - Fixed-timestep deterministic extraction: frame timestamps are computed strictly
 *   from integer frame indices `startTimeS + i / fps` (never wall-clock polling; real-time
 *   recording is explicitly out of scope).
 * - V4 (보여줄 수 있는 결과): Strictly read-only over recorded `Frame[]` trajectories.
 *   Verifies `computeTrajectoryHash` before and after capture and again prior to video
 *   export; blocks export with SC-08 S14 error if any mutation or hash mismatch is detected.
 * - V1 (정직한 판정): Optional `TrajectoryEvidence` + `PlatformTag` check follows H2 rules
 *   (`match` / `mismatch` / `not_comparable`); never extrapolates beyond recorded bounds.
 * - V5 (깨끗한 출처): Every capture preset and capture configuration carries explicit V5
 *   provenance (`default` vs `declared`).
 * - G4: Right-handed +Z up SI coordinates (metres, radians, seconds).
 */

export { CAMERA_COORDINATE_FRAME, CAMERA_V4_HONESTY_NOTICE };

/** Schema version for serialized frame capture manifests and export metadata. */
export const FRAME_CAPTURE_SCHEMA_VERSION = 1 as const;

/** Canonical SC-08 V4 notice shown when trajectory integrity holds. */
export const FRAME_CAPTURE_V4_NOTICE =
  "궤적 해시 같음 · 편집은 길이·카메라·자막만 바꿉니다" as const;

/** Canonical SC-08 S14 blocking error message when trajectory hashes diverge. */
export const FRAME_CAPTURE_HASH_MISMATCH_MESSAGE =
  "내보내기를 막았습니다: 편집 전후 궤적 해시가 다릅니다" as const;

/** Canonical SC-08 S14 reassurance copy accompanying a blocked export. */
export const FRAME_CAPTURE_HASH_MISMATCH_DETAIL =
  "설계와 기록은 그대로입니다. 영상은 만들어지지 않았습니다" as const;

/** Canonical SC-08 S13 progress status string while capture is running. */
export const FRAME_CAPTURE_PROGRESS_NOTICE = "진행 중 · 아직 영상이 아닙니다" as const;

/** Default fixed-timestep capture frame rate [Hz]. */
export const DEFAULT_CAPTURE_FPS = 30;

/** Supported upper bound on capture frame rate [Hz] to guard against runaway frame counts. */
export const MAX_CAPTURE_FPS = 240;

/** Default capture width [px] matching legacy `tools/film/record.py` 720p target. */
export const DEFAULT_CAPTURE_WIDTH = 1280;

/** Default capture height [px] matching legacy `tools/film/record.py` 720p target. */
export const DEFAULT_CAPTURE_HEIGHT = 720;

/** Minimum allowed capture dimension [px] (even for YUV420 chroma subsampling). */
export const MIN_CAPTURE_DIMENSION = 16;

/** Maximum allowed capture dimension [px] (4K UHD ceiling). */
export const MAX_CAPTURE_DIMENSION = 3840;

/** Default dark Kinetra Studio background color (RGBA 0..255). */
export const DEFAULT_CAPTURE_BACKGROUND_RGBA: readonly [number, number, number, number] =
  Object.freeze([15, 19, 26, 255]);

/** Supported trajectory sampling modes between recorded simulation frames. */
export const CAPTURE_INTERPOLATION_MODES = [
  "previous_hold",
  "nearest",
  "linear_slerp",
] as const;

export type CaptureInterpolationMode = (typeof CAPTURE_INTERPOLATION_MODES)[number];

/** Supported replay video export container formats. */
export const CAPTURE_VIDEO_CONTAINERS = [
  "y4m",
  "mp4",
  "webm",
  "raw_rgba",
] as const;

export type CaptureVideoContainer = (typeof CAPTURE_VIDEO_CONTAINERS)[number];

/** Supported replay video codec identifiers. */
export const CAPTURE_VIDEO_CODECS = [
  "raw_i420",
  "raw_rgba",
  "h264",
  "vp9",
  "av1",
] as const;

export type CaptureVideoCodec = (typeof CAPTURE_VIDEO_CODECS)[number];

/** Standard resolution presets with V5 `default` provenance. */
export interface CaptureResolutionPreset {
  readonly id: string;
  readonly label: string;
  readonly width: number;
  readonly height: number;
  readonly provenance: CameraProvenance;
}

const DEFAULT_CAPTURE_PROVENANCE_REF =
  "Kinetra Studio H-01b deterministic frame capture defaults (SC-08, legacy tools/film/record.py)";

function makeDefaultCaptureProvenance(locator: string): CameraProvenance {
  return Object.freeze({
    badge: "default" as const,
    source: Object.freeze({
      ref: DEFAULT_CAPTURE_PROVENANCE_REF,
      locator,
      url: null,
      license: null,
      declared_by: null,
      declared_at: null,
    }),
  });
}

export const CAPTURE_RESOLUTION_PRESETS: Readonly<Record<string, CaptureResolutionPreset>> =
  Object.freeze({
    hd720: Object.freeze({
      id: "hd720",
      label: "1280×720 (16:9 HD)",
      width: 1280,
      height: 720,
      provenance: makeDefaultCaptureProvenance("resolution:hd720"),
    }),
    fhd1080: Object.freeze({
      id: "fhd1080",
      label: "1920×1080 (16:9 FHD)",
      width: 1920,
      height: 1080,
      provenance: makeDefaultCaptureProvenance("resolution:fhd1080"),
    }),
    preview320: Object.freeze({
      id: "preview320",
      label: "320×180 (16:9 Preview)",
      width: 320,
      height: 180,
      provenance: makeDefaultCaptureProvenance("resolution:preview320"),
    }),
    square720: Object.freeze({
      id: "square720",
      label: "720×720 (1:1)",
      width: 720,
      height: 720,
      provenance: makeDefaultCaptureProvenance("resolution:square720"),
    }),
  });

/** Structured error codes emitted by `FrameCapture`. */
export type FrameCaptureErrorCode =
  | "EMPTY_TRAJECTORY"
  | "INVALID_TRAJECTORY"
  | "INVALID_CONFIG"
  | "TRAJECTORY_HASH_MISMATCH"
  | "PLATFORM_TAG_MISMATCH"
  | "RENDERER_BUFFER_INVALID"
  | "EXPORT_FAILED"
  | "CAPTURE_CANCELLED";

/** Typed error thrown when capture invariants or V4 checks fail. */
export class FrameCaptureError extends Error {
  readonly code: FrameCaptureErrorCode;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: FrameCaptureErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = "FrameCaptureError";
    this.code = code;
    this.details = details;
  }
}

/** User-supplied capture configuration. Omitted fields fall back to H-01b defaults. */
export interface CaptureConfigInput {
  readonly fps?: number;
  readonly width?: number;
  readonly height?: number;
  /** Optional start simulation time [s] (defaults to first trajectory frame's `sim_time_s`). */
  readonly startTimeS?: number;
  /** Optional end simulation time [s] (defaults to last trajectory frame's `sim_time_s`). */
  readonly endTimeS?: number;
  readonly interpolation?: CaptureInterpolationMode;
  readonly backgroundRgba?: readonly [number, number, number, number];
  readonly showGroundGrid?: boolean;
  readonly showWorldAxes?: boolean;
  readonly showEventMarkers?: boolean;
  readonly provenance?: CameraProvenance;
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
}

/** Validated, frozen capture configuration attached to capture results and manifests. */
export interface ResolvedCaptureConfig {
  readonly fps: number;
  readonly timestepS: number;
  readonly width: number;
  readonly height: number;
  readonly startTimeS: number;
  readonly endTimeS: number;
  readonly interpolation: CaptureInterpolationMode;
  readonly backgroundRgba: readonly [number, number, number, number];
  readonly showGroundGrid: boolean;
  readonly showWorldAxes: boolean;
  readonly showEventMarkers: boolean;
  readonly provenance: CameraProvenance;
}

/** Minimal cancellation token interface compatible with `AbortSignal`. */
export interface CaptureAbortSignal {
  readonly aborted: boolean;
}

/** Progress report delivered during fixed-timestep extraction (SC-08 S13). */
export interface CaptureProgress {
  readonly capturedFrames: number;
  readonly totalFrames: number;
  readonly currentSimTimeS: number;
  readonly fraction: number;
  readonly label: string;
  readonly notice: typeof FRAME_CAPTURE_PROGRESS_NOTICE;
}

/** Input passed to a deterministic frame renderer (default software rasterizer or custom backend). */
export interface FrameRenderInput {
  readonly frameIndex: number;
  readonly simTimeS: number;
  readonly sampledFrame: Frame;
  readonly camera: EvaluatedCameraView;
  readonly viewport: ViewportSize;
  readonly config: ResolvedCaptureConfig;
  readonly bodyBounds?: Readonly<Record<string, Aabb3>>;
}

/** Custom deterministic frame renderer callback returning `width * height * 4` RGBA bytes. */
export type FrameRenderer = (input: FrameRenderInput) => Uint8Array;

/** Options for a single fixed-timestep capture pass. */
export interface CaptureSequenceOptions {
  readonly config?: CaptureConfigInput;
  readonly bodyBounds?: Readonly<Record<string, Aabb3>>;
  readonly renderer?: FrameRenderer;
  /** Optional authoritative trajectory evidence from `RunEnded` for V4/H2 verification. */
  readonly expectedEvidence?: TrajectoryEvidence | null;
  /** Platform tag of the current replay session (required to compare against `expectedEvidence`). */
  readonly currentPlatform?: PlatformTag | null;
  readonly onProgress?: (progress: CaptureProgress) => void;
  readonly signal?: CaptureAbortSignal;
}

/** One deterministically captured frame along with its camera state and cryptographic hashes. */
export interface CapturedFrameRecord {
  readonly frameIndex: number;
  readonly simTimeS: number;
  readonly sourceTick: number;
  readonly sourceSimTimeS: number;
  readonly interpolated: boolean;
  readonly camera: EvaluatedCameraView;
  readonly cameraViewMatrix: Mat4;
  readonly cameraProjectionMatrix: Mat4;
  readonly bodyCount: number;
  readonly eventCount: number;
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8Array;
  readonly pixelHash: Sha256Digest;
  readonly metadataHash: Sha256Digest;
  readonly frameHash: Sha256Digest;
}

/** V4 trajectory integrity audit result attached to every capture and export. */
export interface TrajectoryIntegrityReport {
  readonly valid: boolean;
  readonly beforeHash: Sha256Digest;
  readonly afterHash: Sha256Digest;
  readonly expectedEvidenceHash: string | null;
  readonly evidenceComparison: TrajectoryComparison | null;
  readonly frameCount: number;
  readonly notice: string;
  readonly detail: string | null;
  readonly errorCode: "TRAJECTORY_HASH_MISMATCH" | "PLATFORM_TAG_MISMATCH" | null;
}

/** Complete output of a deterministic fixed-timestep capture run. */
export interface CaptureSequenceResult {
  readonly schemaVersion: typeof FRAME_CAPTURE_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly runId: string;
  readonly config: ResolvedCaptureConfig;
  readonly frames: readonly CapturedFrameRecord[];
  readonly frameCount: number;
  readonly durationS: number;
  readonly sequenceHash: Sha256Digest;
  readonly trajectoryIntegrity: TrajectoryIntegrityReport;
  readonly cancelled: boolean;
}

/** Comparison report proving whether two captures produced bit-identical frames. */
export interface CaptureDeterminismComparison {
  readonly identical: boolean;
  readonly sequenceHashMatch: boolean;
  readonly trajectoryHashMatch: boolean;
  readonly frameCountA: number;
  readonly frameCountB: number;
  readonly mismatchedFrameIndices: readonly number[];
  readonly firstMismatchReason: string | null;
}

/** Options for exporting a captured sequence to a replay video artifact. */
export interface ReplayVideoExportOptions {
  readonly container?: CaptureVideoContainer;
  readonly codec?: CaptureVideoCodec;
  readonly outputFilename?: string;
  /** Optional constant rate factor for FFmpeg `mp4`/`webm` encoding (default 18). */
  readonly crf?: number;
  /** Optional custom encoder backend that consumes the captured RGBA frames and emits encoded bytes. */
  readonly encoder?: ReplayVideoEncoderBackend;
  /**
   * Optional original trajectory array to re-hash immediately prior to export.
   * When provided, any post-capture mutation immediately blocks export (SC-08 S14).
   */
  readonly verifyTrajectory?: readonly Frame[];
  /** Optional provenance override for the export manifest. */
  readonly provenance?: CameraProvenance;
}

/** Pluggable deterministic video encoder backend (e.g., WebCodecs, FFmpeg WASM, native muxer). */
export interface ReplayVideoEncoderBackend {
  readonly container: CaptureVideoContainer;
  readonly codec: CaptureVideoCodec;
  encode(sequence: CaptureSequenceResult): Uint8Array;
}

/** Portable JSON manifest emitted alongside every replay video export. */
export interface ReplayVideoManifest {
  readonly schemaVersion: typeof FRAME_CAPTURE_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly runId: string;
  readonly outputFilename: string;
  readonly container: CaptureVideoContainer;
  readonly codec: CaptureVideoCodec;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly timestepS: number;
  readonly frameCount: number;
  readonly durationS: number;
  readonly trajectoryHash: Sha256Digest;
  readonly trajectoryIntegrityNotice: string;
  readonly sequenceHash: Sha256Digest;
  readonly videoHash: Sha256Digest | null;
  readonly frameHashes: readonly Sha256Digest[];
  readonly ffmpegArgs: readonly string[];
  readonly provenance: CameraProvenance;
}

/** Result of exporting a captured frame sequence as a deterministic replay video. */
export interface ReplayVideoExportResult {
  readonly outputFilename: string;
  readonly container: CaptureVideoContainer;
  readonly codec: CaptureVideoCodec;
  readonly mimeType: string;
  /** Encoded binary video payload (`y4m`, `raw_rgba`, or custom encoder output; `null` when only FFmpeg command plan is requested without an encoder). */
  readonly videoBytes: Uint8Array | null;
  readonly byteLength: number;
  readonly videoHash: Sha256Digest | null;
  /** Deterministic bit-exact FFmpeg CLI arguments for transcoding Y4M/RGBA frames into MP4/WebM. */
  readonly ffmpegArgs: readonly string[];
  readonly manifest: ReplayVideoManifest;
  readonly manifestHash: Sha256Digest;
  readonly trajectoryIntegrity: TrajectoryIntegrityReport;
}

// ---------------------------------------------------------------------------
// Pure FIPS 180-4 SHA-256 over arbitrary Uint8Array binary payloads
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr32(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** Deterministic SHA-256 digest of a raw byte buffer (`sha256:<64-hex>`). */
export function sha256BinaryDigest(data: Uint8Array): Sha256Digest {
  const bitLen = data.byteLength * 8;
  const paddedLen = ((data.byteLength + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(paddedLen);
  padded.set(data);
  padded[data.byteLength] = 0x80;

  const view = new DataView(padded.buffer);
  view.setUint32(paddedLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(paddedLen - 4, bitLen >>> 0, false);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = rotr32(w15, 7) ^ rotr32(w15, 18) ^ (w15 >>> 3);
      const s1 = rotr32(w2, 17) ^ rotr32(w2, 19) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }

    let a = h[0]!;
    let b = h[1]!;
    let c = h[2]!;
    let d = h[3]!;
    let e = h[4]!;
    let f = h[5]!;
    let g = h[6]!;
    let hh = h[7]!;

    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr32(e, 6) ^ rotr32(e, 11) ^ rotr32(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr32(a, 2) ^ rotr32(a, 13) ^ rotr32(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }

    h[0] = (h[0]! + a) >>> 0;
    h[1] = (h[1]! + b) >>> 0;
    h[2] = (h[2]! + c) >>> 0;
    h[3] = (h[3]! + d) >>> 0;
    h[4] = (h[4]! + e) >>> 0;
    h[5] = (h[5]! + f) >>> 0;
    h[6] = (h[6]! + g) >>> 0;
    h[7] = (h[7]! + hh) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < 8; i += 1) {
    hex += h[i]!.toString(16).padStart(8, "0");
  }
  return `sha256:${hex}`;
}

// ---------------------------------------------------------------------------
// Canonical numeric helpers & validation
// ---------------------------------------------------------------------------

const TIME_QUANTUM = 1e9;

/** Canonicalize a timestamp [s] to nanosecond precision and eliminate `-0`. */
export function canonicalizeSimTimeS(simTimeS: number): number {
  const rounded = Math.round(simTimeS * TIME_QUANTUM) / TIME_QUANTUM;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function canonicalizeNumber(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const rounded = Math.round(value * 1e9) / 1e9;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function validateTrajectory(trajectory: readonly Frame[]): void {
  if (!Array.isArray(trajectory) || trajectory.length === 0) {
    throw new FrameCaptureError(
      "EMPTY_TRAJECTORY",
      "FrameCapture requires at least one recorded simulation frame.",
    );
  }
  let prevTime = -Infinity;
  let prevTick = -Infinity;
  for (let i = 0; i < trajectory.length; i += 1) {
    const frame = trajectory[i]!;
    if (!Number.isFinite(frame.sim_time_s) || frame.sim_time_s < 0) {
      throw new FrameCaptureError(
        "INVALID_TRAJECTORY",
        `Frame at index ${i} has invalid sim_time_s: ${String(frame.sim_time_s)}`,
      );
    }
    if (!Number.isInteger(frame.tick) || frame.tick < 0) {
      throw new FrameCaptureError(
        "INVALID_TRAJECTORY",
        `Frame at index ${i} has invalid tick: ${String(frame.tick)}`,
      );
    }
    if (frame.sim_time_s < prevTime) {
      throw new FrameCaptureError(
        "INVALID_TRAJECTORY",
        `Trajectory frames must be sorted in non-decreasing sim_time_s order (index ${i}: ${frame.sim_time_s} < ${prevTime}).`,
      );
    }
    if (frame.tick < prevTick) {
      throw new FrameCaptureError(
        "INVALID_TRAJECTORY",
        `Trajectory frames must be sorted in non-decreasing tick order (index ${i}: ${frame.tick} < ${prevTick}).`,
      );
    }
    prevTime = frame.sim_time_s;
    prevTick = frame.tick;
  }
}

/**
 * Resolve and validate fixed-timestep capture configuration against a recorded trajectory.
 *
 * Enforces even pixel dimensions (required for YUV420p video encoding) and finite positive FPS.
 */
export function resolveCaptureConfig(
  trajectory: readonly Frame[],
  input: CaptureConfigInput = {},
): ResolvedCaptureConfig {
  validateTrajectory(trajectory);

  const firstTime = trajectory[0]!.sim_time_s;
  const lastTime = trajectory[trajectory.length - 1]!.sim_time_s;

  const fps = input.fps ?? DEFAULT_CAPTURE_FPS;
  if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_CAPTURE_FPS) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Capture fps must be in (0, ${MAX_CAPTURE_FPS}], got ${String(fps)}.`,
    );
  }

  const width = input.width ?? DEFAULT_CAPTURE_WIDTH;
  const height = input.height ?? DEFAULT_CAPTURE_HEIGHT;
  if (
    !Number.isInteger(width) ||
    !Number.isInteger(height) ||
    width < MIN_CAPTURE_DIMENSION ||
    height < MIN_CAPTURE_DIMENSION ||
    width > MAX_CAPTURE_DIMENSION ||
    height > MAX_CAPTURE_DIMENSION
  ) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Capture dimensions must be integers in [${MIN_CAPTURE_DIMENSION}, ${MAX_CAPTURE_DIMENSION}], got ${width}×${height}.`,
    );
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Capture width and height must be even for YUV420 replay video encoding, got ${width}×${height}.`,
    );
  }

  const startTimeS = canonicalizeSimTimeS(input.startTimeS ?? firstTime);
  const endTimeS = canonicalizeSimTimeS(input.endTimeS ?? lastTime);
  if (!Number.isFinite(startTimeS) || !Number.isFinite(endTimeS) || startTimeS < 0) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Invalid capture time range [${String(startTimeS)}, ${String(endTimeS)}].`,
    );
  }
  if (endTimeS < startTimeS) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Capture endTimeS (${endTimeS} s) must be >= startTimeS (${startTimeS} s).`,
    );
  }

  const interpolation = input.interpolation ?? "previous_hold";
  if (!CAPTURE_INTERPOLATION_MODES.includes(interpolation)) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Unsupported interpolation mode: ${String(interpolation)}.`,
    );
  }

  const bg = input.backgroundRgba ?? DEFAULT_CAPTURE_BACKGROUND_RGBA;
  if (
    bg.length !== 4 ||
    bg.some((c) => !Number.isInteger(c) || c < 0 || c > 255)
  ) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `backgroundRgba must be 4 integers in [0, 255].`,
    );
  }

  const isCustomConfig =
    input.fps !== undefined ||
    input.width !== undefined ||
    input.height !== undefined ||
    input.startTimeS !== undefined ||
    input.endTimeS !== undefined ||
    input.interpolation !== undefined ||
    input.backgroundRgba !== undefined;

  const provenance =
    input.provenance ??
    (isCustomConfig
      ? createDeclaredCameraProvenance({
          ref: `사용자 선언 프레임 캡처 설정 (${width}×${height} @ ${fps} fps)`,
          declaredBy: input.declaredBy ?? "studio-user",
          declaredAt: input.declaredAt ?? null,
          locator: "frame-capture:config",
        })
      : makeDefaultCaptureProvenance("frame-capture:default-config"));

  return Object.freeze({
    fps,
    timestepS: canonicalizeSimTimeS(1 / fps),
    width,
    height,
    startTimeS,
    endTimeS,
    interpolation,
    backgroundRgba: Object.freeze([bg[0]!, bg[1]!, bg[2]!, bg[3]!] as const),
    showGroundGrid: input.showGroundGrid ?? true,
    showWorldAxes: input.showWorldAxes ?? true,
    showEventMarkers: input.showEventMarkers ?? true,
    provenance,
  });
}

/**
 * Compute the exact fixed-timestep capture schedule `[t_0, t_1, ..., t_{N-1}]`
 * strictly from integer indices (`startTimeS + i / fps`) so floating-point
 * cumulative drift (`t += dt`) never occurs.
 */
export function computeFixedTimestepSchedule(
  startTimeS: number,
  endTimeS: number,
  fps: number,
): readonly number[] {
  if (!Number.isFinite(fps) || fps <= 0 || fps > MAX_CAPTURE_FPS) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `fps must be in (0, ${MAX_CAPTURE_FPS}], got ${String(fps)}.`,
    );
  }
  if (!Number.isFinite(startTimeS) || !Number.isFinite(endTimeS) || endTimeS < startTimeS) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `Invalid schedule range [${String(startTimeS)}, ${String(endTimeS)}].`,
    );
  }

  const spanS = endTimeS - startTimeS;
  const frameCount = Math.floor(spanS * fps + 1e-9) + 1;
  const schedule: number[] = new Array(frameCount);
  for (let i = 0; i < frameCount; i += 1) {
    schedule[i] = canonicalizeSimTimeS(startTimeS + i / fps);
  }
  return schedule;
}

// ---------------------------------------------------------------------------
// Read-only trajectory sampling (never mutates input frames, never extrapolates)
// ---------------------------------------------------------------------------

function slerpQuat(a: Quaternion, b: Quaternion, alpha: number): Quaternion {
  const qa = normalizeQuat(a);
  let qb = normalizeQuat(b);

  let dot = qa.x * qb.x + qa.y * qb.y + qa.z * qb.z + qa.w * qb.w;
  if (dot < 0) {
    dot = -dot;
    qb = { x: -qb.x, y: -qb.y, z: -qb.z, w: -qb.w };
  }

  if (dot > 0.999995) {
    return normalizeQuat({
      x: qa.x + (qb.x - qa.x) * alpha,
      y: qa.y + (qb.y - qa.y) * alpha,
      z: qa.z + (qb.z - qa.z) * alpha,
      w: qa.w + (qb.w - qa.w) * alpha,
    });
  }

  const theta0 = Math.acos(clamp(dot, -1, 1));
  const sinTheta0 = Math.sin(theta0);
  const theta = theta0 * alpha;
  const s0 = Math.sin(theta0 - theta) / sinTheta0;
  const s1 = Math.sin(theta) / sinTheta0;

  return normalizeQuat({
    x: s0 * qa.x + s1 * qb.x,
    y: s0 * qa.y + s1 * qb.y,
    z: s0 * qa.z + s1 * qb.z,
    w: s0 * qa.w + s1 * qb.w,
  });
}

function cloneBodyPose(pose: BodyPose): BodyPose {
  return {
    body: pose.body,
    position: {
      x: pose.position.x,
      y: pose.position.y,
      z: pose.position.z,
    },
    orientation: {
      x: pose.orientation.x,
      y: pose.orientation.y,
      z: pose.orientation.z,
      w: pose.orientation.w,
    },
  };
}

function cloneFrameReadOnly(frame: Frame): Frame {
  return {
    type: "frame",
    run_id: frame.run_id,
    tick: frame.tick,
    sim_time_s: frame.sim_time_s,
    poses: frame.poses.map(cloneBodyPose),
    events: frame.events ? [...frame.events] : [],
  };
}

/** Result of sampling a recorded trajectory at a fixed-timestep query time. */
export interface SampledTrajectoryFrame {
  readonly frame: Frame;
  readonly sourceTick: number;
  readonly sourceSimTimeS: number;
  readonly interpolated: boolean;
}

/**
 * Sample a recorded trajectory at `simTimeS` without ever mutating `trajectory`
 * and without ever extrapolating past `[trajectory[0].sim_time_s, trajectory[last].sim_time_s]`.
 */
export function sampleTrajectoryAtTime(
  trajectory: readonly Frame[],
  simTimeS: number,
  mode: CaptureInterpolationMode = "previous_hold",
): SampledTrajectoryFrame {
  validateTrajectory(trajectory);

  const first = trajectory[0]!;
  const last = trajectory[trajectory.length - 1]!;

  if (simTimeS <= first.sim_time_s || trajectory.length === 1) {
    return {
      frame: cloneFrameReadOnly(first),
      sourceTick: first.tick,
      sourceSimTimeS: first.sim_time_s,
      interpolated: false,
    };
  }
  if (simTimeS >= last.sim_time_s) {
    return {
      frame: cloneFrameReadOnly(last),
      sourceTick: last.tick,
      sourceSimTimeS: last.sim_time_s,
      interpolated: false,
    };
  }

  // Binary search for largest index `lo` with `trajectory[lo].sim_time_s <= simTimeS`.
  let lo = 0;
  let hi = trajectory.length - 1;
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1;
    if (trajectory[mid]!.sim_time_s <= simTimeS) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const prev = trajectory[lo]!;
  const next = trajectory[hi]!;

  if (Math.abs(simTimeS - prev.sim_time_s) <= 1e-12) {
    return {
      frame: cloneFrameReadOnly(prev),
      sourceTick: prev.tick,
      sourceSimTimeS: prev.sim_time_s,
      interpolated: false,
    };
  }
  if (Math.abs(simTimeS - next.sim_time_s) <= 1e-12) {
    return {
      frame: cloneFrameReadOnly(next),
      sourceTick: next.tick,
      sourceSimTimeS: next.sim_time_s,
      interpolated: false,
    };
  }

  if (mode === "previous_hold") {
    return {
      frame: cloneFrameReadOnly(prev),
      sourceTick: prev.tick,
      sourceSimTimeS: prev.sim_time_s,
      interpolated: false,
    };
  }

  if (mode === "nearest") {
    const distPrev = Math.abs(simTimeS - prev.sim_time_s);
    const distNext = Math.abs(next.sim_time_s - simTimeS);
    const chosen = distPrev <= distNext ? prev : next;
    return {
      frame: cloneFrameReadOnly(chosen),
      sourceTick: chosen.tick,
      sourceSimTimeS: chosen.sim_time_s,
      interpolated: false,
    };
  }

  // `linear_slerp`: blend body poses between `prev` and `next` while retaining `prev` events.
  const span = next.sim_time_s - prev.sim_time_s;
  const alpha = span > 1e-12 ? clamp((simTimeS - prev.sim_time_s) / span, 0, 1) : 0;

  const nextByBody = new Map<string, BodyPose>();
  for (const pose of next.poses) {
    nextByBody.set(pose.body, pose);
  }

  const blendedPoses: BodyPose[] = prev.poses.map((p0) => {
    const p1 = nextByBody.get(p0.body);
    if (!p1) return cloneBodyPose(p0);
    return {
      body: p0.body,
      position: {
        x: p0.position.x + (p1.position.x - p0.position.x) * alpha,
        y: p0.position.y + (p1.position.y - p0.position.y) * alpha,
        z: p0.position.z + (p1.position.z - p0.position.z) * alpha,
      },
      orientation: slerpQuat(p0.orientation, p1.orientation, alpha),
    };
  });

  return {
    frame: {
      type: "frame",
      run_id: prev.run_id,
      tick: prev.tick,
      sim_time_s: canonicalizeSimTimeS(simTimeS),
      poses: blendedPoses,
      events: prev.events ? [...prev.events] : [],
    },
    sourceTick: prev.tick,
    sourceSimTimeS: prev.sim_time_s,
    interpolated: true,
  };
}

// ---------------------------------------------------------------------------
// V4 & H2 trajectory integrity helpers
// ---------------------------------------------------------------------------

/** Compare two `PlatformTag` values canonically (H2 rule: tags must be equal to compare hashes). */
export function platformTagsEqual(a: PlatformTag, b: PlatformTag): boolean {
  return hashJson(a) === hashJson(b);
}

/** Compare a local hash + platform against an authoritative `TrajectoryEvidence` record (H2). */
export function compareTrajectoryEvidence(
  expected: TrajectoryEvidence,
  actualHash: string,
  actualPlatform: PlatformTag | null | undefined,
): TrajectoryComparison {
  if (!actualPlatform) {
    return "not_comparable";
  }
  if (!platformTagsEqual(expected.platform, actualPlatform)) {
    return "not_comparable";
  }
  return expected.hash === actualHash ? "match" : "mismatch";
}

/**
 * Audit V4 trajectory integrity between a pre-capture hash and the trajectory after
 * camera evaluation / frame extraction, plus optional `TrajectoryEvidence` verification.
 */
export function auditTrajectoryIntegrity(
  beforeHash: Sha256Digest,
  trajectoryAfter: readonly Frame[],
  options: {
    readonly expectedEvidence?: TrajectoryEvidence | null;
    readonly currentPlatform?: PlatformTag | null;
  } = {},
): TrajectoryIntegrityReport {
  const afterHash = computeTrajectoryHash(trajectoryAfter);
  const unchanged = beforeHash === afterHash;

  if (!unchanged) {
    return {
      valid: false,
      beforeHash,
      afterHash,
      expectedEvidenceHash: options.expectedEvidence?.hash ?? null,
      evidenceComparison: null,
      frameCount: trajectoryAfter.length,
      notice: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
      detail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
      errorCode: "TRAJECTORY_HASH_MISMATCH",
    };
  }

  let evidenceComparison: TrajectoryComparison | null = null;
  if (options.expectedEvidence) {
    evidenceComparison = compareTrajectoryEvidence(
      options.expectedEvidence,
      afterHash,
      options.currentPlatform,
    );
    if (evidenceComparison === "mismatch") {
      return {
        valid: false,
        beforeHash,
        afterHash,
        expectedEvidenceHash: options.expectedEvidence.hash,
        evidenceComparison,
        frameCount: trajectoryAfter.length,
        notice: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
        detail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
        errorCode: "TRAJECTORY_HASH_MISMATCH",
      };
    }
  }

  return {
    valid: true,
    beforeHash,
    afterHash,
    expectedEvidenceHash: options.expectedEvidence?.hash ?? null,
    evidenceComparison,
    frameCount: trajectoryAfter.length,
    notice: FRAME_CAPTURE_V4_NOTICE,
    detail: null,
    errorCode: null,
  };
}

// ---------------------------------------------------------------------------
// Deterministic software RGBA rasterizer (bit-exact across OS / CPU / Node / Browser)
// ---------------------------------------------------------------------------

function setPixelRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= width || iy < 0 || iy >= height) return;
  const idx = (iy * width + ix) * 4;
  if (a >= 255) {
    buf[idx] = r;
    buf[idx + 1] = g;
    buf[idx + 2] = b;
    buf[idx + 3] = 255;
    return;
  }
  const invA = 255 - a;
  buf[idx] = (r * a + buf[idx]! * invA + 127) >> 8;
  buf[idx + 1] = (g * a + buf[idx + 1]! * invA + 127) >> 8;
  buf[idx + 2] = (b * a + buf[idx + 2]! * invA + 127) >> 8;
  buf[idx + 3] = 255;
}

/** Integer Bresenham line rasterizer — strictly deterministic, zero subpixel driver variance. */
function drawLineRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  if (!Number.isFinite(x0) || !Number.isFinite(y0) || !Number.isFinite(x1) || !Number.isFinite(y1)) {
    return;
  }
  // Reject wildly off-screen projected lines to keep bounded work per segment.
  const margin = Math.max(width, height) * 4;
  if (
    (x0 < -margin && x1 < -margin) ||
    (x0 > width + margin && x1 > width + margin) ||
    (y0 < -margin && y1 < -margin) ||
    (y0 > height + margin && y1 > height + margin)
  ) {
    return;
  }

  let ix0 = clamp(Math.round(x0), -width * 2, width * 3);
  let iy0 = clamp(Math.round(y0), -height * 2, height * 3);
  const ix1 = clamp(Math.round(x1), -width * 2, width * 3);
  const iy1 = clamp(Math.round(y1), -height * 2, height * 3);

  const dx = Math.abs(ix1 - ix0);
  const dy = Math.abs(iy1 - iy0);
  const sx = ix0 < ix1 ? 1 : -1;
  const sy = iy0 < iy1 ? 1 : -1;
  let err = dx - dy;

  const maxSteps = dx + dy + 1;
  for (let step = 0; step < maxSteps; step += 1) {
    setPixelRgba(buf, width, height, ix0, iy0, r, g, b, a);
    if (ix0 === ix1 && iy0 === iy1) break;
    const e2 = err * 2;
    if (e2 > -dy) {
      err -= dy;
      ix0 += sx;
    }
    if (e2 < dx) {
      err += dx;
      iy0 += sy;
    }
  }
}

function drawFilledRectRgba(
  buf: Uint8Array,
  width: number,
  height: number,
  cx: number,
  cy: number,
  halfSize: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  const minX = Math.max(0, Math.round(cx - halfSize));
  const maxX = Math.min(width - 1, Math.round(cx + halfSize));
  const minY = Math.max(0, Math.round(cy - halfSize));
  const maxY = Math.min(height - 1, Math.round(cy + halfSize));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      setPixelRgba(buf, width, height, x, y, r, g, b, a);
    }
  }
}

/** Deterministic body tint derived from FNV-1a hash of the body's stable ID (neutral palette, avoiding traffic-light semantics). */
function deterministicBodyColor(bodyId: string): readonly [number, number, number] {
  let hash = 2166136261;
  for (let i = 0; i < bodyId.length; i += 1) {
    hash ^= bodyId.charCodeAt(i);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  const palette: readonly (readonly [number, number, number])[] = [
    [138, 180, 248],
    [125, 211, 252],
    [165, 180, 252],
    [196, 181, 253],
    [148, 163, 184],
    [203, 213, 225],
    [103, 232, 249],
    [147, 197, 253],
  ];
  return palette[hash % palette.length]!;
}

const BOX_EDGES: readonly (readonly [number, number])[] = Object.freeze([
  [0, 1],
  [1, 3],
  [3, 2],
  [2, 0],
  [4, 5],
  [5, 7],
  [7, 6],
  [6, 4],
  [0, 4],
  [1, 5],
  [2, 6],
  [3, 7],
]);

function drawWorldSegment(
  buf: Uint8Array,
  camera: CameraState,
  viewport: ViewportSize,
  a: Vec3,
  b: Vec3,
  r: number,
  g: number,
  bl: number,
  alpha: number,
): void {
  const pa = projectWorldToScreen(a, camera, viewport);
  const pb = projectWorldToScreen(b, camera, viewport);
  if (!pa.visible || !pb.visible) return;
  drawLineRgba(buf, viewport.width, viewport.height, pa.x, pa.y, pb.x, pb.y, r, g, bl, alpha);
}

/**
 * Pure TypeScript deterministic RGBA software renderer for recorded simulation frames.
 *
 * Projects the z = 0 ground grid, right-handed +Z up axes, sorted rigid bodies (with
 * orientation boxes and local axes), and recorded event indicators into a `Uint8Array`
 * of `width * height * 4` RGBA bytes. Output is bit-identical across runs and platforms.
 */
export function renderDeterministicFrameRgba(input: FrameRenderInput): Uint8Array {
  const { sampledFrame, camera, viewport, config, bodyBounds } = input;
  const { width, height } = viewport;
  const buf = new Uint8Array(width * height * 4);
  const [bgR, bgG, bgB, bgA] = config.backgroundRgba;

  // 1. Clear background deterministically.
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = bgR;
    buf[i + 1] = bgG;
    buf[i + 2] = bgB;
    buf[i + 3] = bgA;
  }

  const camState = camera.state;

  // 2. Ground grid on z = 0 centered around camera target's integer metre anchor.
  if (config.showGroundGrid) {
    const anchorX = Math.round(camState.target.x);
    const anchorY = Math.round(camState.target.y);
    const halfSpan = 5;
    for (let i = -halfSpan; i <= halfSpan; i += 1) {
      const gx = anchorX + i;
      const gy = anchorY + i;
      const isMajor = i === 0;
      const shade = isMajor ? 58 : 38;
      drawWorldSegment(
        buf,
        camState,
        viewport,
        { x: gx, y: anchorY - halfSpan, z: 0 },
        { x: gx, y: anchorY + halfSpan, z: 0 },
        shade,
        shade + 6,
        shade + 14,
        255,
      );
      drawWorldSegment(
        buf,
        camState,
        viewport,
        { x: anchorX - halfSpan, y: gy, z: 0 },
        { x: anchorX + halfSpan, y: gy, z: 0 },
        shade,
        shade + 6,
        shade + 14,
        255,
      );
    }
  }

  // 3. Right-handed +Z up world origin triad.
  if (config.showWorldAxes) {
    const origin: Vec3 = { x: 0, y: 0, z: 0 };
    drawWorldSegment(buf, camState, viewport, origin, { x: 1, y: 0, z: 0 }, 212, 92, 92, 255);
    drawWorldSegment(buf, camState, viewport, origin, { x: 0, y: 1, z: 0 }, 96, 186, 132, 255);
    drawWorldSegment(buf, camState, viewport, origin, { x: 0, y: 0, z: 1 }, 96, 152, 226, 255);
  }

  // 4. Sort bodies deterministically (far-to-near by projected ndcZ, tie-broken by body id).
  const projectedBodies = sampledFrame.poses.map((pose) => {
    const center: Vec3 = { x: pose.position.x, y: pose.position.y, z: pose.position.z };
    const projected = projectWorldToScreen(center, camState, viewport);
    return { pose, center, projected };
  });

  projectedBodies.sort((a, b) => {
    const za = Number.isFinite(a.projected.ndcZ) ? a.projected.ndcZ : 2;
    const zb = Number.isFinite(b.projected.ndcZ) ? b.projected.ndcZ : 2;
    if (Math.abs(za - zb) > 1e-9) return zb - za;
    return a.pose.body < b.pose.body ? -1 : a.pose.body > b.pose.body ? 1 : 0;
  });

  for (const { pose, center, projected } of projectedBodies) {
    const [cr, cg, cb] = deterministicBodyColor(pose.body);
    const bounds = bodyBounds?.[pose.body];

    let hx = 0.18;
    let hy = 0.18;
    let hz = 0.18;
    let boxCenter = center;
    if (bounds) {
      const sz = aabbSize(bounds);
      hx = Math.max(sz.x * 0.5, 0.04);
      hy = Math.max(sz.y * 0.5, 0.04);
      hz = Math.max(sz.z * 0.5, 0.04);
      boxCenter = aabbCenter(bounds);
    }

    const corners: Vec3[] = [
      { x: -hx, y: -hy, z: -hz },
      { x: hx, y: -hy, z: -hz },
      { x: -hx, y: hy, z: -hz },
      { x: hx, y: hy, z: -hz },
      { x: -hx, y: -hy, z: hz },
      { x: hx, y: -hy, z: hz },
      { x: -hx, y: hy, z: hz },
      { x: hx, y: hy, z: hz },
    ].map((local) => add3(boxCenter, rotateVec3ByQuat(local, pose.orientation)));

    for (const [i0, i1] of BOX_EDGES) {
      drawWorldSegment(buf, camState, viewport, corners[i0]!, corners[i1]!, cr, cg, cb, 255);
    }

    // Body local forward (+X) heading indicator.
    const fwdTip = add3(center, rotateVec3ByQuat({ x: hx * 1.4, y: 0, z: 0 }, pose.orientation));
    drawWorldSegment(buf, camState, viewport, center, fwdTip, 240, 244, 248, 255);

    if (projected.visible) {
      drawFilledRectRgba(buf, width, height, projected.x, projected.y, 2, cr, cg, cb, 255);
    }
  }

  // 5. Event indicator badge in top-right corner when events occurred on this frame.
  const eventCount = sampledFrame.events?.length ?? 0;
  if (config.showEventMarkers && eventCount > 0) {
    const markerX = Math.max(6, width - 10);
    const markerY = 10;
    drawFilledRectRgba(buf, width, height, markerX, markerY, 3, 217, 179, 98, 255);
  }

  return buf;
}

// ---------------------------------------------------------------------------
// Deterministic YUV4MPEG2 (Y4M, I420) replay video encoder & FFmpeg args
// ---------------------------------------------------------------------------

/**
 * Convert an RGBA frame buffer (`width * height * 4`) to planar YUV420p (`I420`)
 * using exact integer BT.601 studio-swing arithmetic (bit-identical everywhere).
 */
export function rgbaToYuv420p(rgba: Uint8Array, width: number, height: number): Uint8Array {
  const expectedRgba = width * height * 4;
  if (rgba.byteLength !== expectedRgba) {
    throw new FrameCaptureError(
      "RENDERER_BUFFER_INVALID",
      `Expected ${expectedRgba} RGBA bytes for ${width}×${height}, got ${rgba.byteLength}.`,
    );
  }
  if (width % 2 !== 0 || height % 2 !== 0) {
    throw new FrameCaptureError(
      "INVALID_CONFIG",
      `YUV420p requires even dimensions, got ${width}×${height}.`,
    );
  }

  const ySize = width * height;
  const uvWidth = width >> 1;
  const uvHeight = height >> 1;
  const uvSize = uvWidth * uvHeight;
  const out = new Uint8Array(ySize + uvSize * 2);

  const uOffset = ySize;
  const vOffset = ySize + uvSize;

  // Luma plane (Y)
  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const p = (rowOff + x) * 4;
      const r = rgba[p]!;
      const g = rgba[p + 1]!;
      const b = rgba[p + 2]!;
      const luma = 16 + ((66 * r + 129 * g + 25 * b + 128) >> 8);
      out[rowOff + x] = clamp(luma, 16, 235);
    }
  }

  // Chroma planes (Cb/U, Cr/V) averaged over 2×2 pixel blocks
  for (let cy = 0; cy < uvHeight; cy += 1) {
    const y0 = cy * 2;
    const y1 = y0 + 1;
    for (let cx = 0; cx < uvWidth; cx += 1) {
      const x0 = cx * 2;
      const x1 = x0 + 1;
      const p00 = (y0 * width + x0) * 4;
      const p10 = (y0 * width + x1) * 4;
      const p01 = (y1 * width + x0) * 4;
      const p11 = (y1 * width + x1) * 4;

      const r = (rgba[p00]! + rgba[p10]! + rgba[p01]! + rgba[p11]! + 2) >> 2;
      const g = (rgba[p00 + 1]! + rgba[p10 + 1]! + rgba[p01 + 1]! + rgba[p11 + 1]! + 2) >> 2;
      const b = (rgba[p00 + 2]! + rgba[p10 + 2]! + rgba[p01 + 2]! + rgba[p11 + 2]! + 2) >> 2;

      const cb = 128 + ((-38 * r - 74 * g + 112 * b + 128) >> 8);
      const cr = 128 + ((112 * r - 94 * g - 18 * b + 128) >> 8);

      const uvIdx = cy * uvWidth + cx;
      out[uOffset + uvIdx] = clamp(cb, 16, 240);
      out[vOffset + uvIdx] = clamp(cr, 16, 240);
    }
  }

  return out;
}

function fpsToRational(fps: number): readonly [number, number] {
  if (Number.isInteger(fps)) {
    return [fps, 1];
  }
  const ntscDenominator = 1e3 + 1;
  return [Math.round(fps * ntscDenominator), ntscDenominator];
}

/**
 * Encode a captured sequence into a deterministic YUV4MPEG2 (`.y4m`) video byte stream.
 *
 * Y4M is a lossless, timestamp-free, metadata-free raw video stream accepted directly by
 * FFmpeg (`ffmpeg -i replay.y4m ...`) and media players, guaranteeing 100% bit-identical
 * bytes across runs and platforms.
 */
export function encodeY4mVideo(sequence: CaptureSequenceResult): Uint8Array {
  const { width, height, fps } = sequence.config;
  const [fpsNum, fpsDen] = fpsToRational(fps);
  const encoder = new TextEncoder();

  const headerBytes = encoder.encode(
    `YUV4MPEG2 W${width} H${height} F${fpsNum}:${fpsDen} Ip A1:1 C420jpeg\n`,
  );
  const framePrefixBytes = encoder.encode("FRAME\n");
  const yuvFrameBytes = (width * height * 3) >> 1;

  const totalBytes =
    headerBytes.byteLength +
    sequence.frames.length * (framePrefixBytes.byteLength + yuvFrameBytes);
  const out = new Uint8Array(totalBytes);

  let cursor = 0;
  out.set(headerBytes, cursor);
  cursor += headerBytes.byteLength;

  for (const frame of sequence.frames) {
    out.set(framePrefixBytes, cursor);
    cursor += framePrefixBytes.byteLength;
    const yuv = rgbaToYuv420p(frame.rgba, width, height);
    out.set(yuv, cursor);
    cursor += yuv.byteLength;
  }

  return out;
}

/** Concatenate raw RGBA frame bytes in deterministic frame-index order. */
export function encodeRawRgbaSequence(sequence: CaptureSequenceResult): Uint8Array {
  const frameByteLen = sequence.config.width * sequence.config.height * 4;
  const out = new Uint8Array(sequence.frames.length * frameByteLen);
  let cursor = 0;
  for (const frame of sequence.frames) {
    out.set(frame.rgba, cursor);
    cursor += frameByteLen;
  }
  return out;
}

/**
 * Build deterministic, bit-exact FFmpeg CLI arguments for muxing captured frames
 * into MP4 (`h264`) or WebM (`vp9` / `av1`) without non-deterministic container metadata.
 */
export function buildDeterministicFfmpegArgs(options: {
  readonly inputPath?: string;
  readonly outputFilename: string;
  readonly container: CaptureVideoContainer;
  readonly codec: CaptureVideoCodec;
  readonly width: number;
  readonly height: number;
  readonly fps: number;
  readonly crf?: number;
}): readonly string[] {
  const crf = clamp(Math.round(options.crf ?? 18), 0, 51);
  const inputPath = options.inputPath ?? "pipe:0";
  const baseArgs: string[] = [
    "-y",
    "-hide_banner",
    "-loglevel",
    "error",
    "-f",
    "yuv4mpegpipe",
    "-i",
    inputPath,
    "-r",
    String(options.fps),
    "-s",
    `${options.width}x${options.height}`,
    "-pix_fmt",
    "yuv420p",
    "-map_metadata",
    "-1",
    "-fflags",
    "+bitexact",
    "-flags:v",
    "+bitexact",
  ];

  if (options.container === "webm" || options.codec === "vp9") {
    return Object.freeze([
      ...baseArgs,
      "-c:v",
      options.codec === "av1" ? "libaom-av1" : "libvpx-vp9",
      "-b:v",
      "0",
      "-crf",
      String(crf),
      "-threads",
      "1",
      "-an",
      options.outputFilename,
    ]);
  }

  return Object.freeze([
    ...baseArgs,
    "-c:v",
    options.codec === "av1" ? "libsvtav1" : "libx264",
    "-preset",
    "veryslow",
    "-crf",
    String(crf),
    "-x264-params",
    "threads=1:deterministic=1",
    "-movflags",
    "+faststart",
    "-an",
    options.outputFilename,
  ]);
}

function defaultCodecForContainer(container: CaptureVideoContainer): CaptureVideoCodec {
  switch (container) {
    case "y4m":
      return "raw_i420";
    case "raw_rgba":
      return "raw_rgba";
    case "webm":
      return "vp9";
    case "mp4":
      return "h264";
  }
}

function mimeTypeForContainer(container: CaptureVideoContainer): string {
  switch (container) {
    case "y4m":
      return "video/x-yuv4mpeg";
    case "raw_rgba":
      return "application/octet-stream";
    case "webm":
      return "video/webm";
    case "mp4":
      return "video/mp4";
  }
}

// ---------------------------------------------------------------------------
// Frame hashing & sequence comparison
// ---------------------------------------------------------------------------

function buildCanonicalFrameMetadata(
  frameIndex: number,
  simTimeS: number,
  sourceTick: number,
  sourceSimTimeS: number,
  interpolated: boolean,
  camera: EvaluatedCameraView,
  sampledFrame: Frame,
  viewport: ViewportSize,
): Record<string, unknown> {
  const sortedPoses = [...sampledFrame.poses]
    .sort((a, b) => (a.body < b.body ? -1 : a.body > b.body ? 1 : 0))
    .map((p) => ({
      body: p.body,
      position: {
        x: canonicalizeNumber(p.position.x),
        y: canonicalizeNumber(p.position.y),
        z: canonicalizeNumber(p.position.z),
      },
      orientation: {
        x: canonicalizeNumber(p.orientation.x),
        y: canonicalizeNumber(p.orientation.y),
        z: canonicalizeNumber(p.orientation.z),
        w: canonicalizeNumber(p.orientation.w),
      },
    }));

  return {
    frameIndex,
    simTimeS: canonicalizeSimTimeS(simTimeS),
    sourceTick,
    sourceSimTimeS: canonicalizeSimTimeS(sourceSimTimeS),
    interpolated,
    viewport: { width: viewport.width, height: viewport.height },
    camera: {
      activePresetId: camera.activePresetId,
      activePresetKind: camera.activePresetKind,
      transitioning: camera.transitioning,
      fromPresetId: camera.fromPresetId,
      transitionProgress: canonicalizeNumber(camera.transitionProgress),
      resolvedTargetBodyId: camera.resolvedTargetBodyId,
      state: {
        target: {
          x: canonicalizeNumber(camera.state.target.x),
          y: canonicalizeNumber(camera.state.target.y),
          z: canonicalizeNumber(camera.state.target.z),
        },
        distanceM: canonicalizeNumber(camera.state.distanceM),
        azimuthRad: canonicalizeNumber(camera.state.azimuthRad),
        elevationRad: canonicalizeNumber(camera.state.elevationRad),
        fovYRad: canonicalizeNumber(camera.state.fovYRad),
        nearM: canonicalizeNumber(camera.state.nearM),
        farM: canonicalizeNumber(camera.state.farM),
      },
    },
    runId: sampledFrame.run_id,
    poses: sortedPoses,
    eventCount: sampledFrame.events?.length ?? 0,
  };
}

/**
 * Compare two `CaptureSequenceResult` objects to verify H-01b determinism
 * ("같은 리플레이 → 같은 프레임 해시").
 */
export function compareCaptureSequences(
  a: CaptureSequenceResult,
  b: CaptureSequenceResult,
): CaptureDeterminismComparison {
  const trajectoryHashMatch =
    a.trajectoryIntegrity.afterHash === b.trajectoryIntegrity.afterHash;
  const sequenceHashMatch = a.sequenceHash === b.sequenceHash;
  const mismatchedFrameIndices: number[] = [];
  let firstMismatchReason: string | null = null;

  if (a.frameCount !== b.frameCount) {
    firstMismatchReason = `Frame count mismatch: ${a.frameCount} vs ${b.frameCount}`;
  }

  const minCount = Math.min(a.frames.length, b.frames.length);
  for (let i = 0; i < minCount; i += 1) {
    const fa = a.frames[i]!;
    const fb = b.frames[i]!;
    if (fa.frameHash !== fb.frameHash || fa.pixelHash !== fb.pixelHash) {
      mismatchedFrameIndices.push(i);
      if (!firstMismatchReason) {
        firstMismatchReason = `Frame ${i} hash mismatch (${fa.frameHash} vs ${fb.frameHash})`;
      }
    }
  }

  const identical =
    trajectoryHashMatch &&
    sequenceHashMatch &&
    a.frameCount === b.frameCount &&
    mismatchedFrameIndices.length === 0;

  return {
    identical,
    sequenceHashMatch,
    trajectoryHashMatch,
    frameCountA: a.frameCount,
    frameCountB: b.frameCount,
    mismatchedFrameIndices,
    firstMismatchReason,
  };
}

// ---------------------------------------------------------------------------
// FrameCapture class
// ---------------------------------------------------------------------------

export interface FrameCaptureOptions {
  /** Optional `CameraPresets` instance controlling presets and viewpoint keyframes. */
  readonly cameraPresets?: CameraPresets;
  /** Default capture configuration applied unless overridden per call. */
  readonly defaultConfig?: CaptureConfigInput;
  /** Default deterministic frame renderer (falls back to `renderDeterministicFrameRgba`). */
  readonly defaultRenderer?: FrameRenderer;
}

/**
 * H-01b Deterministic Frame Capture Engine (`Issue #190`).
 *
 * Extracts fixed-timestep frames from recorded simulation replays, evaluates H-01a camera
 * presets/keyframes deterministically, verifies V4 trajectory integrity before and after
 * capture and export, and produces bit-exact replay video streams and manifests.
 */
export class FrameCapture {
  private readonly cameraPresets: CameraPresets;
  private readonly defaultConfig: CaptureConfigInput;
  private readonly defaultRenderer: FrameRenderer;

  constructor(options: FrameCaptureOptions = {}) {
    this.cameraPresets = options.cameraPresets ?? new CameraPresets();
    this.defaultConfig = options.defaultConfig ?? {};
    this.defaultRenderer = options.defaultRenderer ?? renderDeterministicFrameRgba;
  }

  /** Return the bound H-01a `CameraPresets` instance. */
  getCameraPresets(): CameraPresets {
    return this.cameraPresets;
  }

  /**
   * Capture a single deterministic frame from `trajectory` at `simTimeS` using the
   * current `CameraPresets` keyframe/preset state.
   */
  captureSingleFrame(
    trajectory: readonly Frame[],
    simTimeS: number,
    options: {
      readonly frameIndex?: number;
      readonly config?: CaptureConfigInput;
      readonly bodyBounds?: Readonly<Record<string, Aabb3>>;
      readonly renderer?: FrameRenderer;
    } = {},
  ): CapturedFrameRecord {
    const config = resolveCaptureConfig(trajectory, {
      ...this.defaultConfig,
      ...options.config,
    });
    const renderer = options.renderer ?? this.defaultRenderer;
    const viewport: ViewportSize = { width: config.width, height: config.height };
    const canonicalT = canonicalizeSimTimeS(simTimeS);
    const frameIndex = options.frameIndex ?? 0;

    const beforeHash = computeTrajectoryHash(trajectory);
    const sampled = sampleTrajectoryAtTime(trajectory, canonicalT, config.interpolation);

    const evalContext: CameraEvaluationContext = {
      simTimeS: canonicalT,
      frame: sampled.frame,
      bodyBounds: options.bodyBounds,
      viewportAspect: viewport.width / viewport.height,
    };
    const evaluatedCamera = this.cameraPresets.evaluateAtTime(evalContext);
    const viewMatrix = cameraViewMatrix(evaluatedCamera.state);
    const projectionMatrix = cameraProjectionMatrix(evaluatedCamera.state, viewport);

    const rgba = renderer({
      frameIndex,
      simTimeS: canonicalT,
      sampledFrame: sampled.frame,
      camera: evaluatedCamera,
      viewport,
      config,
      bodyBounds: options.bodyBounds,
    });

    const expectedBytes = viewport.width * viewport.height * 4;
    if (!(rgba instanceof Uint8Array) || rgba.byteLength !== expectedBytes) {
      throw new FrameCaptureError(
        "RENDERER_BUFFER_INVALID",
        `Renderer must return Uint8Array of length ${expectedBytes} (${viewport.width}×${viewport.height}×4), got ${rgba instanceof Uint8Array ? rgba.byteLength : typeof rgba}.`,
      );
    }

    const integrity = auditTrajectoryIntegrity(beforeHash, trajectory);
    if (!integrity.valid) {
      throw new FrameCaptureError(
        "TRAJECTORY_HASH_MISMATCH",
        `${integrity.notice} (${integrity.beforeHash} !== ${integrity.afterHash})`,
        { beforeHash: integrity.beforeHash, afterHash: integrity.afterHash },
      );
    }

    const pixelHash = sha256BinaryDigest(rgba);
    const metadataHash = hashJson(
      buildCanonicalFrameMetadata(
        frameIndex,
        canonicalT,
        sampled.sourceTick,
        sampled.sourceSimTimeS,
        sampled.interpolated,
        evaluatedCamera,
        sampled.frame,
        viewport,
      ),
    );
    const frameHash = hashJson({ pixelHash, metadataHash });

    return Object.freeze({
      frameIndex,
      simTimeS: canonicalT,
      sourceTick: sampled.sourceTick,
      sourceSimTimeS: sampled.sourceSimTimeS,
      interpolated: sampled.interpolated,
      camera: evaluatedCamera,
      cameraViewMatrix: viewMatrix,
      cameraProjectionMatrix: projectionMatrix,
      bodyCount: sampled.frame.poses.length,
      eventCount: sampled.frame.events?.length ?? 0,
      width: viewport.width,
      height: viewport.height,
      rgba,
      pixelHash,
      metadataHash,
      frameHash,
    });
  }

  /**
   * Extract a full fixed-timestep frame sequence from a recorded simulation trajectory.
   *
   * - Computes `beforeHash = computeTrajectoryHash(trajectory)` prior to capture.
   * - Samples the trajectory strictly at `startTimeS + i / fps` (`i = 0..N-1`).
   * - Evaluates H-01a camera presets/keyframes at each fixed timestep.
   * - Verifies V4 trajectory integrity (`afterHash === beforeHash`, plus optional H2
   *   `TrajectoryEvidence` check) before returning; throws `FrameCaptureError` on mismatch.
   */
  captureSequence(
    trajectory: readonly Frame[],
    options: CaptureSequenceOptions = {},
  ): CaptureSequenceResult {
    const mergedConfig: CaptureConfigInput = {
      ...this.defaultConfig,
      ...options.config,
    };
    const config = resolveCaptureConfig(trajectory, mergedConfig);
    const renderer = options.renderer ?? this.defaultRenderer;
    const viewport: ViewportSize = { width: config.width, height: config.height };
    const runId = trajectory[0]!.run_id;

    const beforeHash = computeTrajectoryHash(trajectory);
    const schedule = computeFixedTimestepSchedule(config.startTimeS, config.endTimeS, config.fps);
    const totalFrames = schedule.length;
    const expectedBytes = viewport.width * viewport.height * 4;

    const frames: CapturedFrameRecord[] = [];
    let cancelled = false;

    for (let i = 0; i < totalFrames; i += 1) {
      if (options.signal?.aborted) {
        cancelled = true;
        break;
      }

      const simTimeS = schedule[i]!;
      const sampled = sampleTrajectoryAtTime(trajectory, simTimeS, config.interpolation);
      const evalContext: CameraEvaluationContext = {
        simTimeS,
        frame: sampled.frame,
        bodyBounds: options.bodyBounds,
        viewportAspect: viewport.width / viewport.height,
      };
      const evaluatedCamera = this.cameraPresets.evaluateAtTime(evalContext);
      const viewMatrix = cameraViewMatrix(evaluatedCamera.state);
      const projectionMatrix = cameraProjectionMatrix(evaluatedCamera.state, viewport);

      const rgba = renderer({
        frameIndex: i,
        simTimeS,
        sampledFrame: sampled.frame,
        camera: evaluatedCamera,
        viewport,
        config,
        bodyBounds: options.bodyBounds,
      });

      if (!(rgba instanceof Uint8Array) || rgba.byteLength !== expectedBytes) {
        throw new FrameCaptureError(
          "RENDERER_BUFFER_INVALID",
          `Renderer must return Uint8Array of length ${expectedBytes}, got ${rgba instanceof Uint8Array ? rgba.byteLength : typeof rgba}.`,
        );
      }

      const pixelHash = sha256BinaryDigest(rgba);
      const metadataHash = hashJson(
        buildCanonicalFrameMetadata(
          i,
          simTimeS,
          sampled.sourceTick,
          sampled.sourceSimTimeS,
          sampled.interpolated,
          evaluatedCamera,
          sampled.frame,
          viewport,
        ),
      );
      const frameHash = hashJson({ pixelHash, metadataHash });

      frames.push(
        Object.freeze({
          frameIndex: i,
          simTimeS,
          sourceTick: sampled.sourceTick,
          sourceSimTimeS: sampled.sourceSimTimeS,
          interpolated: sampled.interpolated,
          camera: evaluatedCamera,
          cameraViewMatrix: viewMatrix,
          cameraProjectionMatrix: projectionMatrix,
          bodyCount: sampled.frame.poses.length,
          eventCount: sampled.frame.events?.length ?? 0,
          width: viewport.width,
          height: viewport.height,
          rgba,
          pixelHash,
          metadataHash,
          frameHash,
        }),
      );

      if (options.onProgress) {
        options.onProgress({
          capturedFrames: i + 1,
          totalFrames,
          currentSimTimeS: simTimeS,
          fraction: totalFrames > 0 ? (i + 1) / totalFrames : 1,
          label: `${i + 1} / ${totalFrames} 프레임`,
          notice: FRAME_CAPTURE_PROGRESS_NOTICE,
        });
      }
    }

    const trajectoryIntegrity = auditTrajectoryIntegrity(beforeHash, trajectory, {
      expectedEvidence: options.expectedEvidence,
      currentPlatform: options.currentPlatform,
    });

    if (!trajectoryIntegrity.valid) {
      throw new FrameCaptureError(
        trajectoryIntegrity.errorCode ?? "TRAJECTORY_HASH_MISMATCH",
        `${trajectoryIntegrity.notice} (${trajectoryIntegrity.beforeHash} !== ${trajectoryIntegrity.afterHash})`,
        {
          beforeHash: trajectoryIntegrity.beforeHash,
          afterHash: trajectoryIntegrity.afterHash,
          expectedEvidenceHash: trajectoryIntegrity.expectedEvidenceHash,
          evidenceComparison: trajectoryIntegrity.evidenceComparison,
        },
      );
    }

    const durationS = canonicalizeSimTimeS(
      frames.length > 1
        ? frames[frames.length - 1]!.simTimeS - frames[0]!.simTimeS
        : 0,
    );

    const sequenceHash = hashJson({
      schemaVersion: FRAME_CAPTURE_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      runId,
      trajectoryHash: trajectoryIntegrity.afterHash,
      config: {
        fps: config.fps,
        width: config.width,
        height: config.height,
        startTimeS: config.startTimeS,
        endTimeS: config.endTimeS,
        interpolation: config.interpolation,
        backgroundRgba: config.backgroundRgba,
        showGroundGrid: config.showGroundGrid,
        showWorldAxes: config.showWorldAxes,
        showEventMarkers: config.showEventMarkers,
      },
      cancelled,
      frameHashes: frames.map((f) => f.frameHash),
    });

    return Object.freeze({
      schemaVersion: FRAME_CAPTURE_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      runId,
      config,
      frames: Object.freeze(frames),
      frameCount: frames.length,
      durationS,
      sequenceHash,
      trajectoryIntegrity: Object.freeze(trajectoryIntegrity),
      cancelled,
    });
  }

  /**
   * Export a captured frame sequence to a deterministic replay video artifact and manifest.
   *
   * Enforces V4 trajectory integrity before encoding:
   * - Refuses cancelled or invalid-integrity sequences.
   * - If `options.verifyTrajectory` is passed, re-hashes the trajectory and blocks export
   *   with SC-08 S14 error (`TRAJECTORY_HASH_MISMATCH`) if it differs from the captured hash.
   * - Encodes `y4m` (lossless YUV4MPEG2 I420) and `raw_rgba` natively in pure TS, supports
   *   custom `ReplayVideoEncoderBackend` for `mp4`/`webm`, and always emits deterministic
   *   bit-exact FFmpeg arguments and a signed SHA-256 export manifest.
   */
  exportReplayVideo(
    sequence: CaptureSequenceResult,
    options: ReplayVideoExportOptions = {},
  ): ReplayVideoExportResult {
    if (sequence.cancelled) {
      throw new FrameCaptureError(
        "CAPTURE_CANCELLED",
        "Cannot export replay video from a cancelled capture sequence.",
      );
    }
    if (sequence.frameCount === 0) {
      throw new FrameCaptureError(
        "EMPTY_TRAJECTORY",
        "Cannot export replay video from an empty capture sequence.",
      );
    }
    if (!sequence.trajectoryIntegrity.valid) {
      throw new FrameCaptureError(
        "TRAJECTORY_HASH_MISMATCH",
        `${FRAME_CAPTURE_HASH_MISMATCH_MESSAGE}: ${FRAME_CAPTURE_HASH_MISMATCH_DETAIL}`,
      );
    }

    let finalIntegrity = sequence.trajectoryIntegrity;
    if (options.verifyTrajectory) {
      finalIntegrity = auditTrajectoryIntegrity(
        sequence.trajectoryIntegrity.beforeHash,
        options.verifyTrajectory,
      );
      if (!finalIntegrity.valid) {
        throw new FrameCaptureError(
          "TRAJECTORY_HASH_MISMATCH",
          `${FRAME_CAPTURE_HASH_MISMATCH_MESSAGE} (${finalIntegrity.beforeHash} !== ${finalIntegrity.afterHash})`,
          {
            beforeHash: finalIntegrity.beforeHash,
            afterHash: finalIntegrity.afterHash,
          },
        );
      }
    }

    const container = options.encoder?.container ?? options.container ?? "y4m";
    if (!CAPTURE_VIDEO_CONTAINERS.includes(container)) {
      throw new FrameCaptureError(
        "INVALID_CONFIG",
        `Unsupported video container: ${String(container)}.`,
      );
    }

    const codec = options.encoder?.codec ?? options.codec ?? defaultCodecForContainer(container);
    if (!CAPTURE_VIDEO_CODECS.includes(codec)) {
      throw new FrameCaptureError(
        "INVALID_CONFIG",
        `Unsupported video codec: ${String(codec)}.`,
      );
    }

    const sanitizedRunId =
      sequence.runId.replace(/[^a-zA-Z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "replay";
    const outputFilename = options.outputFilename?.trim() || `${sanitizedRunId}.${container}`;
    const mimeType = mimeTypeForContainer(container);

    let videoBytes: Uint8Array | null = null;
    if (options.encoder) {
      const encoded = options.encoder.encode(sequence);
      if (!(encoded instanceof Uint8Array) || encoded.byteLength === 0) {
        throw new FrameCaptureError(
          "EXPORT_FAILED",
          "Custom ReplayVideoEncoderBackend returned empty or invalid binary output.",
        );
      }
      videoBytes = encoded;
    } else if (container === "y4m") {
      videoBytes = encodeY4mVideo(sequence);
    } else if (container === "raw_rgba") {
      videoBytes = encodeRawRgbaSequence(sequence);
    }

    const videoHash = videoBytes ? sha256BinaryDigest(videoBytes) : null;
    const ffmpegArgs = buildDeterministicFfmpegArgs({
      outputFilename:
        container === "y4m" || container === "raw_rgba" ? `${sanitizedRunId}.mp4` : outputFilename,
      container: container === "webm" ? "webm" : "mp4",
      codec: container === "webm" ? (codec === "av1" ? "av1" : "vp9") : "h264",
      width: sequence.config.width,
      height: sequence.config.height,
      fps: sequence.config.fps,
      crf: options.crf,
    });

    const provenance = options.provenance ?? sequence.config.provenance;
    const manifest: ReplayVideoManifest = Object.freeze({
      schemaVersion: FRAME_CAPTURE_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      runId: sequence.runId,
      outputFilename,
      container,
      codec,
      mimeType,
      width: sequence.config.width,
      height: sequence.config.height,
      fps: sequence.config.fps,
      timestepS: sequence.config.timestepS,
      frameCount: sequence.frameCount,
      durationS: sequence.durationS,
      trajectoryHash: finalIntegrity.afterHash,
      trajectoryIntegrityNotice: finalIntegrity.notice,
      sequenceHash: sequence.sequenceHash,
      videoHash,
      frameHashes: Object.freeze(sequence.frames.map((f) => f.frameHash)),
      ffmpegArgs,
      provenance,
    });

    const manifestHash = hashJson(manifest);

    return Object.freeze({
      outputFilename,
      container,
      codec,
      mimeType,
      videoBytes,
      byteLength: videoBytes ? videoBytes.byteLength : 0,
      videoHash,
      ffmpegArgs,
      manifest,
      manifestHash,
      trajectoryIntegrity: Object.freeze(finalIntegrity),
    });
  }

  /**
   * Convenience helper: run fixed-timestep capture and immediately export a deterministic
   * replay video in one V4-guarded operation.
   */
  captureAndExportVideo(
    trajectory: readonly Frame[],
    options: CaptureSequenceOptions & ReplayVideoExportOptions = {},
  ): {
    readonly sequence: CaptureSequenceResult;
    readonly video: ReplayVideoExportResult;
  } {
    const sequence = this.captureSequence(trajectory, options);
    const video = this.exportReplayVideo(sequence, {
      ...options,
      verifyTrajectory: trajectory,
    });
    return { sequence, video };
  }
}
