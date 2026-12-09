import type {
  BodyPose,
  Frame,
  PlatformTag,
  Quaternion,
  TrajectoryComparison,
  TrajectoryEvidence,
} from "@kinetra/schemas";
import {
  auditTrajectoryIntegrity,
  CAMERA_COORDINATE_FRAME,
  compareTrajectoryEvidence,
  FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  FRAME_CAPTURE_V4_NOTICE,
  platformTagsEqual,
  type TrajectoryIntegrityReport,
} from "../camera/frame-capture.ts";
import { computeTrajectoryHash } from "../camera/presets.ts";
import { hashJson, type Sha256Digest } from "../skins/hash.ts";
import {
  HALO_HONESTY_COPY,
  HALO_SEGMENT_IDS,
  HaloEditor,
  makeDeclaredHaloProvenance,
  makeDefaultHaloProvenance,
  type HaloCompositionSnapshot,
  type HaloRecordedAttempt,
  type HaloTrajectoryAudit,
  type HaloValueProvenance,
} from "./editor/contract.ts";
import {
  inspectMp4Container,
  type HaloExportManifest,
  type HaloExportResult,
} from "./export.ts";

/**
 * H-04 Presentation-vs-Physics Separation Audit (`apps/studio/src/halo/separation-audit.ts`, Issue #200).
 *
 * Enforces Kinetra's V4 invariant ("연출은 카메라·조명·편집만 바꾸고 궤적은 바꾸지 않는다") and
 * V1 honesty rules across the Halo editing and export pipeline:
 *
 * 1. **Replay-vs-physics frame verification**: Compares recorded replay `Frame[]` sequences
 *    against authoritative physics output (and optional `TrajectoryEvidence` + `PlatformTag` per H2),
 *    detecting exact hash divergence and pinpointing tampered frame indices, body IDs, position
 *    deltas [m], orientation deltas [rad], tick/timestamp drift [s], and mutated/dropped/injected
 *    physics events.
 * 2. **Presentation-only edit detection**: Classifies diffs between pre-edit and post-edit
 *    `HaloCompositionSnapshot` / `HaloEditor` / `HaloExportResult` states into strictly allowed
 *    presentation edits (camera presets/keyframes, lighting/grading metadata, segment duration,
 *    question copy, attempt selection) vs. prohibited physics/trajectory tampering.
 * 3. **Trajectory tampering detection & enforcement**: Fails immediately (or reports blocking
 *    violations) whenever any body pose, orientation, tick, timestamp, event, frame count,
 *    run ID, embedded MP4 `udta` trajectory hash, or manifest trajectory hash diverges from the
 *    sealed pre-edit / physics baseline.
 * 4. **Deterministic signed audit report**: Emits a frozen, SHA-256-hashed
 *    `HaloSeparationAuditReport` with explicit V5 provenance (`default` vs `declared`) and
 *    canonical SC-08 V4 Korean status copy.
 *
 * Explicitly out of scope (Issue #200): camera or lighting aesthetic quality evaluation.
 * Zero hardcoded planet gravity or liquid density literals anywhere in this module (V5).
 */

export const HALO_SEPARATION_AUDIT_SCHEMA_VERSION = 1 as const;

/** Canonical SC-08 / H-04 status notices for presentation-vs-physics separation audit. */
export const HALO_SEPARATION_NOTICES = Object.freeze({
  passedNoEdits: FRAME_CAPTURE_V4_NOTICE,
  passedPresentationOnly:
    "연출·물리 분리 검사 통과 · 편집은 카메라·조명·구간 길이·자막 등 연출만 바꾸고 궤적 해시는 같습니다",
  failedTamperingTitle: FRAME_CAPTURE_HASH_MISMATCH_MESSAGE,
  failedTamperingDetail: FRAME_CAPTURE_HASH_MISMATCH_DETAIL,
  evidenceNotComparable:
    "플랫폼 태그가 달라 외부 TrajectoryEvidence 해시는 직접 비교할 수 없으나, 편집 전후 로컬 궤적 해시는 같습니다",
} as const);

/** Allowed presentation-only edit categories under V4 (never alter physics trajectories). */
export const ALLOWED_PRESENTATION_EDIT_KINDS = [
  "camera_preset",
  "camera_keyframe",
  "lighting",
  "segment_duration",
  "question_text",
  "attempt_selection",
  "caption_style",
  "export_encoding",
] as const;

export type PresentationEditKind = (typeof ALLOWED_PRESENTATION_EDIT_KINDS)[number];

/** Canonical Korean labels for allowed presentation edit kinds. */
export const PRESENTATION_EDIT_KIND_LABELS: Readonly<Record<PresentationEditKind, string>> =
  Object.freeze({
    camera_preset: "카메라 프리셋",
    camera_keyframe: "카메라 키프레임",
    lighting: "조명 연출",
    segment_duration: "구간 길이",
    question_text: "질문 문구",
    attempt_selection: "시도 선택",
    caption_style: "자막 스타일",
    export_encoding: "인코딩 설정",
  });

/** Tampering violation categories flagged by `HaloSeparationAuditor`. */
export const TRAJECTORY_TAMPERING_KINDS = [
  "TRAJECTORY_HASH_MISMATCH",
  "FRAME_COUNT_CHANGED",
  "RUN_ID_CHANGED",
  "TICK_MODIFIED",
  "SIM_TIME_MODIFIED",
  "BODY_ADDED_OR_REMOVED",
  "BODY_POSITION_MODIFIED",
  "BODY_ORIENTATION_MODIFIED",
  "EVENTS_MODIFIED",
  "ATTEMPT_ADDED_OR_REMOVED",
  "EVIDENCE_HASH_MISMATCH",
  "EXPORT_MANIFEST_TRAJECTORY_MISMATCH",
  "EXPORT_CONTAINER_TRAJECTORY_MISMATCH",
  "EXPORT_PRE_POST_HASH_MISMATCH",
  "INVALID_EXPORT_CONTAINER",
] as const;

export type TrajectoryTamperingKind = (typeof TRAJECTORY_TAMPERING_KINDS)[number];

/** Typed error codes thrown by `HaloSeparationAuditError`. */
export type HaloSeparationAuditErrorCode =
  | "TRAJECTORY_TAMPERING_DETECTED"
  | "INVALID_AUDIT_INPUT"
  | "BASELINE_NOT_SEALED";

/** Structured error thrown when strict separation enforcement rejects a tampered edit or export. */
export class HaloSeparationAuditError extends Error {
  readonly code: HaloSeparationAuditErrorCode;
  readonly report?: HaloSeparationAuditReport;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(
    code: HaloSeparationAuditErrorCode,
    message: string,
    options?: {
      readonly report?: HaloSeparationAuditReport;
      readonly details?: Readonly<Record<string, unknown>>;
    },
  ) {
    super(message);
    this.name = "HaloSeparationAuditError";
    this.code = code;
    this.report = options?.report;
    this.details = options?.details;
  }
}

/** Optional presentation-only lighting / staging parameters tracked across edits (never physics). */
export interface HaloPresentationLightingState {
  readonly presetId?: string;
  readonly exposureEv?: number;
  readonly sunAzimuthRad?: number;
  readonly sunElevationRad?: number;
  readonly shadowSoftness?: number;
}

/** Lightweight snapshot of presentation-only editing state (camera, lighting, segments, copy). */
export interface HaloPresentationStateSnapshot {
  readonly composition?: HaloCompositionSnapshot;
  readonly cameraKeyframes?: readonly {
    readonly id: string;
    readonly simTimeS: number;
    readonly presetId: string;
    readonly transitionDurationS: number;
    readonly easing?: string;
  }[];
  readonly lighting?: HaloPresentationLightingState | null;
  readonly captionStyleId?: string | null;
  readonly exportEncodingSummary?: Readonly<{
    readonly width?: number;
    readonly height?: number;
    readonly fps?: number;
    readonly crf?: number;
    readonly backendUsed?: string;
  }> | null;
}

/** A single detected presentation-only change (safe under V4). */
export interface PresentationEditRecord {
  readonly kind: PresentationEditKind;
  readonly label: string;
  readonly target: string;
  readonly beforeValue: unknown;
  readonly afterValue: unknown;
  readonly affectsPhysics: false;
}

/** Detailed per-body pose discrepancy between physics reference and replay frame. */
export interface BodyPoseTamperingDetail {
  readonly bodyId: string;
  readonly kind: "BODY_ADDED_OR_REMOVED" | "BODY_POSITION_MODIFIED" | "BODY_ORIENTATION_MODIFIED";
  readonly positionDeltaM: number | null;
  readonly orientationDeltaRad: number | null;
  readonly message: string;
}

/** Detailed per-frame discrepancy between physics output and audited replay frame. */
export interface FrameTamperingDetail {
  readonly frameIndex: number;
  readonly kind:
    | "RUN_ID_CHANGED"
    | "TICK_MODIFIED"
    | "SIM_TIME_MODIFIED"
    | "BODY_ADDED_OR_REMOVED"
    | "BODY_POSITION_MODIFIED"
    | "BODY_ORIENTATION_MODIFIED"
    | "EVENTS_MODIFIED";
  readonly expectedTick: number;
  readonly actualTick: number;
  readonly expectedSimTimeS: number;
  readonly actualSimTimeS: number;
  readonly bodyDetails: readonly BodyPoseTamperingDetail[];
  readonly message: string;
}

/** Structured violation recorded when physics/trajectory separation is broken. */
export interface TrajectoryTamperingViolation {
  readonly kind: TrajectoryTamperingKind;
  readonly severity: "blocking";
  readonly runId: string | null;
  readonly frameIndex: number | null;
  readonly bodyId: string | null;
  readonly expectedHash: Sha256Digest | string | null;
  readonly actualHash: Sha256Digest | string | null;
  readonly message: string;
}

/** Immutable deep-cloned baseline for one recorded run sealed before presentation edits. */
export interface SealedTrajectoryRunBaseline {
  readonly runId: string;
  readonly frameCount: number;
  readonly hash: Sha256Digest;
  readonly frames: readonly Frame[];
  readonly expectedEvidence: TrajectoryEvidence | null;
}

/** Immutable pre-edit baseline sealed by `HaloSeparationAuditor.sealBaseline(...)`. */
export interface HaloSeparationBaseline {
  readonly schemaVersion: typeof HALO_SEPARATION_AUDIT_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  readonly runs: Readonly<Record<string, SealedTrajectoryRunBaseline>>;
  readonly runIds: readonly string[];
  readonly aggregateTrajectoryHash: Sha256Digest;
  readonly presentation: HaloPresentationStateSnapshot | null;
  readonly presentationHash: Sha256Digest | null;
  readonly platform: PlatformTag | null;
  readonly provenance: HaloValueProvenance;
}

/** Per-run verification result inside a `HaloSeparationAuditReport`. */
export interface RunSeparationAuditResult {
  readonly runId: string;
  readonly physicsUnchanged: boolean;
  readonly physicsBaselineHash: Sha256Digest;
  readonly replayActualHash: Sha256Digest;
  readonly expectedFrameCount: number;
  readonly actualFrameCount: number;
  readonly evidenceComparison: TrajectoryComparison | null;
  readonly integrityReport: TrajectoryIntegrityReport;
  readonly tamperedFrames: readonly FrameTamperingDetail[];
  readonly maxPositionDeltaM: number;
  readonly maxOrientationDeltaRad: number;
  readonly maxSimTimeDeltaS: number;
  readonly violations: readonly TrajectoryTamperingViolation[];
}

/** High-level verdict classification produced by `HaloSeparationAuditor`. */
export type SeparationAuditClassification =
  | "UNCHANGED"
  | "PRESENTATION_ONLY_EDIT"
  | "TRAJECTORY_TAMPERING_DETECTED";

/** Complete deterministic audit report returned by `HaloSeparationAuditor`. */
export interface HaloSeparationAuditReport {
  readonly schemaVersion: typeof HALO_SEPARATION_AUDIT_SCHEMA_VERSION;
  readonly coordinateFrame: typeof CAMERA_COORDINATE_FRAME;
  /** `true` iff every physics trajectory is bit-for-bit identical and zero tampering violations exist. */
  readonly passed: boolean;
  readonly classification: SeparationAuditClassification;
  readonly physicsInvariant: boolean;
  readonly presentationChanged: boolean;
  readonly trajectoryTampered: boolean;
  readonly baselineAggregateHash: Sha256Digest;
  readonly actualAggregateHash: Sha256Digest;
  readonly presentationBeforeHash: Sha256Digest | null;
  readonly presentationAfterHash: Sha256Digest | null;
  readonly presentationEdits: readonly PresentationEditRecord[];
  readonly runAudits: readonly RunSeparationAuditResult[];
  readonly tamperedRunIds: readonly string[];
  readonly violations: readonly TrajectoryTamperingViolation[];
  readonly exportVerified: boolean;
  readonly exportContainerHashChecked: boolean;
  readonly notice: string;
  readonly detail: string | null;
  readonly provenance: HaloValueProvenance;
  readonly reportHash: Sha256Digest;
}

/** Options controlling `HaloSeparationAuditor` behavior and reporting limits. */
export interface HaloSeparationAuditorOptions {
  /** Maximum per-frame tampering entries recorded per run (default 64, strictly positive integer). */
  readonly maxTamperedFramesPerRun?: number;
  /** Default platform tag used for H2 `TrajectoryEvidence` comparison when not passed per call. */
  readonly currentPlatform?: PlatformTag | null;
  /** Optional V5 provenance attribution for user-declared audit configurations. */
  readonly declaredBy?: string | null;
  readonly declaredAt?: string | null;
}

/** Input to seal a pre-edit baseline from raw runs or a `HaloEditor`. */
export interface SealBaselineInput {
  readonly runs: Readonly<Record<string, readonly Frame[]>> | readonly HaloRecordedAttempt[];
  readonly expectedEvidenceByRunId?: Readonly<Record<string, TrajectoryEvidence | null>>;
  readonly presentation?: HaloPresentationStateSnapshot | null;
  readonly currentPlatform?: PlatformTag | null;
}

/** Input for auditing replay frames directly against physics output. */
export interface ReplayFrameAuditInput {
  readonly runId?: string;
  readonly physicsFrames: readonly Frame[];
  readonly replayFrames: readonly Frame[];
  readonly expectedEvidence?: TrajectoryEvidence | null;
  readonly currentPlatform?: PlatformTag | null;
  readonly presentationBefore?: HaloPresentationStateSnapshot | null;
  readonly presentationAfter?: HaloPresentationStateSnapshot | null;
}

/** Input for auditing a post-edit state against a sealed `HaloSeparationBaseline`. */
export interface PostEditAuditInput {
  readonly baseline: HaloSeparationBaseline;
  readonly runs: Readonly<Record<string, readonly Frame[]>> | readonly HaloRecordedAttempt[];
  readonly presentationAfter?: HaloPresentationStateSnapshot | null;
  readonly currentPlatform?: PlatformTag | null;
  readonly exportResult?: HaloExportResult | null;
  readonly exportManifest?: HaloExportManifest | null;
  readonly mp4Bytes?: Uint8Array | null;
}

/** Default maximum number of per-frame tampering diffs collected per run. */
export const DEFAULT_MAX_TAMPERED_FRAMES_PER_RUN = 64;

const DEFAULT_SEPARATION_AUDIT_PROVENANCE_REF =
  "Kinetra Studio H-04 presentation-vs-physics separation auditor defaults (V4 / Issue #200)";

function makeAuditProvenance(
  isDefault: boolean,
  locator: string,
  declaredBy?: string | null,
  declaredAt?: string | null,
): HaloValueProvenance {
  if (isDefault) {
    return Object.freeze({
      badge: "default" as const,
      source: Object.freeze({
        ref: DEFAULT_SEPARATION_AUDIT_PROVENANCE_REF,
        locator,
        url: null,
        license: null,
        declared_by: null,
        declared_at: null,
      }),
    });
  }
  return makeDeclaredHaloProvenance({
    ref: "사용자 선언 H-04 연출·물리 분리 검사 설정",
    locator,
    declaredBy: declaredBy ?? null,
    declaredAt: declaredAt ?? null,
  });
}

// ---------------------------------------------------------------------------
// Deep cloning and canonical geometry diff helpers (read-only over caller data)
// ---------------------------------------------------------------------------

function cloneFrameDeep(frame: Frame): Frame {
  return Object.freeze({
    type: frame.type,
    run_id: frame.run_id,
    tick: frame.tick,
    sim_time_s: frame.sim_time_s,
    poses: Object.freeze(
      frame.poses.map((pose) =>
        Object.freeze({
          body: pose.body,
          position: Object.freeze({
            x: pose.position.x,
            y: pose.position.y,
            z: pose.position.z,
          }),
          orientation: Object.freeze({
            x: pose.orientation.x,
            y: pose.orientation.y,
            z: pose.orientation.z,
            w: pose.orientation.w,
          }),
        }),
      ),
    ) as BodyPose[],
    events:
      frame.events === undefined
        ? undefined
        : (Object.freeze(
            frame.events.map((ev) => JSON.parse(JSON.stringify(ev))),
          ) as Frame["events"]),
  });
}

/**
 * Compute geodesic angular difference [rad] between two quaternions.
 */
function quaternionAngleDeltaRad(a: Quaternion, b: Quaternion): number {
  const normA = Math.hypot(a.x, a.y, a.z, a.w);
  const normB = Math.hypot(b.x, b.y, b.z, b.w);
  if (normA === 0 || normB === 0) {
    return Math.PI;
  }
  const dot =
    (a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w) / (normA * normB);
  const clamped = Math.max(-1, Math.min(1, Math.abs(dot)));
  return 2 * Math.acos(clamped);
}

function normalizeRunMap(
  input: Readonly<Record<string, readonly Frame[]>> | readonly HaloRecordedAttempt[],
): {
  readonly runMap: Readonly<Record<string, readonly Frame[]>>;
  readonly evidenceMap: Readonly<Record<string, TrajectoryEvidence | null>>;
} {
  const runMap: Record<string, readonly Frame[]> = {};
  const evidenceMap: Record<string, TrajectoryEvidence | null> = {};

  if (Array.isArray(input)) {
    for (const attempt of input) {
      if (!attempt || typeof attempt.runId !== "string" || attempt.runId.length === 0) {
        throw new HaloSeparationAuditError(
          "INVALID_AUDIT_INPUT",
          "기록된 실행(attempt)에 유효한 runId가 없습니다.",
        );
      }
      runMap[attempt.runId] = attempt.frames;
      evidenceMap[attempt.runId] = attempt.expectedEvidence ?? null;
    }
  } else {
    for (const [runId, frames] of Object.entries(input)) {
      if (!runId || !Array.isArray(frames)) {
        throw new HaloSeparationAuditError(
          "INVALID_AUDIT_INPUT",
          `실행 '${runId}'의 프레임 배열이 유효하지 않습니다.`,
        );
      }
      runMap[runId] = frames;
    }
  }

  return { runMap, evidenceMap };
}

function computeAggregateTrajectoryHash(
  hashesByRunId: Readonly<Record<string, Sha256Digest>>,
): Sha256Digest {
  const sortedEntries = Object.keys(hashesByRunId)
    .sort()
    .map((runId) => ({ runId, hash: hashesByRunId[runId]! }));
  return hashJson(sortedEntries);
}

// ---------------------------------------------------------------------------
// Frame-level tampering diffing
// ---------------------------------------------------------------------------

/**
 * Compare an authoritative physics frame sequence against an audited replay frame sequence.
 * Pure, read-only over both inputs; returns exact per-frame and per-body discrepancies.
 */
export function diffTrajectoryFrames(
  physicsFrames: readonly Frame[],
  replayFrames: readonly Frame[],
  maxFrames = DEFAULT_MAX_TAMPERED_FRAMES_PER_RUN,
): {
  readonly tamperedFrames: readonly FrameTamperingDetail[];
  readonly maxPositionDeltaM: number;
  readonly maxOrientationDeltaRad: number;
  readonly maxSimTimeDeltaS: number;
  readonly hasCountMismatch: boolean;
} {
  const tamperedFrames: FrameTamperingDetail[] = [];
  let maxPositionDeltaM = 0;
  let maxOrientationDeltaRad = 0;
  let maxSimTimeDeltaS = 0;

  const hasCountMismatch = physicsFrames.length !== replayFrames.length;
  const sharedLength = Math.min(physicsFrames.length, replayFrames.length);

  for (let i = 0; i < sharedLength; i += 1) {
    const expected = physicsFrames[i]!;
    const actual = replayFrames[i]!;

    const dt = Math.abs(actual.sim_time_s - expected.sim_time_s);
    if (dt > maxSimTimeDeltaS) maxSimTimeDeltaS = dt;

    if (expected.run_id !== actual.run_id) {
      if (tamperedFrames.length < maxFrames) {
        tamperedFrames.push(
          Object.freeze({
            frameIndex: i,
            kind: "RUN_ID_CHANGED",
            expectedTick: expected.tick,
            actualTick: actual.tick,
            expectedSimTimeS: expected.sim_time_s,
            actualSimTimeS: actual.sim_time_s,
            bodyDetails: Object.freeze([]),
            message: `프레임 #${i}의 run_id가 '${expected.run_id}'에서 '${actual.run_id}'로 변경되었습니다`,
          }),
        );
      }
      continue;
    }

    if (!Object.is(expected.tick, actual.tick)) {
      if (tamperedFrames.length < maxFrames) {
        tamperedFrames.push(
          Object.freeze({
            frameIndex: i,
            kind: "TICK_MODIFIED",
            expectedTick: expected.tick,
            actualTick: actual.tick,
            expectedSimTimeS: expected.sim_time_s,
            actualSimTimeS: actual.sim_time_s,
            bodyDetails: Object.freeze([]),
            message: `프레임 #${i}의 tick이 ${expected.tick}에서 ${actual.tick}로 변조되었습니다`,
          }),
        );
      }
    }

    if (!Object.is(expected.sim_time_s, actual.sim_time_s)) {
      if (tamperedFrames.length < maxFrames) {
        tamperedFrames.push(
          Object.freeze({
            frameIndex: i,
            kind: "SIM_TIME_MODIFIED",
            expectedTick: expected.tick,
            actualTick: actual.tick,
            expectedSimTimeS: expected.sim_time_s,
            actualSimTimeS: actual.sim_time_s,
            bodyDetails: Object.freeze([]),
            message: `프레임 #${i}의 sim_time_s가 ${expected.sim_time_s} s에서 ${actual.sim_time_s} s로 변조되었습니다`,
          }),
        );
      }
    }

    const expectedByBody = new Map<string, BodyPose>();
    for (const pose of expected.poses) expectedByBody.set(pose.body, pose);
    const actualByBody = new Map<string, BodyPose>();
    for (const pose of actual.poses) actualByBody.set(pose.body, pose);

    const bodyDetails: BodyPoseTamperingDetail[] = [];

    for (const [bodyId, expPose] of expectedByBody.entries()) {
      const actPose = actualByBody.get(bodyId);
      if (!actPose) {
        bodyDetails.push(
          Object.freeze({
            bodyId,
            kind: "BODY_ADDED_OR_REMOVED",
            positionDeltaM: null,
            orientationDeltaRad: null,
            message: `강체 '${bodyId}'가 프레임 #${i}에서 누락되었습니다`,
          }),
        );
        continue;
      }

      if (
        !Object.is(expPose.position.x, actPose.position.x) ||
        !Object.is(expPose.position.y, actPose.position.y) ||
        !Object.is(expPose.position.z, actPose.position.z)
      ) {
        const distM = Math.hypot(
          actPose.position.x - expPose.position.x,
          actPose.position.y - expPose.position.y,
          actPose.position.z - expPose.position.z,
        );
        if (distM > maxPositionDeltaM) maxPositionDeltaM = distM;
        bodyDetails.push(
          Object.freeze({
            bodyId,
            kind: "BODY_POSITION_MODIFIED",
            positionDeltaM: distM,
            orientationDeltaRad: null,
            message: `강체 '${bodyId}' 위치가 프레임 #${i}에서 Δ${distM.toExponential(3)} m 변조되었습니다`,
          }),
        );
      }

      if (
        !Object.is(expPose.orientation.x, actPose.orientation.x) ||
        !Object.is(expPose.orientation.y, actPose.orientation.y) ||
        !Object.is(expPose.orientation.z, actPose.orientation.z) ||
        !Object.is(expPose.orientation.w, actPose.orientation.w)
      ) {
        const angleRad = quaternionAngleDeltaRad(expPose.orientation, actPose.orientation);
        if (angleRad > maxOrientationDeltaRad) maxOrientationDeltaRad = angleRad;
        bodyDetails.push(
          Object.freeze({
            bodyId,
            kind: "BODY_ORIENTATION_MODIFIED",
            positionDeltaM: null,
            orientationDeltaRad: angleRad,
            message: `강체 '${bodyId}' 자세가 프레임 #${i}에서 Δ${angleRad.toExponential(3)} rad 변조되었습니다`,
          }),
        );
      }
    }

    for (const bodyId of actualByBody.keys()) {
      if (!expectedByBody.has(bodyId)) {
        bodyDetails.push(
          Object.freeze({
            bodyId,
            kind: "BODY_ADDED_OR_REMOVED",
            positionDeltaM: null,
            orientationDeltaRad: null,
            message: `물리 출력에 없는 강체 '${bodyId}'가 프레임 #${i}에 주입되었습니다`,
          }),
        );
      }
    }

    if (bodyDetails.length > 0 && tamperedFrames.length < maxFrames) {
      const primaryKind = bodyDetails[0]!.kind;
      tamperedFrames.push(
        Object.freeze({
          frameIndex: i,
          kind: primaryKind,
          expectedTick: expected.tick,
          actualTick: actual.tick,
          expectedSimTimeS: expected.sim_time_s,
          actualSimTimeS: actual.sim_time_s,
          bodyDetails: Object.freeze(bodyDetails),
          message: bodyDetails.map((d) => d.message).join("; "),
        }),
      );
    }

    const expectedEventsHash = hashJson(expected.events ?? []);
    const actualEventsHash = hashJson(actual.events ?? []);
    if (expectedEventsHash !== actualEventsHash && tamperedFrames.length < maxFrames) {
      tamperedFrames.push(
        Object.freeze({
          frameIndex: i,
          kind: "EVENTS_MODIFIED",
          expectedTick: expected.tick,
          actualTick: actual.tick,
          expectedSimTimeS: expected.sim_time_s,
          actualSimTimeS: actual.sim_time_s,
          bodyDetails: Object.freeze([]),
          message: `프레임 #${i}의 물리 사건(events) 기록이 변조되었습니다`,
        }),
      );
    }
  }

  return {
    tamperedFrames: Object.freeze(tamperedFrames),
    maxPositionDeltaM,
    maxOrientationDeltaRad,
    maxSimTimeDeltaS,
    hasCountMismatch,
  };
}

// ---------------------------------------------------------------------------
// Presentation-only edit detection (camera, lighting, duration, copy, selection)
// ---------------------------------------------------------------------------

/** Extract a canonical `HaloPresentationStateSnapshot` from a `HaloEditor` instance. */
export function snapshotEditorPresentation(
  editor: HaloEditor,
  extra?: {
    readonly lighting?: HaloPresentationLightingState | null;
    readonly captionStyleId?: string | null;
    readonly exportEncodingSummary?: HaloPresentationStateSnapshot["exportEncodingSummary"];
  },
): HaloPresentationStateSnapshot {
  const composition = editor.toSnapshot();
  const cameraKeyframes = editor.listCameraKeyframes().map((kf) =>
    Object.freeze({
      id: kf.id,
      simTimeS: kf.simTimeS,
      presetId: kf.presetId,
      transitionDurationS: kf.transitionDurationS,
      easing: kf.easing,
    }),
  );

  return Object.freeze({
    composition,
    cameraKeyframes: Object.freeze(cameraKeyframes),
    lighting: extra?.lighting ? Object.freeze({ ...extra.lighting }) : null,
    captionStyleId: extra?.captionStyleId ?? null,
    exportEncodingSummary: extra?.exportEncodingSummary
      ? Object.freeze({ ...extra.exportEncodingSummary })
      : null,
  });
}

/**
 * Compute all presentation-only edits between two `HaloPresentationStateSnapshot` values.
 * Deliberately strips trajectory hashes so presentation diffs reflect ONLY V4-allowed edits.
 */
export function detectPresentationEdits(
  before: HaloPresentationStateSnapshot | null | undefined,
  after: HaloPresentationStateSnapshot | null | undefined,
): readonly PresentationEditRecord[] {
  if (!before || !after) {
    return Object.freeze([]);
  }

  const edits: PresentationEditRecord[] = [];

  if (before.composition && after.composition) {
    for (const segId of HALO_SEGMENT_IDS) {
      const prevSeg = before.composition.segments[segId];
      const nextSeg = after.composition.segments[segId];
      if (!prevSeg || !nextSeg) continue;

      if (!Object.is(prevSeg.durationS, nextSeg.durationS)) {
        edits.push(
          Object.freeze({
            kind: "segment_duration",
            label: PRESENTATION_EDIT_KIND_LABELS.segment_duration,
            target: `segment:${segId}:durationS`,
            beforeValue: prevSeg.durationS,
            afterValue: nextSeg.durationS,
            affectsPhysics: false,
          }),
        );
      }

      if (prevSeg.cameraPresetId !== nextSeg.cameraPresetId) {
        edits.push(
          Object.freeze({
            kind: "camera_preset",
            label: PRESENTATION_EDIT_KIND_LABELS.camera_preset,
            target: `segment:${segId}:cameraPresetId`,
            beforeValue: prevSeg.cameraPresetId,
            afterValue: nextSeg.cameraPresetId,
            affectsPhysics: false,
          }),
        );
      }
    }

    if (before.composition.questionText !== after.composition.questionText) {
      edits.push(
        Object.freeze({
          kind: "question_text",
          label: PRESENTATION_EDIT_KIND_LABELS.question_text,
          target: "composition:questionText",
          beforeValue: before.composition.questionText,
          afterValue: after.composition.questionText,
          affectsPhysics: false,
        }),
      );
    }

    if (
      hashJson(before.composition.selectedAttemptRunIds) !==
      hashJson(after.composition.selectedAttemptRunIds)
    ) {
      edits.push(
        Object.freeze({
          kind: "attempt_selection",
          label: PRESENTATION_EDIT_KIND_LABELS.attempt_selection,
          target: "composition:selectedAttemptRunIds",
          beforeValue: before.composition.selectedAttemptRunIds,
          afterValue: after.composition.selectedAttemptRunIds,
          affectsPhysics: false,
        }),
      );
    }
  }

  if (
    before.cameraKeyframes !== undefined &&
    after.cameraKeyframes !== undefined &&
    hashJson(before.cameraKeyframes) !== hashJson(after.cameraKeyframes)
  ) {
    edits.push(
      Object.freeze({
        kind: "camera_keyframe",
        label: PRESENTATION_EDIT_KIND_LABELS.camera_keyframe,
        target: "camera:keyframes",
        beforeValue: before.cameraKeyframes,
        afterValue: after.cameraKeyframes,
        affectsPhysics: false,
      }),
    );
  }

  if (
    before.lighting !== undefined &&
    after.lighting !== undefined &&
    hashJson(before.lighting) !== hashJson(after.lighting)
  ) {
    edits.push(
      Object.freeze({
        kind: "lighting",
        label: PRESENTATION_EDIT_KIND_LABELS.lighting,
        target: "presentation:lighting",
        beforeValue: before.lighting,
        afterValue: after.lighting,
        affectsPhysics: false,
      }),
    );
  }

  if (
    before.captionStyleId !== undefined &&
    after.captionStyleId !== undefined &&
    before.captionStyleId !== after.captionStyleId
  ) {
    edits.push(
      Object.freeze({
        kind: "caption_style",
        label: PRESENTATION_EDIT_KIND_LABELS.caption_style,
        target: "presentation:captionStyleId",
        beforeValue: before.captionStyleId,
        afterValue: after.captionStyleId,
        affectsPhysics: false,
      }),
    );
  }

  if (
    before.exportEncodingSummary !== undefined &&
    after.exportEncodingSummary !== undefined &&
    hashJson(before.exportEncodingSummary) !== hashJson(after.exportEncodingSummary)
  ) {
    edits.push(
      Object.freeze({
        kind: "export_encoding",
        label: PRESENTATION_EDIT_KIND_LABELS.export_encoding,
        target: "presentation:exportEncodingSummary",
        beforeValue: before.exportEncodingSummary,
        afterValue: after.exportEncodingSummary,
        affectsPhysics: false,
      }),
    );
  }

  return Object.freeze(edits);
}

/** Hash presentation-only fields while excluding trajectory hashes so physics hashes stay decoupled. */
export function computePresentationOnlyHash(
  snapshot: HaloPresentationStateSnapshot | null | undefined,
): Sha256Digest | null {
  if (!snapshot) return null;
  const compositionWithoutTrajectories = snapshot.composition
    ? {
        schemaVersion: snapshot.composition.schemaVersion,
        coordinateFrame: snapshot.composition.coordinateFrame,
        projectName: snapshot.composition.projectName,
        planet: snapshot.composition.planet,
        questionText: snapshot.composition.questionText,
        segments: snapshot.composition.segments,
        selectedAttemptRunIds: snapshot.composition.selectedAttemptRunIds,
      }
    : null;
  return hashJson({
    composition: compositionWithoutTrajectories,
    cameraKeyframes: snapshot.cameraKeyframes ?? [],
    lighting: snapshot.lighting ?? null,
    captionStyleId: snapshot.captionStyleId ?? null,
    exportEncodingSummary: snapshot.exportEncodingSummary ?? null,
  });
}

// ---------------------------------------------------------------------------
// HaloSeparationAuditor — Main H-04 Auditor Class
// ---------------------------------------------------------------------------

/**
 * H-04 Presentation-vs-Physics Separation Auditor.
 *
 * Usage patterns:
 * 1. Direct physics-vs-replay verification:
 *    `auditor.auditReplayFrames({ physicsFrames, replayFrames, ... })`
 * 2. Seal-edit-audit lifecycle around `HaloEditor` / `HaloExporter`:
 *    `const baseline = auditor.sealEditorBaseline(editor, { lighting });`
 *    `... perform presentation edits & export ...`
 *    `const report = auditor.auditEditorAfterEdits(baseline, editor, { exportResult, lighting });`
 * 3. Hard-fail gate (`assertSeparationInvariant(report)` or `auditAndEnforce(...)`):
 *    throws `HaloSeparationAuditError("TRAJECTORY_TAMPERING_DETECTED", ...)` whenever any edit
 *    touches recorded physics trajectories.
 */
export class HaloSeparationAuditor {
  readonly maxTamperedFramesPerRun: number;
  readonly defaultPlatform: PlatformTag | null;
  readonly provenance: HaloValueProvenance;

  private readonly declaredBy: string | null;
  private readonly declaredAt: string | null;

  constructor(options: HaloSeparationAuditorOptions = {}) {
    const maxFrames = options.maxTamperedFramesPerRun ?? DEFAULT_MAX_TAMPERED_FRAMES_PER_RUN;
    if (!Number.isInteger(maxFrames) || maxFrames <= 0) {
      throw new HaloSeparationAuditError(
        "INVALID_AUDIT_INPUT",
        `maxTamperedFramesPerRun은 양의 정수여야 합니다 (받은 값: ${String(maxFrames)})`,
      );
    }

    this.maxTamperedFramesPerRun = maxFrames;
    this.defaultPlatform = options.currentPlatform ?? null;
    this.declaredBy = options.declaredBy ?? null;
    this.declaredAt = options.declaredAt ?? null;
    const isDefault =
      options.maxTamperedFramesPerRun === undefined &&
      !options.declaredBy &&
      !options.declaredAt;
    this.provenance = makeAuditProvenance(
      isDefault,
      "halo:separation-audit:config",
      this.declaredBy,
      this.declaredAt,
    );
  }

  /**
   * Seal an immutable, deep-cloned baseline of recorded physics trajectories and optional
   * presentation state before any Halo editing or export operation begins.
   */
  sealBaseline(input: SealBaselineInput): HaloSeparationBaseline {
    const { runMap, evidenceMap } = normalizeRunMap(input.runs);
    const runIds = Object.keys(runMap).sort();

    if (runIds.length === 0) {
      throw new HaloSeparationAuditError(
        "INVALID_AUDIT_INPUT",
        "기준선(baseline)으로 봉인할 기록된 궤적 실행이 하나 이상 필요합니다.",
      );
    }

    const sealedRuns: Record<string, SealedTrajectoryRunBaseline> = {};
    const hashesByRunId: Record<string, Sha256Digest> = {};

    for (const runId of runIds) {
      const frames = runMap[runId]!;
      const cloned = Object.freeze(frames.map((frame) => cloneFrameDeep(frame)));
      const hash = computeTrajectoryHash(cloned);
      const expectedEvidence =
        input.expectedEvidenceByRunId?.[runId] ?? evidenceMap[runId] ?? null;
      sealedRuns[runId] = Object.freeze({
        runId,
        frameCount: cloned.length,
        hash,
        frames: cloned,
        expectedEvidence,
      });
      hashesByRunId[runId] = hash;
    }

    const presentation = input.presentation ?? null;
    const presentationHash = computePresentationOnlyHash(presentation);
    const aggregateTrajectoryHash = computeAggregateTrajectoryHash(hashesByRunId);

    return Object.freeze({
      schemaVersion: HALO_SEPARATION_AUDIT_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      runs: Object.freeze(sealedRuns),
      runIds: Object.freeze(runIds),
      aggregateTrajectoryHash,
      presentation,
      presentationHash,
      platform: input.currentPlatform ?? this.defaultPlatform,
      provenance: this.provenance,
    });
  }

  /** Convenience helper: seal a pre-edit baseline directly from a `HaloEditor` instance. */
  sealEditorBaseline(
    editor: HaloEditor,
    options?: {
      readonly lighting?: HaloPresentationLightingState | null;
      readonly captionStyleId?: string | null;
      readonly currentPlatform?: PlatformTag | null;
    },
  ): HaloSeparationBaseline {
    const state = editor.getState();
    const presentation = snapshotEditorPresentation(editor, {
      lighting: options?.lighting,
      captionStyleId: options?.captionStyleId,
    });
    return this.sealBaseline({
      runs: state.attempts,
      presentation,
      currentPlatform: options?.currentPlatform ?? this.defaultPlatform,
    });
  }

  /**
   * Verify that a single replay frame sequence matches the authoritative physics output
   * bit-for-bit, flagging any pose, orientation, tick, timestamp, event, or evidence tampering.
   */
  auditReplayFrames(input: ReplayFrameAuditInput): HaloSeparationAuditReport {
    const runId =
      input.runId ??
      input.physicsFrames[0]?.run_id ??
      input.replayFrames[0]?.run_id ??
      "run-0";

    const baseline = this.sealBaseline({
      runs: { [runId]: input.physicsFrames },
      expectedEvidenceByRunId: { [runId]: input.expectedEvidence ?? null },
      presentation: input.presentationBefore ?? null,
      currentPlatform: input.currentPlatform ?? this.defaultPlatform,
    });

    return this.auditAgainstBaseline({
      baseline,
      runs: { [runId]: input.replayFrames },
      presentationAfter: input.presentationAfter ?? null,
      currentPlatform: input.currentPlatform ?? this.defaultPlatform,
    });
  }

  /**
   * Audit post-edit trajectories (and optional `HaloExportResult` / `HaloExportManifest` / MP4 bytes)
   * against a previously sealed `HaloSeparationBaseline`.
   */
  auditAgainstBaseline(input: PostEditAuditInput): HaloSeparationAuditReport {
    const { baseline } = input;
    if (!baseline || !baseline.runs || baseline.runIds.length === 0) {
      throw new HaloSeparationAuditError(
        "BASELINE_NOT_SEALED",
        "연출·물리 분리 검사를 실행하려면 먼저 봉인된 기준선(baseline)이 필요합니다.",
      );
    }

    const currentPlatform = input.currentPlatform ?? baseline.platform ?? this.defaultPlatform;
    const { runMap } = normalizeRunMap(input.runs);
    const actualRunIds = Object.keys(runMap).sort();

    const violations: TrajectoryTamperingViolation[] = [];
    const runAudits: RunSeparationAuditResult[] = [];
    const tamperedRunIds: string[] = [];
    const actualHashesByRunId: Record<string, Sha256Digest> = {};

    const baselineRunIdSet = new Set(baseline.runIds);
    const actualRunIdSet = new Set(actualRunIds);

    for (const runId of baseline.runIds) {
      const sealed = baseline.runs[runId]!;
      const actualFrames = runMap[runId];

      if (!actualFrames) {
        tamperedRunIds.push(runId);
        const missingHash = computeTrajectoryHash([]);
        const violation: TrajectoryTamperingViolation = Object.freeze({
          kind: "ATTEMPT_ADDED_OR_REMOVED",
          severity: "blocking",
          runId,
          frameIndex: null,
          bodyId: null,
          expectedHash: sealed.hash,
          actualHash: missingHash,
          message: `기준선에 있던 기록된 실행 '${runId}'이(가) 편집 후 사라졌습니다`,
        });
        violations.push(violation);
        const integrityReport = auditTrajectoryIntegrity(sealed.hash, [], {
          expectedEvidence: sealed.expectedEvidence,
          currentPlatform,
        });
        runAudits.push(
          Object.freeze({
            runId,
            physicsUnchanged: false,
            physicsBaselineHash: sealed.hash,
            replayActualHash: missingHash,
            expectedFrameCount: sealed.frameCount,
            actualFrameCount: 0,
            evidenceComparison: integrityReport.evidenceComparison,
            integrityReport,
            tamperedFrames: Object.freeze([]),
            maxPositionDeltaM: 0,
            maxOrientationDeltaRad: 0,
            maxSimTimeDeltaS: 0,
            violations: Object.freeze([violation]),
          }),
        );
        continue;
      }

      const actualHash = computeTrajectoryHash(actualFrames);
      actualHashesByRunId[runId] = actualHash;

      const integrityReport = auditTrajectoryIntegrity(sealed.hash, actualFrames, {
        expectedEvidence: sealed.expectedEvidence,
        currentPlatform,
      });

      const runViolations: TrajectoryTamperingViolation[] = [];
      let tamperedFrames: readonly FrameTamperingDetail[] = Object.freeze([]);
      let maxPositionDeltaM = 0;
      let maxOrientationDeltaRad = 0;
      let maxSimTimeDeltaS = 0;

      if (actualHash !== sealed.hash) {
        const diff = diffTrajectoryFrames(
          sealed.frames,
          actualFrames,
          this.maxTamperedFramesPerRun,
        );
        tamperedFrames = diff.tamperedFrames;
        maxPositionDeltaM = diff.maxPositionDeltaM;
        maxOrientationDeltaRad = diff.maxOrientationDeltaRad;
        maxSimTimeDeltaS = diff.maxSimTimeDeltaS;

        if (diff.hasCountMismatch) {
          runViolations.push(
            Object.freeze({
              kind: "FRAME_COUNT_CHANGED",
              severity: "blocking",
              runId,
              frameIndex: null,
              bodyId: null,
              expectedHash: sealed.hash,
              actualHash,
              message: `실행 '${runId}'의 프레임 수가 ${sealed.frameCount}개에서 ${actualFrames.length}개로 변경되었습니다`,
            }),
          );
        }

        for (const frameDetail of tamperedFrames) {
          if (frameDetail.bodyDetails.length > 0) {
            for (const bodyDetail of frameDetail.bodyDetails) {
              runViolations.push(
                Object.freeze({
                  kind: bodyDetail.kind,
                  severity: "blocking",
                  runId,
                  frameIndex: frameDetail.frameIndex,
                  bodyId: bodyDetail.bodyId,
                  expectedHash: sealed.hash,
                  actualHash,
                  message: bodyDetail.message,
                }),
              );
            }
          } else {
            runViolations.push(
              Object.freeze({
                kind: frameDetail.kind,
                severity: "blocking",
                runId,
                frameIndex: frameDetail.frameIndex,
                bodyId: null,
                expectedHash: sealed.hash,
                actualHash,
                message: frameDetail.message,
              }),
            );
          }
        }

        // Always record the top-level hash mismatch violation so callers have a stable code.
        runViolations.push(
          Object.freeze({
            kind: "TRAJECTORY_HASH_MISMATCH",
            severity: "blocking",
            runId,
            frameIndex: tamperedFrames[0]?.frameIndex ?? null,
            bodyId: tamperedFrames[0]?.bodyDetails[0]?.bodyId ?? null,
            expectedHash: sealed.hash,
            actualHash,
            message: `${HALO_SEPARATION_NOTICES.failedTamperingTitle} (runId: ${runId})`,
          }),
        );
      }

      let evidenceComparison: TrajectoryComparison | null = integrityReport.evidenceComparison;
      if (sealed.expectedEvidence) {
        evidenceComparison = compareTrajectoryEvidence(
          sealed.expectedEvidence,
          actualHash,
          currentPlatform,
        );
        if (evidenceComparison === "mismatch") {
          runViolations.push(
            Object.freeze({
              kind: "EVIDENCE_HASH_MISMATCH",
              severity: "blocking",
              runId,
              frameIndex: null,
              bodyId: null,
              expectedHash: sealed.expectedEvidence.hash,
              actualHash,
              message: `실행 '${runId}'의 궤적 해시가 기록된 TrajectoryEvidence 해시와 다릅니다`,
            }),
          );
        }
      }

      const physicsUnchanged = actualHash === sealed.hash && runViolations.length === 0;
      if (!physicsUnchanged) {
        tamperedRunIds.push(runId);
        violations.push(...runViolations);
      }

      runAudits.push(
        Object.freeze({
          runId,
          physicsUnchanged,
          physicsBaselineHash: sealed.hash,
          replayActualHash: actualHash,
          expectedFrameCount: sealed.frameCount,
          actualFrameCount: actualFrames.length,
          evidenceComparison,
          integrityReport,
          tamperedFrames,
          maxPositionDeltaM,
          maxOrientationDeltaRad,
          maxSimTimeDeltaS,
          violations: Object.freeze(runViolations),
        }),
      );
    }

    // Detect unexpected injected runs that did not exist in the sealed physics baseline.
    for (const runId of actualRunIds) {
      if (!baselineRunIdSet.has(runId)) {
        const extraFrames = runMap[runId]!;
        const extraHash = computeTrajectoryHash(extraFrames);
        actualHashesByRunId[runId] = extraHash;
        tamperedRunIds.push(runId);
        violations.push(
          Object.freeze({
            kind: "ATTEMPT_ADDED_OR_REMOVED",
            severity: "blocking",
            runId,
            frameIndex: null,
            bodyId: null,
            expectedHash: null,
            actualHash: extraHash,
            message: `기준선에 없는 실행 '${runId}'이(가) 편집 후 주입되었습니다`,
          }),
        );
      }
    }

    // Also inspect HaloExportResult / HaloExportManifest / MP4 udta metadata when supplied.
    const exportAudit = this.auditExportArtifacts({
      baseline,
      exportResult: input.exportResult ?? null,
      exportManifest: input.exportManifest ?? input.exportResult?.manifest ?? null,
      mp4Bytes: input.mp4Bytes ?? input.exportResult?.mp4Bytes ?? null,
    });
    if (exportAudit.violations.length > 0) {
      violations.push(...exportAudit.violations);
      for (const v of exportAudit.violations) {
        if (v.runId && !tamperedRunIds.includes(v.runId) && actualRunIdSet.has(v.runId)) {
          tamperedRunIds.push(v.runId);
        }
      }
    }

    const actualAggregateHash = computeAggregateTrajectoryHash(actualHashesByRunId);
    const presentationEdits = detectPresentationEdits(
      baseline.presentation,
      input.presentationAfter ?? null,
    );
    const presentationAfterHash = computePresentationOnlyHash(input.presentationAfter ?? null);
    const presentationChanged =
      presentationEdits.length > 0 ||
      (baseline.presentationHash !== null &&
        presentationAfterHash !== null &&
        baseline.presentationHash !== presentationAfterHash);

    const physicsInvariant =
      violations.length === 0 && actualAggregateHash === baseline.aggregateTrajectoryHash;
    const trajectoryTampered = !physicsInvariant;
    const passed = physicsInvariant;

    const classification: SeparationAuditClassification = trajectoryTampered
      ? "TRAJECTORY_TAMPERING_DETECTED"
      : presentationChanged
        ? "PRESENTATION_ONLY_EDIT"
        : "UNCHANGED";

    const hasNotComparableEvidence = runAudits.some(
      (r) => r.evidenceComparison === "not_comparable",
    );

    const notice = trajectoryTampered
      ? HALO_SEPARATION_NOTICES.failedTamperingTitle
      : presentationChanged
        ? HALO_SEPARATION_NOTICES.passedPresentationOnly
        : hasNotComparableEvidence
          ? HALO_SEPARATION_NOTICES.evidenceNotComparable
          : HALO_SEPARATION_NOTICES.passedNoEdits;

    const detail = trajectoryTampered
      ? HALO_SEPARATION_NOTICES.failedTamperingDetail
      : null;

    const reportBody = {
      schemaVersion: HALO_SEPARATION_AUDIT_SCHEMA_VERSION,
      coordinateFrame: CAMERA_COORDINATE_FRAME,
      passed,
      classification,
      physicsInvariant,
      presentationChanged,
      trajectoryTampered,
      baselineAggregateHash: baseline.aggregateTrajectoryHash,
      actualAggregateHash,
      presentationBeforeHash: baseline.presentationHash,
      presentationAfterHash,
      presentationEdits,
      runAudits: Object.freeze(runAudits),
      tamperedRunIds: Object.freeze(tamperedRunIds),
      violations: Object.freeze(violations),
      exportVerified: exportAudit.exportVerified,
      exportContainerHashChecked: exportAudit.exportContainerHashChecked,
      notice,
      detail,
      provenance: this.provenance,
    };

    const reportHash = hashJson(reportBody);

    return Object.freeze({
      ...reportBody,
      reportHash,
    });
  }

  /**
   * Convenience helper: audit a `HaloEditor` (and optional `HaloExportResult`) against its sealed
   * pre-edit baseline.
   */
  auditEditorAfterEdits(
    baseline: HaloSeparationBaseline,
    editor: HaloEditor,
    options?: {
      readonly lighting?: HaloPresentationLightingState | null;
      readonly captionStyleId?: string | null;
      readonly exportResult?: HaloExportResult | null;
      readonly currentPlatform?: PlatformTag | null;
    },
  ): HaloSeparationAuditReport {
    const state = editor.getState();
    const exportResult = options?.exportResult ?? null;
    const presentationAfter = snapshotEditorPresentation(editor, {
      lighting: options?.lighting ?? null,
      captionStyleId: options?.captionStyleId ?? null,
      exportEncodingSummary: exportResult
        ? {
            width: exportResult.width,
            height: exportResult.height,
            fps: exportResult.fps,
            backendUsed: exportResult.backendUsed,
          }
        : null,
    });

    return this.auditAgainstBaseline({
      baseline,
      runs: state.attempts,
      presentationAfter,
      currentPlatform: options?.currentPlatform ?? baseline.platform ?? this.defaultPlatform,
      exportResult,
    });
  }

  /**
   * Verify a `HaloExportResult` directly against sealed pre-export trajectory hashes (and optional
   * pre-export `HaloTrajectoryAudit`).
   */
  auditExportResult(
    baseline: HaloSeparationBaseline,
    exportResult: HaloExportResult,
    editorAfter?: HaloEditor | null,
    options?: {
      readonly lighting?: HaloPresentationLightingState | null;
      readonly captionStyleId?: string | null;
      readonly currentPlatform?: PlatformTag | null;
    },
  ): HaloSeparationAuditReport {
    if (editorAfter) {
      return this.auditEditorAfterEdits(baseline, editorAfter, {
        lighting: options?.lighting,
        captionStyleId: options?.captionStyleId,
        exportResult,
        currentPlatform: options?.currentPlatform,
      });
    }

    // When only the baseline and exportResult are provided, verify every sealed run's hash
    // against the manifest, pre/post export audits, and embedded MP4 `udta` metadata box.
    const runsFromBaseline: Record<string, readonly Frame[]> = {};
    for (const runId of baseline.runIds) {
      runsFromBaseline[runId] = baseline.runs[runId]!.frames;
    }

    const presentationAfter: HaloPresentationStateSnapshot = Object.freeze({
      composition: exportResult.manifest.compositionSnapshot,
      exportEncodingSummary: Object.freeze({
        width: exportResult.width,
        height: exportResult.height,
        fps: exportResult.fps,
        backendUsed: exportResult.backendUsed,
      }),
    });

    return this.auditAgainstBaseline({
      baseline,
      runs: runsFromBaseline,
      presentationAfter,
      currentPlatform: options?.currentPlatform ?? baseline.platform ?? this.defaultPlatform,
      exportResult,
    });
  }

  /**
   * Enforce the V4 separation invariant: throws `HaloSeparationAuditError` with code
   * `"TRAJECTORY_TAMPERING_DETECTED"` if `report.passed` is `false`.
   */
  assertSeparationInvariant(report: HaloSeparationAuditReport): HaloSeparationAuditReport {
    if (!report.passed) {
      throw new HaloSeparationAuditError(
        "TRAJECTORY_TAMPERING_DETECTED",
        `${report.notice}: ${report.detail ?? HALO_HONESTY_COPY.hashMismatchDetail}`,
        {
          report,
          details: {
            classification: report.classification,
            tamperedRunIds: report.tamperedRunIds,
            violationCount: report.violations.length,
            baselineAggregateHash: report.baselineAggregateHash,
            actualAggregateHash: report.actualAggregateHash,
          },
        },
      );
    }
    return report;
  }

  /**
   * Execute an edit callback against a `HaloEditor` inside a sealed V4 separation envelope.
   * Any edit that alters physics trajectories fails immediately by throwing
   * `HaloSeparationAuditError("TRAJECTORY_TAMPERING_DETECTED")`.
   */
  runEnforcedEdit<T>(
    editor: HaloEditor,
    editFn: (editor: HaloEditor) => T,
    options?: {
      readonly lightingBefore?: HaloPresentationLightingState | null;
      readonly lightingAfter?: HaloPresentationLightingState | null;
      readonly captionStyleIdBefore?: string | null;
      readonly captionStyleIdAfter?: string | null;
      readonly currentPlatform?: PlatformTag | null;
    },
  ): {
    readonly result: T;
    readonly baseline: HaloSeparationBaseline;
    readonly report: HaloSeparationAuditReport;
  } {
    const baseline = this.sealEditorBaseline(editor, {
      lighting: options?.lightingBefore ?? null,
      captionStyleId: options?.captionStyleIdBefore ?? null,
      currentPlatform: options?.currentPlatform,
    });

    const result = editFn(editor);

    const report = this.auditEditorAfterEdits(baseline, editor, {
      lighting: options?.lightingAfter ?? options?.lightingBefore ?? null,
      captionStyleId: options?.captionStyleIdAfter ?? options?.captionStyleIdBefore ?? null,
      currentPlatform: options?.currentPlatform,
    });

    this.assertSeparationInvariant(report);
    return Object.freeze({ result, baseline, report });
  }

  /**
   * Async variant of `runEnforcedEdit` for full edit + MP4 export pipelines.
   * Guarantees pre-export and post-export trajectory hashes match, throwing on any tampering.
   */
  async runEnforcedExport(
    editor: HaloEditor,
    exportFn: (editor: HaloEditor) => Promise<HaloExportResult>,
    options?: {
      readonly lightingBefore?: HaloPresentationLightingState | null;
      readonly lightingAfter?: HaloPresentationLightingState | null;
      readonly captionStyleIdBefore?: string | null;
      readonly captionStyleIdAfter?: string | null;
      readonly currentPlatform?: PlatformTag | null;
    },
  ): Promise<{
    readonly exportResult: HaloExportResult;
    readonly baseline: HaloSeparationBaseline;
    readonly report: HaloSeparationAuditReport;
  }> {
    const baseline = this.sealEditorBaseline(editor, {
      lighting: options?.lightingBefore ?? null,
      captionStyleId: options?.captionStyleIdBefore ?? null,
      currentPlatform: options?.currentPlatform,
    });

    const exportResult = await exportFn(editor);

    const report = this.auditEditorAfterEdits(baseline, editor, {
      lighting: options?.lightingAfter ?? options?.lightingBefore ?? null,
      captionStyleId: options?.captionStyleIdAfter ?? options?.captionStyleIdBefore ?? null,
      exportResult,
      currentPlatform: options?.currentPlatform,
    });

    this.assertSeparationInvariant(report);
    return Object.freeze({ exportResult, baseline, report });
  }

  private auditExportArtifacts(params: {
    readonly baseline: HaloSeparationBaseline;
    readonly exportResult: HaloExportResult | null;
    readonly exportManifest: HaloExportManifest | null;
    readonly mp4Bytes: Uint8Array | null;
  }): {
    readonly exportVerified: boolean;
    readonly exportContainerHashChecked: boolean;
    readonly violations: readonly TrajectoryTamperingViolation[];
  } {
    const { baseline, exportResult, exportManifest, mp4Bytes } = params;
    const violations: TrajectoryTamperingViolation[] = [];
    let exportContainerHashChecked = false;

    if (!exportResult && !exportManifest && !mp4Bytes) {
      return {
        exportVerified: false,
        exportContainerHashChecked: false,
        violations: Object.freeze([]),
      };
    }

    if (exportResult) {
      const beforeAudit = exportResult.trajectoryAuditBefore;
      const afterAudit = exportResult.trajectoryAuditAfter;
      if (
        !beforeAudit.valid ||
        !afterAudit.valid ||
        beforeAudit.checkedAtHash !== afterAudit.checkedAtHash
      ) {
        violations.push(
          Object.freeze({
            kind: "EXPORT_PRE_POST_HASH_MISMATCH",
            severity: "blocking",
            runId: afterAudit.mismatchedRunIds[0] ?? beforeAudit.mismatchedRunIds[0] ?? null,
            frameIndex: null,
            bodyId: null,
            expectedHash: beforeAudit.checkedAtHash,
            actualHash: afterAudit.checkedAtHash,
            message: "Halo 내보내기 전후 trajectoryAudit 해시가 일치하지 않습니다",
          }),
        );
      }
    }

    if (exportManifest) {
      const manifestHashes = exportManifest.trajectoryHashes;
      for (const runId of baseline.runIds) {
        const expectedHash = baseline.runs[runId]!.hash;
        const manifestHash = manifestHashes[runId] ?? null;
        if (manifestHash !== expectedHash) {
          violations.push(
            Object.freeze({
              kind: "EXPORT_MANIFEST_TRAJECTORY_MISMATCH",
              severity: "blocking",
              runId,
              frameIndex: null,
              bodyId: null,
              expectedHash,
              actualHash: manifestHash,
              message: `내보내기 매니페스트의 실행 '${runId}' 궤적 해시가 기준선과 다릅니다`,
            }),
          );
        }
      }

      for (const runId of Object.keys(manifestHashes)) {
        if (!baseline.runs[runId]) {
          violations.push(
            Object.freeze({
              kind: "EXPORT_MANIFEST_TRAJECTORY_MISMATCH",
              severity: "blocking",
              runId,
              frameIndex: null,
              bodyId: null,
              expectedHash: null,
              actualHash: manifestHashes[runId] ?? null,
              message: `내보내기 매니페스트에 기준선에 없는 실행 '${runId}' 해시가 포함되어 있습니다`,
            }),
          );
        }
      }

      const snapHashes = exportManifest.compositionSnapshot.trajectoryHashes;
      for (const runId of baseline.runIds) {
        const expectedHash = baseline.runs[runId]!.hash;
        const snapHash = snapHashes[runId] ?? null;
        if (snapHash !== expectedHash) {
          violations.push(
            Object.freeze({
              kind: "EXPORT_MANIFEST_TRAJECTORY_MISMATCH",
              severity: "blocking",
              runId,
              frameIndex: null,
              bodyId: null,
              expectedHash,
              actualHash: snapHash,
              message: `내보내기 구성 스냅샷의 실행 '${runId}' 궤적 해시가 기준선과 다릅니다`,
            }),
          );
        }
      }
    }

    if (mp4Bytes) {
      const inspection = inspectMp4Container(mp4Bytes);
      if (!inspection.valid) {
        violations.push(
          Object.freeze({
            kind: "INVALID_EXPORT_CONTAINER",
            severity: "blocking",
            runId: null,
            frameIndex: null,
            bodyId: null,
            expectedHash: baseline.aggregateTrajectoryHash,
            actualHash: null,
            message: `내보낸 mp4 컨테이너 구조가 유효하지 않습니다: ${inspection.errors.join("; ")}`,
          }),
        );
      } else if (inspection.embeddedMetadataJson) {
        try {
          const parsed = JSON.parse(inspection.embeddedMetadataJson) as {
            readonly trajectoryHashes?: Record<string, unknown>;
          };
          if (parsed && typeof parsed.trajectoryHashes === "object" && parsed.trajectoryHashes) {
            exportContainerHashChecked = true;
            for (const runId of baseline.runIds) {
              const expectedHash = baseline.runs[runId]!.hash;
              const embeddedHash = parsed.trajectoryHashes[runId];
              if (embeddedHash !== expectedHash) {
                violations.push(
                  Object.freeze({
                    kind: "EXPORT_CONTAINER_TRAJECTORY_MISMATCH",
                    severity: "blocking",
                    runId,
                    frameIndex: null,
                    bodyId: null,
                    expectedHash,
                    actualHash: typeof embeddedHash === "string" ? embeddedHash : null,
                    message: `mp4 컨테이너 udta 메타데이터의 실행 '${runId}' 궤적 해시가 기준선과 다릅니다`,
                  }),
                );
              }
            }
          }
        } catch {
          violations.push(
            Object.freeze({
              kind: "INVALID_EXPORT_CONTAINER",
              severity: "blocking",
              runId: null,
              frameIndex: null,
              bodyId: null,
              expectedHash: baseline.aggregateTrajectoryHash,
              actualHash: null,
              message: "mp4 컨테이너 내 udta 메타데이터 JSON을 파싱할 수 없습니다",
            }),
          );
        }
      }
    }

    return {
      exportVerified: violations.length === 0,
      exportContainerHashChecked,
      violations: Object.freeze(violations),
    };
  }
}

/**
 * Check whether two `HaloTrajectoryAudit` records represent identical, valid trajectories
 * across an editing or export step.
 */
export function areTrajectoryAuditsInvariant(
  before: HaloTrajectoryAudit,
  after: HaloTrajectoryAudit,
): boolean {
  if (!before.valid || !after.valid) return false;
  if (before.checkedAtHash !== after.checkedAtHash) return false;
  if (before.attempts.length !== after.attempts.length) return false;

  for (let i = 0; i < before.attempts.length; i += 1) {
    const a = before.attempts[i]!;
    const b = after.attempts[i]!;
    if (a.runId !== b.runId) return false;
    if (a.beforeHash !== b.beforeHash || a.afterHash !== b.afterHash) return false;
    if (a.beforeHash !== a.afterHash) return false;
  }

  return true;
}

export {
  auditTrajectoryIntegrity,
  compareTrajectoryEvidence,
  computeTrajectoryHash,
  makeDeclaredHaloProvenance,
  makeDefaultHaloProvenance,
  platformTagsEqual,
};
