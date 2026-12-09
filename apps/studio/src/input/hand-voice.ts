import type {
  Badge,
  Command,
  Instance,
  Origin,
  Project,
  Publish,
  Quaternion,
  Reason,
  Request,
  RunRequest,
  Source,
  WorldPosition,
} from "@kinetra/schemas";
import {
  AGENT_BAR_EXPLANATION_LABEL,
  AGENT_BAR_VERDICT_NOTICE,
  auditAgentBarText,
} from "../agent/controller.ts";
import {
  buildMoveInstanceCommand,
  buildPublishMessage,
  buildRotateInstanceCommand,
  buildUndoRedoRequest,
  createSequentialCommandIdGenerator,
  type CommandIdGenerator,
  type PoseProvenanceOptions,
} from "../gizmo/commands.ts";
import { cleanQuat, cleanVec3, quatFromAxisAngle } from "../gizmo/math.ts";
import {
  DEFAULT_CAMERA_CONSTRAINTS,
  DEFAULT_CONTROL_SENSITIVITY,
  orbitCamera,
  type CameraConstraints,
  type CameraState,
  type OrbitControlSensitivity,
  type ViewportSize,
} from "../viewport/camera.ts";
import {
  add3,
  clamp,
  distance3,
  IDENTITY_QUAT,
  multiplyQuat,
  normalizeQuat,
  type Vec2,
  type Vec3,
} from "../viewport/math.ts";
import {
  buildPickableInstances,
  pickInstanceAtScreenPoint,
  type PickableInstance,
  type RaycastHit,
} from "../viewport/picking.ts";
import {
  buildXrVoiceCoreMessages,
  extractXRVoiceCommand,
  XR_VOICE_NEEDS_REVIEW_TAG,
  XR_VOICE_RUN_HONESTY_LABEL,
  type XRVoiceActionKind,
  type XRVoiceExtractedCommand,
  type XRVoiceTranscript,
} from "../xr/voice/index.ts";

/**
 * Headsetless MediaPipe Hand-Landmark Input & Conversational Voice Turn Manager (`M-07`, Issue #245).
 *
 * Architectural & Value Invariants (`docs/plan/values.md` V1, V2, V5; `docs/architecture/client-adapter.md`
 * C1, C2, C4, D1, D7, I4, I6):
 * 1. **Zero headset required (V2)**: Standard 21-point MediaPipe hand landmarks from an opt-in
 *    webcam feed map deterministically to Studio assembly commands (`pinch`, `grab`, `rotate`,
 *    `point`, and camera `orbit` on empty-space pinch/palm drag) with input origin `"hand"`.
 * 2. **Wire compatibility**: Core Hub `Publish` / `Request` schema `Origin` (`schemas/types.ts`)
 *    defines `"mouse" | "agent" | "voice" | "xr" | "mcp"`. Every emitted hand assembly envelope
 *    carries `origin: "hand"` (explicit studio hand input origin) alongside a schema-compliant
 *    `Publish` wire message (`wireOrigin: "xr"`) whose `Pose.source.ref` records `[origin=hand]`.
 * 3. **Privacy & explicit camera opt-in**: Webcam capture NEVER starts automatically. Users must
 *    explicitly opt in (`optInCamera`). Denied, unavailable, or revoked camera permissions
 *    degrade cleanly to `"mouse_keyboard"` fallback without throwing or mutating `Project`.
 * 4. **Non-mutating preview & single atomic commit (D1, I4)**: Dragging/rotating emits zero
 *    commands during motion and never mutates `Project`; releasing commits exactly one atomic
 *    `Command` (`move_instance`).
 * 5. **Conversational voice turn manager (M-07 spike & safe confirmation gate)**:
 *    - Multi-turn context tracks pending edits, clarifications, and selected part deictics.
 *    - NEVER auto-applies edits (`autoApplyAllowed: false`). Destructive actions (`delete`,
 *      multi-part removals) ALWAYS require 2 explicit confirmations (`requiredConfirmations: 2`)
 *      and block any single-step bypass.
 *    - Every assistant reply is audited against V1 forbidden verdict phrases and structurally
 *      carries `HAND_VOICE_EXPLANATION_LABEL` (`isVerdict: false`). Preview runs carry
 *      `"1회 실행. 판정이 아닙니다"` (V1).
 * 6. **Zero hardcoded gravity or liquid density literals** anywhere (C4, V5).
 */

// ---------------------------------------------------------------------------
// Constants & V1 / V5 Provenance
// ---------------------------------------------------------------------------

/** Explicit Studio hand input origin tag for headsetless MediaPipe hand gestures (`M-07`). */
export const HAND_INPUT_ORIGIN = "hand" as const;
export type HandInputOrigin = typeof HAND_INPUT_ORIGIN;

/** Core Hub wire `Origin` used when serializing headsetless hand commands to `Publish`. */
export const HAND_WIRE_ORIGIN: Origin = "xr";

/** Core Hub wire `Origin` used when serializing confirmed conversational voice commands. */
export const CONVERSATIONAL_VOICE_WIRE_ORIGIN: Origin = "voice";

/** Standard MediaPipe Hands 21-landmark count. */
export const MEDIAPIPE_HAND_LANDMARK_COUNT = 21 as const;

/** Canonical MediaPipe Hands landmark indices (0..20). */
export const MEDIAPIPE_LANDMARK = Object.freeze({
  WRIST: 0,
  THUMB_CMC: 1,
  THUMB_MCP: 2,
  THUMB_IP: 3,
  THUMB_TIP: 4,
  INDEX_MCP: 5,
  INDEX_PIP: 6,
  INDEX_DIP: 7,
  INDEX_TIP: 8,
  MIDDLE_MCP: 9,
  MIDDLE_PIP: 10,
  MIDDLE_DIP: 11,
  MIDDLE_TIP: 12,
  RING_MCP: 13,
  RING_PIP: 14,
  RING_DIP: 15,
  RING_TIP: 16,
  PINKY_MCP: 17,
  PINKY_PIP: 18,
  PINKY_DIP: 19,
  PINKY_TIP: 20,
} as const);

/** V1 structural non-verdict explanation label shared with Agent Bar (`G-07` / V1). */
export const HAND_VOICE_EXPLANATION_LABEL = AGENT_BAR_EXPLANATION_LABEL;

/** V1 fallback notice when forbidden verdict language is scrubbed (`G-07` / V1). */
export const HAND_VOICE_VERDICT_NOTICE = AGENT_BAR_VERDICT_NOTICE;

/** V1 honesty label for 1-shot preview runs triggered via voice. */
export const HAND_VOICE_RUN_HONESTY_LABEL = XR_VOICE_RUN_HONESTY_LABEL;

/** `[확인 필요]` review tag for ambiguous/unmeasured voice or tracking states. */
export const HAND_VOICE_NEEDS_REVIEW_TAG = XR_VOICE_NEEDS_REVIEW_TAG;

export const HAND_GESTURE_KINDS = [
  "none",
  "pinch",
  "grab",
  "rotate",
  "point",
] as const;
export type HandGestureKind = (typeof HAND_GESTURE_KINDS)[number];

export const HAND_STUDIO_COMMAND_KINDS = [
  "select_instance",
  "move_instance",
  "rotate_instance",
  "orbit_camera",
] as const;
export type HandStudioCommandKind = (typeof HAND_STUDIO_COMMAND_KINDS)[number];

export const CAMERA_PERMISSION_STATES = [
  "not_requested",
  "prompting",
  "granted",
  "denied",
  "unavailable",
  "revoked",
] as const;
export type CameraPermissionState = (typeof CAMERA_PERMISSION_STATES)[number];

export const HAND_FALLBACK_MODES = [
  "webcam_hand",
  "mouse_keyboard",
] as const;
export type HandFallbackMode = (typeof HAND_FALLBACK_MODES)[number];

export interface HandVoiceDefaultProvenance {
  readonly badge: Badge;
  readonly source: Source;
}

/**
 * V5 provenance for headsetless hand gesture & conversational voice ergonomic defaults.
 * These are interaction thresholds (normalized landmark ratios, debounce/hysteresis,
 * confirmation timeouts) — never physical material, planetary, or fluid constants.
 */
export const HAND_VOICE_DEFAULT_PROVENANCE: HandVoiceDefaultProvenance = Object.freeze({
  badge: "default",
  source: Object.freeze({
    ref: "Kinetra M-07 ergonomic headsetless MediaPipe hand & conversational voice defaults",
  }),
});

export const DEFAULT_HAND_POSE_SOURCE_REF =
  "Kinetra Studio headsetless MediaPipe hand input (M-07) [origin=hand]" as const;

export const DEFAULT_CONVERSATIONAL_VOICE_SOURCE_REF =
  "Kinetra Studio conversational voice turn manager (M-07) [origin=voice]" as const;

// ---------------------------------------------------------------------------
// MediaPipe Hand Landmark Contracts & Camera Opt-In
// ---------------------------------------------------------------------------

/**
 * Single normalized MediaPipe hand landmark in image coordinates:
 * `x, y` in `[0, 1]` (origin top-left; mirrored front camera handled via `mirrorX`),
 * `z` relative depth (negative toward camera).
 */
export interface MediaPipeLandmark {
  readonly x: number;
  readonly y: number;
  readonly z: number;
  readonly visibility?: number;
}

export type Handedness = "left" | "right" | "unknown";

/** One tracked hand from MediaPipe HandLandmarker (`21` landmarks). */
export interface MediaPipeHandFrame {
  readonly landmarks: readonly MediaPipeLandmark[];
  readonly handedness?: Handedness;
  /** Tracker confidence in `[0, 1]`. */
  readonly score: number;
  /** Frame timestamp [ms]. */
  readonly timestampMs: number;
}

/** Pluggable webcam/MediaPipe permission provider (browser `mediaDevices` or test double). */
export interface CameraPermissionProvider {
  isSupported(): boolean;
  queryPermission?(): Promise<CameraPermissionState> | CameraPermissionState;
  requestCameraStream(constraints?: {
    readonly width?: number;
    readonly height?: number;
    readonly frameRate?: number;
  }): Promise<{ readonly granted: boolean; readonly reason?: string; readonly stop?: () => void }>;
}

export interface HandCameraState {
  readonly optedIn: boolean;
  readonly permission: CameraPermissionState;
  readonly active: boolean;
  readonly fallbackMode: HandFallbackMode;
  readonly notice: string;
}

export interface HandGestureMapperConfig {
  /** Minimum MediaPipe detection score `[0, 1]` to accept a frame (default `0.65`). */
  readonly minConfidence: number;
  /** Normalized thumb-tip to index-tip distance divided by palm width to engage pinch (default `0.38`). */
  readonly pinchEngageRatio: number;
  /** Hysteresis release ratio for pinch (default `0.55`). */
  readonly pinchReleaseRatio: number;
  /** Curled finger tip-to-wrist / MCP-to-wrist ratio below which a finger counts as curled (default `1.15`). */
  readonly fingerCurlRatio: number;
  /** Extended finger tip-to-wrist / MCP-to-wrist ratio above which a finger counts as extended (default `1.45`). */
  readonly fingerExtendRatio: number;
  /** Wrist twist angle [rad] beyond which a twist gesture switches to `rotate` (default `0.24` rad ≈ 14°). */
  readonly rotateTwistThresholdRad: number;
  /** Optional discrete angle snap [deg] when rotating by hand (`null` = free, default `15`). */
  readonly rotateSnapDeg: number | null;
  /** Workspace translation gain [m per normalized image unit] when grabbing a part (default `2.2` m). */
  readonly grabTranslationScaleM: number;
  /** Minimum displacement [m] before emitting a `move_instance` command on release (default `0.004` m). */
  readonly minMoveEpsilonM: number;
  /** Minimum angular delta [rad] before emitting a `rotate_instance` command on release (default `0.02` rad). */
  readonly minRotateEpsilonRad: number;
  /** Mirror horizontal image X for front-facing webcam UX (default `true`). */
  readonly mirrorX: boolean;
  /** Orbit sensitivity multiplier when pinching/dragging empty viewport space (default `1.0`). */
  readonly orbitSensitivityScale: number;
  /** Maximum consecutive low-confidence/empty frames before tracking loss cancels active drag (default `3`). */
  readonly maxTrackingLossFrames: number;
}

export const DEFAULT_HAND_GESTURE_CONFIG: HandGestureMapperConfig = Object.freeze({
  minConfidence: 0.65,
  pinchEngageRatio: 0.38,
  pinchReleaseRatio: 0.55,
  fingerCurlRatio: 1.15,
  fingerExtendRatio: 1.45,
  rotateTwistThresholdRad: 0.24,
  rotateSnapDeg: 15,
  grabTranslationScaleM: 2.2,
  minMoveEpsilonM: 0.004,
  minRotateEpsilonRad: 0.02,
  mirrorX: true,
  orbitSensitivityScale: 1.0,
  maxTrackingLossFrames: 3,
});

/** Classification result for a single 21-landmark hand frame. */
export interface HandGestureClassification {
  readonly gesture: HandGestureKind;
  readonly valid: boolean;
  readonly confidence: number;
  readonly palmCenterNorm: Vec2;
  readonly indexTipNorm: Vec2;
  readonly pinchMidpointNorm: Vec2;
  readonly pinchRatio: number;
  readonly wristRollRad: number;
  readonly extendedFingers: {
    readonly thumb: boolean;
    readonly index: boolean;
    readonly middle: boolean;
    readonly ring: boolean;
    readonly pinky: boolean;
  };
  readonly reason: string;
}

/**
 * Standard Studio assembly command envelope emitted by the headsetless MediaPipe hand mapper.
 * Always tagged with `origin: "hand"`. Core-mutating gestures (`move_instance`, `rotate_instance`)
 * additionally attach the atomic Core Hub `Command` and `Publish` message (`wireOrigin: "xr"`).
 */
export interface HandStudioCommandEnvelope {
  readonly id: string;
  readonly origin: HandInputOrigin;
  readonly wireOrigin: Origin;
  readonly gesture: Exclude<HandGestureKind, "none">;
  readonly kind: HandStudioCommandKind;
  readonly targetInstanceId: string | null;
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly cameraState: CameraState | null;
  readonly pointerScreenPx: Vec2 | null;
  readonly summary: string;
  readonly provenance: HandVoiceDefaultProvenance;
}

export interface HandActiveInteractionPreview {
  readonly mode: "idle" | "grab" | "rotate" | "orbit" | "point";
  readonly gesture: HandGestureKind;
  readonly targetInstanceId: string | null;
  readonly previewPosition: WorldPosition | null;
  readonly previewOrientation: Quaternion | null;
  readonly pointerScreenPx: Vec2 | null;
  readonly hoveredInstanceId: string | null;
  readonly cameraState: CameraState | null;
}

export interface HandStepContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
  readonly camera: CameraState;
  readonly viewport: ViewportSize;
  readonly selectedInstanceId?: string | null;
  readonly pickables?: readonly PickableInstance[];
  readonly orbitSensitivity?: OrbitControlSensitivity;
  readonly cameraConstraints?: CameraConstraints;
  readonly declaredAt?: string;
}

export interface HandStepResult {
  readonly active: boolean;
  readonly fallbackMode: HandFallbackMode;
  readonly classification: HandGestureClassification | null;
  readonly preview: HandActiveInteractionPreview;
  readonly emitted: readonly HandStudioCommandEnvelope[];
  readonly cancelledReason: string | null;
}

// ---------------------------------------------------------------------------
// Landmark Geometry & Gesture Classifier
// ---------------------------------------------------------------------------

function isFiniteLandmark(lm: MediaPipeLandmark | undefined): lm is MediaPipeLandmark {
  return (
    lm !== undefined &&
    Number.isFinite(lm.x) &&
    Number.isFinite(lm.y) &&
    Number.isFinite(lm.z)
  );
}

function normX(x: number, mirrorX: boolean): number {
  const clamped = clamp(x, 0, 1);
  return mirrorX ? 1 - clamped : clamped;
}

function dist2D(a: MediaPipeLandmark, b: MediaPipeLandmark): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function normalizeRadians(rad: number): number {
  let a = rad;
  while (a > Math.PI) a -= 2 * Math.PI;
  while (a < -Math.PI) a += 2 * Math.PI;
  return a;
}

function snapRadians(angleRad: number, stepDeg: number | null): number {
  if (stepDeg === null || !Number.isFinite(stepDeg) || stepDeg <= 0) {
    return angleRad;
  }
  const stepRad = (stepDeg * Math.PI) / 180;
  return Math.round(angleRad / stepRad) * stepRad;
}

/**
 * Pure MediaPipe 21-landmark hand gesture classifier.
 *
 * Classifies into `"pinch"`, `"grab"`, `"rotate"`, `"point"`, or `"none"`:
 * - `pinch`: thumb tip (4) and index tip (8) within `pinchEngageRatio` (or `pinchReleaseRatio`
 *   when already pinching for hysteresis) while not in a closed fist.
 * - `rotate`: pinched or index+middle extended with wrist roll magnitude exceeding
 *   `rotateTwistThresholdRad` relative to `referenceWristRollRad` (or explicit 2-finger twist).
 * - `grab`: index, middle, ring, and pinky fingers all curled toward the wrist (closed fist).
 * - `point`: index extended while middle, ring, and pinky are curled (non-pinching laser pointer).
 * - `none`: open palm / neutral / invalid / low-confidence frame.
 */
export function classifyMediaPipeHandGesture(
  frame: MediaPipeHandFrame | null | undefined,
  options: {
    readonly config?: Partial<HandGestureMapperConfig>;
    readonly previousGesture?: HandGestureKind;
    readonly referenceWristRollRad?: number | null;
  } = {},
): HandGestureClassification {
  const cfg: HandGestureMapperConfig = {
    ...DEFAULT_HAND_GESTURE_CONFIG,
    ...options.config,
  };

  const emptyExtended = {
    thumb: false,
    index: false,
    middle: false,
    ring: false,
    pinky: false,
  };

  if (
    !frame ||
    frame.landmarks.length !== MEDIAPIPE_HAND_LANDMARK_COUNT ||
    !Number.isFinite(frame.score) ||
    frame.score < cfg.minConfidence
  ) {
    return {
      gesture: "none",
      valid: false,
      confidence: frame && Number.isFinite(frame.score) ? clamp(frame.score, 0, 1) : 0,
      palmCenterNorm: { x: 0.5, y: 0.5 },
      indexTipNorm: { x: 0.5, y: 0.5 },
      pinchMidpointNorm: { x: 0.5, y: 0.5 },
      pinchRatio: Number.POSITIVE_INFINITY,
      wristRollRad: 0,
      extendedFingers: emptyExtended,
      reason:
        !frame || frame.landmarks.length !== MEDIAPIPE_HAND_LANDMARK_COUNT
          ? `유효한 MediaPipe 21개 손 랜드마크가 없습니다`
          : `손 추적 신뢰도(${frame.score.toFixed(2)})가 임계값(${cfg.minConfidence.toFixed(2)}) 미만입니다`,
    };
  }

  for (let i = 0; i < MEDIAPIPE_HAND_LANDMARK_COUNT; i += 1) {
    if (!isFiniteLandmark(frame.landmarks[i])) {
      return {
        gesture: "none",
        valid: false,
        confidence: 0,
        palmCenterNorm: { x: 0.5, y: 0.5 },
        indexTipNorm: { x: 0.5, y: 0.5 },
        pinchMidpointNorm: { x: 0.5, y: 0.5 },
        pinchRatio: Number.POSITIVE_INFINITY,
        wristRollRad: 0,
        extendedFingers: emptyExtended,
        reason: `손 랜드마크 #${i} 좌표가 유한하지 않습니다`,
      };
    }
  }

  const lm = frame.landmarks;
  const wrist = lm[MEDIAPIPE_LANDMARK.WRIST]!;
  const thumbTip = lm[MEDIAPIPE_LANDMARK.THUMB_TIP]!;
  const indexMcp = lm[MEDIAPIPE_LANDMARK.INDEX_MCP]!;
  const indexTip = lm[MEDIAPIPE_LANDMARK.INDEX_TIP]!;
  const middleMcp = lm[MEDIAPIPE_LANDMARK.MIDDLE_MCP]!;
  const middleTip = lm[MEDIAPIPE_LANDMARK.MIDDLE_TIP]!;
  const ringMcp = lm[MEDIAPIPE_LANDMARK.RING_MCP]!;
  const ringTip = lm[MEDIAPIPE_LANDMARK.RING_TIP]!;
  const pinkyMcp = lm[MEDIAPIPE_LANDMARK.PINKY_MCP]!;
  const pinkyTip = lm[MEDIAPIPE_LANDMARK.PINKY_TIP]!;

  const palmWidth = Math.max(dist2D(indexMcp, pinkyMcp), 1e-4);
  const pinchDistance = Math.hypot(
    thumbTip.x - indexTip.x,
    thumbTip.y - indexTip.y,
    thumbTip.z - indexTip.z,
  );
  const pinchRatio = pinchDistance / palmWidth;

  const fingerRatio = (tip: MediaPipeLandmark, mcp: MediaPipeLandmark): number => {
    const base = Math.max(dist2D(wrist, mcp), 1e-4);
    return dist2D(wrist, tip) / base;
  };

  const thumbRatio = dist2D(thumbTip, pinkyMcp) / palmWidth;
  const indexRatio = fingerRatio(indexTip, indexMcp);
  const middleRatio = fingerRatio(middleTip, middleMcp);
  const ringRatio = fingerRatio(ringTip, ringMcp);
  const pinkyRatio = fingerRatio(pinkyTip, pinkyMcp);

  const extendedFingers = {
    thumb: thumbRatio >= cfg.fingerExtendRatio * 0.85,
    index: indexRatio >= cfg.fingerExtendRatio,
    middle: middleRatio >= cfg.fingerExtendRatio,
    ring: ringRatio >= cfg.fingerExtendRatio,
    pinky: pinkyRatio >= cfg.fingerExtendRatio,
  };

  const curledIndex = indexRatio <= cfg.fingerCurlRatio;
  const curledMiddle = middleRatio <= cfg.fingerCurlRatio;
  const curledRing = ringRatio <= cfg.fingerCurlRatio;
  const curledPinky = pinkyRatio <= cfg.fingerCurlRatio;

  const palmCenterNorm: Vec2 = {
    x: normX((wrist.x + indexMcp.x + middleMcp.x + pinkyMcp.x) * 0.25, cfg.mirrorX),
    y: clamp((wrist.y + indexMcp.y + middleMcp.y + pinkyMcp.y) * 0.25, 0, 1),
  };

  const indexTipNorm: Vec2 = {
    x: normX(indexTip.x, cfg.mirrorX),
    y: clamp(indexTip.y, 0, 1),
  };

  const pinchMidpointNorm: Vec2 = {
    x: normX((thumbTip.x + indexTip.x) * 0.5, cfg.mirrorX),
    y: clamp((thumbTip.y + indexTip.y) * 0.5, 0, 1),
  };

  // Wrist roll angle in image plane using the knuckle line (index MCP -> pinky MCP).
  const knuckleDx = (cfg.mirrorX ? -1 : 1) * (pinkyMcp.x - indexMcp.x);
  const knuckleDy = pinkyMcp.y - indexMcp.y;
  const wristRollRad = normalizeRadians(Math.atan2(knuckleDy, knuckleDx));

  const wasPinching =
    options.previousGesture === "pinch" || options.previousGesture === "rotate";
  const pinchCutoff = wasPinching ? cfg.pinchReleaseRatio : cfg.pinchEngageRatio;
  const isPinching = pinchRatio <= pinchCutoff;

  const isClosedFist = curledIndex && curledMiddle && curledRing && curledPinky;
  const isPointing =
    !isPinching && extendedFingers.index && curledMiddle && curledRing && curledPinky;
  const isTwoFingerTwistPose =
    !isPinching &&
    extendedFingers.index &&
    extendedFingers.middle &&
    curledRing &&
    curledPinky;

  const rollDelta =
    options.referenceWristRollRad !== undefined && options.referenceWristRollRad !== null
      ? Math.abs(normalizeRadians(wristRollRad - options.referenceWristRollRad))
      : Math.abs(wristRollRad);

  let gesture: HandGestureKind = "none";
  let reason = "열린 손바닥(중립 상태)";

  if (isClosedFist) {
    gesture = "grab";
    reason = "주먹 잡기 제스처 감지";
  } else if (
    (isTwoFingerTwistPose && rollDelta >= cfg.rotateTwistThresholdRad) ||
    (isPinching &&
      options.previousGesture === "rotate" &&
      rollDelta >= cfg.rotateTwistThresholdRad * 0.5) ||
    (isPinching &&
      options.referenceWristRollRad !== undefined &&
      options.referenceWristRollRad !== null &&
      rollDelta >= cfg.rotateTwistThresholdRad)
  ) {
    gesture = "rotate";
    reason = "손목 회전 제스처 감지";
  } else if (isPinching) {
    gesture = "pinch";
    reason = "엄지-검지 핀치 제스처 감지";
  } else if (isPointing) {
    gesture = "point";
    reason = "검지 가리키기 제스처 감지";
  } else if (isTwoFingerTwistPose) {
    gesture = "rotate";
    reason = "두 손가락 회전 대기 자세 감지";
  }

  return {
    gesture,
    valid: true,
    confidence: clamp(frame.score, 0, 1),
    palmCenterNorm,
    indexTipNorm,
    pinchMidpointNorm,
    pinchRatio,
    wristRollRad,
    extendedFingers,
    reason,
  };
}

// ---------------------------------------------------------------------------
// Headsetless MediaPipe Hand Mapper & Session Controller
// ---------------------------------------------------------------------------

export interface MediaPipeHandInputMapperOptions {
  readonly config?: Partial<HandGestureMapperConfig>;
  readonly permissionProvider?: CameraPermissionProvider | null;
  readonly idGenerator?: CommandIdGenerator;
  readonly declaredBy?: string;
  readonly onCommand?: (envelope: HandStudioCommandEnvelope) => void;
  readonly onCameraStateChange?: (state: HandCameraState) => void;
}

interface ActiveHandDragState {
  readonly mode: "grab" | "rotate" | "orbit";
  readonly gesture: Exclude<HandGestureKind, "none">;
  readonly targetInstanceId: string | null;
  readonly startNorm: Vec2;
  readonly lastNorm: Vec2;
  readonly startPosition: WorldPosition | null;
  readonly startOrientation: Quaternion | null;
  readonly startWristRollRad: number;
  readonly currentPosition: WorldPosition | null;
  readonly currentOrientation: Quaternion | null;
  readonly currentCamera: CameraState;
}

function createHandPoseProvenance(params: {
  readonly gesture: HandGestureKind;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}): PoseProvenanceOptions {
  const source: Source = {
    ref: `${DEFAULT_HAND_POSE_SOURCE_REF} [gesture=${params.gesture}]`,
    declared_by: params.declaredBy ?? "mediapipe hand mapper (M-07)",
  };
  if (params.declaredAt !== undefined) {
    source.declared_at = params.declaredAt;
  }
  return {
    badge: "declared",
    source,
  };
}

/**
 * Stateful headsetless MediaPipe hand-landmark gesture-to-command mapper (`M-07`).
 *
 * Manages:
 * 1. Explicit webcam opt-in, permission request, revocation, and automatic mouse/keyboard fallback.
 * 2. Continuous MediaPipe 21-landmark frame ingestion (`stepFrame`).
 * 3. Gesture mapping:
 *    - `point`: raycast hover/select (`select_instance`, `origin: "hand"`).
 *    - `pinch` on a part / `grab` on a selected or hovered part: non-mutating translation preview,
 *      then atomic `move_instance` `Publish` on release (`origin: "hand"`).
 *    - `rotate` (wrist twist / two-finger twist on selected part): non-mutating Z-axis rotation
 *      preview with optional angle snap, then atomic `move_instance` (`rotate_instance`) on release.
 *    - `pinch` on empty viewport background: smooth local camera `orbit` (`orbit_camera`).
 * 4. Tracking-loss cancellation without mutating `Project` or emitting partial commands.
 */
export class MediaPipeHandInputMapper {
  private readonly config: HandGestureMapperConfig;
  private readonly permissionProvider: CameraPermissionProvider | null;
  private readonly idGenerator: CommandIdGenerator;
  private readonly declaredBy: string;
  private readonly onCommand?: (envelope: HandStudioCommandEnvelope) => void;
  private readonly onCameraStateChange?: (state: HandCameraState) => void;

  private cameraState: HandCameraState;
  private stopStreamFn: (() => void) | null = null;
  private previousGesture: HandGestureKind = "none";
  private lastPointSelectedId: string | null = null;
  private trackingLossFrames = 0;
  private activeDrag: ActiveHandDragState | null = null;

  constructor(options: MediaPipeHandInputMapperOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_HAND_GESTURE_CONFIG,
      ...options.config,
    });
    this.permissionProvider = options.permissionProvider ?? null;
    this.idGenerator = options.idGenerator ?? createSequentialCommandIdGenerator("hand");
    this.declaredBy = options.declaredBy ?? "mediapipe hand mapper (M-07)";
    this.onCommand = options.onCommand;
    this.onCameraStateChange = options.onCameraStateChange;
    this.cameraState = Object.freeze({
      optedIn: false,
      permission: "not_requested",
      active: false,
      fallbackMode: "mouse_keyboard",
      notice:
        "웹캠 손 입력은 기본 꺼짐(명시적 동의 필요)입니다. 마우스·키보드 입력으로 동작 중입니다.",
    });
  }

  getCameraState(): HandCameraState {
    return this.cameraState;
  }

  getConfig(): HandGestureMapperConfig {
    return this.config;
  }

  getActiveMode(): ActiveHandDragState["mode"] | "idle" {
    return this.activeDrag?.mode ?? "idle";
  }

  private setCameraState(next: HandCameraState): HandCameraState {
    this.cameraState = Object.freeze(next);
    this.onCameraStateChange?.(this.cameraState);
    return this.cameraState;
  }

  /**
   * Explicitly opt in to webcam hand tracking and request camera permission.
   * Never throws on unsupported/denied camera — cleanly falls back to `"mouse_keyboard"`.
   */
  async optInCamera(): Promise<HandCameraState> {
    if (!this.permissionProvider || !this.permissionProvider.isSupported()) {
      return this.setCameraState({
        optedIn: true,
        permission: "unavailable",
        active: false,
        fallbackMode: "mouse_keyboard",
        notice:
          "이 환경에서 웹캠을 사용할 수 없습니다. 마우스·키보드 입력으로 자동 전환되었습니다.",
      });
    }

    this.setCameraState({
      optedIn: true,
      permission: "prompting",
      active: false,
      fallbackMode: "mouse_keyboard",
      notice: "웹캠 접근 권한을 요청하는 중입니다. 허용 전까지 마우스·키보드가 유지됩니다.",
    });

    try {
      const response = await this.permissionProvider.requestCameraStream({
        width: 640,
        height: 480,
        frameRate: 30,
      });
      if (!response.granted) {
        this.stopStreamFn = null;
        return this.setCameraState({
          optedIn: true,
          permission: "denied",
          active: false,
          fallbackMode: "mouse_keyboard",
          notice:
            response.reason ??
            "웹캠 권한이 거부되었습니다. 마우스·키보드 입력으로 계속 작업할 수 있습니다.",
        });
      }
      this.stopStreamFn = response.stop ?? null;
      return this.setCameraState({
        optedIn: true,
        permission: "granted",
        active: true,
        fallbackMode: "webcam_hand",
        notice:
          "웹캠 손 입력이 활성화되었습니다. 영상 프레임은 브라우저 메모리에서만 처리되고 저장되지 않습니다.",
      });
    } catch (error) {
      this.stopStreamFn = null;
      const reason = error instanceof Error ? error.message : String(error);
      return this.setCameraState({
        optedIn: true,
        permission: "denied",
        active: false,
        fallbackMode: "mouse_keyboard",
        notice: `웹캠 초기화 실패(${reason}). 마우스·키보드 입력으로 자동 전환되었습니다.`,
      });
    }
  }

  /** Opt out / stop webcam stream and immediately return to mouse & keyboard fallback. */
  optOutCamera(reason = "사용자가 웹캠 손 입력을 껐습니다."): HandCameraState {
    if (this.stopStreamFn) {
      try {
        this.stopStreamFn();
      } catch {
        // Ignore stream cleanup failures on teardown.
      }
      this.stopStreamFn = null;
    }
    this.cancelActiveInteraction();
    return this.setCameraState({
      optedIn: false,
      permission: this.cameraState.permission === "granted" ? "revoked" : this.cameraState.permission,
      active: false,
      fallbackMode: "mouse_keyboard",
      notice: `${reason} 마우스·키보드 입력으로 전환되었습니다.`,
    });
  }

  /** Handle OS/browser permission revocation mid-session. */
  handlePermissionRevoked(): HandCameraState {
    return this.optOutCamera("웹캠 권한이 해제되었습니다.");
  }

  /** Cancel any in-flight grab/rotate preview without mutating Project or emitting commands. */
  cancelActiveInteraction(): void {
    this.activeDrag = null;
    this.previousGesture = "none";
    this.lastPointSelectedId = null;
    this.trackingLossFrames = 0;
  }

  /**
   * Process one MediaPipe 21-landmark hand frame against the current Studio viewport and Project.
   * If camera opt-in is not active, returns an inert mouse/keyboard fallback result.
   */
  stepFrame(
    frame: MediaPipeHandFrame | null | undefined,
    context: HandStepContext,
  ): HandStepResult {
    if (!this.cameraState.active || this.cameraState.fallbackMode !== "webcam_hand") {
      return {
        active: false,
        fallbackMode: this.cameraState.fallbackMode,
        classification: null,
        preview: {
          mode: "idle",
          gesture: "none",
          targetInstanceId: null,
          previewPosition: null,
          previewOrientation: null,
          pointerScreenPx: null,
          hoveredInstanceId: null,
          cameraState: null,
        },
        emitted: [],
        cancelledReason: null,
      };
    }

    const classification = classifyMediaPipeHandGesture(frame, {
      config: this.config,
      previousGesture: this.previousGesture,
      referenceWristRollRad: this.activeDrag?.startWristRollRad ?? null,
    });

    const emitted: HandStudioCommandEnvelope[] = [];
    let cancelledReason: string | null = null;

    // Handle tracking loss gracefully: cancel active drag after maxTrackingLossFrames.
    if (!classification.valid) {
      this.trackingLossFrames += 1;
      if (this.activeDrag && this.trackingLossFrames >= this.config.maxTrackingLossFrames) {
        this.activeDrag = null;
        this.previousGesture = "none";
        cancelledReason = "tracking_lost";
      }
      return {
        active: true,
        fallbackMode: "webcam_hand",
        classification,
        preview: {
          mode: this.activeDrag?.mode ?? "idle",
          gesture: "none",
          targetInstanceId: this.activeDrag?.targetInstanceId ?? null,
          previewPosition: this.activeDrag?.currentPosition ?? null,
          previewOrientation: this.activeDrag?.currentOrientation ?? null,
          pointerScreenPx: null,
          hoveredInstanceId: null,
          cameraState: this.activeDrag?.currentCamera ?? null,
        },
        emitted,
        cancelledReason,
      };
    }

    this.trackingLossFrames = 0;

    const pointerNorm =
      classification.gesture === "point"
        ? classification.indexTipNorm
        : classification.gesture === "pinch"
          ? classification.pinchMidpointNorm
          : classification.palmCenterNorm;

    const pointerScreenPx: Vec2 = {
      x: pointerNorm.x * context.viewport.width,
      y: pointerNorm.y * context.viewport.height,
    };

    const pickables = context.pickables ?? buildPickableInstances(context.project);
    const hit: RaycastHit | null = pickInstanceAtScreenPoint(
      pointerScreenPx,
      context.camera,
      context.viewport,
      pickables,
    );
    const hoveredInstanceId = hit?.instanceId ?? null;

    // Check if an active drag ended (released or switched away).
    if (this.activeDrag) {
      const stillSameMode =
        (this.activeDrag.mode === "grab" &&
          (classification.gesture === "grab" || classification.gesture === "pinch")) ||
        (this.activeDrag.mode === "rotate" && classification.gesture === "rotate") ||
        (this.activeDrag.mode === "orbit" &&
          (classification.gesture === "pinch" || classification.gesture === "grab"));

      if (!stillSameMode) {
        const committed = this.commitActiveDrag(this.activeDrag, context);
        if (committed) {
          this.onCommand?.(committed);
          emitted.push(committed);
        }
        this.activeDrag = null;
      }
    }

    const instances: readonly Instance[] = context.project?.design?.instances ?? [];

    // Update or begin interaction for current gesture.
    if (classification.gesture === "point") {
      if (hoveredInstanceId && hoveredInstanceId !== this.lastPointSelectedId) {
        this.lastPointSelectedId = hoveredInstanceId;
        const selectEnvelope: HandStudioCommandEnvelope = {
          id: this.idGenerator.next("hand-select"),
          origin: HAND_INPUT_ORIGIN,
          wireOrigin: HAND_WIRE_ORIGIN,
          gesture: "point",
          kind: "select_instance",
          targetInstanceId: hoveredInstanceId,
          command: null,
          publish: null,
          cameraState: null,
          pointerScreenPx,
          summary: `손 가리키기로 '${hoveredInstanceId}' 선택`,
          provenance: HAND_VOICE_DEFAULT_PROVENANCE,
        };
        this.onCommand?.(selectEnvelope);
        emitted.push(selectEnvelope);
      }
      this.previousGesture = "point";
      return {
        active: true,
        fallbackMode: "webcam_hand",
        classification,
        preview: {
          mode: "point",
          gesture: "point",
          targetInstanceId: hoveredInstanceId,
          previewPosition: null,
          previewOrientation: null,
          pointerScreenPx,
          hoveredInstanceId,
          cameraState: null,
        },
        emitted,
        cancelledReason,
      };
    }

    if (classification.gesture === "rotate") {
      const targetId =
        this.activeDrag?.targetInstanceId ?? context.selectedInstanceId ?? hoveredInstanceId;
      const targetInst = targetId ? instances.find((inst) => inst.id === targetId) ?? null : null;

      if (targetInst) {
        if (!this.activeDrag || this.activeDrag.mode !== "rotate") {
          this.activeDrag = {
            mode: "rotate",
            gesture: "rotate",
            targetInstanceId: targetInst.id,
            startNorm: pointerNorm,
            lastNorm: pointerNorm,
            startPosition: { ...targetInst.pose.position },
            startOrientation: { ...targetInst.pose.orientation },
            startWristRollRad: classification.wristRollRad,
            currentPosition: { ...targetInst.pose.position },
            currentOrientation: { ...targetInst.pose.orientation },
            currentCamera: context.camera,
          };
        } else {
          const rawDeltaRad = normalizeRadians(
            classification.wristRollRad - this.activeDrag.startWristRollRad,
          );
          const snappedDeltaRad = snapRadians(rawDeltaRad, this.config.rotateSnapDeg);
          const deltaQuat = quatFromAxisAngle({ x: 0, y: 0, z: 1 }, snappedDeltaRad);
          const nextOrientation = cleanQuat(
            normalizeQuat(multiplyQuat(deltaQuat, this.activeDrag.startOrientation ?? IDENTITY_QUAT)),
          );
          this.activeDrag = {
            ...this.activeDrag,
            lastNorm: pointerNorm,
            currentOrientation: nextOrientation,
          };
        }
      }
    } else if (classification.gesture === "grab" || classification.gesture === "pinch") {
      if (!this.activeDrag) {
        const targetId =
          hoveredInstanceId ??
          (classification.gesture === "grab" ? context.selectedInstanceId ?? null : null);
        const targetInst = targetId ? instances.find((inst) => inst.id === targetId) ?? null : null;

        if (targetInst) {
          this.activeDrag = {
            mode: "grab",
            gesture: classification.gesture,
            targetInstanceId: targetInst.id,
            startNorm: pointerNorm,
            lastNorm: pointerNorm,
            startPosition: { ...targetInst.pose.position },
            startOrientation: { ...targetInst.pose.orientation },
            startWristRollRad: classification.wristRollRad,
            currentPosition: { ...targetInst.pose.position },
            currentOrientation: { ...targetInst.pose.orientation },
            currentCamera: context.camera,
          };
        } else {
          // Empty-space pinch/grab orbits the viewport camera smoothly.
          this.activeDrag = {
            mode: "orbit",
            gesture: classification.gesture,
            targetInstanceId: null,
            startNorm: pointerNorm,
            lastNorm: pointerNorm,
            startPosition: null,
            startOrientation: null,
            startWristRollRad: classification.wristRollRad,
            currentPosition: null,
            currentOrientation: null,
            currentCamera: context.camera,
          };
        }
      } else if (this.activeDrag.mode === "grab" && this.activeDrag.startPosition) {
        // Map normalized image motion to canonical Kinetra +Z-up world translation:
        // +dx (screen right) -> +X, -dy (screen up) -> +Z.
        const dxNorm = pointerNorm.x - this.activeDrag.startNorm.x;
        const dyNorm = pointerNorm.y - this.activeDrag.startNorm.y;
        const deltaWorld: Vec3 = {
          x: dxNorm * this.config.grabTranslationScaleM,
          y: 0,
          z: -dyNorm * this.config.grabTranslationScaleM,
        };
        const nextPosition = cleanVec3(add3(this.activeDrag.startPosition, deltaWorld));
        this.activeDrag = {
          ...this.activeDrag,
          lastNorm: pointerNorm,
          currentPosition: nextPosition,
        };
      } else if (this.activeDrag.mode === "orbit") {
        const stepDxPx =
          (pointerNorm.x - this.activeDrag.lastNorm.x) *
          context.viewport.width *
          this.config.orbitSensitivityScale;
        const stepDyPx =
          (pointerNorm.y - this.activeDrag.lastNorm.y) *
          context.viewport.height *
          this.config.orbitSensitivityScale;
        const nextCamera = orbitCamera(
          this.activeDrag.currentCamera,
          stepDxPx,
          stepDyPx,
          context.orbitSensitivity ?? DEFAULT_CONTROL_SENSITIVITY,
          context.cameraConstraints ?? DEFAULT_CAMERA_CONSTRAINTS,
        );
        this.activeDrag = {
          ...this.activeDrag,
          lastNorm: pointerNorm,
          currentCamera: nextCamera,
        };
        if (Math.hypot(stepDxPx, stepDyPx) > 0.5) {
          const orbitEnvelope: HandStudioCommandEnvelope = {
            id: this.idGenerator.next("hand-orbit"),
            origin: HAND_INPUT_ORIGIN,
            wireOrigin: HAND_WIRE_ORIGIN,
            gesture: this.activeDrag.gesture,
            kind: "orbit_camera",
            targetInstanceId: null,
            command: null,
            publish: null,
            cameraState: nextCamera,
            pointerScreenPx,
            summary: "웹캠 손 궤도 회전",
            provenance: HAND_VOICE_DEFAULT_PROVENANCE,
          };
          this.onCommand?.(orbitEnvelope);
          emitted.push(orbitEnvelope);
        }
      }
    }

    this.previousGesture = classification.gesture;

    return {
      active: true,
      fallbackMode: "webcam_hand",
      classification,
      preview: {
        mode: this.activeDrag?.mode ?? "idle",
        gesture: classification.gesture,
        targetInstanceId: this.activeDrag?.targetInstanceId ?? hoveredInstanceId,
        previewPosition: this.activeDrag?.currentPosition ?? null,
        previewOrientation: this.activeDrag?.currentOrientation ?? null,
        pointerScreenPx,
        hoveredInstanceId,
        cameraState: this.activeDrag?.currentCamera ?? null,
      },
      emitted,
      cancelledReason,
    };
  }

  private commitActiveDrag(
    drag: ActiveHandDragState,
    context: HandStepContext,
  ): HandStudioCommandEnvelope | null {
    if (drag.mode === "orbit") {
      return null;
    }

    if (!drag.targetInstanceId || !drag.startPosition || !drag.startOrientation) {
      return null;
    }

    const currentPos = drag.currentPosition ?? drag.startPosition;
    const currentQuat = drag.currentOrientation ?? drag.startOrientation;

    if (drag.mode === "grab") {
      const movedM = distance3(drag.startPosition, currentPos);
      if (movedM < this.config.minMoveEpsilonM) {
        return null;
      }
      const commandId = this.idGenerator.next("hand-move");
      const provenance = createHandPoseProvenance({
        gesture: drag.gesture,
        declaredBy: this.declaredBy,
        declaredAt: context.declaredAt,
      });
      const command = buildMoveInstanceCommand({
        id: drag.targetInstanceId,
        position: currentPos,
        orientation: currentQuat,
        provenance,
      });
      const publish = buildPublishMessage({
        id: commandId,
        baseRevision: context.baseRevision,
        command,
        origin: HAND_WIRE_ORIGIN,
      });
      return {
        id: commandId,
        origin: HAND_INPUT_ORIGIN,
        wireOrigin: HAND_WIRE_ORIGIN,
        gesture: drag.gesture,
        kind: "move_instance",
        targetInstanceId: drag.targetInstanceId,
        command,
        publish,
        cameraState: null,
        pointerScreenPx: null,
        summary: `웹캠 손(${drag.gesture})으로 '${drag.targetInstanceId}' 이동`,
        provenance: HAND_VOICE_DEFAULT_PROVENANCE,
      };
    }

    // drag.mode === "rotate"
    const dot = Math.abs(
      drag.startOrientation.x * currentQuat.x +
        drag.startOrientation.y * currentQuat.y +
        drag.startOrientation.z * currentQuat.z +
        drag.startOrientation.w * currentQuat.w,
    );
    const angleRad = 2 * Math.acos(clamp(dot, 0, 1));
    if (angleRad < this.config.minRotateEpsilonRad) {
      return null;
    }

    const commandId = this.idGenerator.next("hand-rotate");
    const provenance = createHandPoseProvenance({
      gesture: "rotate",
      declaredBy: this.declaredBy,
      declaredAt: context.declaredAt,
    });
    const command = buildRotateInstanceCommand({
      id: drag.targetInstanceId,
      position: currentPos,
      orientation: currentQuat,
      provenance,
    });
    const publish = buildPublishMessage({
      id: commandId,
      baseRevision: context.baseRevision,
      command,
      origin: HAND_WIRE_ORIGIN,
    });
    return {
      id: commandId,
      origin: HAND_INPUT_ORIGIN,
      wireOrigin: HAND_WIRE_ORIGIN,
      gesture: "rotate",
      kind: "rotate_instance",
      targetInstanceId: drag.targetInstanceId,
      command,
      publish,
      cameraState: null,
      pointerScreenPx: null,
      summary: `웹캠 손 회전으로 '${drag.targetInstanceId}' 자세 변경`,
      provenance: HAND_VOICE_DEFAULT_PROVENANCE,
    };
  }
}

// ---------------------------------------------------------------------------
// Conversational Voice Turn Manager (Multi-Turn Confirmation Gate + V1 Copy)
// ---------------------------------------------------------------------------

export const CONVERSATIONAL_VOICE_PHASES = [
  "idle",
  "awaiting_clarification",
  "awaiting_confirmation",
  "awaiting_second_confirmation",
  "rejected",
  "dispatched",
  "cancelled",
] as const;
export type ConversationalVoicePhase = (typeof CONVERSATIONAL_VOICE_PHASES)[number];

export interface ConversationalVoiceConfig {
  /** Always `false`: edits are NEVER auto-applied without explicit user confirmation. */
  readonly autoApplyAllowed: false;
  /** Always `false`: destructive commands NEVER bypass 2-step confirmation. */
  readonly allowDestructiveSingleConfirm: false;
  /** Maximum retained turn history entries (default `24`). */
  readonly maxHistoryTurns: number;
  /** Minimum STT extraction confidence `[0, 1]` before asking for clarification (default `0.65`). */
  readonly confidenceThreshold: number;
  /** Expiry window [ms] for pending confirmation before auto-cancel (default `30000` ms). */
  readonly confirmationTimeoutMs: number;
}

export const DEFAULT_CONVERSATIONAL_VOICE_CONFIG: ConversationalVoiceConfig = Object.freeze({
  autoApplyAllowed: false,
  allowDestructiveSingleConfirm: false,
  maxHistoryTurns: 24,
  confidenceThreshold: 0.65,
  confirmationTimeoutMs: 30_000,
});

export interface ConversationalVoiceTurn {
  readonly turnId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly timestampMs: number;
  /** Structural V1 non-verdict marker on every assistant turn. */
  readonly isVerdict: false;
  readonly explanationLabel: string;
  readonly action: XRVoiceActionKind | "clarify" | "confirm" | "cancel" | null;
}

export interface PendingVoiceProposal {
  readonly token: string;
  readonly extracted: XRVoiceExtractedCommand;
  readonly targetInstanceId: string | null;
  readonly destructive: boolean;
  readonly requiredConfirmations: 1 | 2;
  readonly confirmationsReceived: 0 | 1 | 2;
  readonly summary: string;
  readonly createdAtMs: number;
  readonly expiresAtMs: number;
  readonly previewCommand: Command | null;
  readonly previewRequest: Request | null;
  readonly previewRunRequest: RunRequest | null;
}

export interface ConversationalVoiceDispatchResult {
  readonly ok: boolean;
  readonly action: XRVoiceActionKind;
  readonly origin: Origin;
  readonly command: Command | null;
  readonly publish: Publish | null;
  readonly request: Request | null;
  readonly runRequest: RunRequest | null;
  readonly runMode: "preview" | "verdict" | null;
  readonly runLabel: string | null;
  readonly summary: string;
  readonly isVerdict: false;
  readonly explanationLabel: string;
  readonly reasons: readonly Reason[];
}

export interface ConversationalVoiceState {
  readonly phase: ConversationalVoicePhase;
  readonly autoApplyAllowed: false;
  readonly activeSelectionId: string | null;
  readonly pending: PendingVoiceProposal | null;
  readonly awaitingClarificationPrompt: string | null;
  readonly lastDispatch: ConversationalVoiceDispatchResult | null;
  readonly history: readonly ConversationalVoiceTurn[];
}

export interface ConversationalVoiceTurnContext {
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
  readonly selectedInstanceId?: string | null;
  readonly libraryPartIds?: readonly string[];
  readonly timestampMs?: number;
  readonly declaredAt?: string;
}

export interface ConversationalVoiceTurnOutcome {
  readonly state: ConversationalVoiceState;
  readonly assistantReply: ConversationalVoiceTurn;
  readonly dispatched: ConversationalVoiceDispatchResult | null;
}

export interface ConversationalVoiceManagerOptions {
  readonly config?: Partial<
    Omit<ConversationalVoiceConfig, "autoApplyAllowed" | "allowDestructiveSingleConfirm">
  >;
  readonly idGenerator?: CommandIdGenerator;
  readonly declaredBy?: string;
  readonly onPublish?: (message: Publish) => void;
  readonly onRequest?: (message: Request) => void;
  readonly onRunRequest?: (message: RunRequest) => void;
  readonly onDispatch?: (result: ConversationalVoiceDispatchResult) => void;
}

const AFFIRMATIVE_RE =
  /^(?:네|예|응|좋아|확인|진행|적용|실행|맞아|맞아요|삭제\s*확인|확정|yes|yep|confirm|apply|proceed|ok|okay|do\s+it)[.!?\s]*$/i;

const NEGATIVE_RE =
  /^(?:아니|아니오|취소|중단|그만|멈춰|하지\s*마|안\s*해|no|nope|cancel|abort|stop|never\s*mind)[.!?\s]*$/i;

/**
 * Sanitize assistant voice copy against V1 forbidden verdict/guarantee phrases.
 * Always guarantees `auditAgentBarText(sanitized).length === 0`.
 */
export function sanitizeConversationalVoiceCopy(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return `${HAND_VOICE_EXPLANATION_LABEL}.`;
  }
  const violations = auditAgentBarText(trimmed);
  if (violations.length === 0) {
    return trimmed;
  }
  let cleaned = trimmed;
  for (const term of violations) {
    cleaned = cleaned.split(term).join("");
  }
  const compact = cleaned.replace(/\s+/g, " ").trim();
  if (!compact || auditAgentBarText(compact).length > 0) {
    return `${HAND_VOICE_VERDICT_NOTICE} (${HAND_VOICE_EXPLANATION_LABEL})`;
  }
  return `${compact} (${HAND_VOICE_VERDICT_NOTICE})`;
}

/**
 * Build Core Hub wire messages for a confirmed conversational voice command with `origin: "voice"`.
 */
export function buildConversationalVoiceMessages(params: {
  readonly extracted: XRVoiceExtractedCommand;
  readonly project: Project | null | undefined;
  readonly baseRevision: number;
  readonly commandId: string;
  readonly declaredBy?: string;
  readonly declaredAt?: string;
}): ConversationalVoiceDispatchResult {
  const xrBuilt = buildXrVoiceCoreMessages({
    extracted: params.extracted,
    project: params.project,
    baseRevision: params.baseRevision,
    commandId: params.commandId,
    declaredBy: params.declaredBy ?? "conversational voice manager (M-07)",
    declaredAt: params.declaredAt,
  });

  if (!xrBuilt.ok) {
    return {
      ok: false,
      action: xrBuilt.action,
      origin: CONVERSATIONAL_VOICE_WIRE_ORIGIN,
      command: null,
      publish: null,
      request: null,
      runRequest: null,
      runMode: null,
      runLabel: null,
      summary: sanitizeConversationalVoiceCopy(xrBuilt.summary),
      isVerdict: false,
      explanationLabel: HAND_VOICE_EXPLANATION_LABEL,
      reasons: xrBuilt.reasons,
    };
  }

  // Re-tag wire messages with canonical `origin: "voice"` and voice provenance.
  const voicePublish: Publish | null = xrBuilt.publish
    ? buildPublishMessage({
        id: xrBuilt.publish.id,
        baseRevision: xrBuilt.publish.base_revision,
        command: xrBuilt.publish.command,
        origin: CONVERSATIONAL_VOICE_WIRE_ORIGIN,
      })
    : null;

  const voiceRequest: Request | null = xrBuilt.request
    ? buildUndoRedoRequest({
        id: xrBuilt.request.id,
        action: xrBuilt.request.action,
        origin: CONVERSATIONAL_VOICE_WIRE_ORIGIN,
      })
    : null;

  // Enforce explicit preview honesty label if runRequest is produced.
  const runLabel =
    xrBuilt.runMode === "preview" ? HAND_VOICE_RUN_HONESTY_LABEL : xrBuilt.runLabel;

  return {
    ok: true,
    action: xrBuilt.action,
    origin: CONVERSATIONAL_VOICE_WIRE_ORIGIN,
    command: xrBuilt.command,
    publish: voicePublish,
    request: voiceRequest,
    runRequest: xrBuilt.runRequest,
    runMode: xrBuilt.runMode,
    runLabel,
    summary: sanitizeConversationalVoiceCopy(xrBuilt.summary),
    isVerdict: false,
    explanationLabel: HAND_VOICE_EXPLANATION_LABEL,
    reasons: [],
  };
}

/**
 * Multi-turn conversational voice turn manager (`M-07`).
 *
 * Enforces:
 * - Multi-turn clarification & explicit confirmation gate (never auto-applies).
 * - Destructive actions (`delete`) ALWAYS require 2 separate explicit confirmations
 *   (`awaiting_confirmation` -> `awaiting_second_confirmation` -> `dispatched`).
 * - Spoken confirmation ("확인", "진행", "yes") or explicit `confirmPending(token)` advances
 *   exactly ONE confirmation step at a time.
 * - Spoken cancellation ("취소", "아니오", "cancel") or `cancelPending()` discards the staged
 *   edit without mutating `Project` or emitting any wire message.
 * - Every assistant response carries structural V1 non-verdict labeling (`isVerdict: false`,
 *   `explanationLabel: HAND_VOICE_EXPLANATION_LABEL`) and zero forbidden verdict terms.
 */
export class ConversationalVoiceTurnManager {
  private readonly config: ConversationalVoiceConfig;
  private readonly idGenerator: CommandIdGenerator;
  private readonly declaredBy: string;
  private readonly onPublish?: (message: Publish) => void;
  private readonly onRequest?: (message: Request) => void;
  private readonly onRunRequest?: (message: RunRequest) => void;
  private readonly onDispatch?: (result: ConversationalVoiceDispatchResult) => void;

  private state: ConversationalVoiceState;

  constructor(options: ConversationalVoiceManagerOptions = {}) {
    this.config = Object.freeze({
      ...DEFAULT_CONVERSATIONAL_VOICE_CONFIG,
      ...options.config,
      autoApplyAllowed: false,
      allowDestructiveSingleConfirm: false,
    });
    this.idGenerator = options.idGenerator ?? createSequentialCommandIdGenerator("voice");
    this.declaredBy = options.declaredBy ?? "conversational voice manager (M-07)";
    this.onPublish = options.onPublish;
    this.onRequest = options.onRequest;
    this.onRunRequest = options.onRunRequest;
    this.onDispatch = options.onDispatch;
    this.state = Object.freeze({
      phase: "idle",
      autoApplyAllowed: false,
      activeSelectionId: null,
      pending: null,
      awaitingClarificationPrompt: null,
      lastDispatch: null,
      history: [],
    });
  }

  getState(): ConversationalVoiceState {
    return this.state;
  }

  getConfig(): ConversationalVoiceConfig {
    return this.config;
  }

  private pushHistory(
    turns: readonly ConversationalVoiceTurn[],
    addition: readonly ConversationalVoiceTurn[],
  ): readonly ConversationalVoiceTurn[] {
    const merged = [...turns, ...addition];
    if (merged.length <= this.config.maxHistoryTurns) {
      return merged;
    }
    return merged.slice(merged.length - this.config.maxHistoryTurns);
  }

  private makeAssistantTurn(
    rawText: string,
    action: ConversationalVoiceTurn["action"],
    timestampMs: number,
  ): ConversationalVoiceTurn {
    return Object.freeze({
      turnId: this.idGenerator.next("turn-assistant"),
      role: "assistant",
      text: sanitizeConversationalVoiceCopy(rawText),
      timestampMs,
      isVerdict: false,
      explanationLabel: HAND_VOICE_EXPLANATION_LABEL,
      action,
    });
  }

  private makeUserTurn(
    rawText: string,
    action: ConversationalVoiceTurn["action"],
    timestampMs: number,
  ): ConversationalVoiceTurn {
    return Object.freeze({
      turnId: this.idGenerator.next("turn-user"),
      role: "user",
      text: rawText.trim(),
      timestampMs,
      isVerdict: false,
      explanationLabel: HAND_VOICE_EXPLANATION_LABEL,
      action,
    });
  }

  /**
   * Process one user utterance (raw text or `XRVoiceTranscript`) in the multi-turn loop.
   * NEVER auto-applies a newly requested edit; always stages it behind the confirmation gate.
   */
  submitUtterance(
    input: XRVoiceTranscript | string,
    context: ConversationalVoiceTurnContext,
  ): ConversationalVoiceTurnOutcome {
    const nowMs = context.timestampMs ?? Date.now();
    const rawText = typeof input === "string" ? input : input.text;
    const trimmed = rawText.trim();
    const activeSelectionId =
      context.selectedInstanceId !== undefined
        ? context.selectedInstanceId
        : this.state.activeSelectionId;

    // Auto-expire stale pending confirmations before handling new turn.
    if (this.state.pending && nowMs > this.state.pending.expiresAtMs) {
      this.state = Object.freeze({
        ...this.state,
        phase: "cancelled",
        pending: null,
      });
    }

    // 1. If a proposal is pending confirmation, check spoken cancel / confirm turns first.
    if (
      this.state.pending &&
      (this.state.phase === "awaiting_confirmation" ||
        this.state.phase === "awaiting_second_confirmation")
    ) {
      if (NEGATIVE_RE.test(trimmed)) {
        return this.cancelPendingInternal(trimmed, nowMs, activeSelectionId);
      }
      if (AFFIRMATIVE_RE.test(trimmed)) {
        return this.confirmPendingInternal(
          this.state.pending.token,
          context,
          trimmed,
          nowMs,
        );
      }
    }

    // 2. Otherwise parse the utterance through the validated voice command extractor.
    const extracted = extractXRVoiceCommand(input, {
      project: context.project,
      selectedInstanceId: activeSelectionId,
      libraryPartIds: context.libraryPartIds,
      confidenceThreshold: this.config.confidenceThreshold,
    });

    const userTurn = this.makeUserTurn(trimmed, extracted.action, nowMs);

    if (extracted.status === "rejected") {
      const reasonMsg =
        extracted.reasons[0]?.message ??
        "물리 상수 변경이나 임의 판정 생성은 허용되지 않습니다.";
      const assistantReply = this.makeAssistantTurn(
        `요청을 거절했습니다: ${reasonMsg} (${HAND_VOICE_EXPLANATION_LABEL})`,
        "rejected",
        nowMs,
      );
      this.state = Object.freeze({
        ...this.state,
        phase: "rejected",
        activeSelectionId,
        pending: null,
        awaitingClarificationPrompt: null,
        history: this.pushHistory(this.state.history, [userTurn, assistantReply]),
      });
      return { state: this.state, assistantReply, dispatched: null };
    }

    if (extracted.status === "needs_review" || !extracted.isExecutable) {
      const prompt =
        extracted.reviewPrompt ||
        `${HAND_VOICE_NEEDS_REVIEW_TAG} 의도를 명확히 확인할 수 없습니다. 대상 부품이나 동작을 다시 말씀해 주세요.`;
      const assistantReply = this.makeAssistantTurn(
        `${prompt} (${HAND_VOICE_EXPLANATION_LABEL})`,
        "clarify",
        nowMs,
      );
      this.state = Object.freeze({
        ...this.state,
        phase: "awaiting_clarification",
        activeSelectionId,
        pending: null,
        awaitingClarificationPrompt: prompt,
        history: this.pushHistory(this.state.history, [userTurn, assistantReply]),
      });
      return { state: this.state, assistantReply, dispatched: null };
    }

    // 3. Stage the parsed command behind explicit confirmation (NEVER auto-apply).
    const previewId = this.idGenerator.next("voice-preview");
    const previewBuilt = buildConversationalVoiceMessages({
      extracted,
      project: context.project,
      baseRevision: context.baseRevision,
      commandId: previewId,
      declaredBy: this.declaredBy,
      declaredAt: context.declaredAt,
    });

    if (!previewBuilt.ok) {
      const prompt = `${HAND_VOICE_NEEDS_REVIEW_TAG} ${previewBuilt.reasons[0]?.message ?? previewBuilt.summary}`;
      const assistantReply = this.makeAssistantTurn(
        `${prompt} (${HAND_VOICE_EXPLANATION_LABEL})`,
        "clarify",
        nowMs,
      );
      this.state = Object.freeze({
        ...this.state,
        phase: "awaiting_clarification",
        activeSelectionId,
        pending: null,
        awaitingClarificationPrompt: prompt,
        history: this.pushHistory(this.state.history, [userTurn, assistantReply]),
      });
      return { state: this.state, assistantReply, dispatched: null };
    }

    const isDestructive =
      extracted.action === "delete" || extracted.requiresDoubleConfirm;
    const requiredConfirmations: 1 | 2 = isDestructive ? 2 : 1;
    const targetFromArgs =
      typeof extracted.arguments.instance === "string"
        ? extracted.arguments.instance
        : activeSelectionId;

    const token = this.idGenerator.next("confirm");
    const pending: PendingVoiceProposal = Object.freeze({
      token,
      extracted,
      targetInstanceId: targetFromArgs ?? null,
      destructive: isDestructive,
      requiredConfirmations,
      confirmationsReceived: 0,
      summary: previewBuilt.summary,
      createdAtMs: nowMs,
      expiresAtMs: nowMs + this.config.confirmationTimeoutMs,
      previewCommand: previewBuilt.command,
      previewRequest: previewBuilt.request,
      previewRunRequest: previewBuilt.runRequest,
    });

    const confirmInstruction = isDestructive
      ? `파괴적 삭제 작업입니다(${previewBuilt.summary}). 자동 적용하지 않습니다. 진행하려면 '확인'을 두 번 말씀하거나 확인 버튼을 두 번 눌러 주세요.`
      : `다음 변경을 준비했습니다(${previewBuilt.summary}). 자동 적용하지 않습니다. 적용하려면 '확인', 취소하려면 '취소'라고 말씀해 주세요.`;

    const assistantReply = this.makeAssistantTurn(
      `${confirmInstruction} ${HAND_VOICE_EXPLANATION_LABEL}`,
      extracted.action,
      nowMs,
    );

    this.state = Object.freeze({
      ...this.state,
      phase: "awaiting_confirmation",
      activeSelectionId: targetFromArgs ?? activeSelectionId,
      pending,
      awaitingClarificationPrompt: null,
      history: this.pushHistory(this.state.history, [userTurn, assistantReply]),
    });

    return { state: this.state, assistantReply, dispatched: null };
  }

  /**
   * Explicitly confirm the pending proposal by token (UI button or voice confirmation turn).
   * Destructive commands require 2 separate calls before dispatching.
   */
  confirmPending(
    token: string,
    context: ConversationalVoiceTurnContext,
  ): ConversationalVoiceTurnOutcome {
    return this.confirmPendingInternal(token, context, null, context.timestampMs ?? Date.now());
  }

  /** Explicitly cancel the pending proposal without mutating Project or emitting commands. */
  cancelPending(timestampMs = Date.now()): ConversationalVoiceTurnOutcome {
    return this.cancelPendingInternal(null, timestampMs, this.state.activeSelectionId);
  }

  private cancelPendingInternal(
    spokenText: string | null,
    timestampMs: number,
    activeSelectionId: string | null,
  ): ConversationalVoiceTurnOutcome {
    const newTurns: ConversationalVoiceTurn[] = [];
    if (spokenText !== null) {
      newTurns.push(this.makeUserTurn(spokenText, "cancel", timestampMs));
    }
    const assistantReply = this.makeAssistantTurn(
      `대기 중인 음성 명령을 취소했습니다. 설계는 변경되지 않았습니다. ${HAND_VOICE_EXPLANATION_LABEL}`,
      "cancel",
      timestampMs,
    );
    newTurns.push(assistantReply);

    this.state = Object.freeze({
      ...this.state,
      phase: "cancelled",
      activeSelectionId,
      pending: null,
      awaitingClarificationPrompt: null,
      history: this.pushHistory(this.state.history, newTurns),
    });
    return { state: this.state, assistantReply, dispatched: null };
  }

  private confirmPendingInternal(
    token: string,
    context: ConversationalVoiceTurnContext,
    spokenText: string | null,
    timestampMs: number,
  ): ConversationalVoiceTurnOutcome {
    const newTurns: ConversationalVoiceTurn[] = [];
    if (spokenText !== null) {
      newTurns.push(this.makeUserTurn(spokenText, "confirm", timestampMs));
    }

    const pending = this.state.pending;
    if (!pending || pending.token !== token) {
      const assistantReply = this.makeAssistantTurn(
        `확인할 대기 명령이 없거나 토큰이 일치하지 않습니다. ${HAND_VOICE_EXPLANATION_LABEL}`,
        "clarify",
        timestampMs,
      );
      newTurns.push(assistantReply);
      this.state = Object.freeze({
        ...this.state,
        history: this.pushHistory(this.state.history, newTurns),
      });
      return { state: this.state, assistantReply, dispatched: null };
    }

    if (timestampMs > pending.expiresAtMs) {
      const assistantReply = this.makeAssistantTurn(
        `확인 유효 시간이 지나 대기 명령을 취소했습니다. 다시 말씀해 주세요. ${HAND_VOICE_EXPLANATION_LABEL}`,
        "cancel",
        timestampMs,
      );
      newTurns.push(assistantReply);
      this.state = Object.freeze({
        ...this.state,
        phase: "cancelled",
        pending: null,
        history: this.pushHistory(this.state.history, newTurns),
      });
      return { state: this.state, assistantReply, dispatched: null };
    }

    const nextConfirmations = (pending.confirmationsReceived + 1) as 1 | 2;
    if (nextConfirmations < pending.requiredConfirmations) {
      const updatedPending: PendingVoiceProposal = Object.freeze({
        ...pending,
        confirmationsReceived: nextConfirmations,
      });
      const assistantReply = this.makeAssistantTurn(
        `파괴적 삭제 1차 확인 완료(${pending.summary}). 실제로 삭제하려면 한 번 더 '확인'이라고 말씀하거나 2차 확인 버튼을 눌러 주세요. ${HAND_VOICE_EXPLANATION_LABEL}`,
        "confirm",
        timestampMs,
      );
      newTurns.push(assistantReply);
      this.state = Object.freeze({
        ...this.state,
        phase: "awaiting_second_confirmation",
        pending: updatedPending,
        history: this.pushHistory(this.state.history, newTurns),
      });
      return { state: this.state, assistantReply, dispatched: null };
    }

    // Final confirmation received -> build & emit validated Core Hub message.
    const commandId = this.idGenerator.next("voice-cmd");
    const dispatched = buildConversationalVoiceMessages({
      extracted: pending.extracted,
      project: context.project,
      baseRevision: context.baseRevision,
      commandId,
      declaredBy: this.declaredBy,
      declaredAt: context.declaredAt,
    });

    if (!dispatched.ok) {
      const assistantReply = this.makeAssistantTurn(
        `명령을 실행할 수 없습니다: ${dispatched.reasons[0]?.message ?? dispatched.summary}. ${HAND_VOICE_EXPLANATION_LABEL}`,
        "clarify",
        timestampMs,
      );
      newTurns.push(assistantReply);
      this.state = Object.freeze({
        ...this.state,
        phase: "awaiting_clarification",
        pending: null,
        lastDispatch: dispatched,
        history: this.pushHistory(this.state.history, newTurns),
      });
      return { state: this.state, assistantReply, dispatched };
    }

    if (dispatched.publish) {
      this.onPublish?.(dispatched.publish);
    }
    if (dispatched.request) {
      this.onRequest?.(dispatched.request);
    }
    if (dispatched.runRequest) {
      this.onRunRequest?.(dispatched.runRequest);
    }
    this.onDispatch?.(dispatched);

    const runHonestySuffix =
      dispatched.runMode === "preview"
        ? ` (${HAND_VOICE_RUN_HONESTY_LABEL})`
        : dispatched.runMode === "verdict"
          ? " (시뮬·몬테카를로 판정 요청으로 전달했습니다)"
          : "";

    const assistantReply = this.makeAssistantTurn(
      `확인된 명령을 전송했습니다: ${dispatched.summary}${runHonestySuffix}. ${HAND_VOICE_EXPLANATION_LABEL}`,
      dispatched.action,
      timestampMs,
    );
    newTurns.push(assistantReply);

    this.state = Object.freeze({
      ...this.state,
      phase: "dispatched",
      pending: null,
      awaitingClarificationPrompt: null,
      lastDispatch: dispatched,
      history: this.pushHistory(this.state.history, newTurns),
    });

    return { state: this.state, assistantReply, dispatched };
  }
}
